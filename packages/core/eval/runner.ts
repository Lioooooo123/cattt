import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  BucketSummary,
  EvalCase,
  EvalMode,
  EvalResult,
  EvalSummary,
  LiveConfig,
} from "./types";

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(p * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))]!;
}

function summarizeBucket(rows: readonly EvalResult[]): BucketSummary {
  const total = rows.length;
  const passed = rows.filter((r) => r.passed).length;
  const latencies = rows.map((r) => r.latency_ms);
  const avg = total
    ? Math.round((latencies.reduce((a, b) => a + b, 0) / total) * 100) / 100
    : 0;
  return {
    total,
    passed,
    failed: total - passed,
    pass_rate: total ? passed / total : null,
    avg_latency_ms: avg,
    p95_latency_ms: Math.round(percentile(latencies, 0.95) * 100) / 100,
  };
}

export function summarizeResults(
  results: readonly EvalResult[],
  mode: EvalMode = "scripted",
): EvalSummary {
  const suites = [...new Set(results.map((r) => r.suite))].sort();
  const tags = [...new Set(results.flatMap((r) => r.tags))].sort();
  const by_suite = Object.fromEntries(
    suites.map((suite) => [
      suite,
      summarizeBucket(results.filter((r) => r.suite === suite)),
    ]),
  );
  const by_tag = Object.fromEntries(
    tags.map((tag) => [
      tag,
      summarizeBucket(results.filter((r) => r.tags.includes(tag))),
    ]),
  );
  let prompt_tokens = 0;
  let completion_tokens = 0;
  const hits: number[] = [];
  const complete: number[] = [];
  const mrrs: number[] = [];
  const leakFrees: number[] = [];
  for (const r of results) {
    if (r.usage) {
      prompt_tokens += r.usage.prompt_tokens;
      completion_tokens += r.usage.completion_tokens;
    }
    if (r.metrics?.complete_at_k !== undefined) complete.push(r.metrics.complete_at_k);
    if (r.metrics?.hit_at_k !== undefined) hits.push(r.metrics.hit_at_k);
    if (r.metrics?.mrr !== undefined) mrrs.push(r.metrics.mrr);
    if (r.metrics?.leak_free !== undefined) leakFrees.push(r.metrics.leak_free);
  }
  const avgOf = (arr: number[]) =>
    arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
  const retrieval_metrics =
    hits.length || leakFrees.length
      ? {
          recall_cases: hits.length,
          hit_at_k: avgOf(hits),
          complete_at_k: avgOf(complete),
          mrr: avgOf(mrrs),
          privacy_cases: leakFrees.length,
          leak_free_rate: avgOf(leakFrees),
        }
      : undefined;
  return {
    generated_at: new Date().toISOString(),
    mode,
    overall: summarizeBucket(results),
    by_suite,
    by_tag,
    ...(retrieval_metrics ? { retrieval_metrics } : {}),
    total_tokens: {
      prompt_tokens,
      completion_tokens,
      total_tokens: prompt_tokens + completion_tokens,
    },
  };
}

export function selectCases(
  pool: readonly EvalCase[],
  options: {
    mode: EvalMode;
    suites?: string[];
    caseIds?: string[];
    tags?: string[];
  },
): EvalCase[] {
  const suites = options.suites?.filter((s) => s && s !== "all") ?? [];
  const caseIds = options.caseIds?.filter(Boolean) ?? [];
  const tags = options.tags?.filter(Boolean) ?? [];
  return pool.filter((item) => {
    if (item.mode !== options.mode) return false;
    if (suites.length && !suites.includes(item.suite)) return false;
    if (caseIds.length && !caseIds.includes(item.id)) return false;
    if (tags.length && !tags.some((t) => item.tags.includes(t))) return false;
    return true;
  });
}

export async function runEval(
  cases: readonly EvalCase[],
  options: {
    mode: EvalMode;
    live?: LiveConfig;
    onCaseDone?: (result: EvalResult) => void;
  },
): Promise<{ results: EvalResult[]; summary: EvalSummary }> {
  const results: EvalResult[] = [];
  for (const item of cases) {
    const start = performance.now();
    let result: EvalResult;
    try {
      const output = await item.run({ live: options.live });
      const latency = Math.round((performance.now() - start) * 100) / 100;
      const passed =
        output.scorers.length > 0 && output.scorers.every((s) => s.passed);
      result = {
        case_id: item.id,
        suite: item.suite,
        title: item.title,
        mode: item.mode,
        tags: item.tags,
        passed,
        latency_ms: latency,
        ...(output.usage ? { usage: output.usage } : {}),
        ...(output.metrics && Object.keys(output.metrics).length
          ? { metrics: output.metrics }
          : {}),
        scorers: output.scorers,
        ...(output.trace
          ? { trace: output.trace as Record<string, unknown> }
          : {}),
      };
    } catch (error) {
      const latency = Math.round((performance.now() - start) * 100) / 100;
      result = {
        case_id: item.id,
        suite: item.suite,
        title: item.title,
        mode: item.mode,
        tags: item.tags,
        passed: false,
        latency_ms: latency,
        scorers: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
    results.push(result);
    options.onCaseDone?.(result);
  }
  const summary = summarizeResults(results, options.mode);
  if (options.mode === "live" && options.live) {
    const { smart, fast, judge } = options.live;
    summary.models = { smart, fast, judge };
  }
  return { results, summary };
}

export function renderMarkdownReport(
  results: readonly EvalResult[],
  summary: EvalSummary,
): string {
  const pct = (rate: number | null) =>
    rate === null ? "—" : `${(rate * 100).toFixed(1)}%`;
  const lines: string[] = [
    "# Cattt Agent & Memory 评测报告",
    "",
    `- 模式：\`${summary.mode}\``,
    `- 生成时间：${summary.generated_at}`,
    `- 总通过率：${summary.overall.passed}/${summary.overall.total}（${pct(summary.overall.pass_rate)}）`,
    `- 延迟：平均 ${summary.overall.avg_latency_ms}ms / P95 ${summary.overall.p95_latency_ms}ms`,
  ];
  if (summary.models) {
    const { smart, fast, judge } = summary.models;
    lines.push(`- 对话模型 ${smart}，抽取模型 ${fast}，语义裁判${judge ? "已启用" : "未启用"}`);
  }
  if (summary.retrieval_metrics) {
    const m = summary.retrieval_metrics;
    lines.push(
      `- 检索与隐私指标：Hit@K=${pct(m.hit_at_k)} / 完整命中@K=${pct(m.complete_at_k)} / MRR=${m.mrr === null ? "—" : m.mrr.toFixed(3)}（${m.recall_cases} 条召回题），零泄露率=${pct(m.leak_free_rate)}（${m.privacy_cases} 条隔离题）`,
    );
  }
  if (summary.total_tokens.total_tokens > 0) {
    lines.push(
      `- Token 用量：prompt ${summary.total_tokens.prompt_tokens} + completion ${summary.total_tokens.completion_tokens} = ${summary.total_tokens.total_tokens}`,
    );
  }
  lines.push(
    "",
    "## 按套件统计",
    "",
    "| 套件 | 通过 / 总数 | 通过率 | 平均耗时 (ms) | P95 (ms) |",
    "| --- | --- | --- | --- | --- |",
    ...Object.entries(summary.by_suite).map(
      ([suite, b]) =>
        `| ${suite} | ${b.passed}/${b.total} | ${pct(b.pass_rate)} | ${b.avg_latency_ms} | ${b.p95_latency_ms} |`,
    ),
    "",
    "## 按标签统计",
    "",
    "| 标签 | 通过 / 总数 | 通过率 |",
    "| --- | --- | --- |",
    ...Object.entries(summary.by_tag).map(
      ([tag, b]) => `| ${tag} | ${b.passed}/${b.total} | ${pct(b.pass_rate)} |`,
    ),
  );

  const failed = results.filter((r) => !r.passed);
  lines.push("", "## 失败明细", "");
  if (!failed.length) {
    lines.push("全部通过，无失败用例。");
  } else {
    for (const row of failed) {
      lines.push(`### ${row.case_id}（${row.title}）`);
      if (row.error) lines.push(`- 异常：\`${row.error}\``);
      for (const s of row.scorers.filter((x) => !x.passed)) {
        lines.push(
          `- 未通过检查 \`${s.name}\`${s.detail ? `：${s.detail}` : ""}`,
        );
      }
      lines.push("");
    }
  }
  return lines.join("\n") + "\n";
}

export async function writeRunArtifacts(
  outDir: string,
  results: readonly EvalResult[],
  summary: EvalSummary,
) {
  await mkdir(outDir, { recursive: true });
  const jsonl = results.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const report = renderMarkdownReport(results, summary);
  await Promise.all([
    Bun.write(join(outDir, "results.jsonl"), jsonl),
    Bun.write(join(outDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n"),
    Bun.write(join(outDir, "report.md"), report),
  ]);
}
