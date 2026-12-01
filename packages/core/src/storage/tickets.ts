import { appendEvent } from "../sync";
import type { SqlDriver } from "./driver";
import { type Clock, uuidv7 } from "../ids";
import { type SourceRef, DomainError } from "../types";
import { assertViewer } from "../context/visibility";
export function dispatchTicket(
  db: SqlDriver,
  clock: Clock,
  t: {
    creator: string;
    target: string;
    kind: "delegation" | "relay" | "reminder" | "cat_diary";
    sources: SourceRef[];
    urgent?: boolean;
  },
) {
  return db.transaction(() => {
    assertViewer(db, { viewerMemberId: t.creator, scope: "dm" });
    if (
      !db.queryOne(
        "SELECT 1 FROM conversations WHERE id=? AND status='active' AND (kind='group' OR owner_member_id=? OR ?='relay')",
        [t.target, t.creator, t.kind],
      )
    )
      throw new DomainError("invalid");
    const sources = t.sources.map((ref) => {
      if (ref.type !== "memory" || ref.rev !== undefined) return ref;
      const row = db.queryOne<{ updated_at: number }>(
        "SELECT updated_at FROM memories WHERE id=?",
        [ref.id],
      );
      return { ...ref, rev: row?.updated_at ?? -1 };
    });
    const id = uuidv7(clock),
      runId = uuidv7(clock),
      now = clock.now();
    db.exec(
      "INSERT INTO tickets(id,kind,creator_member_id,target_conversation_id,status,spec_json,budget_json,source_refs_json,created_at,updated_at) VALUES(?,?,?,?,'running',?,'{}',?,?,?)",
      [
        id,
        t.kind === "cat_diary" ? "delegation" : t.kind,
        t.creator,
        t.target,
        JSON.stringify({
          urgent: t.urgent === true,
          artifact: t.kind === "cat_diary" ? "cat_diary" : "message",
        }),
        JSON.stringify(sources),
        now,
        now,
      ],
    );
    db.exec(
      "INSERT INTO ticket_runs(run_id,ticket_id,workflow_id,status,created_at,updated_at) VALUES(?,?,?,'dispatched',?,?)",
      [runId, id, runId, now, now],
    );
    appendEvent(db, now, "ticket", id, t.creator);
    return runId;
  });
}
