import { compareRuns } from "./compare";
import {
  benchmarkCasesToEvalCases,
  loadBenchmarkFile,
} from "./datasets/loader";
import { runEval, selectCases, writeRunArtifacts } from "./runner";
import { allEvalCases } from "./suite";
import type { EvalMode, LiveConfig } from "./types";

const USAGE = `用法：
  bun run eval [--mode scripted|live] [--suite all|memory|agent-loop|publication|web-safety|memory-bench|live]
               [--dataset <path.jsonl>] [--case <id>] [--tag <tag>]
               [--judge none|live] [--out <dir>] [--json]
  bun run eval --list
  bun run eval compare --baseline <dir|results.jsonl> --candidate <dir|results.jsonl>
                       [--fail-if-drop pass_rate=0.05] [--fail-if-drop suite:memory=0]`;

function readFlag(args: string[], i: number, name: string): string {
  const value = args[i + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`参数 ${name} 缺少取值`);
  }
  return value;
}

function loadLiveConfig(judge: boolean): LiveConfig {
  const {
    CATTT_EVAL_BASE_URL: baseUrl,
    CATTT_EVAL_API_KEY: key,
    CATTT_EVAL_SMART_MODEL: smart,
    CATTT_EVAL_FAST_MODEL: fast,
  } = process.env;
  if (!baseUrl || !key || !smart || !fast) {
    throw new Error(
      "缺少环境变量：请设置 CATTT_EVAL_BASE_URL、CATTT_EVAL_API_KEY、CATTT_EVAL_SMART_MODEL、CATTT_EVAL_FAST_MODEL",
    );
  }
  return { baseUrl, key, smart, fast, judge };
}

async function main() {
  const raw = process.argv.slice(2);
  if (raw[0] === "--help" || raw[0] === "-h") {
    console.log(USAGE);
    return;
  }

  if (raw[0] === "compare") {
    let baseline = "";
    let candidate = "";
    const gates: string[] = [];
    for (let i = 1; i < raw.length; i++) {
      const arg = raw[i]!;
      if (arg === "--baseline") {
        baseline = readFlag(raw, i, arg);
        i++;
      } else if (arg === "--candidate") {
        candidate = readFlag(raw, i, arg);
        i++;
      } else if (arg === "--fail-if-drop") {
        gates.push(readFlag(raw, i, arg));
        i++;
      } else {
        throw new Error(`未知参数：${arg}`);
      }
    }
    if (!baseline || !candidate) {
      throw new Error("compare 需要同时提供 --baseline 和 --candidate");
    }
    process.exitCode = await compareRuns(baseline, candidate, gates);
    return;
  }

  const args = raw[0] === "run" ? raw.slice(1) : raw;
  let mode: EvalMode = "scripted";
  const suites: string[] = [];
  const datasetPaths: string[] = [];
  const caseIds: string[] = [];
  const tags: string[] = [];
  let judge = false;
  let outDir = "";
  let jsonOut = false;
  let listOnly = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--mode") {
      const value = readFlag(args, i, arg);
      if (value !== "scripted" && value !== "live") {
        throw new Error(`无效模式：${value}`);
      }
      mode = value;
      i++;
    } else if (arg === "--suite") {
      suites.push(...readFlag(args, i, arg).split(","));
      i++;
    } else if (arg === "--dataset") {
      datasetPaths.push(...readFlag(args, i, arg).split(","));
      i++;
    } else if (arg === "--case") {
      caseIds.push(...readFlag(args, i, arg).split(","));
      i++;
    } else if (arg === "--tag") {
      tags.push(...readFlag(args, i, arg).split(","));
      i++;
    } else if (arg === "--judge") {
      const value = readFlag(args, i, arg);
      if (value !== "none" && value !== "live") {
        throw new Error(`无效裁判模式：${value}`);
      }
      judge = value === "live";
      i++;
    } else if (arg === "--out") {
      outDir = readFlag(args, i, arg);
      i++;
    } else if (arg === "--json") {
      jsonOut = true;
    } else if (arg === "--list") {
      listOnly = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  const pool = datasetPaths.length
    ? datasetPaths.flatMap((file) =>
        benchmarkCasesToEvalCases(loadBenchmarkFile(file), mode),
      )
    : allEvalCases;

  if (listOnly) {
    for (const c of pool) {
      console.log(
        `${c.mode.padEnd(8)} ${c.suite.padEnd(13)} ${c.id.padEnd(48)} [${c.tags.join(",")}] ${c.title}`,
      );
    }
    return;
  }

  if (judge && mode !== "live") {
    throw new Error("--judge live 仅能在 --mode live 下启用");
  }

  const selected = selectCases(pool, { mode, suites, caseIds, tags });
  if (!selected.length) {
    throw new Error("未匹配到任何评测用例，请检查 --mode / --suite / --case / --tag");
  }

  const live = mode === "live" ? loadLiveConfig(judge) : undefined;
  const { results, summary } = await runEval(selected, {
    mode,
    live,
    onCaseDone: jsonOut
      ? undefined
      : (row) => {
          const mark = row.passed ? "PASS" : "FAIL";
          const line = `${mark} [${row.suite}] ${row.case_id} (${row.latency_ms}ms) ${row.title}`;
          if (row.passed) console.log(line);
          else {
            console.error(line);
            if (row.error) console.error(`  error: ${row.error}`);
            for (const s of row.scorers.filter((x) => !x.passed)) {
              console.error(
                `  scorer ${s.name}${s.detail ? `: ${s.detail}` : ""}`,
              );
            }
          }
        },
  });

  if (outDir) {
    await writeRunArtifacts(outDir, results, summary);
  }

  if (jsonOut) {
    console.log(JSON.stringify({ summary, results }, null, 2));
  } else {
    const rate =
      summary.overall.pass_rate === null
        ? "—"
        : `${(summary.overall.pass_rate * 100).toFixed(1)}%`;
    const suiteLine = Object.entries(summary.by_suite)
      .map(([name, b]) => `${name}=${b.passed}/${b.total}`)
      .join(" ");
    const metricLine = summary.retrieval_metrics
      ? ` | hit@k=${summary.retrieval_metrics.hit_at_k === null ? "—" : (summary.retrieval_metrics.hit_at_k * 100).toFixed(1) + "%"} mrr=${summary.retrieval_metrics.mrr === null ? "—" : summary.retrieval_metrics.mrr.toFixed(3)} leak_free=${summary.retrieval_metrics.leak_free_rate === null ? "—" : (summary.retrieval_metrics.leak_free_rate * 100).toFixed(1) + "%"}`
      : "";
    console.log(
      `${summary.overall.passed}/${summary.overall.total} (${rate}) | ${suiteLine}${metricLine} | avg=${summary.overall.avg_latency_ms}ms p95=${summary.overall.p95_latency_ms}ms` +
        (summary.total_tokens.total_tokens
          ? ` | tokens=${summary.total_tokens.total_tokens}`
          : ""),
    );
    if (outDir) console.log(`报告已写入：${outDir}`);
  }

  if (summary.overall.failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  console.error(USAGE);
  process.exitCode = 2;
});
