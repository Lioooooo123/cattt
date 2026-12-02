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
  expect(db.query("SELECT id FROM agent_events")).toEqual([]);
  expect(db.query("SELECT member_id FROM member_settings")).toEqual([]);
});
