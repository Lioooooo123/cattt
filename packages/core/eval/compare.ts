import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { summarizeResults } from "./runner";
import { evalResultSchema, type EvalResult } from "./types";

export interface RateDelta {
  baseline: number | null;
  candidate: number | null;
  delta: number | null;
}

export interface ComparisonResult {
  overall: RateDelta;
  by_suite: Record<string, RateDelta>;
  regressed: string[];
  fixed: string[];
  new_cases: string[];
  missing_cases: string[];
  gate_results: Array<{ gate: string; passed: boolean }>;
  passed: boolean;
}

export function compareResults(
  baseline: readonly EvalResult[],
  candidate: readonly EvalResult[],
  gates: readonly string[] = [],
): ComparisonResult {
  const index = (rows: readonly EvalResult[]) => {
    const map = new Map<string, EvalResult>();
    for (const row of rows) {
      if (map.has(row.case_id)) throw new Error(`重复用例：${row.case_id}`);
      map.set(row.case_id, row);
    }
    return map;
  };
  const before = index(baseline);
  const after = index(candidate);
  const base = summarizeResults(baseline);
  const next = summarizeResults(candidate);
  const delta = (a: number | null | undefined, b: number | null | undefined) =>
    a == null || b == null ? null : b - a;
  const suites = [
    ...new Set([...Object.keys(base.by_suite), ...Object.keys(next.by_suite)]),
  ].sort();

  const overall: RateDelta = {
    baseline: base.overall.pass_rate,
    candidate: next.overall.pass_rate,
    delta: delta(base.overall.pass_rate, next.overall.pass_rate),
  };
  const by_suite = Object.fromEntries(
    suites.map((suite) => [
      suite,
      {
        baseline: base.by_suite[suite]?.pass_rate ?? null,
        candidate: next.by_suite[suite]?.pass_rate ?? null,
        delta: delta(
          base.by_suite[suite]?.pass_rate,
          next.by_suite[suite]?.pass_rate,
        ),
      },
    ]),
  );

  const regressed = candidate
    .filter((row) => !row.passed && before.get(row.case_id)?.passed === true)
    .map((row) => row.case_id);
  const fixed = candidate
    .filter((row) => row.passed && before.get(row.case_id)?.passed === false)
    .map((row) => row.case_id);
  const new_cases = candidate
    .filter((row) => !before.has(row.case_id))
    .map((row) => row.case_id);
  const missing_cases = baseline
    .filter((row) => !after.has(row.case_id))
    .map((row) => row.case_id);

  const gate_results = gates.map((gate) => {
    if (gate === "regressed=0" || gate === "missing=0") {
      const comparable = baseline.length > 0 && baseline.some((r) => after.has(r.case_id));
      return { gate, passed: comparable && (gate === "regressed=0" ? regressed : missing_cases).length === 0 };
    }
    const parsed = /^(pass_rate|suite:[a-zA-Z0-9_-]+)=(\d+(?:\.\d+)?)$/.exec(
      gate,
    );
    if (!parsed || Number(parsed[2]) > 1) throw new Error(`无效门禁：${gate}`);
    const value =
      parsed[1] === "pass_rate" ? overall : by_suite[parsed[1]!.slice(6)];
    return {
      gate,
      passed:
        value?.delta != null && value.delta >= -Number(parsed[2]) - 1e-12,
    };
  });

  return {
    overall,
    by_suite,
    regressed,
    fixed,
    new_cases,
    missing_cases,
    gate_results,
    passed: gate_results.every((g) => g.passed),
  };
}

export function renderComparison(result: ComparisonResult): string {
  const rate = (value: number | null) =>
    value === null ? "—" : `${(100 * value).toFixed(1)}%`;
  const signed = (value: number | null) =>
    value === null
      ? "—"
      : `${value >= 0 ? "+" : ""}${(100 * value).toFixed(1)}%`;
  return [
    "# Cattt 评测对比",
    "",
    "通过率差值为候选减基线；套件新增或缺失无直接差值。`scripted` 与 `live` 不是等价模型质量基准。",
    "",
    "| 范围 | 基线 | 候选 | 差值 |",
    "| --- | --- | --- | --- |",
    ...(
      [
        ["总体", result.overall] as const,
        ...Object.entries(result.by_suite),
      ] as Array<readonly [string, RateDelta]>
    ).map(
      ([name, v]) =>
        `| ${name} | ${rate(v.baseline)} | ${rate(v.candidate)} | ${signed(v.delta)} |`,
    ),
    "",
    `- 退步用例（通过→失败）：${result.regressed.join("、") || "无"}`,
    `- 修复用例（失败→通过）：${result.fixed.join("、") || "无"}`,
    `- 新增用例：${result.new_cases.join("、") || "无"}`,
    `- 缺失用例：${result.missing_cases.join("、") || "无"}`,
    "",
    "## 门禁",
    "",
    ...(result.gate_results.length
      ? result.gate_results.map(
          (g) => `- \`${g.gate}\`：${g.passed ? "通过" : "失败（含不可比较）"}`,
        )
      : ["未配置门禁。"]),
    "",
  ].join("\n");
}

async function resolveResultsFile(target: string): Promise<string> {
  return (await stat(target)).isDirectory()
    ? join(target, "results.jsonl")
    : target;
}

async function loadResults(file: string): Promise<EvalResult[]> {
  const text = await Bun.file(file).text();
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => evalResultSchema.parse(JSON.parse(line)));
}

export async function compareRuns(
  baseline: string,
  candidate: string,
  gates: readonly string[],
): Promise<number> {
  const basePath = await resolveResultsFile(baseline);
  const candPath = await resolveResultsFile(candidate);
  const result = compareResults(
    await loadResults(basePath),
    await loadResults(candPath),
    gates,
  );
  const markdown = renderComparison(result);
  await Promise.all([
    Bun.write(
      join(dirname(candPath), "compare.json"),
      JSON.stringify(result, null, 2) + "\n",
    ),
    Bun.write(join(dirname(candPath), "compare.md"), markdown),
  ]);
  console.log(markdown);
  return result.passed ? 0 : 1;
}
