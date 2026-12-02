import { z } from "zod";
import { cancelTicket, createTicket, listTickets } from "../storage/tickets";
import { DomainError, type SourceRef } from "../types";
import { readSource } from "../household/publication";
import { parseRef, visibleSource } from "./reads";
import { item, spec } from "./spec";
import { blocked, effectiveBoundaries } from "../memory/recall";

const router = { roles: ["router"] } as const;
const write = { ...router, effect: "internal_write" } as const;
const input = z.strictObject({
  content: z.string().min(1).max(4000).describe("事项或提醒的具体内容。"),
  dueAt: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("到期毫秒时间戳；仅 create_reminder 必填。"),
  target: z
    .string()
    .optional()
    .describe("目标会话 ID；通常省略，由系统自动路由到当前会话或同院伴侣。"),
  memoryId: z
    .string()
    .optional()
    .describe("仅 create_relay 可选，取自已查到的真实记忆 ID。"),
  sources: z
    .array(z.string())
    .max(32)
    .optional()
    .describe("查到的来源引用列表。"),
});
export const ticketTools = [
  spec(
    "list_tickets",
    "列出当前成员可见的事项。",
    z.strictObject({}),
    ({ db, view, clock }) => {
      const topics = effectiveBoundaries(db, view, clock.now());
      return {
        items: listTickets(db, view.viewerMemberId).flatMap((t) => {
          const ref = { type: "ticket", id: String(t.id) } as const;
          const row = readSource(db, view, ref, clock.now(), false);
          return row && !blocked(row.content, topics)
            ? [item("ticket:" + ref.id, row.content)]
            : [];
        }),
      };
    },
    router,
  ),
  spec(
    "cancel_ticket",
    "取消当前成员的事项。",
    z.strictObject({ id: z.string() }),
    async ({ db, clock, view, run }, { id }) => {
      if (!readSource(db, view, { type: "ticket", id }, clock.now(), false))
        throw new DomainError("forbidden");
      cancelTicket(db, clock, view.viewerMemberId, id);
      await run.afterTicket?.();
      return { id };
    },
    write,
  ),
  ...(["reminder", "delegation", "relay"] as const).map((kind) =>
    spec(
      "create_" + kind,
      kind === "relay"
        ? "仅按成员明确要求转告。通常不要填 target（默认转告给同院另一位成员）；sources 使用查到的可转告来源引用。"
        : kind === "reminder"
          ? "按当前成员明确要求创建定时提醒，dueAt 为毫秒时间戳；通常不要填 target（默认当前会话）。"
          : "按当前成员明确要求创建异步托付事项；通常不要填 target（默认当前会话）。",
      input,
      async (ctx, b) => {
        const { db, clock, view, run, sawWeb } = ctx;
        const creator = view.viewerMemberId;
        if (kind === "relay" && sawWeb) return { error: "网页不能授权转告" };
        if (!run.conversationId || !run.messageId)
          throw new DomainError("invalid");
        const rawTarget = b.target?.trim() || undefined;
        const peer =
          kind === "relay"
            ? db.queryOne<{
                convId: string;
                memberId: string;
                nickname: string;
              }>(
                "SELECT c.id convId,m.id memberId,m.nickname FROM conversations c JOIN members m ON m.id=c.owner_member_id WHERE c.kind='dm' AND c.status='active' AND c.owner_member_id!=? AND m.left_at IS NULL",
                [creator],
              )
            : null;
        let target: string;
        if (kind !== "relay") {
          if (!rawTarget || rawTarget === run.conversationId) {
            target = run.conversationId;
          } else {
            const isOtherConv = !!db.queryOne(
              "SELECT 1 FROM conversations WHERE id=?",
              [rawTarget],
            );
            const isOtherMember = !!db.queryOne(
              "SELECT 1 FROM members WHERE (id=? OR nickname=?) AND id!=? AND left_at IS NULL",
              [rawTarget, rawTarget, creator],
            );
            if (isOtherConv || isOtherMember)
              throw new DomainError("forbidden");
            target = run.conversationId;
          }
        } else if (!rawTarget) {
          if (!peer) throw new DomainError("invalid");
          target = peer.convId;
        } else if (
          db.queryOne("SELECT 1 FROM conversations WHERE id=?", [rawTarget])
        ) {
          target = rawTarget;
        } else if (
          peer &&
          (rawTarget === peer.memberId || rawTarget === peer.nickname)
        ) {
          target = peer.convId;
        } else {
          throw new DomainError("invalid");
        }
        const sources: SourceRef[] = [];
        for (const raw of b.sources ?? []) {
          const ref = parseRef(raw);
          if (
            ref?.type === "web" &&
            !db.queryOne("SELECT 1 FROM web_cache WHERE id=?", [ref.id])
          )
            return { error: "请先用 web_read 读取网页，再用它返回的引用" };
          if (
            !ref ||
            (kind === "relay" && ref.type === "web") ||
            !visibleSource(ctx, ref, kind === "relay")
          )
            return { error: "来源不可用" };
          sources.push(ref);
        }
        if (!sources.length && kind === "relay" && b.memoryId) {
          const rev = db.queryOne<{ updated_at: number }>(
            "SELECT updated_at FROM memories WHERE id=?",
            [b.memoryId],
          )?.updated_at;
          const ref: SourceRef = { type: "memory", id: b.memoryId, rev: rev ?? -1 };
          if (!visibleSource(ctx, ref, true)) return { error: "来源不可用" };
          sources.push(ref);
        }
        if (!sources.length)
          sources.push({ type: "message", id: run.messageId, rev: 1 });
        const result = createTicket(db, clock, creator, {
          content:
            kind === "relay"
              ? "仅将授权来源中的事实署名转告给对方。"
              : b.content,
          dueAt: b.dueAt,
          kind,
          target,
          sources,
        },run.messageId);
        await run.afterTicket?.();
        return result;
      },
      write,
    ),
  ),
];
