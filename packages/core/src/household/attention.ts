import type { SqlDriver } from "../storage/driver";

export function setProactive(
  db: SqlDriver,
  now: number,
  memberId: string,
  allow: boolean,
) {
  db.exec(
    `INSERT INTO member_settings(member_id,allow_proactive,updated_at) VALUES(?,?,?)
    ON CONFLICT(member_id) DO UPDATE SET allow_proactive=excluded.allow_proactive,updated_at=excluded.updated_at`,
    [memberId, Number(allow), now],
  );
  scheduleCheckin(db, memberId, now);
}

export function updateTimezone(
  db: SqlDriver,
  now: number,
  memberId: string,
  tz?: string,
) {
  if (!tz || settings(db, memberId)?.tz === tz) return;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
  } catch {
    return;
  }
  db.exec(
    `INSERT INTO member_settings(member_id,tz,updated_at) VALUES(?,?,?)
    ON CONFLICT(member_id) DO UPDATE SET tz=excluded.tz,updated_at=excluded.updated_at`,
    [memberId, tz, now],
  );
  scheduleCheckin(db, memberId, now, true);
  return true;
}

export function settings(db: SqlDriver, memberId: string) {
  return db.queryOne<{ tz: string | null; allow_proactive: number }>(
    "SELECT tz,allow_proactive FROM member_settings WHERE member_id=?",
    [memberId],
  );
}

type Recipient = { db: SqlDriver; memberId: string; now: number };
export type PushKind = "reminder" | "report" | "speak" | "system";
export function localDay({ db, memberId, now }: Recipient) {
  const timeZone = settings(db, memberId)?.tz ?? "Asia/Shanghai";
  const date = new Date(now);
  return {
    day: date.toLocaleDateString("en-CA", { timeZone }),
    hour: Number(
      date.toLocaleTimeString("en-GB", {
        timeZone,
        hour: "2-digit",
        hourCycle: "h23",
      }),
    ),
  };
}
export function allowSpeak(r: Recipient) {
  if (!settings(r.db, r.memberId)?.allow_proactive) return false;
  return !r.db.queryOne(
    "SELECT 1 FROM attention_daily WHERE member_id=? AND day=? AND speaks>=1",
    [r.memberId, localDay(r).day],
  );
}
export function countSpeak(r: Recipient) {
  r.db.exec(
    "INSERT INTO attention_daily(member_id,day,speaks) VALUES(?,?,1) ON CONFLICT(member_id,day) DO UPDATE SET speaks=speaks+1",
    [r.memberId, localDay(r).day],
  );
}
// Reserve a counted notification at dispatch, before yielding to APNs.
export function shouldPush(r: Recipient & { kind: PushKind }) {
  if (r.kind === "reminder") return true;
  const { day, hour } = localDay(r);
  if (hour < 9 || hour >= 22) return false;
  if (r.kind === "report") return true;
  return !!r.db.queryOne(
    `INSERT INTO attention_daily(member_id,day,pushes) VALUES(?,?,1)
    ON CONFLICT(member_id,day) DO UPDATE SET pushes=pushes+1 WHERE pushes<2 RETURNING pushes`,
    [r.memberId, day],
  );
}

// Convert a wall-clock appointment on the target date using that date's offset (including DST).
export function nextLocalTime(
  now: number,
  tz: string,
  hour: number,
  minute: number,
) {
  const day = new Date(now).toLocaleDateString("en-CA", { timeZone: tz });
  const due = localAppointment(day, tz, hour, minute);
  if (due > now) return due;
  const tomorrow = new Date(Date.parse(day + "T12:00Z") + 86400000)
    .toISOString()
    .slice(0, 10);
  return localAppointment(tomorrow, tz, hour, minute);
}
export function localAppointment(
  day: string,
  tz: string,
  hour: number,
  minute: number,
) {
  const formatter = new Intl.DateTimeFormat("sv-SE", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const wall = (t: number) =>
    Date.parse(formatter.format(t).replace(" ", "T") + "Z");
  const target = Date.parse(day + "T00:00Z") + (hour * 60 + minute) * 60000;
  let at = target;
  for (let i = 0; i < 3; i++) at += target - wall(at);
  return at;
}
export function nextActiveWindow(db: SqlDriver, memberId: string, now: number) {
  const { hour } = localDay({ db, memberId, now });
  if (hour >= 9 && hour < 22) return now;
  return nextLocalTime(
    now,
    settings(db, memberId)?.tz ?? "Asia/Shanghai",
    9,
    5,
  );
}
export function scheduleCheckin(
  db: SqlDriver,
  memberId: string,
  now: number,
  replace = false,
) {
  const config = settings(db, memberId);
  const id = "checkin:" + memberId;
  if (!config?.allow_proactive) {
    db.exec("DELETE FROM scheduled_jobs WHERE id=?", [id]);
    return;
  }
  if (!replace && db.queryOne("SELECT 1 FROM scheduled_jobs WHERE id=?", [id]))
    return;
  const tz = config.tz ?? "Asia/Shanghai";
  const day = localDay({ db, memberId, now }).day;
  const checkedToday = db.queryOne(
    "SELECT 1 FROM agent_events WHERE dedupe_key=?",
    [`checkin:${memberId}:${day}`],
  );
  const earliest =
    checkedToday || !allowSpeak({ db, memberId, now })
      ? Math.max(now, localAppointment(day, tz, 10, 30))
      : now + 5 * 60000;
  const at = nextLocalTime(earliest, tz, 10, 30);
  db.exec(
    "INSERT OR REPLACE INTO scheduled_jobs VALUES(?,'proactive_checkin',?,?,'pending',?,?)",
    [id, at, JSON.stringify({ memberId }), now, now],
  );
}
export function inboxStatus(db: SqlDriver, memberId: string, now: number) {
  const config = settings(db, memberId);
  const daily = db.queryOne<{ speaks: number; pushes: number }>(
    "SELECT speaks,pushes FROM attention_daily WHERE member_id=? AND day=?",
    [memberId, localDay({ db, memberId, now }).day],
  );
  return {
    allowProactive: !!config?.allow_proactive,
    tz: config?.tz ?? "Asia/Shanghai",
    nextCheckinAt:
      db.queryOne<{ run_at: number }>(
        "SELECT run_at FROM scheduled_jobs WHERE id=?",
        ["checkin:" + memberId],
      )?.run_at ?? null,
    todaySpeaks: daily?.speaks ?? 0,
    todayPushes: daily?.pushes ?? 0,
    pendingEvents: db.queryOne(
      "SELECT count(*) n FROM agent_events WHERE member_id=? AND status='pending'",
      [memberId],
    )!.n,
    recentDecisions: db.query(
      "SELECT source,processed_at AS at,json_extract(decision_json,'$.decision') AS decision FROM agent_events WHERE member_id=? AND decision_json IS NOT NULL ORDER BY processed_at DESC,id DESC LIMIT 5",
      [memberId],
    ),
  };
}
