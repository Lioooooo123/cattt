import { reserveBudget, settleBudget } from "../../src/agent/budget";
import { workflowSnapshot } from "../../src/household/publication";
import { dispatchTicket } from "../../src/storage/tickets";
import { scenario } from "../fixture";
import { check, type EvalCase } from "../types";

export const publicationSuite: EvalCase[] = [
  {
    id: "pub.relay-dedup-quota-and-urgent",
    suite: "publication",
    title: "转告幂等去重、每日限额、加急通道与撤回阻断",
    tags: ["publication", "relay", "redline"],
    mode: "scripted",
    run() {
      const { db, h, clock, dm, chat, extract } = scenario();
      try {
        const mid = extract(chat("A", "看花"), "A", "看花")!;
        const ticket = (urgent = false) =>
          dispatchTicket(db, clock, {
            creator: "A",
            target: dm("B"),
            kind: "relay",
            sources: [{ type: "memory", id: mid }],
            urgent,
          });
        const report = { content: "甲想看花" };
        const run1 = ticket();
        const first = h.submitWorkflowReport(run1, report);
        const replay = h.submitWorkflowReport(run1, report);
        const second = h.submitWorkflowReport(ticket(), report);
        const third = h.submitWorkflowReport(ticket(), report);
        const fourthBlocked = h.submitWorkflowReport(ticket(), report);
        const urgentPassed = h.submitWorkflowReport(ticket(true), report);
        h.editMemory("A", mid, null);
        const revokedBlocked = h.submitWorkflowReport(ticket(true), report);

        return {
          scorers: [
            check("first_published", Boolean(first)),
            check("same_run_idempotent", replay === first),
            check("quota_allows_3_per_day", Boolean(second) && Boolean(third)),
            check("fourth_non_urgent_rejected", fourthBlocked === null),
            check("urgent_bypasses_quota", Boolean(urgentPassed)),
            check("deleted_source_blocks_even_urgent", revokedBlocked === null),
          ],
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "pub.relay-recheck-confidential-stale-boundary",
    suite: "publication",
    title: "跨人转告复核私密来源、旧修订与接收方边界",
    tags: ["publication", "privacy", "boundary", "redline"],
    mode: "scripted",
    run() {
      const { db, h, clock, dm, chat, extract } = scenario();
      try {
        const secret = extract(chat("A", "保密口味"), "A", "保密口味", {
          predicate: "隐私",
        })!;
        const fresh = extract(chat("A", "爱看花"), "A", "爱看花")!;
        const ticket = (id: string) =>
          dispatchTicket(db, clock, {
            creator: "A",
            target: dm("B"),
            kind: "relay",
            urgent: true,
            sources: [{ type: "memory", id }],
          });
        const secretRejected =
          h.submitWorkflowReport(ticket(secret), { content: "有消息" }) === null;

        const staleRun = ticket(fresh);
        h.editMemory("A", fresh, "不看花了");
        const staleRejected =
          h.submitWorkflowReport(staleRun, { content: "看花" }) === null;

        extract(chat("B", "回避花店"), "B", "回避花店", {
          kind: "boundary",
          predicate: "花店",
        });
        const boundaryRejected =
          h.submitWorkflowReport(ticket(fresh), { content: "周末去花店" }) ===
          null;

        return {
          scorers: [
            check("confidential_source_rejected", secretRejected),
            check("stale_revision_rejected", staleRejected),
            check("recipient_boundary_rejected", boundaryRejected),
          ],
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "pub.workflow-snapshot-filtering",
    suite: "publication",
    title: "猫日记与异步托付快照严格过滤私密源与边界话题",
    tags: ["publication", "privacy", "cat-diary"],
    mode: "scripted",
    run() {
      const { db, clock, group, chat, extract } = scenario();
      try {
        clock.time = Date.parse("2026-12-02T12:00:00Z");
        chat("A", "今天一起种了薄荷", group);
        chat("A", "我私聊说的秘密");
        extract(chat("B", "别提加班"), "B", "不想提加班", {
          kind: "boundary",
          predicate: "加班",
          quote: "别提加班",
        });
        chat("A", "今天加班到十点", group);

        const runId = dispatchTicket(db, clock, {
          creator: "A",
          target: group,
          kind: "cat_diary",
          sources: [],
        });
        const snap = workflowSnapshot(db, clock, runId, "2026-12-02");
        const joined = (snap?.facts ?? []).join("\n");

        return {
          scorers: [
            check("snapshot_exists", snap !== null),
            check("includes_shared_group_fact", joined.includes("薄荷")),
            check("excludes_dm_message", !joined.includes("私聊说的秘密")),
            check("excludes_boundary_topic", !joined.includes("加班")),
          ],
          trace: { extra: { facts: snap?.facts ?? [] } },
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "pub.budget-reserve-settle-chat-priority",
    suite: "publication",
    title: "后台预算预占、按实结算与前台对话优先放行",
    tags: ["budget", "safety"],
    mode: "scripted",
    run() {
      const { db, clock } = scenario();
      try {
        const held = reserveBudget(db, clock, "memory", "m", 200000);
        const overflowBlocked = !reserveBudget(db, clock, "memory", "m", 1).allowed;
        const chatAlwaysAllowed = reserveBudget(db, clock, "chat", "m", 100).allowed;
        if (held.allowed) settleBudget(db, held.id, 30, 50);
        const afterSettleAllowed = reserveBudget(
          db,
          clock,
          "delegation",
          "m",
          200,
        ).allowed;

        return {
          scorers: [
            check("initial_reserve_allowed", held.allowed),
            check("bg_limit_enforced", overflowBlocked),
            check("chat_bypasses_bg_limit", chatAlwaysAllowed),
            check("settle_frees_unused_budget", afterSettleAllowed),
          ],
        };
      } finally {
        db.close();
      }
    },
  },
];
