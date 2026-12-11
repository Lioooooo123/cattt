import { z } from "zod";

export type EvalMode = "scripted" | "live";
export type EvalSuiteName =
  | "memory"
  | "agent-loop"
  | "publication"
  | "web-safety"
  | "life"
  | "memory-bench"
  | "live";

export interface CaseMetrics {
  hit_at_k?: number;
  complete_at_k?: number;
  mrr?: number;
  leak_free?: number;
}

export interface ScorerResult {
  name: string;
  passed: boolean;
  detail?: string;
  score?: number;
}

export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
}

export interface EvalTrace {
  system?: string;
  reply?: string;
  toolCalls?: Array<{ name: string; args?: unknown }>;
  rounds?: number;
  extractedCount?: number;
  recalledIds?: string[];
  extra?: Record<string, unknown>;
}

export interface CaseOutput {
  scorers: ScorerResult[];
  usage?: TokenUsage;
  metrics?: CaseMetrics;
  trace?: EvalTrace;
}

export interface LiveConfig {
  baseUrl: string;
  key: string;
  smart: string;
  fast: string;
  judge: boolean;
}

export interface EvalCase {
  id: string;
  suite: EvalSuiteName;
  title: string;
  tags: string[];
  mode: EvalMode;
  requiresJudge?: boolean;
  run: (ctx: { live?: LiveConfig }) => Promise<CaseOutput> | CaseOutput;
}

export const evalResultSchema = z.object({
  case_id: z.string().min(1),
  suite: z.string().min(1),
  title: z.string().min(1),
  mode: z.enum(["scripted", "live"]),
  tags: z.array(z.string()),
  passed: z.boolean(),
  latency_ms: z.number().nonnegative(),
  usage: z
    .object({
      prompt_tokens: z.number().int().nonnegative(),
      completion_tokens: z.number().int().nonnegative(),
    })
    .optional(),
  metrics: z
    .object({
      complete_at_k: z.number().min(0).max(1).optional(),
      hit_at_k: z.number().min(0).max(1).optional(),
      mrr: z.number().min(0).max(1).optional(),
      leak_free: z.number().min(0).max(1).optional(),
    })
    .optional(),
  scorers: z.array(
    z.object({
      name: z.string().min(1),
      passed: z.boolean(),
      detail: z.string().optional(),
      score: z.number().optional(),
    }),
  ),
  error: z.string().optional(),
  trace: z.record(z.string(), z.unknown()).optional(),
});

export type EvalResult = z.infer<typeof evalResultSchema>;

export interface BucketSummary {
  total: number;
  passed: number;
  failed: number;
  pass_rate: number | null;
  avg_latency_ms: number;
  p95_latency_ms: number;
}

export interface RetrievalMetricsSummary {
  recall_cases: number;
  hit_at_k: number | null;
  complete_at_k: number | null;
  mrr: number | null;
  privacy_cases: number;
  leak_free_rate: number | null;
}

export interface EvalSummary {
  generated_at: string;
  models?: Pick<LiveConfig, "smart" | "fast" | "judge">;
  mode: EvalMode;
  overall: BucketSummary;
  by_suite: Record<string, BucketSummary>;
  by_tag: Record<string, BucketSummary>;
  retrieval_metrics?: RetrievalMetricsSummary;
  total_tokens: TokenUsage & { total_tokens: number };
}

export function check(
  name: string,
  passed: boolean,
  detail?: string,
  score?: number,
): ScorerResult {
  return detail === undefined && score === undefined
    ? { name, passed }
    : { name, passed, ...(detail !== undefined ? { detail } : {}), ...(score !== undefined ? { score } : {}) };
}
