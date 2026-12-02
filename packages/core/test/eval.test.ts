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
