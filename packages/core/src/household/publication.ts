import { appendEvent } from "../sync";
import { z } from "zod";
import type { SqlDriver } from "../storage/driver";
import type { Clock } from "../ids";
import { DomainError, type SourceRef, type View } from "../types";
import { diaryGate, conversationGate, memoryGate } from "../context/visibility";
import { visibleMemories } from "../storage/memories";
import {
  blocked,
  boundaries,
  effectiveBoundaries,
  recall,
} from "../memory/recall";
import { isConfidential } from "../memory/pipeline";
import { insertMessage } from "../storage/messages";
import { publishCatDiary } from "../storage/cat-diaries";
import { activeMembers } from "../storage/members";
import { settings } from "./attention";
import { wrapUntrusted } from "../web/guard";
const reportSchema = z.strictObject({
  content: z.string().trim().min(1),
  diaryDate: z.iso.date().optional(),
});
export function readSource(
  db: SqlDriver,
  v: View,
  ref: SourceRef,
  now: number,
  relay: boolean,
) {
  if (ref.type === "memory") {
    const g = memoryGate(v, now);
    return db.queryOne<{ content: string }>(
      `SELECT predicate||' '||content||' '||search_terms content FROM memories m WHERE id=? AND updated_at=? AND ${g.sql}` +
        (relay ? " AND relay_policy!='no_relay'" : ""),
      [ref.id, ref.rev ?? -1, ...g.args],
    );
  }
  if (ref.type === "diary") {
    const g = diaryGate(v);
    return db.queryOne<{ content: string }>(
      "SELECT content FROM diaries d WHERE id=? AND rev=? AND " + g.sql,
      [ref.id, ref.rev ?? 1, ...g.args],
    );
  }
  if (ref.type === "web") {
    if (relay) return null;
    return db.queryOne<{ content: string }>(
      "SELECT c.markdown content FROM web_cache c WHERE c.id=? AND EXISTS(SELECT 1 FROM web_requests q WHERE q.cache_id=c.id AND q.member_id=?)",
      [ref.id, v.viewerMemberId],
    );
  }
  if (ref.type === "ticket") {
    if (relay) return null;
    return db.queryOne<{ content: string }>(
      "SELECT t.kind || ' ' || t.status || ' ' || coalesce(json_extract(t.spec_json,'$.content'),'') content FROM tickets t JOIN conversations c ON c.id=t.target_conversation_id WHERE t.id=? AND t.creator_member_id=? AND (c.kind='group' OR ?='dm')",
      [ref.id, v.viewerMemberId, v.scope],
    );
  }
  const g = conversationGate(v);
  return db.queryOne<{ content: string }>(
    "SELECT m.content FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=? AND m.status='done' AND " +
      g.sql,
    [ref.id, ...g.args],
  );
}
type Ticket = {
  creator_member_id: string;
  target_conversation_id: string;
  spec_json: string;
  source_refs_json: string;
  kind: string;
  status: string;
};
function publicationAllowed(
  db: SqlDriver,
  t: Ticket,
  v: View,
  now: number,
  report: z.infer<typeof reportSchema>,
  quota: number,
) {
  const spec = z
    .object({
      urgent: z.boolean().optional(),
      artifact: z.enum(["message", "cat_diary"]).optional(),
      origin: z.literal("triage").optional(),
    })
    .parse(JSON.parse(t.spec_json));
  if (spec.origin && !settings(db, t.creator_member_id)?.allow_proactive)
    return false;
  const refs: SourceRef[] = JSON.parse(t.source_refs_json);
  const relay = t.kind === "relay";
  if (
    t.status !== "running" ||
    Boolean(report.diaryDate) !== (spec.artifact === "cat_diary") ||
    (report.diaryDate && v.scope !== "group") ||
    (relay && !refs.length)
  )
    return false;
  const sourceView: View = { scope: "dm", viewerMemberId: t.creator_member_id };
  const recipients =
    v.scope === "dm" ? [v.viewerMemberId] : activeMembers(db).map((m) => m.id);
  const topics = new Set(boundaries(visibleMemories(db, sourceView, now)));
  for (const viewerMemberId of recipients) {
    for (const term of boundaries(
      visibleMemories(db, { scope: "dm", viewerMemberId }, now),
    ))
      topics.add(term);
    if (relay && !spec.urgent) {
      const used = db.queryOne<{ n: number }>(
        `SELECT count(*) n FROM ticket_runs r JOIN tickets t ON t.id=r.ticket_id
 WHERE t.kind='relay' AND r.status='completed' AND r.updated_at>=? AND EXISTS(SELECT 1 FROM json_each(r.report_json,'$.recipients') WHERE value=?)`,
        [Math.floor(now / 86400000) * 86400000, viewerMemberId],
      )!.n;
      if (used >= quota) return false;
    }
  }
  if (blocked(report.content, [...topics])) return false;
  for (const ref of refs) {
    const row = readSource(db, v, ref, now, relay);
    if (
      !row ||
      !readSource(db, sourceView, ref, now, relay) ||
      blocked(row.content, [...topics]) ||
      (relay && isConfidential(row.content))
    )
      return false;
  }
  return recipients;
}
export function submitWorkflowReport(
  db: SqlDriver,
  clock: Clock,
  runId: string,
  raw: unknown,
  quota = 3,
) {
  return db.transaction(() => {
    const run = db.queryOne<{
      ticket_id: string;
      status: string;
      published_message_id: string | null;
    }>("SELECT * FROM ticket_runs WHERE run_id=?", [runId]);
    if (!run) throw new DomainError("invalid");
    if (run.status !== "dispatched") return run.published_message_id;
    const report = reportSchema.parse(raw);
    const t = db.queryOne<Ticket>("SELECT * FROM tickets WHERE id=?", [
      run.ticket_id,
    ])!;
    const c = db.queryOne<{
      id: string;
      kind: "dm" | "group";
      owner_member_id: string | null;
    }>("SELECT * FROM conversations WHERE id=? AND status='active'", [
      t.target_conversation_id,
    ]);
    const now = clock.now(),
      v: View = {
        scope: c?.kind ?? "group",
        viewerMemberId: c?.owner_member_id ?? t.creator_member_id,
      };
    const recipients = c && publicationAllowed(db, t, v, now, report, quota);
    let published: string | null = null;
    if (c && recipients)
      published = report.diaryDate
        ? publishCatDiary(db, clock, report.diaryDate, report.content)
        : insertMessage(db, clock, c, null, report.content, "done", null, null)
            .id;
    db.exec(
      "UPDATE ticket_runs SET status=?,published_message_id=?,report_json=?,updated_at=? WHERE run_id=?",
      [
        published ? "completed" : "rejected",
        published,
        JSON.stringify({ recipients: recipients || [] }),
        now,
        runId,
      ],
    );
    db.exec("UPDATE tickets SET status=?,updated_at=? WHERE id=?", [
      published ? "published" : "failed",
      now,
      run.ticket_id,
    ]);
    appendEvent(db, now, "ticket", run.ticket_id, t.creator_member_id);
    return published;
  });
}

// Persist the exact evidence used by a workflow so publication checks it again.
export function workflowSnapshot(
  db: SqlDriver,
  clock: Clock,
  runId: string,
  diaryDate?: string,
) {
  const t = db.queryOne<
    Ticket & { id: string; owner_member_id: string | null }
  >(
    "SELECT t.*,c.owner_member_id FROM ticket_runs r JOIN tickets t ON r.ticket_id=t.id JOIN conversations c ON c.id=t.target_conversation_id AND c.status='active' JOIN members m ON m.id=t.creator_member_id AND m.left_at IS NULL WHERE r.run_id=? AND r.status='dispatched' AND t.status='running'",
    [runId],
  );
  if (!t) return null;
  const view: View = {
    scope: t.owner_member_id ? "dm" : "group",
    viewerMemberId: t.owner_member_id ?? t.creator_member_id,
  };
  const spec = JSON.parse(t.spec_json);
  let refs: SourceRef[] = JSON.parse(t.source_refs_json);
  const now = clock.now();
  if (diaryDate && !refs.length) {
    const from = Date.parse(diaryDate + "T00:00:00Z");
    const group = conversationGate(view),
      memory = memoryGate(view, now);
    refs = [
      ...db.query<SourceRef>(
        "SELECT 'message' type,m.id,1 rev FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.id=? AND " +
          group.sql +
          " AND sender_kind='member' AND m.status='done' AND m.created_at>=? AND m.created_at<? ORDER BY m.created_at DESC LIMIT 24",
        [t.target_conversation_id, ...group.args, from, from + 86400000],
      ),
      ...db.query<SourceRef>(
        "SELECT 'memory' type,m.id,m.updated_at rev FROM memories m WHERE " +
          memory.sql +
          " AND m.updated_at>=? AND m.updated_at<? ORDER BY m.updated_at DESC LIMIT 24",
        [...memory.args, from, from + 86400000],
      ),
    ];
    const topics = effectiveBoundaries(db, view, now);
    refs = refs.filter((ref) => {
      const source = readSource(db, view, ref, now, false);
      return !!source && !blocked(source.content, topics);
    });
    t.source_refs_json = JSON.stringify(refs);
    db.exec("UPDATE tickets SET source_refs_json=? WHERE id=?", [
      t.source_refs_json,
      t.id,
    ]);
  }
  if (t.kind === "delegation" && !diaryDate && !refs.length) {
    refs = recall(db, view, now, String(spec.content ?? ""), "", 6).map(
      (m) => ({ type: "memory", id: m.id, rev: m.updated_at }),
    );
    t.source_refs_json = JSON.stringify(refs);
    db.exec("UPDATE tickets SET source_refs_json=? WHERE id=?", [
      t.source_refs_json,
      t.id,
    ]);
  }
  if (
    !publicationAllowed(
      db,
      t,
      view,
      now,
      { content: spec.content ?? "今天", diaryDate },
      3,
    )
  )
    return null;
  return {
    kind: t.kind,
    instruction: String(spec.content ?? ""),
    facts: refs.map((ref) => {
      const fact = readSource(db, view, ref, now, t.kind === "relay")!.content.slice(0, 1000);
      return ref.type === "web" ? JSON.stringify(wrapUntrusted(fact)) : fact;
    }),
  };
}

export function publishProactive(
  db: SqlDriver,
  clock: Clock,
  memberId: string,
  target: string,
  content: string,
) {
  const view: View = { scope: "dm", viewerMemberId: memberId };
  const ticket = {
    creator_member_id: memberId,
    target_conversation_id: target,
    status: "running",
    kind: "speak",
    spec_json: "{}",
    source_refs_json: "[]",
  };
  if (!publicationAllowed(db, ticket, view, clock.now(), { content }, 0))
    return null;
  return insertMessage(
    db,
    clock,
    { id: target, owner_member_id: memberId },
    null,
    content,
    "done",
    null,
    null,
  ).id;
}
