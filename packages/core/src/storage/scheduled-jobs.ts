import type { SqlDriver } from "./driver";
export type ScheduledJob = {
  id: string;
  kind:
    | "proactive_checkin"
    | "watchdog"
    | "ticket_followup"
    | "ticket_due"
    | "daily_cat_diary"
    | "memory_expire"
    | "extract_debounce"
    | "triage_debounce";
  run_at: number;
  payload_json: string;
  status: "pending" | "dispatched" | "done" | "cancelled";
  created_at: number;
  updated_at: number;
};

export function claimDueJobs(db: SqlDriver, now: number): ScheduledJob[] {
  return db.transaction(() => {
    const due = db.query<ScheduledJob>(
      "SELECT * FROM scheduled_jobs WHERE status='pending' AND run_at<=? ORDER BY run_at,id",
      [now],
    );
    for (const job of due) {
      db.exec(
        "UPDATE scheduled_jobs SET status='dispatched',updated_at=? WHERE id=?",
        [now, job.id],
      );
    }
    return due;
  });
}

export function markJobDone(db: SqlDriver, id: string, now: number) {
  db.exec("UPDATE scheduled_jobs SET status='done',updated_at=? WHERE id=?", [
    now,
    id,
  ]);
}

export function reconcileNextAlarmAt(db: SqlDriver) {
  return db.queryOne<{ next: number | null }>(
    "SELECT min(run_at) next FROM scheduled_jobs WHERE status='pending'",
  )!.next;
}
export function debounceExtraction(
  db: SqlDriver,
  conversationId: string,
  now: number,
) {
  const id = "extract:" + conversationId;
  const old = db.queryOne<{ payload_json: string }>(
    "SELECT payload_json FROM scheduled_jobs WHERE id=? AND status='pending'",
    [id],
  );
  const rounds = old ? Number(JSON.parse(old.payload_json).rounds) + 1 : 1;
  db.exec(
    "INSERT OR REPLACE INTO scheduled_jobs VALUES(?,'extract_debounce',?,?,'pending',?,?)",
    [
      id,
      rounds >= 4 ? now : now + 30000,
      JSON.stringify({ conversationId, rounds }),
      now,
      now,
    ],
  );
}
