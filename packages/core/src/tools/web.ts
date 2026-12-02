import { z } from "zod";
import { uuidv7 } from "../ids";
import { assertViewer } from "../context/visibility";
import { effectiveBoundaries } from "../memory/recall";
import { registeredWebRefs, recordWebRequest } from "../storage/web-requests";
import { DomainError } from "../types";
import { checkQuery, checkReadTarget, wrapUntrusted } from "../web/guard";
import {
  DAILY_WEB_LIMIT,
  TICKET_WEB_LIMIT,
  dailyWebCount,
  ticketWebCount,
} from "../web/quota";
import { item, spec, type Context } from "./spec";
import type { WebPage } from "../web/types";
const options = {
  group: "web",
  available: (ctx: Context) => ctx.searchEnabled,
} as const;
// 一户的多个聊天可同时等待网络；请求成功落账或失败前占住本次名额。
const inFlight = new WeakMap<Context["db"], Set<{ ticketId?: string }>>();
async function withinQuota(ctx: Context, perform: () => Promise<unknown>) {
  const { db, run, clock } = ctx;
  const pending = inFlight.get(db) ?? new Set<{ ticketId?: string }>();
  if (
    dailyWebCount(db, clock.now()) + pending.size >= DAILY_WEB_LIMIT ||
    (run.ticketId &&
      ticketWebCount(db, run.ticketId) +
        [...pending].filter((p) => p.ticketId === run.ticketId).length >=
        TICKET_WEB_LIMIT)
  )
    return "今天查得够多了";
  if (run.takeWebSlot && !run.takeWebSlot()) return "联网预算已用完";
  const slot = { ticketId: run.ticketId };
  pending.add(slot);
  inFlight.set(db, pending);
  try {
    return await perform();
  } catch (error) {
    if (error instanceof DomainError && error.code === "forbidden") throw error;
    const message =
      error instanceof DomainError && error.code === "web_blocked"
        ? "该网页暂时无法读取"
        : error instanceof DomainError && error.code === "model_rate_limited"
          ? "联网查询暂时限流，请稍后再试"
          : "联网查询暂时不可用";
    return { error: message };
  } finally {
    pending.delete(slot);
  }
}
async function record(
  ctx: Context,
  kind: "read" | "search",
  target: string,
  result: unknown,
  cacheId: string | null,
  output: unknown,
  page?: WebPage,
  hits?: { ref: string; url: string }[],
  markSawWeb = true,
) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(result)),
  );
  if (ctx.run.active && !ctx.run.active()) throw new Error("事项已结束");
  assertViewer(ctx.db, ctx.view);
  ctx.db.transaction(() => {
  recordWebRequest(
    ctx.db,
    {
      kind,
      id: uuidv7(ctx.clock),
      memberId: ctx.view.viewerMemberId,
      ticketId: ctx.run.ticketId ?? null,
      queryOrUrl: target,
      resultHash: Array.from(new Uint8Array(hash), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join(""),
      cacheId,
      createdAt: ctx.clock.now(),
    },
    page,
    hits,
  );
  ctx.run.saveToolResult?.(output);
  });
  if (markSawWeb) ctx.sawWeb = true;
}
export const webTools = [
  spec(
    "web_search",
    "查询公开网页，返回可用于 web_read 的引用。",
    z.strictObject({ query: z.string() }),
    async (ctx, { query }) => {
      const check = checkQuery(query, {
        boundaries: effectiveBoundaries(ctx.db, ctx.view, ctx.clock.now()),
        nicknames: ctx.db
          .query<{ nickname: string }>("SELECT nickname FROM members")
          .map((m) => m.nickname),
      });
      if (!check.ok) return { items: [] };
      return withinQuota(ctx, async () => {
        const hits = await ctx.web!.search(check.query, { count: 5 });
        const refs = hits.map((h) => ({
          ref: "web:" + uuidv7(ctx.clock),
          url: h.url,
        }));
        const output = wrapUntrusted({
          items: hits.map((hit, i) =>
            item(refs[i]!.ref, hit.title + " " + (hit.summary || hit.snippet)),
          ),
        });
        await record(
          ctx,
          "search",
          check.query,
          hits,
          null,
          output,
          undefined,
          refs,
          hits.length > 0,
        );
        for (const hit of refs) ctx.issued.add(hit.ref);
        return output;
      });
    },
    options,
  ),
  spec(
    "web_read",
    "阅读本轮搜索得到的引用或用户原文 URL。",
    z.strictObject({ target: z.string() }),
    async (ctx, { target }) => {
      const registeredRefs = registeredWebRefs(ctx.db, {
        memberId: ctx.view.viewerMemberId,
        ticketId: ctx.run.ticketId,
        since: ctx.run.since,
      });
      if (
        !ctx.run.ticketId &&
        target.startsWith("web:") &&
        !ctx.issued.has(target)
      )
        return { items: [] };
      const check = checkReadTarget(target, {
        registeredRefs,
        currentUserText: ctx.run.currentUserText ?? "",
        boundaries: effectiveBoundaries(ctx.db, ctx.view, ctx.clock.now()),
      });
      if (!check.ok) return { items: [] };
      return withinQuota(ctx, async () => {
        const page = await ctx.web!.read(check.url);
        if (!page.markdown.trim()) return { items: [] };
        const id = uuidv7(ctx.clock),
          ref = "web:" + id;
        const output = wrapUntrusted({
          items: [item(ref, page.title)],
          content: page.markdown.slice(0, 12000),
          ...(page.markdown.length > 12000 && { more: ref, nextOffset: 12000 }),
        });
        await record(ctx, "read", check.url, page, id, output, page);
        ctx.issued.add(ref);
        return output;
      });
    },
    options,
  ),
];
