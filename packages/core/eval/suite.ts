import { join } from "node:path";
import { expect } from "bun:test";
import {
  benchmarkCasesToEvalCases,
  loadBenchmarkFile,
} from "./datasets/loader";
import { scenario } from "./fixture";
import { agentLoopSuite } from "./suites/agent-loop";
import { liveSuite } from "./suites/live";
import { memorySuite } from "./suites/memory";
import { publicationSuite } from "./suites/publication";
import type { EvalCase } from "./types";

export { scenario };

const BUILTIN_DATASET_FILES = [
  "memory-bench.jsonl",
  "updates-and-abstention.jsonl",
  "privacy-contextual.jsonl",
  "agent-tools-bench.jsonl",
];

export const builtinBenchmarks = BUILTIN_DATASET_FILES.flatMap((file) =>
  loadBenchmarkFile(join(import.meta.dir, "datasets", file)),
);

export const memoryBenchScriptedSuite: EvalCase[] = benchmarkCasesToEvalCases(
  builtinBenchmarks,
  "scripted",
);

export const memoryBenchLiveSuite: EvalCase[] = benchmarkCasesToEvalCases(
  builtinBenchmarks,
  "live",
);

export const scriptedEvalCases: EvalCase[] = [
  ...memorySuite,
  ...agentLoopSuite,
  ...publicationSuite,
  ...memoryBenchScriptedSuite,
];

export const allEvalCases: EvalCase[] = [
  ...scriptedEvalCases,
  ...liveSuite,
  ...memoryBenchLiveSuite,
];

function runSyncCase(id: string): () => void {
  const item = memorySuite.find((c) => c.id === id);
  if (!item) throw new Error(`missing eval case: ${id}`);
  return () => {
    const output = item.run({});
    if (output instanceof Promise) {
      throw new Error(`case ${id} must be synchronous for legacy cases export`);
    }
    const failed = output.scorers.filter((s) => !s.passed);
    expect(failed).toEqual([]);
  };
}

// 保持向后兼容（供 packages/core/test/memory.test.ts 直接引入运行）
export const cases: Record<string, () => void> = {
  "三空间 SQL 隔离": runSyncCase("memory.three-space-isolation"),
  双主语同槽位共同进入预算: runSyncCase("memory.dual-subject-pairing"),
  授权与手动撤回即时失效: runSyncCase("memory.revoke-and-manual-delete"),
  画像与扩展词隐式关联: runSyncCase("memory.profile-and-search-terms"),
  "过期、改口与手动锁": runSyncCase("memory.supersede-manual-lock-expiry"),
};
