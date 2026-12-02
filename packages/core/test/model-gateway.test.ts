import { expect, test } from "bun:test";
import { scenario } from "../eval/suite";
import { createClient, type ChatMessage } from "../src/agent/llm-client";
import { createModelGateway } from "../src/llm/gateway";
import { configureByok } from "../src/storage/byok-configs";

const options = { signal: new AbortController().signal, delta: () => {} };
const finished = 'data: {"choices":[{"finish_reason":"stop"}]}\n\n';

test("同一代理端点按档案处理思考、历史与缓存用量", async () => {
  const messages: ChatMessage[] = [{ role: "assistant", content: "", reasoning_content: "前一轮" }];
  for (const provider of ["deepseek", "openai", "openrouter", "gemini", "custom"] as const) {
    for (const thinking of ["off", "low"] as const) {
      let body: unknown, usage: unknown;
      const model = createClient({
        provider, thinking, key: "k", baseUrl: "https://example.org", model: "m",
        onUsage: (value) => { usage = value; },
        fetcher: async (_, init) => {
          body = JSON.parse(String(init.body));
          return new Response('data: {"choices":[{"delta":{"reasoning_content":"想"}}]}\n\ndata: {"choices":[{"delta":{"reasoning_content":"法"}}],"usage":{"prompt_tokens":5,"completion_tokens":2,"prompt_cache_hit_tokens":0}}\n\n' + finished);
        },
      });
      const reply = await model(messages, options);
      expect(reply.reasoning).toBe("想法");
      expect(reply.text).toBe("");
      const deepseek = provider === "deepseek";
      expect(body).toMatchObject({ messages: deepseek ? messages : [{ role: "assistant", content: "" }] });
      if (!deepseek) expect(JSON.stringify(body)).not.toContain("reasoning_content");
      if (deepseek) expect(body).toHaveProperty("thinking.type", thinking === "off" ? "disabled" : "enabled");
      else expect(body).not.toHaveProperty("thinking");
      if (deepseek && thinking === "low") expect(body).toHaveProperty("reasoning_effort", "low");
      else expect(body).not.toHaveProperty("reasoning_effort");
      expect(usage).toEqual({ prompt: 5, completion: 2, ...(deepseek ? { cacheHit: 0 } : {}) });
    }
  }
});

test("同一 Model 每次解封当前密钥并按本轮工具预留", async () => {
  const { db, clock } = scenario();
  try {
    const kek = new Uint8Array(32).fill(1);
    const keys: string[] = [];
    const model = createModelGateway({ db, clock, kek, fetcher: async (_, init) => {
      keys.push(new Headers(init.headers).get("authorization")!);
      return new Response(finished);
    }}).model({ slot: "fast", purpose: "memory", thinking: "off", maxOutputTokens: 64 });
    for (const [i, tools] of [undefined, [{ type: "function", function: { name: "查询" } }]].entries()) {
      await configureByok(db, clock, "A", kek, {
        provider: "custom", baseUrl: "https://example.org", smart: "s", fast: "f" + i, key: "key" + i,
      });
      await model([], { ...options, tools });
      expect(db.queryOne<{prompt_tokens: number}>("SELECT prompt_tokens FROM usage_ledger WHERE model=?", ["f" + i])?.prompt_tokens)
        .toBe(64 + new TextEncoder().encode(JSON.stringify({ messages: [], tools })).length);
    }
    expect(keys).toEqual(["Bearer key0", "Bearer key1"]);
  } finally { db.close(); }
});
