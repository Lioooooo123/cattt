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
  content: z.string().min(1).max(4000),
  dueAt: z.number().int().nonnegative().optional(),
  target: z.string().optional(),
  memoryId: z.string().optional(),
  sources: z.array(z.string()).max(32).optional(),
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
        ? "仅按成员明确要求转告。sources 使用查到的可转告来源引用。"
        : "按当前成员明确要求创建事项，dueAt 为毫秒时间戳。",
      input,
      async (ctx, b) => {
        const { db, clock, view, run, sawWeb } = ctx;
        const creator = view.viewerMemberId;
        if (kind === "relay" && sawWeb) return { error: "网页不能授权转告" };
        if (!run.conversationId || !run.messageId)
          throw new DomainError("invalid");
        if (kind !== "relay" && b.target && b.target !== run.conversationId)
          throw new DomainError("forbidden");
        const target =
          b.target ??
          (kind === "relay"
            ? db.queryOne<{ id: string }>(
                "SELECT c.id FROM conversations c JOIN members m ON m.id=c.owner_member_id WHERE c.kind='dm' AND c.status='active' AND c.owner_member_id!=? AND m.left_at IS NULL",
                [creator],
              )?.id
            : run.conversationId);
        if (!target) throw new DomainError("invalid");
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
        });
        await run.afterTicket?.();
        return result;
      },
      write,
    ),
  ),
];
