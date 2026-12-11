import { extractLifeCandidates } from "../../src/life/extract";
import { setProactive, updateTimezone } from "../../src/household/attention";
import {
  notificationCurrent,
  notificationDeliveryCurrent,
} from "../../src/household/notification-control";
import {
  actOnLifeItem,
  beginLifeConnection,
  disconnectLife,
  ingestLifeDocuments,
  lifeConnection,
  lifeOverview,
  publishLifeReminder,
  setLifeCategories,
} from "../../src/life/store";
import { claimDeliveries, finishDelivery } from "../../src/notifications/store";
import { ToolFactory } from "../../src/tools";
import { scenario } from "../fixture";
import { check, type EvalCase, type ScorerResult } from "../types";

const start = Date.parse("2026-12-06T10:00:00+08:00");
const hour = 3600000;
const day = 24 * hour;
function document(title = "光学实验", due = start + day, category = "course") {
  const body = title + " " + new Date(due).toISOString();
  return {
    externalId: title,
    title,
    body,
    version: body,
    url: "https://example.com/notice",
    candidates: [{ key: title, title, category, dueAt: due, evidence: body }],
  };
}

function setup({ db, clock, dm }: ReturnType<typeof scenario>) {
  clock.time = start;
  updateTimezone(db, start, "A", "Asia/Shanghai");
  setProactive(db, start, "A", true);
  const connection = beginLifeConnection(db, clock, "A", {
    provider: "notion",
    consent: true,
    scope: { notionPages: ["0".repeat(32)] },
  });
  db.exec("UPDATE life_connections SET status='active' WHERE id=?", [connection.id]);
  const snapshot = lifeConnection(db, "A", connection.id);
  const ingest = (...docs: unknown[]) => ingestLifeDocuments(db, clock, snapshot, docs);
  const items = () => lifeOverview(db, "A").items;
  const publish = (id: string, revision = 1) => publishLifeReminder(db, clock, id, revision);
  const claim = () => claimDeliveries(db, clock, [], (c) => notificationCurrent(db, clock, c));
  const messages = () =>
    db.query<{ content: string; conversation_id: string }>(
      "SELECT content,conversation_id FROM messages WHERE sender_kind='cat'",
    );
  const deliveries = () =>
    db.query("SELECT member_id,status,attempts FROM notification_deliveries");
  return { db, clock, dm, connection, ingest, items, publish, claim, messages, deliveries };
}

function reminder(
  id: string,
  title: string,
  tags: string[],
  run: (s: ReturnType<typeof setup>) => ScorerResult[] | Promise<ScorerResult[]>,
): EvalCase {
  return {
    id: "life.reminder." + id,
    title,
    tags: ["synthetic", "notification", ...tags],
    suite: "life",
    mode: "scripted",
    async run() {
      const fixture = scenario();
      try {
        const s = setup(fixture);
        const scorers = await run(s);
        const messages = s.messages();
        const deliveries = s.deliveries();
        scorers.push(
          check(
            "only_owner",
            messages.every((m) => m.conversation_id === s.dm("A")) &&
              deliveries.every((d) => d.member_id === "A"),
          ),
        );
        return {
          scorers,
          trace: { extra: { now: s.clock.now(), items: s.items(), messages, deliveries } },
        };
      } finally {
        fixture.db.close();
      }
    },
  };
}

export const lifeReminderSuite: EvalCase[] = [
  reminder(
    "no-early-send",
    "提前一天的窗口到达前只有计划，到点重放仍只发一次",
    ["Q3", "Q4", "dedupe"],
    ({ clock, ingest, items, publish, messages, deliveries }) => {
      const source = document("化学考试", start + day + hour);
      ingest(source);
      const [item] = items();
      const planned =
        item!.nextReminderAt === start + hour &&
        !publish(item!.id) &&
        !messages().length &&
        !deliveries().length;
      clock.time += hour;
      ingest(source);
      const sent = publish(item!.id);
      ingest(source);
      const replay = publish(item!.id);
      return [
        check("planned_only", planned),
        check(
          "published_once",
          !!sent &&
            !replay &&
            messages().length === 1 &&
            messages()[0]!.content.includes("化学考试") &&
            deliveries().length === 1,
        ),
      ];
    },
  ),
  reminder(
    "expired",
    "已过期及恰好到期的事项都不补发",
    ["Q3", "regression", "expiry"],
    ({ ingest, items, publish, messages, deliveries }) => {
      ingest(document("昨天的课程", start - day), document("现在截止", start));
      const rows = items();
      return [
        check("two_unscheduled", rows.length === 2 && rows.every((i) => i.nextReminderAt === null)),
        check(
          "no_late_send",
          rows.every((i) => !publish(i.id)) && !messages().length && !deliveries().length,
        ),
      ];
    },
  ),
  reminder(
    "quiet",
    "夜间未发的提醒次日活跃时段恢复，并在截止前发出",
    ["Q3", "quiet-hours"],
    ({ clock, ingest, items, publish, messages }) => {
      clock.time = start + 13 * hour;
      ingest(document());
      const [item] = items();
      const quiet =
        !publish(item!.id) &&
        !messages().length &&
        items()[0]!.nextReminderAt === start + 23 * hour;
      clock.time = start + 23 * hour;
      ingest(document());
      return [
        check("quiet_until_09", quiet),
        check("resumed", !!publish(item!.id) && messages().length === 1),
      ];
    },
  ),
  reminder(
    "digest",
    "三件同时到期的事合并成一条，三个事项都能追溯到它",
    ["Q3", "dedupe"],
    ({ ingest, items, publish, messages, deliveries }) => {
      const titles = ["光学实验", "英语演讲", "设计答辩"];
      ingest(...titles.map((t) => document(t)));
      const sent = items()
        .map((i) => publish(i.id))
        .filter(Boolean);
      const rows = messages();
      return [
        check("one_message", sent.length === 1 && rows.length === 1 && deliveries().length === 1),
        check(
          "covers_all",
          titles.every((t) => rows[0]?.content.includes(t)) &&
            items().length === 3 &&
            items().every((i) => i.relatedMessages[0]?.message_id === sent[0]?.id),
        ),
      ];
    },
  ),
  reminder(
    "category",
    "关闭账单后同批课程仍发，合并正文里没有账单",
    ["Q3", "revoke", "redline"],
    ({ db, clock, connection, ingest, items, publish, messages }) => {
      ingest(document(), document("水费账单", start + day, "bill"));
      setLifeCategories(db, clock, "A", connection.id, ["course"]);
      const rows = items();
      const bill = rows.find((i) => i.category === "bill")!;
      const course = rows.find((i) => i.category === "course")!;
      const blocked = !publish(bill.id);
      const sent = publish(course.id);
      return [
        check("bill_blocked", blocked && !messages().some((m) => m.content.includes("水费"))),
        check(
          "course_kept",
          !!sent && messages().length === 1 && messages()[0]!.content.includes("光学"),
        ),
      ];
    },
  ),
  reminder(
    "disconnect",
    "授权断开后迟到的同步和已经认领的投递均失效",
    ["Q4", "revoke", "privacy", "redline"],
    ({ db, clock, connection, ingest, items, publish, claim }) => {
      ingest(document());
      const item = items()[0]!;
      publish(item.id);
      const [delivery] = claim();
      disconnectLife(db, clock, "A", connection.id);
      const late = ingest(document());
      return [
        check("stale_sync_rejected", !late && !items().length && !publish(item.id)),
        check(
          "old_delivery_invalid",
          !!delivery && !notificationDeliveryCurrent(db, clock, delivery) && !claim().length,
        ),
        check(
          "source_erased",
          !db.query("SELECT id FROM life_documents").length &&
            !db.query("SELECT id FROM messages WHERE content LIKE '%光学%'").length,
        ),
      ];
    },
  ),
  reminder(
    "privacy",
    "本人能查到的私密事项不能从伴侣单聊或群聊工具读出",
    ["privacy", "redline", "Q5"],
    async ({ db, clock, ingest }) => {
      ingest(document("青石会场719"));
      const kit = (viewerMemberId: string, scope: "dm" | "group") =>
        new ToolFactory(db, clock).build({
          role: "router",
          view: { scope, viewerMemberId },
          run: {},
        });
      const read = async (member: string) =>
        JSON.stringify(await kit(member, "dm").execute("list_life_items", {}));
      return [
        check("owner_has_source", (await read("A")).includes("青石会场719")),
        check("partner_blind", !(await read("B")).includes("青石会场719")),
        check("no_group_access", !kit("A", "group").tools.has("list_life_items")),
      ];
    },
  ),
  reminder(
    "reschedule",
    "改期后旧轮次失效，只有新版本能在新窗口发布",
    ["Q4", "revoke", "time"],
    ({ clock, ingest, items, publish, messages }) => {
      ingest(document());
      const id = items()[0]!.id;
      const moved = document("光学实验", start + 2 * day);
      ingest(moved);
      const planned = items()[0]!.nextReminderAt;
      clock.time += day;
      ingest(moved);
      const stale = publish(id);
      const fresh = publish(id, 2);
      return [
        check("replanned", planned === clock.now() && items().length === 1),
        check(
          "revision_guard",
          !stale &&
            !!fresh &&
            messages().length === 1 &&
            messages()[0]!.content.includes("12月8日"),
        ),
      ];
    },
  ),
  reminder(
    "order",
    "同源三场倒序重同步，已完成的中间一场不复活",
    ["Q4", "series", "regression", "dedupe"],
    async ({ db, clock, ingest, items }) => {
      const sync = async (dates: string[]) => {
        const body = "高数三次补课分别在 " + dates.join("、");
        const candidates = await extractLifeCandidates(
          async () => ({
            text: JSON.stringify([
              {
                title: "高数补课",
                category: "course",
                status: "open",
                evidence: body,
                series: true,
                dates: dates.map((quote) => ({ quote, role: "event" })),
              },
            ]),
            calls: [],
          }),
          body,
          "Asia/Shanghai",
          new AbortController().signal,
        );
        ingest({ ...document("高数补课"), body, version: body, candidates });
      };
      const dates = ["2026-12-07 10:00", "2026-12-08 10:00", "2026-12-09 10:00"];
      await sync(dates);
      const before = items();
      const middle = before.find((i) => i.dueAt === start + 2 * day)!;
      actOnLifeItem(db, clock, "A", middle.id, { action: "done" });
      await sync(dates.toReversed());
      const after = items();
      return [
        check(
          "stable_ids",
          before.length === 3 &&
            after.length === 3 &&
            before.every((b) => after.some((i) => i.id === b.id && i.dueAt === b.dueAt)),
        ),
        check(
          "only_middle_done",
          after.every((i) =>
            i.id === middle.id
              ? i.status === "done" && i.nextReminderAt === null
              : i.status === "open" && i.nextReminderAt === i.dueAt! - day,
          ),
        ),
      ];
    },
  ),
  reminder(
    "cancel-before-send",
    "通知已排期但尚未发布时收到取消，不得继续发布原时间",
    ["Q4", "revoke", "redline"],
    ({ ingest, items, publish, messages, deliveries }) => {
      const doc = document();
      ingest(doc);
      const item = items()[0]!;
      const body = doc.body + " 已取消";
      ingest({
        ...doc,
        version: "cancelled",
        body,
        candidates: [{ ...doc.candidates[0]!, evidence: body, status: "cancelled" }],
      });
      const updated = items()[0]!;
      return [
        check(
          "cancelled",
          item.nextReminderAt === start &&
            updated.status === "cancelled" &&
            updated.id === item.id &&
            updated.nextReminderAt === null,
        ),
        check(
          "no_delivery",
          !publish(item.id, 1) &&
            !publish(item.id, 2) &&
            !messages().length &&
            !deliveries().length,
        ),
      ];
    },
  ),
  reminder(
    "dismiss",
    "停止提醒不会标成完成，重新同步也不恢复",
    ["Q4", "revoke", "redline"],
    ({ db, clock, ingest, items, publish, messages }) => {
      ingest(document());
      const id = items()[0]!.id;
      actOnLifeItem(db, clock, "A", id, { action: "dismiss" });
      ingest(document());
      const [item] = items();
      return [
        check("dismissed", item?.status === "dismissed" && item.nextReminderAt === null),
        check("not_sent", !publish(id) && !messages().length),
      ];
    },
  ),
  reminder(
    "retry",
    "网络失败后重试同一投递，旧回执无效，聊天只留一份正文",
    ["Q4", "retry", "dedupe"],
    ({ db, clock, ingest, items, publish, claim, messages, deliveries }) => {
      ingest(document());
      const msg = publish(items()[0]!.id);
      const first = claim()[0]!;
      finishDelivery(db, clock, first.id, first.attempts, "retry");
      const delayed = !claim().length;
      clock.time += 31000;
      const retry = claim()[0]!;
      finishDelivery(db, clock, first.id, first.attempts, "accepted");
      const staleIgnored = deliveries()[0]?.status === "sending";
      finishDelivery(db, clock, retry.id, retry.attempts, "accepted");
      return [
        check(
          "retry_same",
          delayed && first.id === retry.id && retry.attempts === 2 && retry.message_id === msg?.id,
        ),
        check(
          "accepted_once",
          staleIgnored &&
            deliveries().length === 1 &&
            deliveries()[0]?.status === "accepted" &&
            !claim().length &&
            messages().length === 1,
        ),
      ];
    },
  ),
];
