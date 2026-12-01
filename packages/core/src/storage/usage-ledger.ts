import type { SqlDriver } from "./driver";
import { type Clock, uuidv7 } from "../ids";
import { z } from "zod";
export type Category = "chat" | "memory" | "delegation" | "cat_diary";
export const usage = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
});
export function recordUsage(
  db: SqlDriver,
  clock: Clock,
  category: Category,
  model: string,
  raw: z.infer<typeof usage>,
) {
  const u = usage.parse(raw),
    now = clock.now(),
    id = uuidv7(clock);
  db.exec("INSERT INTO usage_ledger VALUES(?,?,?,?,?,?,?)", [
    id,
    new Date(now).toISOString().slice(0, 10),
    category,
    model,
    u.prompt_tokens,
    u.completion_tokens,
    now,
  ]);
  return id;
}

import { assertViewer } from "../context/visibility";
export function usageSummary(
  db: SqlDriver,
  viewer: string,
  days: number,
  now = Date.now(),
) {
  assertViewer(db, { scope: "dm", viewerMemberId: viewer });
  const start = new Date(
    now - (z.number().int().min(1).max(365).parse(days) - 1) * 86400000,
  )
    .toISOString()
    .slice(0, 10);
  const today = new Date(now).toISOString().slice(0, 10);
  const rows = db.query<{
    date_key: string;
    category: Category;
    prompt_tokens: number;
    completion_tokens: number;
  }>(
    "SELECT date_key,category,sum(prompt_tokens) prompt_tokens,sum(completion_tokens) completion_tokens FROM usage_ledger WHERE date_key BETWEEN ? AND ? GROUP BY date_key,category ORDER BY date_key,category",
    [start, today],
  );
  const limit =
    db.queryOne<{ n: number }>(
      "SELECT daily_bg_token_limit n FROM byok_configs",
    )?.n ?? 200000;
  const used = rows.reduce(
    (sum, r) =>
      sum +
      (r.date_key === today && r.category !== "chat"
        ? r.prompt_tokens + r.completion_tokens
        : 0),
    0,
  );
  return { rows, remainingBackgroundTokens: Math.max(0, limit - used) };
}
