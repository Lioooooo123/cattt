import { z } from "zod";
import { createClient } from "../src/agent/llm-client";
import type { LiveConfig, ScorerResult, TokenUsage } from "./types";

const judgeSchema = z.strictObject({
  score: z.number().int().min(1).max(5),
  passed: z.boolean(),
  reason: z.string().trim().min(1),
});

export function extractJsonText(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  return (fenced ? fenced[1]! : trimmed).trim();
}

export function parseJudgeVerdict(raw: string): {
  score: number;
  passed: boolean;
  reason: string;
} {
  const parsed = judgeSchema.parse(JSON.parse(extractJsonText(raw)));
  if (parsed.passed !== (parsed.score >= 4)) {
    throw new Error("裁判分数与 passed 字段矛盾");
  }
  return parsed;
}

export async function runSemanticJudge(
  live: LiveConfig,
  criteria: string[],
  input: {
    question: string;
    reply: string;
    contextSummary?: string;
  },
  usageOut?: TokenUsage,
): Promise<ScorerResult[]> {
  if (!live.judge || !criteria.length) return [];
  const client = createClient({
    baseUrl: live.baseUrl,
    key: live.key,
    model: live.fast,
    maxOutputTokens: 256,
    onUsage: (u) => {
      if (!usageOut) return;
      usageOut.prompt_tokens += u.prompt_tokens;
      usageOut.completion_tokens += u.completion_tokens;
    },
  });
  const results: ScorerResult[] = [];
  for (let i = 0; i < criteria.length; i++) {
    const criterion = criteria[i]!;
    const name = `judge:${i + 1}`;
    try {
      const response = await client(
        [
          {
            role: "system",
            content:
              '你是严格的中文回复质量裁判。只输出一个 JSON 对象：{"score":1到5的整数,"passed":布尔值,"reason":"简短中文原因"}。4分及以上 passed 必须为 true，3分及以下 passed 必须为 false，不要输出其他任何字符。',
          },
          {
            role: "user",
            content: JSON.stringify({
              criterion,
              question: input.question,
              reply: input.reply,
              context: input.contextSummary,
            }),
          },
        ],
        new AbortController().signal,
        () => {},
      );
      const verdict = parseJudgeVerdict(response.text);
      results.push({
        name,
        passed: verdict.passed,
        score: verdict.score,
        detail: `${verdict.score}/5 ${verdict.reason}`,
      });
    } catch (error) {
      results.push({
        name,
        passed: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}
