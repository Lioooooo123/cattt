import { createClient, type Model } from "../src/agent/llm-client";
import type { LiveConfig, TokenUsage } from "./types";

export function trackModel(
  live: LiveConfig,
  slot: "smart" | "fast",
  usage: TokenUsage,
  options?: { maxOutputTokens?: number },
): {
  model: Model;
  calls: Array<{ name: string; args: unknown }>;
  getRounds: () => number;
  getSystem: () => string;
} {
  const calls: Array<{ name: string; args: unknown }> = [];
  let system = "";
  let rounds = 0;
  const inner = createClient({
    baseUrl: live.baseUrl,
    key: live.key,
    model: slot === "smart" ? live.smart : live.fast,
    maxOutputTokens: options?.maxOutputTokens ?? 1024,
    onUsage: (u) => {
      usage.prompt_tokens += u.prompt;
      usage.completion_tokens += u.completion;
    },
  });
  const model: Model = async (messages, opts) => {
    if (!rounds) system = messages.find((m) => m.role === "system")?.content ?? "";
    rounds++;
    const reply = await inner(messages, opts);
    for (const c of reply.calls) {
      let parsed: unknown = c.function.arguments;
      try {
        parsed = JSON.parse(c.function.arguments);
      } catch {
        // 保留原始字符串便于排障
      }
      calls.push({ name: c.function.name, args: parsed });
    }
    return reply;
  };
  return { model, calls, getRounds: () => rounds, getSystem: () => system };
}

export function requireLive(live?: LiveConfig): LiveConfig {
  if (!live) throw new Error("live 模式需要配置 CATTT_EVAL_* 环境变量");
  return live;
}
