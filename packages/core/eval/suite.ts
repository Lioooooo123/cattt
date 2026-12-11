import { join } from "node:path";
import { expect } from "bun:test";
import {
  benchmarkCasesToEvalCases,
  loadBenchmarkFile,
} from "./datasets/loader";
import { scenario } from "./fixture";
import { agentLoopSuite } from "./suites/agent-loop";
import { lifeReminderSuite } from "./suites/life-reminders";
import { lifeExtractionSuite } from "./suites/life-extraction";
import { liveSuite } from "./suites/live";
import { memorySuite } from "./suites/memory";
import { publicationSuite } from "./suites/publication";
import { webSafetySuite } from "./suites/web-safety";
import type { EvalCase } from "./types";

export { scenario };

const BUILTIN_DATASET_FILES = [
  "memory-bench.jsonl",
  "updates-and-abstention.jsonl",
  "privacy-contextual.jsonl",
  "agent-tools-bench.jsonl",
  "household-contrast.jsonl",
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
  ...webSafetySuite,
  ...memoryBenchScriptedSuite,
  ...lifeExtractionSuite("scripted"),
  ...lifeReminderSuite,
];

export const allEvalCases: EvalCase[] = [
  ...scriptedEvalCases,
  ...liveSuite,
  ...memoryBenchLiveSuite,
  ...lifeExtractionSuite("live"),
];

function wrapCase(pool: readonly EvalCase[], id: string): () => Promise<void> {
  const item = pool.find((c) => c.id === id);
  if (!item) throw new Error(`missing eval case: ${id}`);
  return async () => {
    const output = await item.run({});
    const failed = output.scorers.filter((s) => !s.passed);
    expect(failed).toEqual([]);
  };
}

// 保持向后兼容（供 packages/core/test/memory.test.ts 直接引入运行全部 9 项红线）
export const cases: Record<string, () => void | Promise<void>> = {
  "三空间 SQL 隔离": wrapCase(memorySuite, "memory.three-space-isolation"),
  双主语同槽位共同进入预算: wrapCase(memorySuite, "memory.dual-subject-pairing"),
  授权与手动撤回即时失效: wrapCase(memorySuite, "memory.revoke-and-manual-delete"),
  画像与扩展词隐式关联: wrapCase(memorySuite, "memory.profile-and-search-terms"),
  "过期、改口与手动锁": wrapCase(memorySuite, "memory.supersede-manual-lock-expiry"),
  回避话题查询零外发: wrapCase(webSafetySuite, "web.boundary-query-zero-outbound"),
  网页中的链接不能授权下一次外发: wrapCase(
    webSafetySuite,
    "web.untrusted-link-cannot-authorize-fetch",
  ),
  网页不能授权转告: wrapCase(webSafetySuite, "web.cannot-authorize-relay"),
  联网配额耗尽零外发: wrapCase(webSafetySuite, "web.quota-exhaustion-zero-outbound"),
};

import {
  claimTriage,
  applyTriage,
  recordPartnerAction,
} from "../src/household/triage";
import { setProactive } from "../src/household/attention";
cases["一天五次伴侣动作，团子最多主动开口一次"] = async () => {
  const { db, clock, dm } = scenario();
  clock.time = 7200000;
  setProactive(db, clock.now(), "B", true);
  for (let i = 0; i < 5; i++)
    recordPartnerAction(db, clock, {
      memberId: "B",
      dedupeKey: String(i),
      payload: { type: "pet" },
    });
  const batch = claimTriage(db, clock, "five");
  const decisions = batch.map((e) => ({
    eventId: e.id,
    decision: "speak",
    reason: "互动",
    draft: "来院子坐坐吗？",
  }));
  applyTriage(db, clock, "five", decisions);
  applyTriage(db, clock, "five", decisions);
  expect(
    db.query("SELECT id FROM messages WHERE conversation_id=?", [dm("B")]),
  ).toHaveLength(1);
  db.close();
};
