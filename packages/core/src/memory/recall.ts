import type { SqlDriver } from "../storage/driver";
import type { Memory, View } from "../types";
import { visibleMemories } from "../storage/memories";
import { activeMembers } from "../storage/members";
import { memoryGate } from "../context/visibility";
import { ftsQuery } from "./tokenizer";
export function boundaries(rows: Memory[]) {
  return rows.filter((m) => m.kind === "boundary").map((m) => m.predicate);
}
export function effectiveBoundaries(db: SqlDriver, view: View, now: number) {
  if (view.scope === "dm") return boundaries(visibleMemories(db, view, now));
  const topics = new Set<string>();
  for (const m of activeMembers(db)) {
    for (const topic of boundaries(
      visibleMemories(db, { viewerMemberId: m.id, scope: "dm" }, now),
    ))
      topics.add(topic);
  }
  return [...topics];
}
export function blocked(text: string, topics: string[], utterance = "") {
  return topics.some((t) => text.includes(t) && !utterance.includes(t));
}
export function recall(
  db: SqlDriver,
  view: View,
  now: number,
  query: string,
  utterance: string,
  limit = 10,
  chars = 2400,
  render: (rows: Memory[]) => string = JSON.stringify,
) {
  const visible = visibleMemories(db, view, now);
  const topics = effectiveBoundaries(db, view, now);
  const pool = visible.filter(
    (m) =>
      m.kind !== "boundary" &&
      !blocked(
        [m.predicate, m.content, m.search_terms].join(" "),
        topics,
        utterance,
      ),
  );
  const gate = memoryGate(view, now),
    match = ftsQuery(query);
  const hits = match
    ? db.query<{ id: string }>(
        `SELECT m.id FROM memories_fts JOIN memories m ON m.id=memory_id WHERE memories_fts MATCH ? AND ${gate.sql} ORDER BY bm25(memories_fts,0,5,3,1),m.id`,
        [match, ...gate.args],
      )
    : [];
  const byId = new Map(pool.map((m) => [m.id, m]));
  const episodes = pool
    .filter((m) => m.kind === "episode" && m.valid_until !== null)
    .sort((a, b) => b.updated_at - a.updated_at)
    .slice(0, 4);
  const ranked = [
    ...new Set([...hits.flatMap((h) => byId.get(h.id) ?? []), ...episodes]),
  ];
  const selected: Memory[] = [],
    seen = new Set<string>();
  const slots = new Map<string, Map<string, Memory>>();
  for (const m of [...ranked, ...pool]) {
    if (m.subject_member_id === null) continue;
    const subjects = slots.get(m.predicate) ?? new Map<string, Memory>();
    if (!subjects.has(m.subject_member_id))
      subjects.set(m.subject_member_id, m);
    slots.set(m.predicate, subjects);
  }
  for (const hit of ranked) {
    if (selected.length === limit) break;
    if (seen.has(hit.id)) continue;
    const slot = slots.get(hit.predicate);
    const group =
      hit.subject_member_id !== null && slot?.get(hit.subject_member_id) === hit
        ? [...slot.values()]
        : [hit];
    group.forEach((m) => seen.add(m.id));
    if (
      selected.length + group.length <= limit &&
      render([...selected, ...group]).length <= chars
    )
      selected.push(...group);
  }
  return selected;
}
