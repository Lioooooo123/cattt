import type { SqlDriver } from "./driver";
export function cachedProfile(db: SqlDriver, scope: string, now: number) {
  return db.queryOne<{ content_md: string }>(
    "SELECT content_md FROM profile_cards WHERE scope_key=? AND dirty=0 AND (source_watermark=0 OR source_watermark>?)",
    [scope, now],
  );
}
export function storeProfile(
  db: SqlDriver,
  scope: string,
  content: string,
  nextExpiry: number,
  now: number,
) {
  db.exec("INSERT OR REPLACE INTO profile_cards VALUES(?,?,?,0,?)", [
    scope,
    content,
    nextExpiry,
    now,
  ]);
}
