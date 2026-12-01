import { test, expect } from "bun:test";
import { BunSqliteDriver } from "../src/storage/bun-sqlite";
import { applyHouseholdMigrations } from "../src/storage/migrations";
import { HouseholdService } from "../src/household/household-service";
import { validateBaseUrl } from "../src/crypto/ssrf";
import { sealApiKey, withApiKey } from "../src/crypto/envelope";

export function fixture() {
  const db = new BunSqliteDriver();
  applyHouseholdMigrations(db);
  const h = new HouseholdService(db, { now: () => 1000 });
  h.join("A", "甲");
  h.join("B", "乙");
  return { db, h };
}
test("同步迁移、事务回滚、名额与群聊续接", () => {
  const { db, h } = fixture();
  applyHouseholdMigrations(db);
  expect(() => h.join("C", "丙")).toThrow();
  expect(() =>
    db.transaction(() => {
      db.exec("delete from members");
      throw Error();
    }),
  ).toThrow();
  const group = db.queryOne<{ id: string }>(
    "select id from conversations where kind='group'",
  )!.id;
  const first = h.send("A", group, "one", "你好");
  expect(h.send("A", group, "one", "你好").turnId).toBe(first.turnId);
  expect(h.send("B", group, "two", "我也在").turnId).toBe(first.turnId);
  expect(h.finish(first.turnId, "done", "看见你们了")).toBeTruthy();
});
test("信封加密、认证失败与公网域名限制", async () => {
  const kek = crypto.getRandomValues(new Uint8Array(32));
  const envelope = await sealApiKey(kek, "secret-example");
  expect(JSON.stringify(envelope)).not.toContain("secret-example");
  let matched = false;
  await withApiKey(kek, envelope, async (key) => {
    matched = key === "secret-example";
  });
  expect(matched).toBe(true);
  await expect(
    withApiKey(new Uint8Array(32), envelope, async () => {}),
  ).rejects.toThrow();
  for (const url of [
    "http://example.org",
    "https://[::1]",
    "https://127.1",
    "https://test.internal.",
    "https://169.254.1.2",
    "https://192.168.1.1",
    "https://10.1.2.3",
    "https://[fc00::1]",
    "https://172.31.1.1",
    "https://foo.local",
  ])
    expect(() => validateBaseUrl(url)).toThrow();
});
test("未授权单聊和已过期的投影行不可进入上下文", () => {
  const { db } = fixture();
  const row = {
    relay_policy: "no_relay",
    source_member_id: "B",
    valid_until: null,
    status: "active",
  } as const;
  expect(() =>
    assertMemoryProjection({ scope: "dm", viewerMemberId: "A" }, 1000, row),
  ).toThrow();
  expect(() =>
    assertMemoryProjection({ scope: "dm", viewerMemberId: "B" }, 1000, {
      ...row,
      valid_until: 1000,
    }),
  ).toThrow();
  db.close();
});
import { assertMemoryProjection } from "../src/context/visibility";

import { getSoul, setSoul } from "../src/storage/soul-state";
test("小院状态更新与同步事件原子写入，加速任务取最早到期时间", () => {
  const { db, h } = fixture();
  setSoul(db, "yard_intent", { action: "sleep" }, 1000);
  expect(getSoul(db, "yard_intent")).toEqual({ action: "sleep" });
  expect(h.pullSyncEvents("A", 0, 100).at(-1)?.entity_type).toBe("soul");
  const dm = db.queryOne<{ id: string }>(
    "SELECT id FROM conversations WHERE owner_member_id='A'",
  )!.id;
  for (let i = 0; i < 4; i++) h.send("A", dm, "op" + i, "你好" + i);
  expect(h.reconcileNextAlarmAt()).toBe(1000);
  db.close();
});

test("listMessages 支持 beforeMessageId 向前分页获取超过 50 条的旧历史", () => {
  const { db, h } = fixture();
  const dm = db.queryOne<{ id: string }>(
    "SELECT id FROM conversations WHERE owner_member_id='A'",
  )!.id;
  const userIds: string[] = [];
  for (let i = 1; i <= 55; i++) {
    const r = h.send("A", dm, `page-${i}`, `消息-${i}`);
    h.finish(r.turnId, "done", `回复-${i}`);
    userIds.push(r.userMessage.id);
  }
  const latest = h.listMessages("A", dm, 50);
  expect(latest.length).toBe(50);
  const older = h.listMessages("A", dm, 50, latest[0]!.id);
  expect(older.length).toBe(50);
  const oldest = h.listMessages("A", dm, 50, older[0]!.id);
  expect(oldest.length).toBe(10);
  expect(oldest[0]!.id).toBe(userIds[0]!);
  db.close();
});
