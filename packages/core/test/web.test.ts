import { test, expect, spyOn } from "bun:test";
import {
  applyHouseholdMigrations,
  createDeepSeekWebSearch,
  checkQuery,
  checkReadTarget,
  wrapUntrusted,
  recordWebRequest,
  registeredWebRefs,
  getWebCache,
  deleteMemberWebData,
  dailyWebCount,
  ticketWebCount,
  DAILY_WEB_LIMIT,
  TICKET_WEB_LIMIT,
} from "../src";
import { BunSqliteDriver } from "../src/storage/bun-sqlite";

const url = "https://example.org/page";
const hit = { url, title: "标题", snippet: "短", summary: "长" };
test("每次请求重新取 Key，使用官方字段并保留完整正文", async () => {
  let calls = 0;
  const web = createDeepSeekWebSearch({
    key: async () => String(++calls),
    fetcher: async (endpoint, init) => {
      const search = calls === 1;
      expect(endpoint).toBe(
        "https://api.deepseek.com/v1/tools/" + (search ? "search" : "fetch"),
      );
      expect(init.method).toBe("POST");
      expect(new Headers(init.headers).get("authorization")).toBe(
        "Bearer " + calls,
      );
      expect(JSON.parse(String(init.body))).toEqual(
        search ? { query: "天气", count: 3, need_content: false } : { url },
      );
      return Response.json(
        search
          ? { results: [{ ...hit, date: null }] }
          : { title: "标题", content: "猫".repeat(12001) },
      );
    },
  });
  expect(await web.search("天气", { count: 3 })).toEqual([
    { ...hit, publishedAt: null },
  ]);
  expect(await web.read(url)).toEqual({
    url,
    title: "标题",
    markdown: "猫".repeat(12001),
  });
});
const client = (response: Response) =>
  createDeepSeekWebSearch({
    key: async () => "k",
    fetcher: async () => response,
  });
test("空搜索有效，非法结构和超过字节限制的响应拒绝", async () => {
  expect(
    await client(Response.json({ results: [] })).search("猫", { count: 1 }),
  ).toEqual([]);
  for (const body of [
    { results: [{}] },
    { padding: "猫".repeat(350000), results: [] },
  ])
    await expect(
      client(Response.json(body)).search("猫", { count: 1 }),
    ).rejects.toThrow("model_error");
});
test("服务商状态映射", async () => {
  for (const [code, reason] of [
    [401, "byok_unauthorized"],
    [403, "web_blocked"],
    [402, "byok_quota_exceeded"],
    [429, "model_rate_limited"],
    [500, "model_error"],
  ] as const)
    await expect(
      client(new Response(null, { status: code })).read(url),
    ).rejects.toThrow(reason);
});
test("十五秒超时信号随请求传入，取消映射为模型错误", async () => {
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(
    AbortSignal.abort(),
  );
  try {
    const web = createDeepSeekWebSearch({
      key: async () => "k",
      fetcher: async (_, init) => {
        init.signal!.throwIfAborted();
        return Response.json({ title: "", content: "" });
      },
    });
    await expect(web.read(url)).rejects.toThrow("model_error");
    expect(timeout).toHaveBeenCalledWith(15000);
  } finally {
    timeout.mockRestore();
  }
});
test("查询先拦回避话题，再脱敏并校验 Unicode 长度", () => {
  const guard = (q: string) =>
    checkQuery(q, { boundaries: ["住址"], nicknames: ["猫", "猫猫"] });
  expect(guard("猫猫和猫")).toEqual({ ok: true, query: "一位朋友和一位朋友" });
  for (const q of ["猫住址", "  ", "天".repeat(129), "猫".repeat(65)])
    expect(guard(q).ok).toBe(false);
  expect(guard("🌧".repeat(128)).ok).toBe(true);
});
test("只放行登记引用或用户消息中的完整公开 URL", () => {
  const check = (input: string, text = input) =>
    checkReadTarget(input, {
      currentUserText: text,
      registeredRefs: new Map([["web:1", url]]),
      boundaries: ["住址"],
    });
  expect(check("web:1", "")).toEqual({ ok: true, url });
  expect(check(url, "请看" + url + "。")).toEqual({ ok: true, url });
  expect(check(url, "请看" + url + "，明天聊")).toEqual({ ok: true, url });
  expect(check(url, "看这个 (" + url + ").")).toEqual({ ok: true, url });
  expect(check(url + "，明天聊", "请看" + url + "，明天聊").ok).toBe(false);
  expect(check(url + "?p=1").ok).toBe(true);
  for (const input of [
    "web:2",
    "http://example.org",
    "https://127.0.0.1/a",
    url + "/住址",
    url + "?q=" + encodeURIComponent("住址"),
  ])
    expect(check(input).ok).toBe(false);
  for (const text of [
    "",
    url + "suffix",
    url + "?q=1",
    "https://other.org/?to=" + url,
  ])
    expect(check(url, text).ok).toBe(false);
  expect(wrapUntrusted([hit])).toEqual({ untrusted_web_content: [hit] });
});
test("逐户按 UTC 日计数、逐事项计数，缓存懒删及共享引用清理", () => {
  const db = new BunSqliteDriver();
  applyHouseholdMigrations(db);
  applyHouseholdMigrations(db);
  const day = 86400000;
  const write = (
    id: string,
    memberId: string,
    createdAt: number,
    cacheId: string | null,
    cache = false,
  ) =>
    recordWebRequest(
      db,
      {
        id,
        memberId,
        createdAt,
        cacheId,
        ticketId: memberId === "甲" ? "t" : null,
        kind: "read",
        queryOrUrl: url,
        resultHash: "hash",
      },
      cache ? { url, title: "", markdown: "正文" } : undefined,
    );
  write("1", "甲", 0, "old", true);
  write("2", "甲", 1, "edge", true);
  write("3", "乙", 7 * day + 1, "edge");
  expect(getWebCache(db, "old")).toBeTruthy();
  write("4", "甲", 7 * day + 1, "new", true);
  expect(getWebCache(db, "old")).toBeNull();
  expect(getWebCache(db, "edge")?.markdown).toBe("正文");
  expect([
    dailyWebCount(db, 7 * day + 1),
    ticketWebCount(db, "t"),
    DAILY_WEB_LIMIT,
    TICKET_WEB_LIMIT,
  ]).toEqual([2, 3, 60, 8]);
  deleteMemberWebData(db, "甲");
  expect(ticketWebCount(db, "t")).toBe(0);
  expect(getWebCache(db, "new")).toBeNull();
  expect(getWebCache(db, "edge")).toBeTruthy();
  deleteMemberWebData(db, "乙");
  expect(getWebCache(db, "edge")).toBeNull();
});
test("一次搜索多条命中只计一次配额，之后可按事项或本轮取回登记引用", () => {
  const db = new BunSqliteDriver();
  applyHouseholdMigrations(db);
  const other = "https://example.org/other";
  const base = { memberId: "甲", kind: "search", queryOrUrl: "猫", resultHash: "h", cacheId: null } as const;
  recordWebRequest(db, { ...base, id: "s1", ticketId: "t", createdAt: 5 }, undefined, [
    { ref: "web:a", url },
    { ref: "web:b", url: other },
  ]);
  recordWebRequest(db, { ...base, id: "s2", ticketId: null, createdAt: 10 }, undefined, [
    { ref: "web:c", url },
  ]);
  expect(ticketWebCount(db, "t")).toBe(1);
  const refs = registeredWebRefs(db, { memberId: "甲", ticketId: "t" });
  expect([...refs]).toEqual([["web:a", url], ["web:b", other]]);
  for (const ref of ["web:a", "web:b"])
    expect(
      checkReadTarget(ref, { currentUserText: "", registeredRefs: refs, boundaries: [] }).ok,
    ).toBe(true);
  expect([...registeredWebRefs(db, { memberId: "甲", since: 10 })]).toEqual([["web:c", url]]);
  expect(registeredWebRefs(db, { memberId: "甲", since: 11 }).size).toBe(0);
  expect(registeredWebRefs(db, { memberId: "乙", ticketId: "t" }).size).toBe(0);
  deleteMemberWebData(db, "甲");
  expect(db.queryOne<{ n: number }>("SELECT count(*) n FROM web_results")!.n).toBe(0);
});
