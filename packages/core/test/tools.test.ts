import { test, expect } from "bun:test";
import { scenario } from "../eval/suite";
import { ToolFactory } from "../src/tools";

test("固定角色、视图、引用版本与分页", async () => {
  const { db, clock, chat, extract, h } = scenario();
  const factory = new ToolFactory(db, clock);
  const view = { scope: "dm", viewerMemberId: "A" } as const;
  const router = factory.build({ role: "router", view, run: {} });
  const worker = factory.build({ role: "worker", view, run: {} });
  const names = router.definitions.map((d) => d.function.name);
  expect(names).toEqual([...names].sort());
  expect(names).not.toContain("save_progress");
  expect(names).not.toContain("web_search");
  expect(worker.definitions.map((d) => d.function.name)).toEqual([
    "read_allowed_diaries",
    "read_ref",
    "recall",
    "search_chat_history",
  ]);
  expect(() => worker.execute("create_relay", {})).toThrow();
  const other = chat("B", "私信");
  expect(
    await router.execute("read_ref", { ref: "message:" + other.id }),
  ).toEqual({ items: [] });
  const source = chat("A", "花茶");
  const mid = extract(source, "A", "花茶")!;
  const ref = "memory:" + mid + "@" + clock.now();
  expect(
    JSON.stringify(await router.execute("recall", { query: "花茶" })),
  ).toContain(ref);
  h.editMemory("A", mid, null);
  expect(await router.execute("read_ref", { ref })).toEqual({ items: [] });
  const long = chat("A", "茶".repeat(4100));
  expect(
    await router.execute("read_ref", { ref: "message:" + long.id }),
  ).toMatchObject({ nextOffset: 4000 });
  expect(
    await router.execute("read_ref", {
      ref: "message:" + long.id,
      offset: 4000,
    }),
  ).toMatchObject({ content: "茶".repeat(100) });
  db.close();
});

test("事项的 Worker 使用创建者和目标会话决定的视图", async () => {
  const { db, clock, chat, group } = scenario();
  const { dispatchTicket } = await import("../src/storage/tickets");
  const runId = dispatchTicket(db, clock, {
    creator: "A",
    target: group,
    kind: "delegation",
    sources: [],
  });
  const ticketId = db.queryOne<{ id: string }>(
    "SELECT ticket_id id FROM ticket_runs WHERE run_id=?",
    [runId],
  )!.id;
  const own = chat("A", "仅单聊可见");
  const tools = new ToolFactory(db, clock).build({
    role: "worker",
    view: { viewerMemberId: "A", scope: "dm" },
    run: { ticketId },
  });
  expect(await tools.execute("read_ref", { ref: "message:" + own.id })).toEqual(
    { items: [] },
  );
  db.close();
});

test("配好其他服务商时，即使注入联网客户端也不会出现联网工具", async () => {
  const { db, clock } = scenario();
  const { configureByok } = await import("../src/storage/byok-configs");
  await configureByok(db, clock, "A", new Uint8Array(32), {
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    smart: "s",
    fast: "f",
    key: "key",
  });
  const tools = new ToolFactory(db, clock, {
    async search() {
      throw Error();
    },
    async read() {
      throw Error();
    },
  }).build({
    role: "router",
    view: { viewerMemberId: "A", scope: "dm" },
    run: {},
  });
  expect(tools.definitions.map((d) => d.function.name)).not.toContain(
    "web_read",
  );
  expect(() => tools.execute("web_search", { query: "茶" })).toThrow();
  db.close();
});

test("网页缓存只归属发起成员，托付快照中仍标记为不可信", async () => {
  const { db, clock, dm } = scenario();
  const { readSource, workflowSnapshot } = await import("../src/household/publication");
  const { createTicket } = await import("../src/storage/tickets");
  db.exec("INSERT INTO web_cache VALUES('c1','https://example.org','t','网页正文',1000)");
  db.exec("INSERT INTO web_requests VALUES('q1','A',NULL,'read','https://example.org','h','c1',1000)");
  const web = { type: "web", id: "c1" } as const;
  expect(readSource(db, { scope: "dm", viewerMemberId: "B" }, web, 1000, false)).toBeNull();
  expect(readSource(db, { scope: "dm", viewerMemberId: "A" }, web, 1000, false)?.content).toBe("网页正文");
  const { runId } = createTicket(db, clock, "A", {
    kind: "delegation",
    target: dm("A"),
    content: "整理一下",
    sources: [web],
  });
  expect(workflowSnapshot(db, clock, runId)?.facts).toEqual([
    JSON.stringify({ untrusted_web_content: "网页正文" }),
  ]);
  db.close();
});

test("建事项拒绝搜索命中引用与已撤回记忆的转告", async () => {
  const { db, clock, chat, extract, h, dm } = scenario();
  db.exec("INSERT INTO web_requests VALUES('q1','A',NULL,'search','茶','h',NULL,1000)");
  db.exec("INSERT INTO web_results VALUES('web:hit','q1','https://example.org')");
  const message = chat("A", "花茶");
  const mid = extract(message, "A", "花茶")!;
  h.editMemory("A", mid, null);
  const tools = new ToolFactory(db, clock).build({
    role: "router",
    view: { viewerMemberId: "A", scope: "dm" },
    run: { conversationId: dm("A"), messageId: message.id },
  });
  expect(
    await tools.execute("create_delegation", { content: "整理", sources: ["web:hit"] }),
  ).toEqual({ error: "请先用 web_read 读取网页，再用它返回的引用" });
  expect(
    await tools.execute("create_relay", { content: "转告", memoryId: mid }),
  ).toEqual({ error: "来源不可用" });
  expect(db.queryOne<{ n: number }>("SELECT count(*) n FROM tickets")!.n).toBe(0);
  db.close();
});

test("联网上游失败返回工具错误不中断聊天，退院时仍抛出 forbidden，空搜索计入配额", async () => {
  const { db, clock, h, dm } = scenario();
  const { configureByok } = await import("../src/storage/byok-configs");
  const { DomainError } = await import("../src/types");
  await configureByok(db, clock, "A", new Uint8Array(32), {
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com",
    smart: "deepseek-v4-pro",
    fast: "deepseek-flash",
    key: "sk-test",
  });

  const url = "https://example.org/blocked";
  const sent = h.send("A", dm("A"), "web-fail-1", "帮我看看 " + url);
  let rounds = 0;
  let toolReply = "";
  await h.driveTurn(
    sent.turnId,
    async (messages, { delta }) => {
      rounds++;
      if (rounds === 1) {
        return {
          text: "",
          calls: [
            {
              id: "c1",
              type: "function",
              function: {
                name: "web_read",
                arguments: JSON.stringify({ target: url }),
              },
            },
          ],
        };
      }
      toolReply = messages.find((m) => m.role === "tool")?.content ?? "";
      delta("这个链接暂时打不开，你可以直接把文字贴给我。");
      return { text: "这个链接暂时打不开，你可以直接把文字贴给我。", calls: [] };
    },
    () => {},
    undefined,
    {
      async search() {
        throw new DomainError("model_rate_limited");
      },
      async read() {
        throw new DomainError("web_blocked");
      },
    },
  );
  expect(rounds).toBe(2);
  expect(JSON.parse(toolReply)).toEqual({ error: "该网页暂时无法读取" });
  expect(
    db.queryOne<{ status: string; content: string }>(
      "SELECT status,content FROM messages WHERE id=?",
      [sent.turnId],
    ),
  ).toEqual({
    status: "done",
    content: "这个链接暂时打不开，你可以直接把文字贴给我。",
  });

  // 搜索限流返回错误对象而非抛异常；空结果搜索同样计入每日配额
  const limitedTools = new ToolFactory(db, clock, {
    async search() {
      throw new DomainError("model_rate_limited");
    },
    async read() {
      throw new DomainError("model_error");
    },
  }).build({
    role: "router",
    view: { viewerMemberId: "A", scope: "dm" },
    run: { currentUserText: url },
  });
  expect(await limitedTools.execute("web_search", { query: "茶" })).toEqual({
    error: "联网查询暂时限流，请稍后再试",
  });
  expect(await limitedTools.execute("web_read", { target: url })).toEqual({
    error: "联网查询暂时不可用",
  });

  const emptyTools = new ToolFactory(db, clock, {
    async search() {
      return [];
    },
    async read() {
      return { url, title: "", markdown: "" };
    },
  }).build({
    role: "router",
    view: { viewerMemberId: "A", scope: "dm" },
    run: {},
  });
  await emptyTools.execute("web_search", { query: "极冷门词" });
  expect(
    db.queryOne<{ n: number }>("SELECT count(*) n FROM web_requests")!.n,
  ).toBe(1);

  // 成员在等待联网返回期间退院，assertViewer 抛出的 forbidden 必须继续上抛
  const leavingTools = new ToolFactory(db, clock, {
    async search() {
      h.leave("A");
      return [{ title: "茶", url, snippet: "s", summary: "s", publishedAt: null }];
    },
    async read() {
      return { url, title: "茶", markdown: "正文" };
    },
  }).build({
    role: "router",
    view: { viewerMemberId: "A", scope: "dm" },
    run: {},
  });
  await expect(
    leavingTools.execute("web_search", { query: "茶" }),
  ).rejects.toThrow(/^forbidden$/);
  db.close();
});
