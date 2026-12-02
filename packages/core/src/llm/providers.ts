import { z } from "zod";
import { usage } from "../storage/usage-ledger";

export type Thinking = "off" | "low";
export type ProviderId = "deepseek" | "openrouter" | "openai" | "gemini" | "custom";
export type ModelUsage = { prompt: number; completion: number; cacheHit?: number };
export interface ProviderProfile {
  id: ProviderId;
  defaults: { baseUrl?: string; smart?: string; fast?: string };
  requestExtras(options: { thinking: Thinking; model: string }): Record<string, unknown>;
  reasoningPassback: boolean;
  toolSchema: typeof sanitizeTools;
  usage(raw: unknown): ModelUsage;
  search?: "deepseek";
}

// zod 的 toJSONSchema 会带 $schema；OpenAI 容忍，但部分兼容服务商会拒收，发送前去掉。
function sanitizeTools(tools: unknown[] | undefined) {
  return tools?.map((tool) => {
    const t = tool as { function?: { parameters?: Record<string, unknown> } };
    if (!t.function?.parameters) return tool;
    const { $schema: _drop, ...parameters } = t.function.parameters;
    return { ...t, function: { ...t.function, parameters } };
  });
}

const deepseekUsage = usage.extend({ prompt_cache_hit_tokens: z.number().int().nonnegative().optional() });
function profile(id: ProviderId, defaults: ProviderProfile["defaults"]): ProviderProfile {
  return {
    id, defaults, reasoningPassback: false, requestExtras: () => ({}),
    toolSchema: sanitizeTools,
    usage(raw) {
      const u = usage.parse(raw);
      return { prompt: u.prompt_tokens, completion: u.completion_tokens };
    },
  };
}

export const providers: Record<ProviderId, ProviderProfile> = {
  deepseek: {
    ...profile("deepseek", { baseUrl: "https://api.deepseek.com", smart: "deepseek-v4-pro", fast: "deepseek-flash" }),
    requestExtras: ({ thinking }) => thinking === "off" ? { thinking: { type: "disabled" } }
      : { thinking: { type: "enabled" }, reasoning_effort: "low" },
    reasoningPassback: true,
    usage(raw) {
      const u = deepseekUsage.parse(raw);
      return { prompt: u.prompt_tokens, completion: u.completion_tokens,
        ...(u.prompt_cache_hit_tokens !== undefined && { cacheHit: u.prompt_cache_hit_tokens }) };
    },
    search: "deepseek",
  },
  openrouter: profile("openrouter", { baseUrl: "https://openrouter.ai/api/v1", smart: "openai/gpt-4.1", fast: "openai/gpt-4.1-mini" }),
  openai: profile("openai", { baseUrl: "https://api.openai.com/v1", smart: "gpt-4.1", fast: "gpt-4.1-mini" }),
  gemini: profile("gemini", { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", smart: "gemini-2.5-pro", fast: "gemini-2.5-flash" }),
  custom: profile("custom", {}),
};

export function providerForBaseUrl(baseUrl: string): ProviderId {
  const host = new URL(baseUrl).hostname;
  return (
    Object.values(providers).find(
      ({ defaults }) => defaults.baseUrl && new URL(defaults.baseUrl).hostname === host,
    )?.id ?? "custom"
  );
}
