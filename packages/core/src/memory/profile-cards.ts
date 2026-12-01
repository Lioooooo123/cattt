import type { SqlDriver } from "../storage/driver";
import { cachedProfile, storeProfile } from "../storage/profile-cards";
import { assertViewer } from "../context/visibility";
import type { View } from "../types";
import { visibleMemories } from "../storage/memories";
import { blocked, effectiveBoundaries } from "./recall";
export function profileCard(db: SqlDriver, view: View, now: number) {
  const key = view.scope === "group" ? "group" : "dm:" + view.viewerMemberId;
  assertViewer(db, view);
  // 到期无需定时器：读时检查最早的到期时刻。
  const cached = cachedProfile(db, key, now);
  if (cached) return cached.content_md;
  const rows = visibleMemories(db, view, now);
  const topics = effectiveBoundaries(db, view, now);
  const selected = rows.filter(
    (m) =>
      ["trait", "preference", "episode"].includes(m.kind) &&
      !blocked(m.content + m.predicate + m.search_terms, topics),
  );
  const content = Array.from(
    selected
      .map((m) =>
        JSON.stringify({
          subject: m.subject_member_id,
          source: m.source_member_id,
          content: m.content,
        }),
      )
      .join("\n"),
  )
    .slice(0, 400)
    .join("");
  const deadlines = rows.flatMap((m) =>
    m.valid_until === null ? [] : [m.valid_until],
  );
  storeProfile(
    db,
    key,
    content,
    deadlines.length ? Math.min(...deadlines) : 0,
    now,
  );
  return content;
}

export async function refreshProfileCards(
  db: SqlDriver,
  clock: import("../ids").Clock,
  summarize?: (text: string) => Promise<string>,
) {
  const members = db.query<{ id: string }>(
    "SELECT id FROM members WHERE left_at IS NULL ORDER BY id",
  );
  if (!members.length) return;
  const views: View[] = [
    { scope: "group", viewerMemberId: members[0]!.id },
    ...members.map((m) => ({ scope: "dm" as const, viewerMemberId: m.id })),
  ];
  for (const view of views) {
    const key = view.scope === "group" ? "group" : "dm:" + view.viewerMemberId;
    const now = clock.now();
    if (cachedProfile(db, key, now)) continue;
    const text = profileCard(db, view, now);
    if (!summarize || !text) continue;
    try {
      const summary = Array.from((await summarize(text)).trim())
        .slice(0, 400)
        .join("");
      if (summary)
        db.exec(
          "UPDATE profile_cards SET content_md=? WHERE scope_key=? AND content_md=? AND updated_at=? AND dirty=0 AND (source_watermark=0 OR source_watermark>?)",
          [summary, key, text, now, clock.now()],
        );
    } catch {
      /* 已保存确定性版本，预算不足时继续下一空间。 */
    }
  }
}
