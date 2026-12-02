import { z } from "zod";
import type { Clock } from "../ids";
import type { Model, ChatMessage } from "./llm-client";
export type Tool = { schema: z.ZodType; execute: (args: unknown) => unknown };
export async function runTurn(input: {
  model: Model;
  messages: ChatMessage[];
  definitions?: unknown[];
  tools: ReadonlyMap<string, Tool>;
  signal: AbortSignal;
  clock: Clock;
  delta: (text: string, offset: number) => void;
  flush: (content: string) => void;
  finish: (status: "done" | "failed" | "cancelled", content: string) => void;
}) {
  let content = "",
    bytes = 0,
    last = input.clock.now(),
    corrected = false;
  const history = [...input.messages],
    encoder = new TextEncoder();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (bytes) {
      input.flush(content);
      bytes = 0;
      last = input.clock.now();
    }
  }
  try {
    for (let round = 0; round < 5; round++) {
      input.signal.throwIfAborted();
      const reply = await input.model(history, {
        signal: input.signal,
        tools: round === 4 ? undefined : input.definitions,
        delta(text) {
          input.signal.throwIfAborted();
          const offset = content.length;
          content += text;
          input.delta(text, offset);
          bytes += encoder.encode(text).length;
          const remaining = 800 - (input.clock.now() - last);
          if (bytes >= 200 || remaining <= 0) flush();
          else timer ??= setTimeout(flush, remaining);
        },
      });
      input.signal.throwIfAborted();
      if (!reply.calls.length) {
        flush();
        input.finish("done", content);
        return content;
      }
      let batch;
      try {
        const ids = new Set<string>();
        batch = reply.calls.map((call) => {
          const tool = input.tools.get(call.function.name);
          if (!tool || !call.id || ids.has(call.id)) throw Error();
          ids.add(call.id);
          return {
            call,
            tool,
            args: tool.schema.parse(JSON.parse(call.function.arguments)),
          };
        });
      } catch {
        if (corrected) throw Error("工具参数校正失败");
        corrected = true;
        history.push({
          role: "user",
          content: "本轮工具请求参数无效，整批未执行。请按工具定义重新生成。",
        });
        continue;
      }
      history.push({
        role: "assistant",
        content: reply.text,
        tool_calls: reply.calls,
        reasoning_content: reply.reasoning,
      });
      for (const { call, tool, args } of batch) {
        input.signal.throwIfAborted();
        history.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify(await tool.execute(args)),
        });
      }
    }
    throw Error("已达到工具轮数上限");
  } catch (error) {
    flush();
    input.finish(input.signal.aborted ? "cancelled" : "failed", content);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
