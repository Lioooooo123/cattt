import type { SqlDriver } from "./driver";
import { indexed } from "../memory/tokenizer";
import type { Memory, View } from "../types";
import {
  assertViewer,
  assertMemoryProjection,
  memoryGate,
} from "../context/visibility";
export function visibleMemories(db: SqlDriver, view: View, now: number) {
  assertViewer(db, view);
  const gate = memoryGate(view, now);
  const rows = db.query<Memory>(
    "SELECT m.status,m.id,m.kind,m.predicate,m.content,m.search_terms,m.source_member_id,m.subject_member_id,m.relay_policy,m.valid_until,m.is_manual,m.updated_at FROM memories m WHERE " +
      gate.sql +
      " ORDER BY salience DESC,updated_at DESC,id",
    gate.args,
  );
  for (const row of rows) assertMemoryProjection(view, now, row);
  return rows;
}
export function indexMemory(db: SqlDriver, id: string) {
  db.exec("DELETE FROM memories_fts WHERE memory_id=?", [id]);
  const m = db.queryOne<Memory>(
    "SELECT * FROM memories WHERE id=? AND status='active'",
    [id],
  );
  if (m)
    db.exec("INSERT INTO memories_fts VALUES(?,?,?,?)", [
      id,
      indexed(m.predicate),
      indexed(m.search_terms),
      indexed(m.content),
    ]);
}
