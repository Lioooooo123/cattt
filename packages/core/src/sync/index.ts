import type { SqlDriver } from "../storage/driver";
import {
  assertViewer,
  conversationGate,
  memoryGate,
} from "../context/visibility";
import { systemClock, type Clock } from "../ids";
import type { View } from "../types";
// 正文按当前权限和修订读取，避免历史 payload 留存已撤回的内容。
export function appendEvent(
  db: SqlDriver,
  now: number,
  type: string,
  id: string,
  owner: string | null,
  op: "upsert" | "delete" = "upsert",
) {
  db.exec(
    "INSERT INTO sync_events(entity_type,entity_id,op,visibility_scope,owner_member_id,payload_json,created_at) VALUES(?,?,?,?,?,'{}',?)",
    [type, id, op, owner === null ? "household" : "member_only", owner, now],
  );
}
type Event = {
  seq: number;
  entity_type: string;
  entity_id: string;
  op: "upsert" | "delete";
  owner_member_id: string | null;
};
function project(db: SqlDriver, v: View, e: Event, now: number) {
  const id = e.entity_id;
  switch (e.entity_type) {
    case "conversation": {
      const g = conversationGate(v);
      return db.queryOne(
        "SELECT c.* FROM conversations c WHERE c.id=? AND " + g.sql,
        [id, ...g.args],
      );
    }
    case "message": {
      const g = conversationGate(v);
      return db.queryOne(
        "SELECT m.* FROM messages m JOIN conversations c ON m.conversation_id=c.id WHERE m.id=? AND " +
          g.sql,
        [id, ...g.args],
      );
    }
    case "diary":
      return db.queryOne(
        "SELECT * FROM diaries WHERE id=? AND author_member_id=? AND deleted_at IS NULL",
        [id, v.viewerMemberId],
      );
    case "memory": {
      const g = memoryGate(v, now);
      return db.queryOne(
        "SELECT id,predicate,content,subject_member_id,source_member_id,relay_policy,is_manual FROM memories m WHERE id=? AND " +
          g.sql,
        [id, ...g.args],
      );
    }
    case "member":
      return db.queryOne(
        "SELECT id,nickname,role FROM members WHERE id=? AND left_at IS NULL",
        [id],
      );
    case "cat_diary":
      return db.queryOne("SELECT * FROM cat_diaries WHERE id=?", [id]);
    case "ticket":
      return db.queryOne(
        "SELECT id,kind,status,due_at FROM tickets WHERE id=? AND creator_member_id=?",
        [id, v.viewerMemberId],
      );
    case "soul":
      return db.queryOne("SELECT * FROM soul_state WHERE key=?", [id]);
    default:
      return null;
  }
}
export function pullSyncEvents(
  db: SqlDriver,
  viewerMemberId: string,
  afterSeq: number,
  limit: number,
  clock: Clock = systemClock,
) {
  const view: View = { viewerMemberId, scope: "dm" };
  assertViewer(db, view);
  const events = db.query<Event>(
    "SELECT * FROM sync_events WHERE seq>? AND (owner_member_id=? OR (visibility_scope='household' AND seq >= (SELECT max(seq) FROM sync_events WHERE entity_type='member' AND entity_id=? AND op='upsert' AND visibility_scope='household'))) ORDER BY seq LIMIT ?",
    [
      afterSeq,
      viewerMemberId,
      viewerMemberId,
      Math.min(500, Math.max(0, limit)),
    ],
  );
  const now = clock.now();
  return events.map((e) => {
    const payload = e.op === "delete" ? null : project(db, view, e, now);
    return {
      ...e,
      op: payload ? "upsert" : "delete",
      payload_json: JSON.stringify(payload),
    };
  });
}
