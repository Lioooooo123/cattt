import { appendEvent } from "../sync";
import { z } from "zod";
import type { SqlDriver } from "../storage/driver";
import type { Clock } from "../ids";
import { DomainError, type SourceRef, type View } from "../types";
import { diaryGate, conversationGate, memoryGate } from "../context/visibility";
import { visibleMemories } from "../storage/memories";
import { blocked, boundaries } from "../memory/recall";
import { isConfidential } from "../memory/pipeline";
import { insertMessage } from "../storage/messages";
import { publishCatDiary } from "../storage/cat-diaries";
import { activeMembers } from "../storage/members";
const reportSchema = z.strictObject({
  content: z.string().trim().min(1),
  diaryDate: z.iso.date().optional(),
});
function readSource(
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
    })
    .parse(JSON.parse(t.spec_json));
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
