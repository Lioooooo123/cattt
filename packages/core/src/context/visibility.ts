import type { SqlDriver, SqlParam } from "../storage/driver";
import { DomainError, type View } from "../types";
export type Gate = { sql: string; args: SqlParam[] };
export function assertViewer(db: SqlDriver, view: View) {
  if (
    !db.queryOne("SELECT 1 FROM members WHERE id=? AND left_at IS NULL", [
      view.viewerMemberId,
    ])
  )
    throw new DomainError("forbidden");
}
export function memoryGate(view: View, now: number): Gate {
  const access =
    view.scope === "group"
      ? "m.relay_policy='shared'"
      : "(m.source_member_id=? OR m.relay_policy IN ('shared','attribute_only'))";
  return {
    sql:
      "m.status='active' AND (m.valid_until IS NULL OR m.valid_until>?) AND " +
      access,
    args: view.scope === "group" ? [now] : [now, view.viewerMemberId],
  };
}
export function conversationGate(view: View): Gate {
  const group =
    "(c.kind='group' AND EXISTS (SELECT 1 FROM sync_events e WHERE e.entity_type='conversation' AND e.entity_id=c.id AND e.owner_member_id=?))";
  return view.scope === "group"
    ? { sql: group, args: [view.viewerMemberId] }
    : {
        sql: "(" + group + " OR (c.kind='dm' AND c.owner_member_id=?))",
        args: [view.viewerMemberId, view.viewerMemberId],
      };
}
export function diaryGate(view: View): Gate {
  return view.scope === "group"
    ? { sql: "0", args: [] }
    : {
        sql: "d.author_member_id=? AND d.cat_allowed=1 AND d.deleted_at IS NULL",
        args: [view.viewerMemberId],
      };
}

export function assertMemoryProjection(
  view: View,
  now: number,
  row: {
    source_member_id: string;
    relay_policy: string;
    status: string;
    valid_until: number | null;
  },
) {
  const allowed =
    view.scope === "group"
      ? row.relay_policy === "shared"
      : row.source_member_id === view.viewerMemberId ||
        ["attribute_only", "shared"].includes(row.relay_policy);
  if (
    !allowed ||
    row.status !== "active" ||
    (row.valid_until !== null && row.valid_until <= now)
  )
    throw new DomainError("forbidden");
}
