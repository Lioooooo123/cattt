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
