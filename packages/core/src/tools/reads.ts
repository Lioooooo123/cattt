import { z } from "zod";
import { blocked, effectiveBoundaries, recall } from "../memory/recall";
import { conversationGate, diaryGate } from "../context/visibility";
import { ftsQuery, tokens } from "../memory/tokenizer";
import { readSource } from "../household/publication";
import { wrapUntrusted } from "../web/guard";
import { item, spec, type Context } from "./spec";
import { registeredWebRefs } from "../storage/web-requests";
import type { Memory, SourceRef } from "../types";

export function parseRef(ref: string): SourceRef | undefined {
  const versioned = /^(memory|diary):([^@]+)@(\d+)$/.exec(ref);
  if (versioned)
    return {
      type: versioned[1] as "memory" | "diary",
      id: versioned[2]!,
      rev: Number(versioned[3]),
    };
  const plain = /^(message|ticket|web):([^@]+)$/.exec(ref);
  if (plain)
    return { type: plain[1] as "message" | "ticket" | "web", id: plain[2]! };
}
function allowed(ctx: Context, content: string) {
  return !blocked(
    content,
    effectiveBoundaries(ctx.db, ctx.view, ctx.clock.now()),
    ctx.run.currentUserText,
  );
}
export function visibleSource(ctx: Context, source: SourceRef, relay = false) {
  const { db, view, run, clock } = ctx;
  if (source.type === "web") {
    if (relay || !ctx.searchEnabled) return null;
    const ref = "web:" + source.id;
    if (run.ticketId || ctx.issued.has(ref)) {
      const url = registeredWebRefs(db, {
        memberId: view.viewerMemberId,
        ticketId: run.ticketId,
        since: run.since,
      }).get(ref);
      if (url) return allowed(ctx, url) ? { content: url } : null;
    }
    if (view.scope === "group" && !run.ticketId && !ctx.issued.has(ref))
      return null;
    if (
      !db.queryOne(
        "SELECT 1 FROM web_requests WHERE cache_id=? AND member_id=? AND ticket_id IS ?",
        [source.id, view.viewerMemberId, run.ticketId ?? null],
      )
    )
      return null;
  }
  const row = readSource(db, view, source, clock.now(), relay);
  return row && allowed(ctx, row.content) ? row : null;
}
function memoryItem(ctx: Context, m: Memory) {
  const evidence = ctx.db.queryOne<{
    source_scope: string;
    source_entity_id: string | null;
    source_rev: number;
  }>(
    "SELECT source_scope,source_entity_id,source_rev FROM memories WHERE id=?",
    [m.id],
  );
  const related: string[] = [];
  if (evidence?.source_entity_id) {
    const id = evidence.source_entity_id;
    const ref =
      evidence.source_scope === "diary"
        ? "diary:" + id + "@" + evidence.source_rev
        : "message:" + id;
    if (visibleSource(ctx, parseRef(ref)!)) related.push(ref);
  }
  const subject = m.subject_member_id ?? "全家";
  return item(
    "memory:" + m.id + "@" + m.updated_at,
    `讲述者 ${m.source_member_id}，关于 ${subject}（${m.relay_policy}）：${m.content}`,
    related,
  );
}
const query = z.strictObject({ query: z.string().max(2000) });
export const reads = [
  spec("recall", "查找当前空间可见的事实和记忆。", query, (ctx, { query }) => ({
    items: recall(
      ctx.db,
      ctx.view,
      ctx.clock.now(),
      query,
      ctx.run.currentUserText ?? "",
    ).map((m) => memoryItem(ctx, m)),
  })),
  spec(
    "search_chat_history",
    "查找有权限阅读的聊天原话。",
    query,
    (ctx, { query }) => {
      const g = conversationGate(ctx.view),
        match = ftsQuery(query);
      const rows = match
        ? ctx.db.query<{ id: string; content: string }>(
            `SELECT m.id,m.content FROM messages_fts JOIN messages m ON m.id=message_id JOIN conversations c ON c.id=m.conversation_id WHERE messages_fts MATCH ? AND m.status='done' AND ${g.sql} ORDER BY bm25(messages_fts) LIMIT 30`,
            [match, ...g.args],
          )
        : [];
      return {
        items: rows
          .filter((r) => allowed(ctx, r.content))
          .map((r) => item("message:" + r.id, r.content)),
      };
    },
  ),
  spec(
    "read_allowed_diaries",
    "阅读成员已授权的日记片段。",
    query,
    (ctx, { query }) => {
      const g = diaryGate(ctx.view);
      const trimmed = query.trim();
      if (!trimmed) {
        const rows = ctx.db.query<{ id: string; rev: number; content: string }>(
          "SELECT d.id,d.rev,d.content FROM diaries d WHERE " +
            g.sql +
            " ORDER BY date_key DESC LIMIT 30",
          g.args,
        );
        return {
          items: rows
            .filter((r) => allowed(ctx, r.content))
            .map((r) => item("diary:" + r.id + "@" + r.rev, r.content)),
        };
      }
      const rows = ctx.db
        .query<{ id: string; rev: number; content: string }>(
          "SELECT d.id,d.rev,d.content FROM diaries d WHERE " +
            g.sql +
            " ORDER BY date_key DESC LIMIT 200",
          g.args,
        )
        .filter((r) => allowed(ctx, r.content));
      const needle = trimmed.normalize("NFKC").toLowerCase();
      const terms = tokens(trimmed);
      const longTerms = terms.filter((t) => Array.from(t).length >= 2);
      const scored: Array<{
        row: { id: string; rev: number; content: string };
        score: number;
      }> = [];
      for (const row of rows) {
        const hay = row.content.normalize("NFKC").toLowerCase();
        const exact = hay.includes(needle);
        let score = exact ? 100 : 0;
        let longHits = 0;
        for (const term of terms) {
          if (!hay.includes(term)) continue;
          const isLong = Array.from(term).length >= 2;
          if (isLong) longHits++;
          score += isLong ? 2 : 1;
        }
        if (exact || (longTerms.length > 0 ? longHits > 0 : score > 0)) {
          scored.push({ row, score });
        }
      }
      scored.sort((a, b) => b.score - a.score);
      return {
        items: scored
          .slice(0, 30)
          .map(({ row }) => item("diary:" + row.id + "@" + row.rev, row.content)),
      };
    },
  ),
  spec(
    "read_ref",
    "分页展开可见来源。",
    z.strictObject({
      ref: z.string(),
      offset: z.number().int().nonnegative().default(0),
    }),
    (ctx, { ref, offset }) => {
      const source = parseRef(ref);
      if (!source) return { items: [] };
      const row = visibleSource(ctx, source);
      if (!row) return { items: [] };
      const content = row.content.slice(offset, offset + 4000);
      const page = {
        items: [item(ref, content)],
        content,
        ...(offset + 4000 < row.content.length && {
          nextOffset: offset + 4000,
        }),
      };
      if (source.type !== "web") return page;
      ctx.sawWeb = true;
      return wrapUntrusted(page);
    },
  ),
];
