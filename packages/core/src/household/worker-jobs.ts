import type { SqlDriver } from "../storage/driver";
import type { Clock } from "../ids";
import { multiTicket } from "./worker";
import { notifyStalledTicket } from "./publication";
import { appendEvent } from "../sync";

const running =
  " FROM tickets t JOIN ticket_runs r ON r.ticket_id=t.id WHERE r.status='dispatched' AND t.status='running' AND " +
  multiTicket;
const interval = 30 * 60 * 1000;
export function scheduleWatchdog(db: SqlDriver, now: number) {
  if (db.queryOne("SELECT 1" + running + " LIMIT 1"))
    db.exec(
      "INSERT OR IGNORE INTO scheduled_jobs VALUES('watchdog','watchdog',?,'{}','pending',?,?)",
      [now + interval, now, now],
    );
  else db.exec("DELETE FROM scheduled_jobs WHERE id='watchdog'");
}
export function inspectWorkers(db: SqlDriver, clock: Clock) {
  return db.transaction(() => {
    const now = clock.now();
    db.exec("DELETE FROM scheduled_jobs WHERE id='watchdog' AND run_at<=?", [
      now,
    ]);
    const stale = db.query<{
      id: string;
      run_id: string;
      creator_member_id: string;
    }>(
      "SELECT t.id,r.run_id,t.creator_member_id" +
        running +
        " AND (SELECT max(s.started_at,CASE WHEN r.updated_at>r.created_at THEN r.updated_at ELSE 0 END,coalesce((SELECT max(created_at) FROM ticket_steps WHERE run_id=r.run_id),0)) FROM ticket_run_starts s WHERE s.run_id=r.run_id)<?",
      [now - interval],
    );
    const notifications: { member: string; id: string }[] = [];
    for (const t of stale) {
      const id = notifyStalledTicket(db, clock, t.id);
      if (id) notifications.push({ member: t.creator_member_id, id });
      db.exec(
        "UPDATE ticket_runs SET status='rejected',updated_at=? WHERE run_id=?",
        [now, t.run_id],
      );
      db.exec("UPDATE tickets SET status='failed',updated_at=? WHERE id=?", [
        now,
        t.id,
      ]);
      appendEvent(db, now, "ticket", t.id, t.creator_member_id);
    }
    scheduleWatchdog(db, now);
    return notifications;
  });
}
