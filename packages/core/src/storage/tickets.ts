import { appendEvent } from "../sync";
import type { SqlDriver } from "./driver";
import { type Clock, uuidv7 } from "../ids";
import { type SourceRef, DomainError } from "../types";
import { assertViewer } from "../context/visibility";
export function dispatchTicket(
  db: SqlDriver,
  clock: Clock,
  t: {
    creator: string;
    target: string;
    kind: "delegation" | "relay" | "reminder" | "cat_diary";
    sources: SourceRef[];
    urgent?: boolean;
  },
) {
  return db.transaction(() => {
    assertViewer(db, { viewerMemberId: t.creator, scope: "dm" });
    if (
      !db.queryOne(
        "SELECT 1 FROM conversations WHERE id=? AND status='active' AND (kind='group' OR owner_member_id=? OR ?='relay')",
        [t.target, t.creator, t.kind],
      )
    )
      throw new DomainError("invalid");
    const sources = t.sources.map((ref) => {
      if (ref.type !== "memory" || ref.rev !== undefined) return ref;
      const row = db.queryOne<{ updated_at: number }>(
        "SELECT updated_at FROM memories WHERE id=?",
        [ref.id],
      );
      return { ...ref, rev: row?.updated_at ?? -1 };
    });
    const id = uuidv7(clock),
      runId = uuidv7(clock),
      now = clock.now();
    db.exec(
      "INSERT INTO tickets(id,kind,creator_member_id,target_conversation_id,status,spec_json,budget_json,source_refs_json,created_at,updated_at) VALUES(?,?,?,?,'running',?,'{}',?,?,?)",
      [
        id,
        t.kind === "cat_diary" ? "delegation" : t.kind,
        t.creator,
        t.target,
        JSON.stringify({
          urgent: t.urgent === true,
          artifact: t.kind === "cat_diary" ? "cat_diary" : "message",
        }),
        JSON.stringify(sources),
        now,
        now,
      ],
    );
    db.exec(
      "INSERT INTO ticket_runs(run_id,ticket_id,workflow_id,status,created_at,updated_at) VALUES(?,?,?,'dispatched',?,?)",
      [runId, id, runId, now, now],
    );
    appendEvent(db, now, "ticket", id, t.creator);
    return runId;
  });
}

import { z } from "zod";
export const ticketInput = z.strictObject({
  kind: z.enum(["reminder", "delegation", "relay"]),
  target: z.string().min(1),
  content: z.string().trim().min(1).max(4000),
  dueAt: z.number().int().nonnegative().optional(),
  sources: z
    .array(
      z.strictObject({
        type: z.enum(["memory", "message", "diary"]),
        id: z.string(),
        rev: z.number().int().optional(),
      }),
    )
    .max(32)
    .default([]),
});
export function createTicket(
  db: SqlDriver,
  clock: Clock,
  creator: string,
  input: unknown,
) {
  const t = ticketInput.parse(input);
  if (
    (t.kind === "relay" && !t.sources.length) ||
    (t.kind === "reminder" && t.dueAt === undefined)
  )
    throw new DomainError("invalid");
  return db.transaction(() => {
    const runId = dispatchTicket(db, clock, { ...t, creator });
    const { id } = db.queryOne<{ id: string }>(
      "SELECT ticket_id id FROM ticket_runs WHERE run_id=?",
      [runId],
    )!;
    const now = clock.now();
    db.exec(
      "UPDATE tickets SET due_at=?,spec_json=json_set(spec_json,'$.content',?) WHERE id=?",
      [t.dueAt ?? null, t.content, id],
    );
    db.exec(
      "INSERT INTO scheduled_jobs VALUES(?,'ticket_due',?,?,'pending',?,?)",
      [runId, t.dueAt ?? now, JSON.stringify({ runId }), now, now],
    );
    return { id, runId };
  });
}
export function listTickets(db: SqlDriver, viewer: string) {
  assertViewer(db, { scope: "dm", viewerMemberId: viewer });
  return db.query(
    "SELECT id,kind,status,due_at,target_conversation_id,json_extract(result_json,'$.question') question,json_extract(spec_json,'$.content') content FROM tickets WHERE creator_member_id=? AND json_extract(spec_json,'$.artifact')!='cat_diary' ORDER BY created_at DESC",
    [viewer],
  );
}
export function ticketRun(db: SqlDriver, viewer: string, id: string) {
  assertViewer(db, { scope: "dm", viewerMemberId: viewer });
  const row = db.queryOne<{ run_id: string; status: string }>(
    "SELECT r.run_id,t.status FROM tickets t JOIN ticket_runs r ON r.ticket_id=t.id WHERE t.id=? AND t.creator_member_id=?",
    [id, viewer],
  );
  if (!row) throw new DomainError("forbidden");
  return row;
}
export function cancelTicket(
  db: SqlDriver,
  clock: Clock,
  viewer: string,
  id: string,
) {
  db.transaction(() => {
    const run = ticketRun(db, viewer, id);
    if (run.status === "cancelled") return;
    if (!["running", "waiting_input"].includes(run.status))
      throw new DomainError("conflict");
    db.exec("UPDATE tickets SET status='cancelled',updated_at=? WHERE id=?", [
      clock.now(),
      id,
    ]);
    db.exec("UPDATE ticket_runs SET status='cancelled' WHERE run_id=?", [
      run.run_id,
    ]);
    db.exec("UPDATE scheduled_jobs SET status='cancelled' WHERE id=?", [
      run.run_id,
    ]);
    appendEvent(db, clock.now(), "ticket", id, viewer);
  });
}
export function markTicketWaitingInput(
  db: SqlDriver,
  runId: string,
  waiting: boolean,
  question?: string,
) {
  db.exec(
    "UPDATE tickets SET status=?,result_json=? WHERE status=? AND id=(SELECT ticket_id FROM ticket_runs WHERE run_id=? AND status='dispatched')",
    [
      waiting ? "waiting_input" : "running",
      waiting && question ? JSON.stringify({ question }) : null,
      waiting ? "running" : "waiting_input",
      runId,
    ],
  );
}

const toolKinds = ["reminder", "delegation", "relay"] as const;
const toolSchema = z.strictObject({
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
});
export const ticketDefinitions = toolKinds.map((kind) => ({
  type: "function",
  function: {
    name: "create_" + kind,
    description:
      kind === "relay"
        ? "仅按成员明确要求转告。通常不要填 target（默认转告给同院另一位成员）；memoryId 取自已查到的可转告事实 ID。"
        : kind === "reminder"
          ? "按当前成员明确要求创建定时提醒；dueAt 为毫秒时间戳，通常不要填 target（默认当前会话）。"
          : "按当前成员明确要求创建异步托付事项；通常不要填 target（默认当前会话）。",
    parameters: z.toJSONSchema(toolSchema),
  },
}));
export function bindTicketTools(
  db: SqlDriver,
  clock: Clock,
  creator: string,
  current: string,
  messageId: string,
  afterSave: () => Promise<void>,
) {
  return toolKinds.map(
    (kind) =>
      [
        "create_" + kind,
        {
          schema: toolSchema,
          execute: async (raw: unknown) => {
            const b = toolSchema.parse(raw);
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
            let resolvedTarget: string;
            if (kind !== "relay") {
              if (!rawTarget || rawTarget === current) {
                resolvedTarget = current;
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
                resolvedTarget = current;
              }
            } else if (!rawTarget) {
              if (!peer) throw new DomainError("invalid");
              resolvedTarget = peer.convId;
            } else if (
              db.queryOne("SELECT 1 FROM conversations WHERE id=?", [rawTarget])
            ) {
              resolvedTarget = rawTarget;
            } else if (
              peer &&
              (rawTarget === peer.memberId || rawTarget === peer.nickname)
            ) {
              resolvedTarget = peer.convId;
            } else {
              throw new DomainError("invalid");
            }
            const validMemoryId =
              kind === "relay" &&
              b.memoryId &&
              db.queryOne("SELECT 1 FROM memories WHERE id=?", [b.memoryId])
                ? b.memoryId
                : undefined;
            const result = createTicket(db, clock, creator, {
              content:
                kind === "relay"
                  ? "仅将授权来源中的事实署名转告给对方。"
                  : b.content,
              dueAt: b.dueAt,
              kind,
              target: resolvedTarget,
              sources: validMemoryId
                ? [{ type: "memory", id: validMemoryId }]
                : [{ type: "message", id: messageId, rev: 1 }],
            });
            await afterSave();
            return result;
          },
        },
      ] as const,
  );
}
