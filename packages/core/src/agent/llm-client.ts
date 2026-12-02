import { z } from "zod";
import { validateBaseUrl } from "../crypto/ssrf";
import { usage } from "../storage/usage-ledger";
import { DomainError } from "../types";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

async function* sse(
  body: ReadableStream<Uint8Array>,
  maxBytes = MAX_RESPONSE_BYTES,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  let dataSize = 0;
  let totalBytes = 0;
  function line(value: string): string | undefined {
    if (!value) {
      if (!data.length) {
        return;
      }
      const result = data.join("\n");
      data = [];
      dataSize = 0;
      return result;
    }
    if (value.startsWith("data:")) {
      dataSize += value.length + 1;
      if (dataSize > maxBytes) {
        throw new DomainError("model_error");
      }
      data.push(value.slice(5).replace(/^ /, ""));
    }
  }
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          throw new DomainError("model_error");
        }
      }
      buffer += decoder.decode(value, { stream: !done });
      if (buffer.length > maxBytes) {
        throw new DomainError("model_error");
      }
      let index: number;
      while ((index = buffer.search(/[\r\n]/)) !== -1) {
        if (!done && buffer[index] === "\r" && index === buffer.length - 1) {
          break;
        }
        const result = line(buffer.slice(0, index));
        const length =
          buffer[index] === "\r" && buffer[index + 1] === "\n" ? 2 : 1;
        buffer = buffer.slice(index + length);
        if (result !== undefined) {
          yield result;
        }
      }
      if (done) {
        break;
      }
    }
    if (buffer) {
      const result = line(buffer);
      if (result !== undefined) {
        yield result;
      }
    }
    if (data.length) {
      yield data.join("\n");
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

const fragment = z.object({
  index: z.number().int().nonnegative(),
  id: z.string().optional(),
  function: z
    .object({ name: z.string().optional(), arguments: z.string().optional() })
    .optional(),
});
const chunk = z.object({
  choices: z.array(
    z.object({
      delta: z
        .object({
          content: z.string().nullish(),
          tool_calls: z.array(fragment).optional(),
        })
        .optional(),
      finish_reason: z.string().nullish(),
    }),
  ),
  usage: usage.nullish(),
});
export type Call = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};
export type ChatMessage = {
  role: "assistant" | "user" | "system" | "tool";
  content: string;
  tool_calls?: Call[];
  tool_call_id?: string;
};
export type Model = (
  messages: ChatMessage[],
  signal: AbortSignal,
  delta: (text: string) => void,
) => Promise<{ text: string; calls: Call[] }>;
export interface ClientConfig {
  baseUrl: string;
  key: string;
  model: string;
  tools?: unknown[];
  testOrigins?: string[];
  maxOutputTokens?: number;
  /** 只验证鉴权与模型可达：输出被 max_tokens 截断（finish_reason=length）也算成功。 */
  probe?: boolean;
  maxResponseBytes?: number;
  requestTimeoutMs?: number;
  fetcher?: (url: string, init: RequestInit) => Promise<Response>;
  onUsage?: (data: z.infer<typeof usage>) => void;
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

// 自定义端点可能返回很大的错误体：最多读 2KB 再取消，避免整块缓冲。
async function errorExcerpt(response: Response, maxBytes = 2048) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      chunks.push(value.subarray(0, maxBytes - size));
      size += Math.min(value.byteLength, maxBytes - size);
    }
  } catch {
    // 读不到错误体不影响按状态码分类。
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength; }
  return new TextDecoder().decode(bytes).slice(0, 300);
}

export function createClient(config: ClientConfig): Model {
  const tools = sanitizeTools(config.tools);
  const url =
    validateBaseUrl(config.baseUrl, config.testOrigins) + "/chat/completions";
  const maxBytes = config.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  const timeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  // DeepSeek V4 默认开思考：小 max_tokens 会被推理耗尽，带 tools 时还要求回传 reasoning_content。
  // 我们不展示思维链，直接关掉，省延迟和费用。
  const disableThinking = new URL(url).hostname === "api.deepseek.com";
  const okFinish = config.probe ? ["stop", "tool_calls", "length"] : ["stop", "tool_calls"];
  return async (messages, signal, delta) => {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onParentAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const response = await (config.fetcher ?? fetch)(url, {
        method: "POST",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Authorization: "Bearer " + config.key,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messages,
          model: config.model,
          tools,
          max_tokens: config.maxOutputTokens,
          stream: true,
          stream_options: { include_usage: true },
          ...(disableThinking ? { thinking: { type: "disabled" } } : {}),
        }),
      });
      if (!response.ok || !response.body) {
        // 只记状态码和脱敏后的错误摘要，便于在 Worker 日志里定位服务商拒绝原因。
        const detail = (await errorExcerpt(response)).split(config.key).join("****");
        console.error("model_http_error", response.status, config.model, detail);
        if (response.status === 401 || response.status === 403)
          throw new DomainError("byok_unauthorized");
        if (response.status === 402)
          throw new DomainError("byok_quota_exceeded");
        if (response.status === 429)
          throw new DomainError("model_rate_limited");
        throw new DomainError("model_error");
      }
      const calls = new Map<number, Call>();
      let text = "",
        finished = false;
      for await (const data of sse(response.body, maxBytes)) {
        signal.throwIfAborted();
        if (timedOut) throw new DomainError("model_error");
        if (data === "[DONE]") break;
        const event = chunk.parse(JSON.parse(data));
        if (event.usage) config.onUsage?.(event.usage);
        const choice = event.choices[0];
        if (!choice) continue;
        if (choice.finish_reason)
          finished = okFinish.includes(choice.finish_reason);
        const part = choice.delta?.content;
        if (part) {
          text += part;
          delta(part);
        }
        for (const f of choice.delta?.tool_calls ?? []) {
          const call = calls.get(f.index) ?? {
            id: "",
            type: "function",
            function: { name: "", arguments: "" },
          };
          call.id += f.id ?? "";
          call.function.name += f.function?.name ?? "";
          call.function.arguments += f.function?.arguments ?? "";
          calls.set(f.index, call);
        }
      }
      signal.throwIfAborted();
      if (timedOut || !finished) throw new DomainError("model_error");
      return { text, calls: [...calls.values()] };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof DomainError) throw error;
      throw new DomainError("model_error");
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onParentAbort);
    }
  };
}
