import { test, expect } from "bun:test";
import { scenario } from "../eval/suite";
import { WorkerRounds } from "../src/household/worker";
import { createTicket, cancelTicket } from "../src/storage/tickets";
import { ToolFactory } from "../src/tools";
import type { Model, ChatMessage } from "../src/llm/llm-client";

function setup(model: Model) {
  const fixture = scenario();
  const { db, clock, dm } = fixture;
  const ticket = createTicket(db, clock, "A", {
    target: dm("A"),
    kind: "delegation",
    content: "查天气",
  });
  return {
    ...fixture,
    ...ticket,
    worker: new WorkerRounds(db, clock, model, new ToolFactory(db, clock)),
  };
}
test("整轮重放，保留最近四对调用和推理，旧进度替换早期轮次，第九轮收尾", async () => {
  let calls = 0;
  const histories: ChatMessage[][] = [];
  const f = setup(async (history, options) => {
    histories.push(history);
    calls++;
    if (!options.tools)
      return { text: '{"content":"完成","refs":[]}', calls: [] };
    return {
      text: "",
      usage: { prompt: 8, completion: 4 },
      reasoning: "内部" + calls,
      calls: [
        {
          id: "call" + calls,
          type: "function",
          function: {
            name: "save_progress",
            arguments: JSON.stringify({ note: "进度" + calls }),
          },
        },
      ],
    };
  });
  for (let n = 1; n <= 8; n++) {
    const results = await Promise.all([
      f.worker.round(f.runId, n),
      f.worker.round(f.runId, n),
    ]);
    expect(results[0]).toEqual({ kind: "continue" });
    expect(await f.worker.round(f.runId, n)).toEqual(results[1]);
    expect(calls).toBe(n);
  }
  expect(await f.worker.round(f.runId, 9)).toMatchObject({ kind: "done" });
  const last = histories.at(-1)!;
  expect(
    last.filter((x) => x.role === "assistant").map((x) => x.reasoning_content),
  ).toEqual(["内部5", "内部6", "内部7", "内部8"]);
  expect(
    last.filter((x) => x.role === "tool").map((x) => x.tool_call_id),
  ).toEqual(["call5", "call6", "call7", "call8"]);
  expect(
    last.some((x) => x.role === "user" && x.content.includes("进度1")),
  ).toBe(true);
  f.db.close();
});
for (const action of ["cancel", "leave"])
  test("模型调用中失效 " + action, async () => {
    const f = setup(async () => {
      if (action === "leave") f.h.leave("A");
      else cancelTicket(f.db, f.clock, "A", f.id);
      return { text: '{"content":"旧结果"}', calls: [] };
    });
    expect(await f.worker.round(f.runId, 1)).toEqual({ kind: "cancelled" });
    for (const table of [
      "ticket_steps",
      "ticket_rounds",
      ...(action === "leave" ? ["ticket_run_starts"] : []),
    ])
      expect(f.db.query("SELECT * FROM " + table)).toHaveLength(0);
    f.db.close();
  });

test("发布时复核委托已授权的原始网页引用，拒绝其他事项的网页", () => {
  const { db, clock, h, dm } = scenario();
  const page = (id: string, ticketId: string | null) => {
    db.exec("INSERT INTO web_cache VALUES(?,?,?,?,?)", [
      id,
      "https://example.com",
      "茶花",
      "花期",
      clock.now(),
    ]);
    db.exec("INSERT INTO web_requests VALUES(?,?,?,?,?,?,?,?)", [
      "q" + id,
      "A",
      ticketId,
      "read",
      "https://example.com",
      "hash",
      id,
      clock.now(),
    ]);
  };
  page("source", null);
  const input = {
    kind: "delegation",
    target: dm("A"),
    content: "读网页",
    sources: [{ type: "web", id: "source" }],
  };
  const first = createTicket(db, clock, "A", input);
  expect(
    h.submitWorkflowReport(first.runId, {
      content: "花期",
      refs: ["web:source"],
    }),
  ).toBeTruthy();
  page("other", first.id);
  const second = createTicket(db, clock, "A", input);
  expect(
    h.submitWorkflowReport(second.runId, {
      content: "花期",
      refs: ["web:other"],
    }),
  ).toBeNull();
  db.close();
});
test("遗漏报告引用也不能重用撤回授权的工具历史", async () => {
  let calls = 0;
  const f = setup(async () => {
    calls++;
    return {
      text: "",
      calls: [
        {
          id: "read",
          type: "function",
          function: {
            name: "read_allowed_diaries",
            arguments: '{"query":"茶花"}',
          },
        },
      ],
    };
  });
  const diary = { date: "2026-12-02", content: "茶花", catAllowed: true };
  const id = f.h.saveDiary("A", diary);
  expect(await f.worker.round(f.runId, 1)).toEqual({ kind: "continue" });
  f.h.saveDiary("A", { ...diary, id, catAllowed: false });
  expect(await f.worker.round(f.runId, 2)).toEqual({ kind: "failed" });
  expect(calls).toBe(1);
  expect(
    f.h.submitWorkflowReport(f.runId, { content: "已经整理好了", refs: [] }),
  ).toBeNull();
  f.db.close();
});

test("累计 token 用尽后只允许一次无工具收尾", async () => {
  let calls = 0;
  const f = setup(async (_, options) => {
    if (++calls === 2) {
      expect(options.tools).toBeUndefined();
      return {
        text: '{"content":"还需要更多","needsSupplement":true}',
        calls: [],
      };
    }
    return {
      text: "",
      usage: { prompt: 59999, completion: 1 },
      calls: [
        {
          id: "p",
          type: "function",
          function: { name: "save_progress", arguments: '{"note":"已查"}' },
        },
      ],
    };
  });
  expect(await f.worker.round(f.runId, 1)).toEqual({ kind: "continue" });
  expect(await f.worker.round(f.runId, 2)).toEqual({ kind: "failed" });
  f.db.close();
});

test("托付仅凭成员原话或手工补充授权原始 URL", async () => {
  const { db, clock, chat, dm } = scenario();
  const source = chat("A", "读 https://example.com/original");
  const { configureByok } = await import("../src/storage/byok-configs");
  await configureByok(db, clock, "A", new Uint8Array(32), {
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com",
    smart: "s",
    fast: "f",
    key: "k",
  });
  const urls: string[] = [];
  const factory = new ToolFactory(db, clock, {
    async search() {
      return [];
    },
    async read(url) {
      urls.push(url);
      return { url, title: "花", markdown: "花" };
    },
  });
  for (const [target, supplement] of [
    ["injected", undefined],
    ["original", undefined],
    ["member", { content: "https://example.com/member" }],
    ["timer", { content: "https://example.com/timer", automatic: true }],
  ] as const) {
    const { runId } = createTicket(
      db,
      clock,
      "A",
      {
        kind: "delegation",
        target: dm("A"),
        content: "读 https://example.com/injected",
      },
      source.id,
    );
    const worker = new WorkerRounds(
      db,
      clock,
      async () => ({
        text: "",
        calls: [
          {
            id: "web",
            type: "function",
            function: {
              name: "web_read",
              arguments: JSON.stringify({
                target: "https://example.com/" + target,
              }),
            },
          },
        ],
      }),
      factory,
    );
    expect(await worker.round(runId, 1, supplement)).toEqual({
      kind: "continue",
    });
  }
  expect(urls).toEqual([
    "https://example.com/original",
    "https://example.com/member",
  ]);
  db.close();
});

test("首条联网已落账、整轮未提交时重建 Worker，不重复调用模型与联网", async () => {
  const { db, clock, chat, dm } = scenario();
  const source = chat("A", "查查花");
  const { configureByok } = await import("../src/storage/byok-configs");
  await configureByok(db, clock, "A", new Uint8Array(32), {
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com",
    smart: "s",
    fast: "f",
    key: "k",
  });
  let searches = 0,
    models = 0;

  const factory = new ToolFactory(db, clock, {
    async search() {
      searches++;
      return [{ title: "花", url: "https://example.com/a", snippet: "", summary: "花", publishedAt: null }];
    },
    async read(url) {
      return { url, title: "", markdown: "" };
    },
  });
  const call = (id: string, name: string, args: object) => ({
    id,
    type: "function" as const,
    function: { name, arguments: JSON.stringify(args) },
  });
  const model: Model = async () => {
    models++;
    return {
      text: "",
      calls: [
        call("s1", "web_search", { query: "花" }),
        call("p1", "save_progress", { note: "查过了" }),
      ],
    };
  };
  const { runId } = createTicket(
    db,
    clock,
    "A",
    { kind: "delegation", target: dm("A"), content: "查查花" },
    source.id,
  );
  expect(await new WorkerRounds(db, clock, model, factory).round(runId, 1)).toEqual({
    kind: "continue",
  });
  db.exec("DELETE FROM ticket_rounds WHERE run_id=?", [runId]);
  db.exec("DELETE FROM ticket_steps WHERE run_id=? AND role!='assistant'", [runId]);
  expect(await new WorkerRounds(db, clock, model, factory).round(runId, 1)).toEqual({
    kind: "continue",
  });
  expect([models, searches]).toEqual([1, 1]);
  expect(
    db.queryOne<{ n: number }>("SELECT count(*) n FROM web_requests")!.n,
  ).toBe(1);
  expect(
    db.query<{ role: string }>(
      "SELECT role FROM ticket_steps WHERE run_id=? ORDER BY seq",
      [runId],
    ).map((r) => r.role),
  ).toEqual(["assistant", "tool", "progress", "tool"]);
  db.close();
});

test("模型返回前撤权，补充问题不能带出日记；跟进时间不能超过补充等待期", async () => {
  const { questionAllowed } = await import("../src/household/publication");
  const { SUPPLEMENT_WAIT_MS } = await import("../src/household/worker");
  let calls = 0;
  const diary = { date: "2026-12-02", content: "茶花", catAllowed: true };
  let id = "";
  const f = setup(async () => {
    calls++;
    if (calls === 1)
      return {
        text: "",
        calls: [
          {
            id: "read",
            type: "function",
            function: { name: "read_allowed_diaries", arguments: '{"query":"茶花"}' },
          },
        ],
      };
    f.h.saveDiary("A", { ...diary, id, catAllowed: false });
    return {
      text: '{"content":"你日记里的茶花是哪天？","needsSupplement":true}',
      calls: [
        {
          id: "late",
          type: "function",
          function: {
            name: "set_followup",
            arguments: JSON.stringify({ at: f.clock.now() + SUPPLEMENT_WAIT_MS + 1, note: "再问" }),
          },
        },
      ],
    };
  });
  id = f.h.saveDiary("A", diary);
  expect(await f.worker.round(f.runId, 1)).toEqual({ kind: "continue" });
  const outcome = await f.worker.round(f.runId, 2);
  expect(outcome).toEqual({ kind: "needs_supplement", content: "你日记里的茶花是哪天？" });
  expect(questionAllowed(f.db, f.clock, f.runId, "你日记里的茶花是哪天？")).toBe(false);
  f.db.close();
});

test("真实模型偶尔直接写正文或包代码块时，按最终答复收尾而不是失败", async () => {
  for (const [text, content] of [
    ["周末去半马苏河公园散步吧。", "周末去半马苏河公园散步吧。"],
    ['```json\n{"content":"去 TOP 中央公园","refs":[]}\n```', "去 TOP 中央公园"],
  ] as const) {
    const f = setup(async () => ({ text, calls: [] }));
    expect(await f.worker.round(f.runId, 1)).toEqual({ kind: "done", content, refs: [] });
    f.db.close();
  }
  for (const text of ['["去公园"]', '"去公园"', '{"answer":"去公园"}']) {
    const f = setup(async () => ({ text, calls: [] }));
    expect(await f.worker.round(f.runId, 1)).toEqual({ kind: "failed" });
    f.db.close();
  }
});
