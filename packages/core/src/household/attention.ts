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
}

export function settings(db: SqlDriver, memberId: string) {
  return db.queryOne<{ tz: string | null; allow_proactive: number }>(
    "SELECT tz,allow_proactive FROM member_settings WHERE member_id=?",
    [memberId],
  );
}

type Recipient = { db: SqlDriver; memberId: string; now: number };
export type PushKind = "reminder" | "report" | "speak" | "system";
function localDay({ db, memberId, now }: Recipient) {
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
