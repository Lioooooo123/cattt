import type { SqlDriver } from "./driver";
export function activeMembers(db: SqlDriver) {
  return db.query<{ id: string; nickname: string }>(
    "SELECT id,nickname FROM members WHERE left_at IS NULL ORDER BY joined_at,id",
  );
}
