import { expect, test } from "bun:test";
import { scenario } from "../eval/suite";
import {
  recordPartnerAction,
  claimTriage,
  applyTriage,
} from "../src/household/triage";
import {
  setProactive,
  updateTimezone,
  shouldPush,
} from "../src/household/attention";

test("默认关闭，去重，重放原批次，超时由新批次接管，解析失败整批忽略", () => {
  const { db, clock } = scenario();
  clock.time = 7200000;
  const add = (dedupeKey: string) =>
    recordPartnerAction(db, clock, {
      memberId: "B",
      dedupeKey,
      payload: { type: "pet" },
    });
  add("off");
  expect(db.queryOne("SELECT status FROM agent_events")?.status).toBe(
    "dropped",
  );
  expect(
    db.queryOne("SELECT id FROM scheduled_jobs WHERE id='triage'"),
  ).toBeNull();
  setProactive(db, clock.now(), "B", true);
  add("one");
  add("one");
  const first = claimTriage(db, clock, "first");
  expect(first).toHaveLength(1);
  add("two");
  expect(claimTriage(db, clock, "first")).toEqual(first);
  clock.time += 600001;
  expect(claimTriage(db, clock, "next")).toHaveLength(2);
  applyTriage(db, clock, "next", "{");
  expect(
    db
      .query("SELECT decision_json FROM agent_events WHERE status='done'")
      .map((r) => JSON.parse(String(r.decision_json)).decision),
  ).toEqual(["ignore", "ignore"]);
});

test("接收者时区、跨午夜静音与推送额度", () => {
  const { db } = scenario();
  const push = (time: string, kind: Parameters<typeof shouldPush>[0]["kind"]) =>
    shouldPush({
      db,
      memberId: "B",
      now: Date.parse("2026-12-" + time + "Z"),
      kind,
    });
  expect(push("01T14:00", "system")).toBe(false);
  expect(push("01T16:00", "report")).toBe(false);
  expect(push("01T16:00", "reminder")).toBe(true);
  updateTimezone(db, 1, "B", "America/New_York");
  updateTimezone(db, 2, "B", "invalid/zone");
  expect(push("01T14:00", "report")).toBe(true);
  expect(push("01T14:00", "system")).toBe(true);
  expect(push("01T14:00", "speak")).toBe(true);
  expect(push("01T14:00", "system")).toBe(false);
  expect(push("02T14:00", "system")).toBe(true);
});

test("研判托付只创建一次，关闭或来源撤回后不发布", () => {
  const { db, h, clock } = scenario();
  clock.time = 7200000;
  setProactive(db, clock.now(), "B", true);
  const id = h.saveDiary("A", {
    date: "2026-12-02",
    content: "私有段落",
    catAllowed: true,
  });
  const [entry] = claimTriage(db, clock, "diary");
  expect(entry!.payload_json).not.toContain("私有段落");
  h.saveDiary("A", {
    id,
    date: "2026-12-02",
    content: "私有段落",
    catAllowed: false,
  });
  expect(
    applyTriage(db, clock, "diary", [
      {
        eventId: entry!.id,
        decision: "speak",
        reason: "日记",
        draft: "来坐坐",
      },
    ]),
  ).toEqual([]);
  recordPartnerAction(db, clock, {
    memberId: "B",
    dedupeKey: "water",
    payload: { type: "pour_water" },
  });
  const [water] = claimTriage(db, clock, "water");
  const decision = [
    {
      eventId: water!.id,
      decision: "ticket",
      reason: "安排",
      ticketSpec: { content: "照看小院" },
    },
  ];
  applyTriage(db, clock, "water", decision);
  applyTriage(db, clock, "water", decision);
  expect(
    db.query(
      "SELECT id FROM tickets WHERE kind='delegation' AND creator_member_id='B'",
    ),
  ).toHaveLength(1);
  recordPartnerAction(db, clock, {
    memberId: "B",
    dedupeKey: "seat",
    payload: { type: "invite_seat" },
  });
  const [seat] = claimTriage(db, clock, "seat");
  setProactive(db, clock.now(), "B", false);
  expect(
    applyTriage(db, clock, "seat", [
      { eventId: seat!.id, decision: "speak", reason: "座位", draft: "来坐坐" },
    ]),
  ).toEqual([]);
  h.leave("B");
  expect(db.query("SELECT id FROM agent_events WHERE member_id='B'")).toEqual(
    [],
  );
  expect(db.query("SELECT member_id FROM member_settings")).toEqual([]);
});

test("认领后登记恢复唤醒；模型输入只含仍有效的事件；推断托付发布前复核开关", async () => {
  const { db, h, clock } = scenario();
  clock.time = 7200000;
  const { triageInput } = await import("../src/household/triage");
  setProactive(db, clock.now(), "B", true);
  const id = h.saveDiary("A", {
    date: "2026-12-02",
    content: "日记",
    catAllowed: true,
  });
  db.exec("UPDATE scheduled_jobs SET status='done' WHERE id='triage'");
  const [entry] = claimTriage(db, clock, "b1");
  expect(
    db.queryOne<{ run_at: number; status: string }>(
      "SELECT run_at,status FROM scheduled_jobs WHERE id='triage'",
    ),
  ).toEqual({ run_at: clock.now() + 600001, status: "pending" });
  h.saveDiary("A", {
    id,
    date: "2026-12-02",
    content: "日记",
    catAllowed: false,
  });
  expect(triageInput(db, "b1")).toEqual([]);
  recordPartnerAction(db, clock, {
    memberId: "B",
    dedupeKey: "w",
    payload: { type: "pour_water" },
  });
  const [water] = claimTriage(db, clock, "b2");
  expect(triageInput(db, "b2").map((e) => e.id)).toEqual([water!.id]);
  applyTriage(db, clock, "b2", [
    {
      eventId: water!.id,
      decision: "ticket",
      reason: "安排",
      ticketSpec: { content: "照看小院" },
    },
  ]);
  const run = db.queryOne<{ run_id: string; spec: string }>(
    "SELECT r.run_id,t.spec_json spec FROM ticket_runs r JOIN tickets t ON t.id=r.ticket_id WHERE t.creator_member_id='B'",
  )!;
  expect(JSON.parse(run.spec).origin).toBe("triage");
  setProactive(db, clock.now(), "B", false);
  expect(h.submitWorkflowReport(run.run_id, { content: "看好了" })).toBeNull();
  expect(entry).toBeTruthy();
});

test("夜间授权日记分成员延后，摘录仅作者可见，围栏 JSON 可以发布", async () => {
  const { db, h, clock } = scenario();
  clock.time = 7200000;
  const { buildTriageContext, inboxStatus } = await import("../src");
  clock.time = Date.parse("2026-12-01T15:30Z");
  for (const member of ["A", "B"]) setProactive(db, clock.now(), member, true);
  h.saveDiary("A", {
    date: "2026-12-01",
    content: "秘密薄荷",
    catAllowed: true,
  });
  expect(claimTriage(db, clock, "night")).toHaveLength(0);
  clock.time = Date.parse("2026-12-02T01:05Z");
  expect(
    db.queryOne("SELECT run_at FROM scheduled_jobs WHERE id='triage'")?.run_at,
  ).toBe(clock.time);
  const batch = claimTriage(db, clock, "morning");
  const context = buildTriageContext(db, clock, "morning");
  expect(batch).toHaveLength(2);
  for (const e of batch) {
    expect(
      JSON.stringify(context.find((c) => c.eventId === e.id)).includes(
        "秘密薄荷",
      ),
    ).toBe(e.member_id === "A");
  }
  const event = batch.find((e) => e.member_id === "A")!;
  applyTriage(
    db,
    clock,
    "morning",
    "```json\n" +
      JSON.stringify([
        {
          eventId: event.id,
          decision: "speak",
          reason: "日记",
          draft: "薄荷长高了吗？",
        },
      ]) +
      "\n```",
  );
  expect(inboxStatus(db, "A", clock.now()).todaySpeaks).toBe(1);
});

test("巡检按本地日去重并续排，关闭或退院清理", async () => {
  const { db, clock, h } = scenario();
  clock.time = 7200000;
  const { fireCheckin, inboxStatus } = await import("../src");
  clock.time = Date.parse("2026-12-01T02:00Z");
  setProactive(db, clock.now(), "A", true);
  expect(inboxStatus(db, "A", clock.now()).nextCheckinAt).toBe(
    Date.parse("2026-12-01T02:30Z"),
  );
  clock.time += 1800000;
  fireCheckin(db, clock, "A");
  fireCheckin(db, clock, "A");
  expect(inboxStatus(db, "A", clock.now())).toMatchObject({
    pendingEvents: 1,
    nextCheckinAt: clock.time + 86400000,
  });
  setProactive(db, clock.now(), "A", false);
  expect(inboxStatus(db, "A", clock.now()).nextCheckinAt).toBeNull();
  setProactive(db, clock.now(), "A", true);
  h.leave("A");
  expect(
    db.queryOne("SELECT id FROM scheduled_jobs WHERE id='checkin:A'"),
  ).toBeNull();
});

test("夏令时切换后仍按纽约上午时间唤醒，提前触发的巡检续排到明天", async () => {
  const { db, clock } = scenario();
  const { fireCheckin, inboxStatus, nextActiveWindow } = await import("../src");
  clock.time = Date.parse("2026-03-08T04:30Z");
  updateTimezone(db, clock.now(), "A", "America/New_York");
  setProactive(db, clock.now(), "A", true);
  expect(nextActiveWindow(db, "A", clock.now())).toBe(
    Date.parse("2026-03-08T13:05Z"),
  );
  expect(inboxStatus(db, "A", clock.now()).nextCheckinAt).toBe(
    Date.parse("2026-03-08T14:30Z"),
  );
  clock.time = Date.parse("2026-03-08T14:00Z");
  fireCheckin(db, clock, "A");
  expect(inboxStatus(db, "A", clock.now()).nextCheckinAt).toBe(
    Date.parse("2026-03-09T14:30Z"),
  );
});

test("模型在安静时段才返回，恢复待处理并保留次日上午的配额", async () => {
  const { db, clock } = scenario();
  const { inboxStatus } = await import("../src");
  clock.time = Date.parse("2026-12-01T13:58Z");
  setProactive(db, clock.now(), "A", true);
  recordPartnerAction(db, clock, {
    memberId: "A",
    dedupeKey: "last-minute",
    payload: { type: "pet" },
  });
  const [event] = claimTriage(db, clock, "late");
  clock.time += 120000;
  expect(
    applyTriage(db, clock, "late", [
      {
        eventId: event!.id,
        decision: "speak",
        reason: "院子",
        draft: "来坐坐吧",
      },
    ]),
  ).toEqual([]);
  expect(inboxStatus(db, "A", clock.now())).toMatchObject({
    todaySpeaks: 0,
    pendingEvents: 1,
  });
  expect(
    db.queryOne("SELECT run_at FROM scheduled_jobs WHERE id='triage'")?.run_at,
  ).toBe(Date.parse("2026-12-02T01:05Z"));
});
