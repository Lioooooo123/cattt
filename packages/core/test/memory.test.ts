import { ToolFactory } from "../src/tools";
import { test, expect } from "bun:test";
import { cases, scenario } from "../eval/suite";
import { ContextAssembler } from "../src/context/assembler";
import { dispatchTicket } from "../src/storage/tickets";
import { configureByok } from "../src/storage/byok-configs";
import { reserveBudget, settleBudget } from "../src/agent/budget";
for (const [name, check] of Object.entries(cases)) test(name, check);
test("回避话题同时约束画像、近期记忆和考古", async () => {
  const { db, clock, chat, extract } = scenario();
  extract(chat("A", "毕业"), "A", "毕业", {
    predicate: "毕业",
    kind: "boundary",
    relay_policy: "no_relay",
  });
  extract(chat("A", "毕业旅行"), "A", "毕业旅行", {
    predicate: "旅行",
    kind: "episode",
  });
  const ctx = new ContextAssembler(db, clock).assemble(
    { scope: "dm", viewerMemberId: "A" },
    "旅行",
  );
  expect(ctx.prompt).not.toContain("毕业旅行");
  expect(
    await new ToolFactory(db, clock)
      .build({
        role: "router",
        view: { scope: "dm", viewerMemberId: "A" },
        run: {},
      })
      .execute("search_chat_history", { query: "毕业旅行" }),
  ).toEqual({ items: [] });
  expect(extract(chat("A", "原话"), "A", "伪造引文")).toBeUndefined();
  db.close();
});
test("汇报去重、每日限额、紧急转告复核撤回", () => {
  const { db, h, clock, dm, chat, extract } = scenario();
  const mid = extract(chat("A", "看花"), "A", "看花")!;
  function ticket(urgent = false) {
    return dispatchTicket(db, clock, {
      creator: "A",
      target: dm("B"),
      kind: "relay",
      sources: [{ type: "memory", id: mid }],
      urgent,
    });
  }
  const run = ticket(),
    report = { content: "甲想看花" };
  const first = h.submitWorkflowReport(run, report);
  expect(first).toBeTruthy();
  expect(h.submitWorkflowReport(run, report)).toBe(first);
  expect(h.submitWorkflowReport(ticket(), report)).toBeTruthy();
  expect(h.submitWorkflowReport(ticket(), report)).toBeTruthy();
  expect(h.submitWorkflowReport(ticket(), report)).toBeNull();
  expect(h.submitWorkflowReport(ticket(true), report)).toBeTruthy();
  h.editMemory("A", mid, null);
  expect(h.submitWorkflowReport(ticket(true), report)).toBeNull();
  db.close();
});
test("退院销毁私有数据、密钥与私聊索引，保留只读群聊", async () => {
  const { db, h, clock, chat, extract, group } = scenario();
  extract(chat("A", "保密内容"), "A", "保密内容");
  h.saveDiary("A", { date: "2026-01-01", content: "日记", catAllowed: true });
  await configureByok(db, clock, "A", new Uint8Array(32), {
    provider: "custom",
    baseUrl: "https://example.org",
    key: "example-test-only",
    smart: "m",
    fast: "f",
  });
  h.leave("A");
  for (const table of [
    "diaries",
    "diary_client_ops",
    "byok_configs",
    "memories",
    "messages_fts",
    "memories_fts",
  ])
    expect(db.query("SELECT * FROM " + table)).toHaveLength(0);
  expect(() => h.send("B", group, "op", "你好")).toThrow();
  expect(() => h.pullSyncEvents("A", 0, 10)).toThrow();
  db.close();
});
test("后台预占、结算和前台优先", () => {
  const { db, clock } = scenario();
  const held = reserveBudget(db, clock, "memory", "m", 200000);
  expect(held.allowed).toBe(true);
  expect(reserveBudget(db, clock, "memory", "m", 1).allowed).toBe(false);
  expect(reserveBudget(db, clock, "chat", "m", 100).allowed).toBe(true);
  if (held.allowed) settleBudget(db, held.id, 30, 50);
  expect(reserveBudget(db, clock, "delegation", "m", 200).allowed).toBe(true);
  db.close();
});
test("跨人转告加急仍复核私密来源、旧修订与接收方边界", () => {
  const { db, h, clock, chat, extract, dm } = scenario();
  const secret = extract(chat("A", "保密口味"), "A", "保密口味", {
    predicate: "隐私",
  })!;
  const fresh = extract(chat("A", "爱看花"), "A", "爱看花")!;
  function ticket(id: string) {
    return dispatchTicket(db, clock, {
      creator: "A",
      target: dm("B"),
      kind: "relay",
      urgent: true,
      sources: [{ type: "memory", id }],
    });
  }
  expect(
    h.submitWorkflowReport(ticket(secret), { content: "有消息" }),
  ).toBeNull();
  const stale = ticket(fresh);
  h.editMemory("A", fresh, "不看花了");
  expect(h.submitWorkflowReport(stale, { content: "看花" })).toBeNull();
  extract(chat("B", "回避花店"), "B", "回避花店", {
    kind: "boundary",
    predicate: "花店",
  });
  expect(
    h.submitWorkflowReport(ticket(fresh), { content: "周末去花店" }),
  ).toBeNull();
  db.close();
});
test("私聊快照、同步正文权限与替换成员的归档隔离", () => {
  const { db, h, dm, group } = scenario();
  const sent = h.send("A", dm("A"), "private", "私聊内容");
  h.flush(sent.turnId, "尾块");
  expect(h.snapshots("A")[0]?.content).toBe("尾块");
  expect(h.snapshots("B")).toHaveLength(0);
  expect(JSON.stringify(h.pullSyncEvents("B", 0, 100))).not.toContain(
    "私聊内容",
  );
  expect(JSON.stringify(h.pullSyncEvents("A", 0, 100))).toContain("私聊内容");
  h.leave("A");
  h.join("C", "丙");
  expect(() => h.send("C", group, "try", "旧群")).toThrow();
  expect(h.reconcileNextAlarmAt()).toBeNull();
  db.close();
});
test("相同维度的过期 episode 可重新抽取", () => {
  const { db, clock, chat, extract } = scenario();
  extract(chat("A", "第一周赶上线"), "A", "第一周赶上线", {
    predicate: "近期",
    kind: "episode",
  });
  clock.time += 8 * 86400000;
  const next = extract(chat("A", "第二周学游泳"), "A", "第二周学游泳", {
    predicate: "近期",
    kind: "episode",
  });
  expect(next).toBeString();
  expect(
    db.query("SELECT id FROM memories WHERE status='expired'"),
  ).toHaveLength(1);
  db.close();
});
test("NOOP 保留旧值，RETRACT 同事务撤销事实和 FTS", () => {
  const { db, chat, extract } = scenario();
  const id = extract(chat("A", "半糖"), "A", "半糖")!;
  extract(chat("A", "照旧"), "A", "照旧", { action: "NOOP", targetId: id });
  expect(
    db.queryOne("SELECT status FROM memories WHERE id=?", [id])?.status,
  ).toBe("active");
  extract(chat("A", "忘掉这条"), "A", "忘掉这条", {
    action: "RETRACT",
    targetId: id,
  });
  expect(
    db.queryOne("SELECT status FROM memories WHERE id=?", [id])?.status,
  ).toBe("retracted");
  expect(
    db.queryOne("SELECT memory_id FROM memories_fts WHERE memory_id=?", [id]),
  ).toBeNull();
  db.close();
});
test("新成员首次同步能识别建院人，个人导出仅含本人的私聊与日记", () => {
  const { db, h, chat } = scenario();
  const members = h
    .pullSyncEvents("B", 0, 100)
    .filter((e) => e.entity_type === "member")
    .map((e) => e.entity_id);
  expect(new Set(members)).toEqual(new Set(["A", "B"]));
  for (const owner of ["A", "B"]) {
    chat(owner, "私人沟通" + owner);
    h.saveDiary(owner, {
      content: "私人日记" + owner,
      date: "2026-01-01",
      catAllowed: false,
    });
  }
  const backup = JSON.stringify(h.exportPersonal("A"));
  expect(backup).toContain("私人沟通A");
  expect(backup).toContain("私人日记A");
  expect(backup).not.toContain("私人沟通B");
  expect(backup).not.toContain("私人日记B");
  db.close();
});
test("跨设备撤回日记后重放原创建操作 ID 不得复制或重新授权", () => {
  const { db, h } = scenario();
  const createdId = h.saveDiary("A", {
    date: "2026-12-02",
    content: "跨设备日记",
    catAllowed: true,
    clientOpId: "op-create-a",
  });
  const revokedId = h.saveDiary("A", {
    id: createdId,
    date: "2026-12-02",
    content: "跨设备日记",
    catAllowed: false,
    clientOpId: "op-revoke-b",
  });
  expect(revokedId).toBe(createdId);
  // Device A missed the create response and replays the original create op after Device B revoked it.
  const replayedId = h.saveDiary("A", {
    date: "2026-12-02",
    content: "跨设备日记",
    catAllowed: true,
    clientOpId: "op-create-a",
  });
  expect(replayedId).toBe(createdId);
  const rows = db.query<{ id: string; cat_allowed: number }>(
    "SELECT id,cat_allowed FROM diaries WHERE author_member_id='A'",
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toEqual({ id: createdId, cat_allowed: 0 });
  db.close();
});
