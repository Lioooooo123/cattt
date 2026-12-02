import type { SqlDriver } from "../storage/driver";

export const DAILY_WEB_LIMIT = 60;
export const TICKET_WEB_LIMIT = 8;

export function dailyWebCount(db: SqlDriver, now = Date.now()) {
  const day = 86400000;
  const start = Math.floor(now / day) * day;
  return db.queryOne<{ n: number }>(
    "SELECT count(*) n FROM web_requests WHERE created_at >= ? AND created_at < ?",
    [start, start + day],
  )!.n;
}
export function ticketWebCount(db: SqlDriver, ticketId: string) {
  return db.queryOne<{ n: number }>(
    "SELECT count(*) n FROM web_requests WHERE ticket_id = ?",
    [ticketId],
  )!.n;
}
