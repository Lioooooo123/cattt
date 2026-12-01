import { z } from "zod";
import type { SqlDriver } from "../storage/driver";
import { extraction, type Memory } from "../types";
import { uuidv7, type Clock } from "../ids";
import { indexMemory } from "../storage/memories";
import { appendEvent } from "../sync";
export function isConfidential(text: string) {
  return /别告诉|别跟\s*(?:ta|他|她)\s*说|保密/i.test(text);
}
export type Evidence = { type: "diary" | "message"; id: string; rev: number };
export function sourceEvidence(db: SqlDriver, s: Evidence) {
  type Source = {
    content: string;
    owner: string;
    scope: "diary" | "dm" | "group";
  };
  return s.type === "diary"
    ? db.queryOne<Source>(
        "SELECT content,author_member_id owner,'diary' scope FROM diaries WHERE id=? AND rev=? AND cat_allowed=1 AND deleted_at IS NULL",
        [s.id, s.rev],
      )
    : db.queryOne<Source>(
        "SELECT m.content,m.sender_member_id owner,c.kind scope FROM messages m JOIN conversations c ON c.id=m.conversation_id JOIN members p ON p.id=m.sender_member_id AND p.left_at IS NULL WHERE m.id=? AND ?=1 AND m.status='done' AND m.sender_kind='member'",
        [s.id, s.rev],
      );
}
export function invalidate(
  db: SqlDriver,
  m: Memory,
  now: number,
  op: "upsert" | "delete",
) {
  if (["trait", "preference", "episode", "boundary"].includes(m.kind)) {
    const scopes =
      m.kind === "boundary" || m.relay_policy === "shared"
        ? "1"
        : m.relay_policy === "attribute_only"
          ? "scope_key LIKE 'dm:%'"
          : "scope_key=?";
    db.exec(
      "UPDATE profile_cards SET dirty=1,content_md='' WHERE " + scopes,
      scopes.includes("?") ? ["dm:" + m.source_member_id] : [],
    );
  }
  appendEvent(
    db,
    now,
    "memory",
    m.id,
    m.relay_policy === "shared" ? null : m.source_member_id,
    op,
  );
}
export function retire(
  db: SqlDriver,
  m: Memory,
  now: number,
  successor: string | null = null,
  manual = false,
) {
  db.exec(
    "UPDATE memories SET status=?,superseded_by=?,updated_at=?,is_manual=max(is_manual,?) WHERE id=?",
    [
      successor ? "superseded" : "retracted",
      successor,
      now,
      Number(manual),
      m.id,
    ],
  );
  indexMemory(db, m.id);
  invalidate(db, m, now, "delete");
}
function expireDue(db: SqlDriver, now: number) {
  const expired = db.query<Memory>(
    "SELECT * FROM memories WHERE status='active' AND valid_until<=?",
    [now],
  );
  for (const m of expired) {
    db.exec("UPDATE memories SET status='expired',updated_at=? WHERE id=?", [
      now,
      m.id,
    ]);
    indexMemory(db, m.id);
    invalidate(db, m, now, "delete");
  }
}
function scheduleExpiry(db: SqlDriver, now: number) {
  const row = db.queryOne<{ due: number | null }>(
    "SELECT min(valid_until) due FROM memories WHERE status='active' AND valid_until IS NOT NULL",
  );
  if (row?.due != null)
    db.exec(
      "INSERT OR REPLACE INTO scheduled_jobs VALUES('memory_expire','memory_expire',?,'{}','pending',?,?)",
      [row.due, now, now],
    );
  else db.exec("DELETE FROM scheduled_jobs WHERE id='memory_expire'");
}
export function expireMemories(db: SqlDriver, clock: Clock) {
  db.transaction(() => {
    const now = clock.now();
    expireDue(db, now);
    scheduleExpiry(db, now);
  });
}
export function applyExtraction(
  db: SqlDriver,
  clock: Clock,
  s: Evidence,
  raw: unknown,
) {
  const items = z.array(extraction).parse(raw);
  return db.transaction(() => {
    const src = sourceEvidence(db, s);
    const ids: string[] = [];
    if (!src) return ids;
    expireDue(db, clock.now());
    for (const item of items) {
      const predicate = item.predicate.normalize("NFKC").trim().toLowerCase();
      if (
        item.action === "NOOP" ||
        !src.content.normalize("NFKC").includes(item.quote.normalize("NFKC"))
      )
        continue;
      if (
        item.subject !== null &&
        !db.queryOne("SELECT id FROM members WHERE id=? AND left_at IS NULL", [
          item.subject,
        ])
      )
        continue;
      const slot = [predicate, item.subject, src.owner];
      if (
        db.queryOne(
          "SELECT 1 FROM memories WHERE predicate=? AND subject_member_id IS ? AND is_manual=1",
          [predicate, item.subject],
        )
      )
        continue;
      const target = item.action === "ADD" ? null : (item.targetId ?? null);
      const old = db.queryOne<Memory>(
        "SELECT * FROM memories WHERE predicate=? AND subject_member_id IS ? AND source_member_id=? AND status='active' AND (? IS NULL OR id=?) ORDER BY updated_at DESC LIMIT 1",
        [...slot, target, target],
      );
      if ((item.action !== "ADD" && !old) || (item.action === "ADD" && old))
        continue;
      const now = clock.now(),
        id = uuidv7(clock);
      if (old) retire(db, old, now, item.action === "SUPERSEDE" ? id : null);
      if (item.action === "RETRACT") continue;
      const policy =
        isConfidential(src.content) ||
        (src.scope !== "group" && item.kind === "boundary")
          ? "no_relay"
          : item.relay_policy;
      db.exec(
        `INSERT INTO memories(id,kind,subject_member_id,predicate,content,search_terms,source_scope,source_member_id,source_entity_id,source_rev,evidence_quote,relay_policy,valid_until,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          id,
          item.kind,
          item.subject,
          predicate,
          item.content,
          item.search_terms,
          src.scope,
          src.owner,
          s.id,
          s.rev,
          item.quote,
          policy,
          item.kind === "episode" ? now + 7 * 86400000 : null,
          now,
          now,
        ],
      );
      indexMemory(db, id);
      invalidate(
        db,
        db.queryOne<Memory>("SELECT * FROM memories WHERE id=?", [id])!,
        now,
        "upsert",
      );
      ids.push(id);
    }
    scheduleExpiry(db, clock.now());
    return ids;
  });
}
