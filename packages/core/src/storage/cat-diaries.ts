import type { SqlDriver } from "./driver";
import type { Clock } from "../ids";
import { uuidv7 } from "../ids";
import { appendEvent } from "../sync";
export function publishCatDiary(
  db: SqlDriver,
  clock: Clock,
  date: string,
  summary: string,
) {
  const id = uuidv7(clock);
  db.exec("INSERT INTO cat_diaries VALUES(?,?,?,'[]','[]',?)", [
    id,
    date,
    summary,
    clock.now(),
  ]);
  appendEvent(db, clock.now(), "cat_diary", id, null);
  return id;
}
