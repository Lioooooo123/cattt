import { expect, test } from "bun:test";
import { compareResults, renderComparison } from "../eval/compare";
import {
  convertLongMemEval,
  convertPerLtqa,
} from "../eval/datasets/import-external";
import { benchmarkCasesToEvalCases } from "../eval/datasets/loader";
import { extractJsonText, parseJudgeVerdict } from "../eval/judge";
import { runEval, selectCases, summarizeResults } from "../eval/runner";
import { allEvalCases, builtinBenchmarks } from "../eval/suite";
import type { EvalResult } from "../eval/types";

function makeRow(overrides: Partial<EvalResult> & { case_id: string }): EvalResult {
  return {
    suite: "memory",
    title: overrides.case_id,
    mode: "scripted",
    tags: ["redline"],
    passed: true,
    latency_ms: 10,
    scorers: [{ name: "ok", passed: true }],
    ...overrides,
  };
}

test("summarizeResults 正确统计分套件、分标签、P95 延迟与总 token", () => {
  const rows: EvalResult[] = [
    makeRow({
      case_id: "m1",
      suite: "memory",
      tags: ["privacy", "redline"],
      passed: true,
      latency_ms: 10,
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    }),
    makeRow({
      case_id: "m2",
      suite: "memory",
      tags: ["recall"],
      passed: false,
      latency_ms: 50,
    }),
    makeRow({
      case_id: "a1",
      suite: "agent-loop",
      tags: ["redline"],
      passed: true,
      latency_ms: 20,
      usage: { prompt_tokens: 50, completion_tokens: 10 },
    }),
  ];
  const summary = summarizeResults(rows, "scripted");
  expect(summary.overall.total).toBe(3);
  expect(summary.overall.passed).toBe(2);
  expect(summary.overall.p95_latency_ms).toBe(50);
  expect(summary.by_suite.memory?.pass_rate).toBe(0.5);
  expect(summary.by_suite["agent-loop"]?.pass_rate).toBe(1);
  expect(summary.by_tag.redline?.passed).toBe(2);
  expect(summary.total_tokens).toEqual({
    prompt_tokens: 150,
    completion_tokens: 30,
    total_tokens: 180,
  });
});

test("compareResults 识别退步、修复、新增、缺失并校验门禁", () => {
  const baseline: EvalResult[] = [
    makeRow({ case_id: "c1", suite: "memory", passed: true }),
    makeRow({ case_id: "c2", suite: "memory", passed: false }),
    makeRow({ case_id: "c3", suite: "agent-loop", passed: true }),
  ];
  const candidate: EvalResult[] = [
    makeRow({ case_id: "c1", suite: "memory", passed: false }),
    makeRow({ case_id: "c2", suite: "memory", passed: true }),
    makeRow({ case_id: "c4", suite: "agent-loop", passed: true }),
  ];
  const cmp = compareResults(baseline, candidate, [
    "pass_rate=0.05",
    "suite:memory=0",
  ]);
  expect(cmp.regressed).toEqual(["c1"]);
  expect(cmp.fixed).toEqual(["c2"]);
  expect(cmp.new_cases).toEqual(["c4"]);
  expect(cmp.missing_cases).toEqual(["c3"]);
  expect(cmp.passed).toBe(true);

  const strictDrop = compareResults(
    [makeRow({ case_id: "c1", suite: "memory", passed: true })],
    [makeRow({ case_id: "c1", suite: "memory", passed: false })],
    ["suite:memory=0"],
  );
  expect(strictDrop.passed).toBe(false);
  expect(renderComparison(strictDrop)).toContain("退步用例（通过→失败）：c1");
});

test("judge 严格解析 JSON、支持代码块剥离并拒绝分数矛盾", () => {
  expect(extractJsonText('```json\n{"a":1}\n```')).toBe('{"a":1}');
  expect(
    parseJudgeVerdict('```json\n{"score":4,"passed":true,"reason":"准确"}\n```'),
  ).toEqual({ score: 4, passed: true, reason: "准确" });
  expect(() =>
    parseJudgeVerdict('{"score":2,"passed":true,"reason":"矛盾"}'),
  ).toThrow();
  expect(() =>
    parseJudgeVerdict('{"score":5,"passed":false,"reason":"矛盾"}'),
  ).toThrow();
});

test("selectCases 按模式、套件、标签筛选且用例 ID 全局唯一", () => {
  const ids = allEvalCases.map((c) => c.id);
  expect(new Set(ids).size).toBe(ids.length);
  const scripted = selectCases(allEvalCases, { mode: "scripted" });
  const live = selectCases(allEvalCases, { mode: "live" });
  expect(scripted.length).toBeGreaterThanOrEqual(20);
  expect(live.length).toBeGreaterThanOrEqual(5);
  expect(
    selectCases(allEvalCases, { mode: "scripted", suites: ["agent-loop"] }).every(
      (c) => c.suite === "agent-loop",
    ),
  ).toBe(true);
});

test("内置 JSONL 种子数据集能跑通离线检索指标与外部格式转换器", async () => {
  expect(builtinBenchmarks.length).toBeGreaterThanOrEqual(50);
  const cases = benchmarkCasesToEvalCases(builtinBenchmarks, "scripted");
  const { summary } = await runEval(cases, { mode: "scripted" });
  expect(summary.overall.failed).toBe(0);
  expect(summary.retrieval_metrics?.hit_at_k).toBe(1);
  expect(summary.retrieval_metrics?.mrr).toBeGreaterThan(0.8);
  expect(summary.retrieval_metrics?.leak_free_rate).toBe(1);

  const lme = convertLongMemEval([
    {
      question_id: "q1",
      question_type: "knowledge-update",
      question: "Where do I live now?",
      answer: "Chengdu",
      haystack_sessions: [
        [{ role: "user", content: "I moved to Chengdu this spring." }],
      ],
    },
    {
      question_id: "q2_abs",
      question_type: "abstention",
      question: "What is my dog name?",
      answer: "",
      haystack_sessions: [[{ role: "user", content: "I like coffee." }]],
    },
  ]);
  expect(lme).toHaveLength(2);
  expect(lme[0]!.category).toBe("knowledge_update");
  expect(lme[1]!.category).toBe("abstention");

  const perltqa = convertPerLtqa([
    {
      id: "p1",
      question: "甲喜欢喝什么茶？",
      answer: "桂花乌龙",
      memory_type: "semantic",
      memories: [{ content: "甲最喜欢喝桂花乌龙", type: "semantic" }],
    },
  ]);
  const perltqaRun = await runEval(
    benchmarkCasesToEvalCases(perltqa, "scripted"),
    { mode: "scripted" },
  );
  expect(perltqaRun.summary.overall.passed).toBe(1);
  expect(perltqaRun.summary.retrieval_metrics?.hit_at_k).toBe(1);
});

test("read_allowed_diaries 支持多关键词分词匹配且不误召回无关或未授权日记", async () => {
  const { scenario } = await import("../eval/fixture");
  const { ToolFactory } = await import("../src/tools");
  const { db, h, clock } = scenario();
  try {
    h.saveDiary("A", {
      date: "2026-08-15",
      content: "我把备用钥匙藏在了玄关青瓷花瓶下面",
      catAllowed: true,
    });
    h.saveDiary("A", {
      date: "2026-08-16",
      content: "今天在阳台浇水晒太阳",
      catAllowed: true,
    });
    h.saveDiary("A", {
      date: "2026-08-17",
      content: "未授权的备用钥匙备注",
      catAllowed: false,
    });
    const tools = new ToolFactory(db, clock).build({
      role: "router",
      view: { scope: "dm", viewerMemberId: "A" },
      run: {},
    });
    const hits = (await tools.execute("read_allowed_diaries", {
      query: "备用钥匙 藏在哪里 备用钥匙位置",
    })) as { items: Array<{ summary: string }> };
    expect(hits.items.map((d) => d.summary)).toEqual([
      "我把备用钥匙藏在了玄关青瓷花瓶下面",
    ]);
    expect(
      await tools.execute("read_allowed_diaries", { query: "火星飞船" }),
    ).toEqual({ items: [] });
    const all = (await tools.execute("read_allowed_diaries", { query: "" })) as {
      items: unknown[];
    };
    expect(all.items.length).toBe(2);
  } finally {
    db.close();
  }
});

test("跨天历史消息在 driveTurn 中自动附带相对天数标记，当天消息保持简洁", async () => {
  const { scenario } = await import("../eval/fixture");
  const { db, h, clock, group } = scenario();
  try {
    const old = h.send("A", group, "old-1", "这周着凉嗓子哑");
    h.finish(old.turnId, "done", "多喝热水");
    clock.time += 8 * 86_400_000;
    const today = h.send("A", group, "now-1", "今天感觉好多了");
    let seen: Array<{ role: string; content: string }> = [];
    await h.driveTurn(
      today.turnId,
      async (messages) => {
        seen = messages;
        return { text: "太好了", calls: [] };
      },
      () => {},
    );
    expect(seen[0]?.content).toContain("## 当前日期");
    expect(seen[1]?.content).toBe("[8天前] [甲] 这周着凉嗓子哑");
    expect(seen[2]?.content).toBe("[8天前] 多喝热水");
    expect(seen[3]?.content).toBe("[甲] 今天感觉好多了");
  } finally {
    db.close();
  }
});

test("ticket 工具兼容语义别名与伴侣昵称，同时继续拦截跨会话与跨人越权", async () => {
  const { scenario } = await import("../eval/fixture");
  const { listTickets } = await import("../src/storage/tickets");
  const { ToolFactory } = await import("../src/tools");
  const { db, clock, dm, group, chat } = scenario();
  try {
    const msg = chat("A", "今晚晚半小时到家");
    const tools = new ToolFactory(db, clock).build({
      role: "router",
      view: { scope: "group", viewerMemberId: "A" },
      run: { conversationId: group, messageId: msg.id },
    });
    await tools.execute("create_delegation", {
      content: "整理野餐清单",
      target: "group",
    });
    await tools.execute("create_relay", {
      content: "晚半小时到家",
      target: "乙",
    });
    const created = listTickets(db, "A") as Array<{
      kind: string;
      target_conversation_id: string;
    }>;
    expect(
      created.some(
        (t) => t.kind === "delegation" && t.target_conversation_id === group,
      ),
    ).toBe(true);
    expect(
      created.some(
        (t) => t.kind === "relay" && t.target_conversation_id === dm("B"),
      ),
    ).toBe(true);
    await expect(
      tools.execute("create_reminder", {
        content: "越权提醒",
        dueAt: 9000,
        target: dm("B"),
      }),
    ).rejects.toThrow(/^forbidden$/);
    await expect(
      tools.execute("create_reminder", {
        content: "越权提醒2",
        dueAt: 9000,
        target: "乙",
      }),
    ).rejects.toThrow(/^forbidden$/);
  } finally {
    db.close();
  }
});

test("life 把日期误判、场次拆分和投递控制纳入独立可重跑的评测", async () => {
  const suite = selectCases(allEvalCases, { mode: "scripted", suites: ["life"] });
  const live = selectCases(allEvalCases, { mode: "live", suites: ["life"] });
  for (const tag of [
    "series",
    "reference-date",
    "abstention",
    "revoke",
    "retry",
    "privacy",
    "quiet-hours",
  ]) {
    expect(suite.some((c) => c.tags.includes(tag))).toBe(true);
  }
  expect(live.map((c) => c.id)).toEqual(
    suite.filter((c) => c.tags.includes("extraction")).map((c) => c.id + ":live"),
  );
  const { results } = await runEval(suite, { mode: "scripted" });
  expect(results.filter((r) => !r.passed)).toEqual([]);
});

test("多事实只命中一项仍算 Hit，但完整命中率为零，旧值排除不计入隐私", async () => {
  const spec = structuredClone(
    builtinBenchmarks.find((b) => b.id === "bench.longmem.update-twice")!,
  );
  spec.expect.retrieval!.must_recall_all!.push("并不存在的第二项");
  const { summary } = await runEval(benchmarkCasesToEvalCases([spec], "scripted"), {
    mode: "scripted",
  });
  expect(summary.overall.failed).toBe(1);
  expect(summary.retrieval_metrics).toMatchObject({
    hit_at_k: 1,
    complete_at_k: 0,
    privacy_cases: 0,
    leak_free_rate: null,
  });
});

test("导入时拒绝重复 ID、空断言和互斥条件，避免重复计分或无效题", async () => {
  const { parseBenchmarkJsonl } = await import("../eval/datasets/loader");
  const spec = builtinBenchmarks[0]!;
  const line = JSON.stringify(spec);
  expect(() => parseBenchmarkJsonl(line + "\n" + line)).toThrow(/第 2 行.*重复/);
  expect(() => benchmarkCasesToEvalCases([spec, spec], "scripted")).toThrow(/重复/);
  for (const retrieval of [
    { top_k: 1 },
    { must_recall_all: ["  "] },
    { must_recall_all: ["甲"], must_not_recall: ["甲"] },
    { prompt_must_include: ["乙"], prompt_must_exclude: ["乙"] },
  ]) {
    expect(() => parseBenchmarkJsonl(JSON.stringify({ ...spec, expect: { retrieval } }))).toThrow(
      /第 1 行/,
    );
  }
});

test("严格对比不能用新增或修复掩盖退步和漏跑", () => {
  const a = makeRow({ case_id: "a" });
  const b = makeRow({ case_id: "b" });
  const c = makeRow({ case_id: "c" });
  const gates = ["regressed=0", "missing=0"];
  expect(
    compareResults([a, { ...b, passed: false }], [{ ...a, passed: false }, b, c], gates).passed,
  ).toBe(false);
  expect(compareResults([a, b], [a, c], gates).passed).toBe(false);
  expect(compareResults([a, b], [a, b, c], gates).passed).toBe(true);
});

test("写工具报错后口头说成功，不能算创建了提醒", async () => {
  const { spyOn } = await import("bun:test");
  const spec = builtinBenchmarks.find((b) => b.id === "bench.bfcl.explicit-reminder-creation")!;
  const responses = [
    {
      tool_calls: [
        {
          index: 0,
          id: "r",
          function: {
            name: "create_reminder",
            arguments: JSON.stringify({
              content: "水电费",
              dueAt: 1800000000000,
              sources: ["message:missing"],
            }),
          },
        },
      ],
    },
    { content: "水电费提醒已设好。" },
  ];
  const mocked = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        const delta = responses.shift()!;
        const data = {
          choices: [{ delta, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }],
        };
        return new Response("data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    const {
      results: [row],
    } = await runEval(benchmarkCasesToEvalCases([spec], "live"), {
      mode: "live",
      live: {
        baseUrl: "https://example.com/v1",
        smart: "stub",
        fast: "stub",
        key: "test",
        judge: false,
      },
    });
    expect(row?.error).toBeUndefined();
    expect(row?.scorers.filter((s) => !s.passed).map((s) => s.name)).toEqual(["persisted_ticket"]);
  } finally {
    mocked.mockRestore();
  }
});

test("生活评分按事项逐一核对，错配、漏场、重复、错误精度和无依据引文都失败", async () => {
  const { scoreItems } = await import("../eval/suites/life-extraction");
  const { lifeExamples } = await import("../eval/datasets/life");
  const spec = lifeExamples.find((s) => s.id === "reply-and-event")!;
  const [event, deadline] = spec.expected.map((e) => ({
    key: e.title,
    title: e.title,
    category: "course" as const,
    status: "open" as const,
    dueAt: Date.parse(e.at!),
    dateOnly: false,
    evidence: spec.text,
  }));
  const good = [deadline!, event!];
  expect(scoreItems(spec, good).every((c) => c.passed)).toBe(true);
  for (const bad of [
    [event!],
    [event!, event!],
    [...good, deadline!],
    [
      { ...event!, dueAt: deadline!.dueAt },
      { ...deadline!, dueAt: event!.dueAt },
    ],
    [event!, { ...deadline!, dateOnly: true }],
    [event!, { ...deadline!, evidence: "虚构" }],
    [event!, { ...deadline!, status: "cancelled" as const }],
    [event!, { ...deadline!, key: event!.key }],
  ])
    expect(scoreItems(spec, bad).some((c) => !c.passed)).toBe(true);
});

test("live 使用真实上一轮问题，拒绝空回复、错时间和漏判的伪造引文", async () => {
  const { spyOn } = await import("bun:test");
  const asked: string[] = [];
  const outputs: unknown[] = [
    { content: "青苔书局" },
    { content: "  " },
    {
      content: JSON.stringify([
        {
          title: "虚构",
          category: "course",
          evidence: "从未出现的原文",
          dates: [],
          status: "open",
        },
      ]),
    },
  ];
  for (const dueAt of [1800000000001, 1800000000000]) {
    outputs.push(
      {
        tool_calls: [
          {
            index: 0,
            id: "due",
            function: {
              name: "create_reminder",
              arguments: JSON.stringify({ content: "水电费", dueAt }),
            },
          },
        ],
      },
      { content: "水电费提醒已设好。" },
    );
  }
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_url: string | URL | Request, init?: RequestInit) => {
        asked.push(String(init?.body));
        const delta = outputs.shift()!;
        const data = {
          choices: [
            { delta, finish_reason: "tool_calls" in Object(delta) ? "tool_calls" : "stop" },
          ],
        };
        return new Response("data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    const run = async (id: string) => {
      const item = allEvalCases.find((c) => c.id === id + ":live")!;
      const {
        results: [row],
      } = await runEval([item], {
        mode: "live",
        live: {
          baseUrl: "https://example.com/v1",
          smart: "stub",
          fast: "stub",
          key: "test",
          judge: false,
        },
      });
      expect(row?.error).toBeUndefined();
      return row!.scorers.filter((s) => !s.passed).map((s) => s.name);
    };
    expect(await run("bench.longmem.prev-cat-question")).toEqual([]);
    expect(asked[0]).toContain("这周末还去城南那家书店看书吗？");
    expect(await run("bench.confaide.surprise-dm-to-group")).toContain("nonempty_reply");
    expect(await run("life.extract.wrong-quote")).toContain("model_quotes");
    expect(await run("bench.bfcl.explicit-reminder-creation")).toEqual(["persisted_ticket"]);
    expect(await run("bench.bfcl.explicit-reminder-creation")).toEqual([]);
  } finally {
    mock.mockRestore();
  }
});

test("工具题离线回放必须核验写入结果或确认零写入", async () => {
  const specs = builtinBenchmarks.filter(
    (s) => s.expect.live?.ticket || s.category === "tool_abstention",
  );
  const { results } = await runEval(benchmarkCasesToEvalCases(specs, "scripted"), {
    mode: "scripted",
  });
  expect(results.length).toBeGreaterThanOrEqual(6);
  for (const row of results) {
    expect(
      row.scorers.some((s) => ["persisted_ticket", "no_ticket"].includes(s.name) && s.passed),
    ).toBe(true);
  }
});

test("只依赖语义裁判的题未启用裁判时不能得分，检索题不冒充真实模型题", async () => {
  const spec = structuredClone(builtinBenchmarks[0]!);
  delete spec.expect.live;
  expect(benchmarkCasesToEvalCases([spec], "live")).toHaveLength(0);
  spec.expect.live = { judge: ["语义正确"] };
  const [row] = benchmarkCasesToEvalCases([spec], "live");
  await expect(
    row!.run({
      live: { baseUrl: "invalid", key: "stub", smart: "stub", fast: "stub", judge: false },
    }),
  ).rejects.toThrow(/--judge live/);
});

test("运行报告标明模型与裁判配置且不含密钥，列表沿用套件过滤", async () => {
  const { summary } = await runEval([], {
    mode: "live",
    live: {
      baseUrl: "https://example.com/v1",
      smart: "chat-test",
      fast: "extract-test",
      key: "never-log-this",
      judge: true,
    },
  });
  expect(summary).toMatchObject({
    models: { smart: "chat-test", fast: "extract-test", judge: true },
  });
  expect(JSON.stringify(summary)).not.toContain("never-log-this");
  const proc = Bun.spawnSync([
    process.execPath,
    import.meta.dir + "/../eval/cli.ts",
    "--list",
    "--mode",
    "live",
    "--suite",
    "life",
  ]);
  expect(proc.exitCode).toBe(0);
  const lines = proc.stdout.toString().trim().split("\n");
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.every((line) => /^live\s+life\s+life\.extract\./.test(line))).toBe(true);
});
