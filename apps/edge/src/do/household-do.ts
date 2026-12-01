import { DurableObject } from "cloudflare:workers";
import { Hono } from "hono";
import { z } from "zod";
import {
  archaeologyDefinitions,
  applyHouseholdMigrations,
  HouseholdService,
  DomainError,
  assertViewer,
  sendMessage,
  configureByok,
  getByokPublicView,
  getByokSecretRecord,
  withApiKey,
  meteredClient,
  systemClock,
  type Model,
  advanceYardIntent,
  compileBehavior,
  getSoul,
  setSoul,
  type YardIntent,
  claimDueJobs,
  markJobDone,
  reconcileNextAlarmAt,
  expireMemories,
  sourceEvidence,
  applyExtraction,
  extraction,
} from "@cattt/core";
import type { Env, JobParams } from "../env";
import { DoSqlDriver } from "./sql-driver";
import { notifyPublished } from "../push/apns";
const clock = systemClock;
const byok = z.strictObject({
  provider: z.string().min(1),
  baseUrl: z.url(),
  smart: z.string().min(1),
  fast: z.string().min(1),
  key: z.string().min(1),
  dailyBgTokenLimit: z.number().int().nonnegative().optional(),
});
const diary = z.strictObject({
  id: z.string().optional(),
  date: z.iso.date(),
  content: z.string(),
  catAllowed: z.boolean(),
  clientOpId: z.string().optional(),
});
type Attachment = { memberId: string; deviceId: string; scene: string };
// Only the currently executing provider request owns this tail. SQLite remains
// authoritative across hibernation, and waitUntil keeps the stream alive.
type LiveTurn = {
  draft: string;
  owner: string | null;
  run: { error?: string };
};
class StreamingService extends HouseholdService {
  constructor(
    db: DoSqlDriver,
    private completed: (
      id: string,
      status: string,
      follow: string | null,
    ) => void,
  ) {
    super(db);
  }
  override finish(...args: Parameters<HouseholdService["finish"]>) {
    const follow = super.finish(...args);
    this.completed(args[0], args[1], follow?.id ?? null);
    return follow;
  }
}
export class HouseholdDO extends DurableObject<Env> {
  private db = new DoSqlDriver(this.ctx.storage);
  private streams = new Map<string, LiveTurn>();
  private service = new StreamingService(this.db, (id, status, follow) => {
    const live = this.streams.get(id);
    if (!live) return;
    this.streams.delete(id);
    if (follow) this.streams.set(follow, { ...live, draft: "" });
    const error =
      status === "failed" ? (live.run.error ?? "model_error") : undefined;
    this.broadcastToScope(live.owner, {
      type: "turn." + status,
      turnId: id,
      error,
    });
  });
  private routes = new Hono<{ Variables: { member: string } }>();
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    applyHouseholdMigrations(this.db);
    this.service.recoverOrphanedTurns();
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS invitation_receipts(code TEXT PRIMARY KEY,member TEXT NOT NULL)",
    );
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS extracted_sources(id TEXT PRIMARY KEY)",
    );
    const app = this.routes;
    app.onError((e, c) => {
      const code =
        e instanceof DomainError
          ? e.code
          : e instanceof z.ZodError || e instanceof SyntaxError
            ? "invalid"
            : "internal";
      return c.json(
        { error: code },
        code === "forbidden"
          ? 403
          : code === "conflict"
            ? 409
            : code === "internal"
              ? 500
              : 400,
      );
    });
    app.use("*", async (c, next) => {
      const member = c.req.header("x-member") ?? "";
      assertViewer(this.db, { viewerMemberId: member, scope: "dm" });
      c.set("member", member);
      await next();
    });
    app.get("/bootstrap", (c) => c.json(this.service.bootstrap(c.var.member)));
    app.get("/sync", (c) =>
      c.json(
        this.service.pullSyncEvents(
          c.var.member,
          z.coerce
            .number()
            .int()
            .nonnegative()
            .parse(c.req.query("after_seq") ?? 0),
          z.coerce
            .number()
            .int()
            .positive()
            .parse(c.req.query("limit") ?? 100),
        ),
      ),
    );
    app.get("/conversations/:id/messages", (c) =>
      c.json(
        this.service.listMessages(
          c.var.member,
          c.req.param("id"),
          z.coerce
            .number()
            .int()
            .positive()
            .parse(c.req.query("limit") ?? 50),
        ),
      ),
    );
    app.post("/conversations/:id/messages", async (c) => {
      const body = sendMessage.parse(await c.req.json()),
        id = c.req.param("id");
      const result = this.service.send(
        c.var.member,
        id,
        body.client_op_id,
        body.content,
      );
      if (
        result.assistantMessage.status === "streaming" &&
        result.assistantMessage.reply_to_id === result.userMessage.id
      )
        this.ctx.waitUntil(this.drive(result.turnId, id));
      await this.reconcileAlarm();
      return c.json(result, 202);
    });
    app.post("/turns/:id/cancel", (c) => {
      const turn = c.req.param("id"),
        wasRunning = this.streams.has(turn),
        follow = this.service.cancel(c.var.member, turn);
      const row = this.db.queryOne<{ conversation_id: string }>(
        "SELECT conversation_id FROM messages WHERE id=?",
        [turn],
      )!;
      if (!wasRunning)
        this.broadcastToScope(this.owner(row.conversation_id), {
          type: "turn.cancelled",
          turnId: turn,
        });
      if (follow)
        this.ctx.waitUntil(this.drive(follow.id, row.conversation_id));
      return c.json({ ok: true });
    });
    app.put("/diaries", async (c) =>
      c.json({
        id: this.service.saveDiary(
          c.var.member,
          diary.parse(await c.req.json()),
        ),
      }),
    );
    app.patch("/memories/:id", async (c) => {
      const b = z
        .strictObject({
          content: z.string().min(1),
          searchTerms: z.string().optional(),
        })
        .parse(await c.req.json());
      this.service.editMemory(
        c.var.member,
        c.req.param("id"),
        b.content,
        b.searchTerms,
      );
      return c.json({ ok: true });
    });
    app.delete("/memories/:id", (c) => {
      this.service.editMemory(c.var.member, c.req.param("id"), null);
      return c.json({ ok: true });
    });
    app.put("/byok", async (c) => {
      const b = byok.parse(await c.req.json());
      return c.json(
        await configureByok(this.db, clock, c.var.member, this.kek(), b),
      );
    });
    app.get("/byok", (c) => c.json(getByokPublicView(this.db, c.var.member)));
    app.post("/yard/action", async (c) => {
      const b = z
        .strictObject({ water: z.boolean().default(false) })
        .parse(await c.req.json());
      return c.json(this.advance(b.water));
    });
    app.get("/ws", (c) => {
      if (c.req.header("Upgrade")?.toLowerCase() !== "websocket")
        return c.text("需要 WebSocket", 426);
      const pair = new WebSocketPair(),
        socket = pair[1];
      this.ctx.acceptWebSocket(socket);
      socket.serializeAttachment({
        memberId: c.var.member,
        deviceId: c.req.header("x-device"),
        scene: "yard",
      });
      for (const event of this.service.snapshots(c.var.member)) {
        const draft = this.streams.get(String(event.turnId))?.draft;
        socket.send(
          JSON.stringify(
            draft === undefined
              ? event
              : { ...event, content: draft, offset: draft.length },
          ),
        );
      }
      this.advance(false);
      this.presence();
      return new Response(null, { status: 101, webSocket: pair[0] });
    });
  }
  fetch(req: Request) {
    return this.routes.fetch(req);
  }
  private kek() {
    return Uint8Array.from(atob(this.env.CATTT_KEK_V1), (c) => c.charCodeAt(0));
  }
  private owner(id: string) {
    return this.db.queryOne<{ owner_member_id: string | null }>(
      "SELECT owner_member_id FROM conversations WHERE id=?",
      [id],
    )!.owner_member_id;
  }
  private broadcastToScope(owner: string | null, payload: unknown) {
    const encoded = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment;
      if (
        ws.readyState === WebSocket.OPEN &&
        (owner === null || a.memberId === owner)
      ) {
        try {
          ws.send(encoded);
        } catch {
          // Ignore a single broken socket so healthy peers still receive updates.
        }
      }
    }
  }
  private presence() {
    this.broadcastToScope(null, {
      type: "presence",
      members: this.ctx
        .getWebSockets()
        .filter((w) => w.readyState === WebSocket.OPEN)
        .map((w) => w.deserializeAttachment() as Attachment),
    });
  }
  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    try {
      const { scene } = z
        .strictObject({ scene: z.enum(["yard", "chat", "away"]) })
        .parse(JSON.parse(String(message)));
      ws.serializeAttachment({
        ...(ws.deserializeAttachment() as Attachment),
        scene,
      });
      this.presence();
    } catch {
      ws.close(1008, "无效场景");
    }
  }
  webSocketClose(ws: WebSocket, code: number) {
    ws.close(code === 1005 ? 1000 : code);
    this.presence();
  }
  webSocketError(ws: WebSocket) {
    ws.close(1011, "连接异常");
    this.presence();
  }
  private advance(water: boolean) {
    const now = Date.now(),
      prior = getSoul(this.db, "yard_intent") as YardIntent | null;
    const intent = advanceYardIntent(prior ?? { action: "watch", since: now }, {
      now,
      hour: new Date(now).getUTCHours(),
      rain: false,
      water,
      behavior: compileBehavior("slow", {}),
    });
    if (intent !== prior) {
      setSoul(this.db, "yard_intent", intent, now);
      this.broadcastToScope(null, { type: "yard.intent", intent });
    }
    return intent;
  }
  join(
    id: string,
    nickname: string,
    invite?: { code: string; expiresAt: number; creator: string },
  ) {
    try {
      return this.db.transaction(() => {
        if (invite) {
          const prior = this.db.queryOne<{ member: string }>(
            "SELECT member FROM invitation_receipts WHERE code=?",
            [invite.code],
          );
          if (prior) return prior.member === id ? "ok" : "invalid";
          assertViewer(this.db, {
            viewerMemberId: invite.creator,
            scope: "dm",
          });
          if (invite.expiresAt <= Date.now()) return "invalid";
          this.db.exec(
            "INSERT OR IGNORE INTO invitation_receipts VALUES(?,?)",
            [invite.code, id],
          );
        }
        this.service.join(id, nickname);
        return "ok";
      });
    } catch (e) {
      if (e instanceof DomainError) return e.code;
      throw e;
    }
  }
  exportPersonal(member: string) {
    return this.service.exportPersonal(member);
  }
  async leave(member: string) {
    if (
      this.db.queryOne(
        "SELECT id FROM members WHERE id=? AND left_at IS NULL",
        [member],
      )
    )
      this.service.leave(member);
    this.db.exec(
      "DELETE FROM extracted_sources WHERE id NOT IN (SELECT id FROM messages)",
    );
    for (const ws of this.ctx.getWebSockets())
      if ((ws.deserializeAttachment() as Attachment).memberId === member)
        ws.close(1000, "已退院");
    this.presence();
    await this.reconcileAlarm();
  }
  private model(category: "chat" | "memory"): Model {
    return async (messages, signal, delta) => {
      const record = getByokSecretRecord(this.db);
      if (!record) throw new DomainError("byok_unauthorized");
      return withApiKey(this.kek(), record, (key) =>
        meteredClient(this.db, clock, category, {
          key,
          model: category === "chat" ? record.smart_model : record.fast_model,
          baseUrl: record.base_url,
          tools: category === "chat" ? archaeologyDefinitions : undefined,
          maxOutputTokens: 2048,
          fetcher: this.env.MODEL_TRANSPORT
            ? (url, init) => this.env.MODEL_TRANSPORT!.fetch(url, init)
            : undefined,
        })(messages, signal, delta),
      );
    };
  }
  private async drive(turn: string, id: string) {
    if (this.streams.has(turn)) return;
    const row = this.db.queryOne<{ content: string }>(
      "SELECT content FROM messages WHERE id=? AND status='streaming'",
      [turn],
    );
    if (!row) return;
    const owner = this.owner(id),
      run: { error?: string } = {};
    this.streams.set(turn, { draft: row.content, owner, run });
    const model = this.model("chat");
    try {
      await this.service.driveTurn(
        turn,
        async (...args) => {
          try {
            return await model(...args);
          } catch (e) {
            run.error = e instanceof DomainError ? e.code : "model_error";
            throw e;
          }
        },
        (event) => {
          const live = this.streams.get(event.turnId);
          if (live) live.draft += event.delta;
          this.broadcastToScope(owner, event);
        },
      );
    } catch {
      // runTurn calls finish before rethrowing. Context assembly can also fail
      // before runTurn starts, in which case the placeholder still needs closing.
      if (this.streams.has(turn))
        this.service.finish(turn, "failed", this.streams.get(turn)!.draft);
    } finally {
      for (const [id, live] of this.streams)
        if (live.run === run) this.streams.delete(id);
    }
  }
  async submitWorkflowReport(runId: string, report: unknown) {
    const prior = this.db.queryOne<{ status: string }>(
      "SELECT status FROM ticket_runs WHERE run_id=?",
      [runId],
    );
    const id = this.service.submitWorkflowReport(runId, report);
    if (id && prior?.status === "dispatched") {
      const r = this.db.queryOne<{
        report_json: string;
        target_conversation_id: string;
      }>(
        "SELECT r.report_json,t.target_conversation_id FROM ticket_runs r JOIN tickets t ON t.id=r.ticket_id WHERE r.run_id=?",
        [runId],
      )!;
      this.broadcastToScope(this.owner(r.target_conversation_id), {
        type: "workflow.published",
        id,
      });
      this.ctx.waitUntil(
        notifyPublished(this.env, JSON.parse(r.report_json).recipients, id),
      );
    }
    return id;
  }
  async extractSource(id: string) {
    if (this.db.queryOne("SELECT 1 FROM extracted_sources WHERE id=?", [id]))
      return;
    const evidence = { type: "message" as const, id, rev: 1 },
      source = sourceEvidence(this.db, evidence);
    if (!source || !getByokSecretRecord(this.db)) return;
    const result = await this.model("memory")(
      [
        {
          role: "system",
          content:
            "抽取有逐字引文的记忆，输出 JSON 数组。结构：" +
            JSON.stringify(z.toJSONSchema(extraction)),
        },
        { role: "user", content: source.content },
      ],
      new AbortController().signal,
      () => {},
    );
    this.db.transaction(() => {
      if (
        !this.db.queryOne("SELECT 1 FROM extracted_sources WHERE id=?", [id])
      ) {
        applyExtraction(this.db, clock, evidence, JSON.parse(result.text));
        this.db.exec("INSERT INTO extracted_sources VALUES(?)", [id]);
      }
    });
    await this.reconcileAlarm();
  }
  private async reconcileAlarm() {
    const next = reconcileNextAlarmAt(this.db);
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }
  async alarm() {
    // workerd can retry an interrupted alarm after claim but before workflow acknowledgement.
    this.db.exec(
      "UPDATE scheduled_jobs SET status='pending' WHERE status='dispatched'",
    );
    const jobs = claimDueJobs(this.db, Date.now());
    for (const job of jobs) {
      try {
        if (job.kind === "memory_expire") {
          this.db.transaction(() => {
            markJobDone(this.db, job.id, Date.now());
            expireMemories(this.db, clock);
          });
          continue;
        }
        const data = JSON.parse(job.payload_json) as Partial<JobParams>;
        const runId =
          data.runId ?? job.id.replaceAll(":", "-") + "-" + job.created_at;
        const params = { ...data, runId, objectId: this.ctx.id.toString() };
        if (job.kind === "extract_debounce") {
          params.sourceIds = this.db
            .query<{ id: string }>(
              "SELECT id FROM messages WHERE conversation_id=? AND sender_kind='member' AND id NOT IN (SELECT id FROM extracted_sources) ORDER BY rowid",
              [data.conversationId ?? ""],
            )
            .map((r) => r.id);
        }
        const workflow =
          job.kind === "extract_debounce"
            ? this.env.EXTRACT_MEMORY_WORKFLOW
            : job.kind === "ticket_due"
              ? this.env.DELEGATION_WORKFLOW
              : this.env.DAILY_CAT_DIARY_WORKFLOW;
        await workflow.createBatch([{ id: runId, params }]);
        this.db.exec(
          "UPDATE scheduled_jobs SET status='done' WHERE id=? AND status='dispatched' AND created_at=?",
          [job.id, job.created_at],
        );
      } catch {
        this.db.exec(
          "UPDATE scheduled_jobs SET status='pending',run_at=? WHERE id=? AND status='dispatched'",
          [Date.now() + 10000, job.id],
        );
      }
    }
    await this.reconcileAlarm();
  }
}
