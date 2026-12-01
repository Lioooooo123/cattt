import type { SqlDriver } from "./driver";
import { DomainError } from "../types";
import { assertViewer, conversationGate } from "../context/visibility";
export function conversation(
  db: SqlDriver,
  viewerMemberId: string,
  id: string,
) {
  const v = { viewerMemberId, scope: "dm" } as const;
  assertViewer(db, v);
  const gate = conversationGate(v);
  const c = db.queryOne<{
    id: string;
    kind: "group" | "dm";
    owner_member_id: string | null;
    status: string;
    pending_followup: number;
  }>("SELECT * FROM conversations c WHERE id=? AND " + gate.sql, [
    id,
    ...gate.args,
  ]);
  if (!c) throw new DomainError("forbidden");
  return c;
}
