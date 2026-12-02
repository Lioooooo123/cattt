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
