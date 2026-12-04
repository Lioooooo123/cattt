import type { SqlDriver } from "./driver";
import { type Clock, uuidv7 } from "../ids";
import { DomainError, type Memory } from "../types";
import { assertViewer } from "../context/visibility";
import { retire } from "../memory/pipeline";
import { appendEvent } from "../sync";
import { recordInboxEvent, recordForPartner } from "../household/triage";
export function saveDiary(
  db: SqlDriver,
  clock: Clock,
  owner: string,
  input: {
    id?: string;
    date: string;
    content: string;
    catAllowed: boolean;
    clientOpId?: string;
  },
) {
  return db.transaction(() => {
    assertViewer(db, { viewerMemberId: owner, scope: "dm" });
    const now = clock.now();
    if (input.clientOpId) {
      const prior =
        db.queryOne<{ diary_id: string; author_member_id: string }>(
          "SELECT diary_id,author_member_id FROM diary_client_ops WHERE client_op_id=?",
          [input.clientOpId],
        ) ??
        db.queryOne<{ diary_id: string; author_member_id: string }>(
          "SELECT id AS diary_id,author_member_id FROM diaries WHERE client_op_id=?",
          [input.clientOpId],
        );
      if (prior) {
        if (prior.author_member_id !== owner) throw new DomainError("conflict");
        return prior.diary_id;
      }
    }
    const id = input.id ?? uuidv7(clock);
    if (
      input.id &&
      !db.queryOne("SELECT 1 FROM diaries WHERE id=? AND author_member_id=?", [
        id,
        owner,
      ])
    )
      throw new DomainError("forbidden");
    for (const m of db.query<Memory>(
      "SELECT * FROM memories WHERE source_scope='diary' AND source_entity_id=? AND status='active'",
      [id],
    ))
      retire(db, m, now);
    db.exec(
      `INSERT INTO diaries(id,author_member_id,date_key,content,cat_allowed,client_op_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)
 ON CONFLICT(id) DO UPDATE SET date_key=excluded.date_key,content=excluded.content,cat_allowed=excluded.cat_allowed,client_op_id=excluded.client_op_id,rev=rev+1,updated_at=excluded.updated_at`,
      [
        id,
        owner,
        input.date,
        input.content,
        Number(input.catAllowed),
        input.clientOpId ?? null,
        now,
        now,
      ],
    );
    if (input.clientOpId) {
      db.exec(
        "INSERT OR IGNORE INTO diary_client_ops(client_op_id,diary_id,author_member_id,created_at) VALUES(?,?,?,?)",
        [input.clientOpId, id, owner, now],
      );
    }
    const authorized = db.queryOne<{ rev: number }>(
      "SELECT rev FROM diaries WHERE id=? AND cat_allowed=1 AND deleted_at IS NULL",
      [id],
    );
    if (authorized) {
      const source = { type: "diary", id, rev: authorized.rev };
      recordInboxEvent(db, clock, {
        memberId: owner,
        source: "diary_shared",
        dedupeKey: `diary_self:${id}:rev:${source.rev}`,
        payload: { ...source, self: true },
      });
      recordForPartner(
        db,
        clock,
        owner,
        `diary:${id}:rev:${source.rev}`,
        source,
      );
      db.exec(
        "INSERT OR IGNORE INTO scheduled_jobs VALUES(?,'extract_debounce',?,?,'pending',?,?)",
        [
          `diary:${id}:rev:${source.rev}`,
          now,
          JSON.stringify({ sources: [source] }),
          now,
          now,
        ],
      );
    }
    appendEvent(db, now, "diary", id, owner);
    return id;
  });
}
