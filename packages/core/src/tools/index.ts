import { assertViewer } from "../context/visibility";
import type { Clock } from "../ids";
import { providers, type ProviderId } from "../llm/providers";
import type { SqlDriver } from "../storage/driver";
import { DomainError, type View } from "../types";
import type { WebSearch } from "../web/types";
import { z } from "zod";
import { reads } from "./reads";
import { ticketTools } from "./tickets";
import { webTools } from "./web";
import type { Context, Role, Run } from "./spec";
export type { ToolSpec } from "./spec";

import { spec } from "./spec";
const workerTools = [
  spec(
    "save_progress",
    "保存已完成的工作与来源，供后续轮次使用。",
    z.strictObject({ note: z.string().trim().min(1).max(500) }),
    (ctx, { note }) => {
      ctx.run.saveProgress!(note);
      return { ok: true };
    },
    {
      roles: ["worker"],
      effect: "internal_write",
      available: (ctx) => !!ctx.run.saveProgress,
    },
  ),
  spec(
    "set_followup",
    "请求补充时设置自动补充时间（Unix 毫秒）及内容。",
    z.strictObject({
      at: z.number().int().positive(),
      note: z.string().trim().min(1).max(500),
    }),
    (ctx, { at, note }) =>
      ctx.run.setFollowup!(at, note)
        ? { ok: true }
        : { error: "仅在等待补充时有效" },
    {
      roles: ["worker"],
      effect: "internal_write",
      available: (ctx) => !!ctx.run.setFollowup,
    },
  ),
];
const specs = [...workerTools, ...reads, ...ticketTools, ...webTools].sort(
  (a, b) => a.name.localeCompare(b.name, "en"),
);
export class ToolFactory {
  constructor(
    private db: SqlDriver,
    private clock: Clock,
    private web?: WebSearch,
  ) {}
  build({ role, view, run }: { role: Role; view: View; run: Run }) {
    if (role === "worker" && run.ticketId) {
      const ticket = this.db.queryOne<{
        creator_member_id: string;
        kind: View["scope"];
        owner_member_id: string | null;
      }>(
        "SELECT t.creator_member_id,c.kind,c.owner_member_id FROM tickets t JOIN conversations c ON c.id=t.target_conversation_id AND c.status='active' WHERE t.id=?",
        [run.ticketId],
      );
      if (
        !ticket ||
        ticket.creator_member_id !== view.viewerMemberId ||
        (ticket.kind === "dm" &&
          ticket.owner_member_id !== ticket.creator_member_id)
      )
        throw new DomainError("forbidden");
      view = { scope: ticket.kind, viewerMemberId: ticket.creator_member_id };
    }
    const profile = this.db.queryOne<{ provider: ProviderId }>(
      "SELECT provider FROM byok_configs WHERE id='default'",
    );
    const ctx: Context = {
      db: this.db,
      clock: this.clock,
      view: { ...view },
      run: { ...run },
      web: this.web,
      issued: new Set(),
      sawWeb: false,
      searchEnabled: !!(
        this.web &&
        profile &&
        providers[profile.provider]?.search === "deepseek"
      ),
    };
    const available = specs.filter(
      (s) => s.roles.includes(role) && s.available(ctx),
    );
    const definitions = available.map((s) => ({
      type: "function",
      function: {
        name: s.name,
        description: s.description,
        parameters: z.toJSONSchema(s.input, { io: "input" }),
      },
    }));
    const execute = (name: string, args: unknown) => {
      const s = available.find((s) => s.name === name);
      if (!s) throw new DomainError("forbidden");
      assertViewer(this.db, ctx.view);
      return s.execute(ctx, args);
    };
    // runTurn validates the whole batch before the first side effect.
    const tools = new Map(
      available.map((s) => [
        s.name,
        { schema: s.input, execute: (args: unknown) => execute(s.name, args) },
      ]),
    );
    return { definitions, execute, tools };
  }
}
