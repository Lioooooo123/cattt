import type { SqlDriver } from "../storage/driver";
import { cachedProfile, storeProfile } from "../storage/profile-cards";
import { assertViewer } from "../context/visibility";
import type { View } from "../types";
import { visibleMemories } from "../storage/memories";
import { blocked, boundaries } from "./recall";
export function profileCard(db: SqlDriver, view: View, now: number) {
  const key = view.scope === "group" ? "group" : "dm:" + view.viewerMemberId;
  assertViewer(db, view);
  // 到期无需定时器：读时检查最早的到期时刻。
  const cached = cachedProfile(db, key, now);
  if (cached) return cached.content_md;
  const rows = visibleMemories(db, view, now);
  const topics = boundaries(rows);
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
