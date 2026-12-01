import { appendEvent } from "../sync";
import type { SqlDriver } from "./driver";
export function setSoul(
  db: SqlDriver,
  key: string,
  value: unknown,
  now: number,
) {
  db.transaction(() => {
    db.exec("INSERT OR REPLACE INTO soul_state VALUES(?,?,?)", [
      key,
      JSON.stringify(value),
      now,
    ]);
    appendEvent(db, now, "soul", key, null);
  });
}
export function getSoul(db: SqlDriver, key: string): unknown {
  const r = db.queryOne<{ value_json: string }>(
    "SELECT value_json FROM soul_state WHERE key=?",
    [key],
  );
  return r ? JSON.parse(r.value_json) : null;
}
