import { z } from "zod";
import { uuidv7, type Clock } from "../ids";
import type { SqlDriver } from "../storage/driver";
import { createTicket } from "../storage/tickets";
import { allowSpeak, countSpeak, settings } from "./attention";
import { publishProactive } from "./publication";

type PartnerAction = {
  memberId: string;
  dedupeKey: string;
  payload: Record<string, unknown>;
};
export function recordPartnerAction(
  db: SqlDriver,
  clock: Clock,
  input: PartnerAction,
) {
  return db.transaction(() => {
    const now = clock.now();
    const pending = allowSpeak({ db, now, memberId: input.memberId });
    const row = db.queryOne<{ id: string }>(
      `INSERT OR IGNORE INTO agent_events(id,source,dedupe_key,member_id,payload_json,status,created_at)
      VALUES(?,'partner_action',?,?,?,?,?) RETURNING id`,
      [
        uuidv7(clock),
        input.dedupeKey,
        input.memberId,
        JSON.stringify(input.payload),
        pending ? "pending" : "dropped",
        now,
      ],
    );
    if (row && pending)
      db.exec(
        `INSERT INTO scheduled_jobs VALUES('triage','triage_debounce',?,?,'pending',?,?)
      ON CONFLICT(id) DO UPDATE SET run_at=CASE WHEN status='pending' THEN min(run_at,excluded.run_at) ELSE excluded.run_at END,
      payload_json=CASE WHEN status='pending' THEN payload_json ELSE excluded.payload_json END,
      created_at=CASE WHEN status='pending' THEN created_at ELSE excluded.created_at END,status='pending',updated_at=excluded.updated_at`,
        [now + 60000, JSON.stringify({ runId: row.id }), now, now],
      );
  });
}
export function recordForPartner(
  db: SqlDriver,
  clock: Clock,
  actor: string,
  dedupeKey: string,
  payload: Record<string, unknown>,
) {
  const partner = db.queryOne<{ id: string }>(
    "SELECT id FROM members WHERE left_at IS NULL AND id!=?",
    [actor],
  );
  if (partner)
    recordPartnerAction(db, clock, {
      memberId: partner.id,
      dedupeKey,
      payload: { ...payload, actor },
    });
}
type EventRow = {
  id: string;
  member_id: string;
  created_at: number;
  payload_json: string;
  status: string;
};
export function batchEvents(db: SqlDriver, batchId: string) {
  return db.query<EventRow>(
    "SELECT id,member_id,created_at,payload_json,status FROM agent_events WHERE batch_id=? ORDER BY created_at,id",
    [batchId],
  );
}
export function claimTriage(db: SqlDriver, clock: Clock, batchId: string) {
  return db.transaction(() => {
    const now = clock.now();
    db.exec(
      "UPDATE agent_events SET status='pending',batch_id=NULL,processed_at=NULL WHERE status='processing' AND processed_at<?",
      [now - 600000],
    );
    if (!batchEvents(db, batchId).length)
      db.exec(
        "UPDATE agent_events SET batch_id=?,status='processing',processed_at=? WHERE status='pending'",
        [batchId, now],
      );
    return batchEvents(db, batchId);
  });
}
const decisionsSchema = z.array(
  z.object({
    eventId: z.string(),
    decision: z.enum(["ignore", "speak", "ticket"]),
    reason: z.string(),
    draft: z.string().trim().min(1).max(4000).optional(),
    ticketSpec: z
      .object({ content: z.string().trim().min(1).max(4000) })
      .optional(),
  }),
);
export function applyTriage(
  db: SqlDriver,
  clock: Clock,
  batchId: string,
  raw: unknown,
) {
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = null;
    }
  }
  const decisions = new Map(
    (decisionsSchema.safeParse(raw).data ?? []).map((d) => [d.eventId, d]),
  );
  return db.transaction(() => {
    const published: { memberId: string; id: string }[] = [];
    for (const e of batchEvents(db, batchId)) {
      if (e.status !== "processing") continue;
      const now = clock.now(),
        memberId = e.member_id;
      const d = decisions.get(e.id) ?? {
        eventId: e.id,
        decision: "ignore",
        reason: "没有有效研判",
      };
      db.exec(
        "UPDATE agent_events SET decision_json=?,status='done',processed_at=? WHERE id=?",
        [JSON.stringify(d), now, e.id],
      );
      if (d.decision === "ignore" || !settings(db, memberId)?.allow_proactive)
        continue;
      const payload = JSON.parse(e.payload_json);
      if (
        payload.type === "diary" &&
        !db.queryOne(
          "SELECT 1 FROM diaries WHERE id=? AND rev=? AND cat_allowed=1 AND deleted_at IS NULL",
          [payload.id, payload.rev],
        )
      )
        continue;
      const target = db.queryOne<{ id: string }>(
        "SELECT id FROM conversations WHERE owner_member_id=? AND status='active'",
        [memberId],
      );
      if (!target) continue;
      if (d.decision === "ticket" && d.ticketSpec)
        createTicket(db, clock, memberId, {
          kind: "delegation",
          target: target.id,
          content: d.ticketSpec.content,
        });
      if (
        d.decision === "speak" &&
        d.draft &&
        now - e.created_at < 86400000 &&
        allowSpeak({ db, now, memberId })
      ) {
        const id = publishProactive(db, clock, memberId, target.id, d.draft);
        if (id) {
          countSpeak({ db, now, memberId });
          published.push({ memberId, id });
        }
      }
    }
    return published;
  });
}
