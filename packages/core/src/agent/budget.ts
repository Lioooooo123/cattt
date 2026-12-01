import type { SqlDriver } from "../storage/driver";
import type { Clock } from "../ids";
import { recordUsage, type Category, usage } from "../storage/usage-ledger";
// 后台调用预占输入及最大输出 token，结束时以供应商用量结算。
export function reserveBudget(
  db: SqlDriver,
  clock: Clock,
  category: Category,
  model: string,
  maximum: number,
) {
  if (!Number.isSafeInteger(maximum) || maximum <= 0)
    throw Error("无效调用预算");
  return db.transaction(() => {
    const date = new Date(clock.now()).toISOString().slice(0, 10);
    const used = db.queryOne<{ n: number }>(
      "SELECT coalesce(sum(prompt_tokens+completion_tokens),0) n FROM usage_ledger WHERE date_key=? AND category!='chat'",
      [date],
    )!.n;
    const limit =
      db.queryOne<{ daily_bg_token_limit: number }>(
        "SELECT daily_bg_token_limit FROM byok_configs WHERE id='default'",
      )?.daily_bg_token_limit ?? 200000;
    if (category !== "chat" && used + maximum > limit)
      return {
        allowed: false,
        reason: "daily_background_limit",
        used,
        limit,
      } as const;
    const id = recordUsage(db, clock, category, model, {
      prompt_tokens: maximum,
      completion_tokens: 0,
    });
    return { allowed: true, id } as const;
  });
}
export function settleBudget(
  db: SqlDriver,
  id: string,
  prompt: number,
  completion: number,
) {
  usage.parse({ prompt_tokens: prompt, completion_tokens: completion });
  db.exec(
    "UPDATE usage_ledger SET prompt_tokens=?,completion_tokens=? WHERE id=?",
    [prompt, completion, id],
  );
}

import { createClient, type ClientConfig, type Model } from "./llm-client";
export class BudgetExceeded extends Error {
  readonly code = "daily_background_limit";
  constructor(
    readonly used: number,
    readonly limit: number,
  ) {
    super("已达到后台每日用量上限");
  }
}
export function meteredClient(
  db: SqlDriver,
  clock: Clock,
  category: Category,
  config: ClientConfig & { maxOutputTokens: number },
): Model {
  return async (messages, signal, delta) => {
    signal.throwIfAborted();
    // 以请求 UTF-8 字节数保守预留输入，输出上限随同请求提交给模型。
    const inputBytes = new TextEncoder().encode(
      JSON.stringify({ messages, tools: config.tools }),
    ).length;
    const held = reserveBudget(
      db,
      clock,
      category,
      config.model,
      inputBytes + config.maxOutputTokens,
    );
    if (!held.allowed) throw new BudgetExceeded(held.used, held.limit);
    return createClient({
      ...config,
      onUsage: (u) => {
        settleBudget(db, held.id, u.prompt_tokens, u.completion_tokens);
        config.onUsage?.(u);
      },
    })(messages, signal, delta);
  };
}
