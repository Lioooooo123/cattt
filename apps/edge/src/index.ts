import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "./env";
import {
  accessToken,
  hashToken,
  issueAppleNonce,
  newRefresh,
  verifyAccess,
  verifyAppleNonce,
} from "./auth/jwt";
import { verifyAppleIdentityToken } from "./auth/apple";
export { HouseholdDO } from "./do/household-do";
export { TriageWorkflow } from "./workflows/triage";
export { DelegationWorkflow } from "./workflows/delegation";
export { ExtractMemoryWorkflow } from "./workflows/extract-memory";
export { DailyCatDiaryWorkflow } from "./workflows/daily-cat-diary";
type Session = {
  user_id: string;
  device_id: string;
  id: string;
  display_name: string;
};
const app = new Hono<{ Bindings: Env; Variables: { session: Session } }>();
const day = 86400000;
app.onError((e, c) =>
  c.json(
    {
      error:
        e instanceof z.ZodError || e instanceof SyntaxError
          ? "invalid"
          : "internal",
    },
    e instanceof z.ZodError || e instanceof SyntaxError ? 400 : 500,
  ),
);
const MAX_LOGIN_BODY_BYTES = 16_384;
const APPLE_NONCE_TTL_MS = 5 * 60_000;
async function readLimitedText(req: Request, maxBytes: number) {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}
app.get("/healthz", (c) => c.json({ ok: true, service: "cattt-edge" }));
app.post("/api/auth/apple/nonce", async (c) =>
  c.json(await issueAppleNonce(c.env.JWT_SECRET, Date.now() + APPLE_NONCE_TTL_MS)),
);
app.post("/api/auth/login", async (c) => {
  const rawBody = await readLimitedText(c.req.raw, MAX_LOGIN_BODY_BYTES);
  if (rawBody === null) return c.json({ error: "invalid" }, 413);
  const body = z
    .strictObject({
      email: z.email().max(320).optional(),
      identityToken: z.string().min(1).max(8_192).optional(),
      nonce: z.string().min(16).max(160).optional(),
      emailToken: z.string().min(1).max(4_096).optional(),
      deviceId: z.string().min(1).max(128),
      nickname: z.string().min(1).max(80).default("成员"),
    })
    .parse(JSON.parse(rawBody));
  const db = c.env.DB;
  let column: "apple_sub" | "email", value: string;
  if (body.identityToken && c.env.APPLE_VERIFIER) {
    const verified = await c.env.APPLE_VERIFIER.fetch(
      "https://verifier/verify",
      {
        method: "POST",
        body: JSON.stringify({
          identityToken: body.identityToken,
          ...(body.nonce ? { nonce: body.nonce } : {}),
        }),
      },
    );
    if (!verified.ok) return c.json({ error: "unauthorized" }, 401);
    column = "apple_sub";
    value = z
      .object({ sub: z.string().min(1) })
      .parse(await verified.json()).sub;
  } else if (body.identityToken && c.env.APPLE_CLIENT_IDS) {
    if (!body.nonce) return c.json({ error: "unauthorized" }, 401);
    const challenge = await verifyAppleNonce(c.env.JWT_SECRET, body.nonce);
    if (!challenge) return c.json({ error: "unauthorized" }, 401);
    const verified = await verifyAppleIdentityToken(
      body.identityToken,
      c.env.APPLE_CLIENT_IDS,
      challenge.nonceHash,
      c.env.APPLE_JWKS_TRANSPORT,
    );
    if (!verified.ok) {
      if (verified.reason === "jwks_unavailable")
        return c.json({ error: "unavailable" }, 503, { "Retry-After": "5" });
      return c.json({ error: "unauthorized" }, 401);
    }
    const consumeAt = Date.now();
    if (challenge.expiresAt <= consumeAt)
      return c.json({ error: "unauthorized" }, 401);
    const [, inserted] = await db.batch([
      db.prepare("DELETE FROM auth_nonces WHERE expires_at<=?").bind(consumeAt),
      db
        .prepare(
          "INSERT OR IGNORE INTO auth_nonces(nonce_hash,expires_at,used_at) VALUES(?,?,?) RETURNING nonce_hash",
        )
        .bind(challenge.nonceHash, challenge.expiresAt, consumeAt),
    ]);
    if (!inserted.results?.length)
      return c.json({ error: "unauthorized" }, 401);
    column = "apple_sub";
    value = verified.sub;
  } else if (body.emailToken && c.env.EMAIL_VERIFIER) {
    const verified = await c.env.EMAIL_VERIFIER.fetch(
      "https://verifier/verify",
      { method: "POST", body: JSON.stringify({ emailToken: body.emailToken }) },
    );
    if (!verified.ok) return c.json({ error: "unauthorized" }, 401);
    column = "email";
    value = z
      .object({ email: z.email() })
      .parse(await verified.json())
      .email.toLowerCase();
  } else if (body.email && c.env.TEST_EMAIL_LOGIN === "1") {
    column = "email";
    value = body.email.toLowerCase();
  } else return c.json({ error: "unauthorized" }, 401);
  const now = Date.now();
  const user = await db
    .prepare(
      `INSERT INTO users(id,${column},display_name,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(${column}) DO UPDATE SET updated_at=excluded.updated_at RETURNING id`,
    )
    .bind(crypto.randomUUID(), value, body.nickname, now, now)
    .first<{ id: string }>();
  const sid = crypto.randomUUID(),
    refreshToken = newRefresh(),
    userId = user!.id;
  await db
    .prepare("INSERT INTO sessions VALUES(?,?,?,?,?,NULL,?)")
    .bind(
      sid,
      userId,
      body.deviceId,
      await hashToken(refreshToken),
      now + 30 * day,
      now,
    )
    .run();
  return c.json({
    userId,
    accessToken: await accessToken(c.env.JWT_SECRET, userId, sid),
    refreshToken,
  });
});
app.post("/api/auth/refresh", async (c) => {
  const { refreshToken: prior } = z
      .object({ refreshToken: z.string() })
      .parse(await c.req.json()),
    refreshToken = newRefresh(),
    now = Date.now();
  const session = await c.env.DB.prepare(
    "UPDATE sessions SET refresh_token_hash=?,expires_at=? WHERE refresh_token_hash=? AND revoked_at IS NULL AND expires_at>? RETURNING id,user_id",
  )
    .bind(
      await hashToken(refreshToken),
      now + 30 * day,
      await hashToken(prior),
      now,
    )
    .first<Session>();
  if (!session) return c.json({ error: "unauthorized" }, 401);
  return c.json({
    accessToken: await accessToken(
      c.env.JWT_SECRET,
      session.user_id,
      session.id,
    ),
    refreshToken,
  });
});
app.use("/api/*", async (c, next) => {
  const claims = await verifyAccess(
    c.env.JWT_SECRET,
    (c.req.header("authorization") ?? "").replace(/^Bearer /, ""),
  );
  const session =
    claims &&
    (await c.env.DB.prepare(
      "SELECT s.*,u.display_name FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=? AND s.user_id=? AND s.revoked_at IS NULL AND s.expires_at>?",
    )
      .bind(claims.sid, claims.sub, Date.now())
      .first<Session>());
  if (!session) return c.json({ error: "unauthorized" }, 401);
  c.set("session", session);
  await next();
});
app.put("/api/devices/push-token", async (c) => {
  const { user_id, device_id } = c.var.session;
  const b = z
    .strictObject({
      apnsToken: z.string().regex(/^(?:[a-f0-9]{2}){1,256}$/i),
      deviceId: z.string().optional(),
      environment: z.enum(["production", "sandbox"]),
      platform: z.enum(["ios", "macos"]).default("ios"),
    })
    .parse(await c.req.json());
  if (b.deviceId !== undefined && b.deviceId !== device_id)
    return c.json({ error: "forbidden" }, 403);
  await c.env.DB.batch([
    c.env.DB.prepare(
      "DELETE FROM device_push_tokens WHERE apns_token=? AND environment=?",
    ).bind(b.apnsToken.toLowerCase(), b.environment),
    c.env.DB.prepare(
      "INSERT OR REPLACE INTO device_push_tokens VALUES(?,?,?,?,?,?)",
    ).bind(
      user_id,
      device_id,
      b.platform,
      b.apnsToken.toLowerCase(),
      b.environment,
      Date.now(),
    ),
  ]);
  return c.json({ ok: true });
});
app.delete("/api/devices/push-token", async (c) => {
  await c.env.DB.prepare(
    "DELETE FROM device_push_tokens WHERE user_id=? AND device_id=?",
  )
    .bind(c.var.session.user_id, c.var.session.device_id)
    .run();
  return c.json({ ok: true });
});
app.post("/api/auth/logout", async (c) => {
  await c.env.DB.prepare("UPDATE sessions SET revoked_at=? WHERE id=?")
    .bind(Date.now(), c.var.session.id)
    .run();
  return c.json({ ok: true });
});
app.post("/api/households", async (c) => {
  const db = c.env.DB,
    s = c.var.session,
    now = Date.now();
  const prior = await db
    .prepare("SELECT role, household_id FROM household_members WHERE user_id=?")
    .bind(s.user_id)
    .first<{ role: string; household_id: string }>();
  if (prior && prior.role !== "creating")
    return c.json({ error: "conflict" }, 409);
  const id = prior?.household_id ?? crypto.randomUUID();
  if (!prior)
    await db.batch([
      db
        .prepare("INSERT INTO households(id,do_name,created_at) VALUES(?,?,?)")
        .bind(id, id, now),
      db
        .prepare("INSERT INTO household_members VALUES(?,?,'creating',?,?)")
        .bind(id, s.user_id, s.display_name, now),
    ]);
  await c.env.HOUSEHOLDS.getByName(id).join(s.user_id, s.display_name);
  await db
    .prepare(
      "UPDATE household_members SET role='creator' WHERE household_id=? AND user_id=?",
    )
    .bind(id, s.user_id)
    .run();
  return c.json({ householdId: id }, 201);
});
app.post("/api/households/join", async (c) => {
  const { code } = z
      .strictObject({ code: z.string().length(6) })
      .parse(await c.req.json()),
    db = c.env.DB,
    s = c.var.session;
  // Reserve one admission per account while the household authority checks capacity.
  // Routing membership becomes visible only in the final D1 transaction.
  const invite = await db
    .prepare(
      `UPDATE OR IGNORE invites SET used_by=? WHERE code=?
 AND used_at IS NULL AND revoked_at IS NULL AND ((used_by IS NULL AND expires_at>?) OR used_by=?)
 AND NOT EXISTS (SELECT 1 FROM household_members WHERE user_id=?)
 RETURNING household_id,expires_at,created_by`,
    )
    .bind(s.user_id, code, Date.now(), s.user_id, s.user_id)
    .first<{ household_id: string; expires_at: number; created_by: string }>();
  if (!invite) return c.json({ error: "invalid" }, 409);
  const id = invite.household_id;
  const outcome = await c.env.HOUSEHOLDS.getByName(id).join(
    s.user_id,
    s.display_name,
    { code, expiresAt: invite.expires_at, creator: invite.created_by },
  );
  if (outcome !== "ok") {
    await db
      .prepare(
        "UPDATE invites SET used_by=NULL WHERE code=? AND used_by=? AND used_at IS NULL",
      )
      .bind(code, s.user_id)
      .run();
    return c.json({ error: outcome }, 409);
  }
  await db.batch([
    db
      .prepare(
        "UPDATE invites SET used_at=? WHERE code=? AND used_by=? AND used_at IS NULL",
      )
      .bind(Date.now(), code, s.user_id),
    db
      .prepare(
        "INSERT INTO household_members VALUES(?,?,'member',?,?) ON CONFLICT(household_id,user_id) DO NOTHING",
      )
      .bind(id, s.user_id, s.display_name, Date.now()),
  ]);
  return c.json({ householdId: id });
});
app.all("/api/*", async (c) => {
  const s = c.var.session,
    db = c.env.DB;
  const row = await db
    .prepare(
      "SELECT household_id FROM household_members WHERE user_id=? AND role IN ('creator','member')",
    )
    .bind(s.user_id)
    .first<{ household_id: string }>();
  if (!row) return c.json({ error: "forbidden" }, 403);
  const id = row.household_id,
    stub = c.env.HOUSEHOLDS.getByName(id),
    path = c.req.path.slice(4);
  if (
    c.req.query("householdId") !== undefined ||
    c.req.query("memberId") !== undefined
  )
    return c.json({ error: "forbidden" }, 403);
  if (c.req.method === "POST") {
    if (path === "/households/invites") {
      const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
      const code = Array.from(
        crypto.getRandomValues(new Uint8Array(6)),
        (n) => alphabet[n % alphabet.length],
      ).join("");
      await db
        .prepare(
          "INSERT INTO invites(code,household_id,created_by,expires_at,created_at) VALUES(?,?,?,?,?)",
        )
        .bind(code, id, s.user_id, Date.now() + day, Date.now())
        .run();
      return c.json({ code });
    }
    if (path === "/households/export")
      return c.json(await stub.exportPersonal(s.user_id));
    if (path === "/households/leave") {
      await stub.leave(s.user_id);
      await db.batch([
        db
          .prepare(
            "DELETE FROM household_members WHERE user_id=? AND household_id=?",
          )
          .bind(s.user_id, id),
        db
          .prepare("UPDATE sessions SET revoked_at=? WHERE user_id=?")
          .bind(Date.now(), s.user_id),
        db
          .prepare(
            "UPDATE invites SET revoked_at=? WHERE created_by=? AND household_id=?",
          )
          .bind(Date.now(), s.user_id, id),
      ]);
      return c.json({ ok: true });
    }
  }
  const url = new URL(c.req.url);
  url.pathname = path;
  const request = new Request(url, c.req.raw);
  request.headers.delete("authorization");
  request.headers.set("x-member", s.user_id);
  request.headers.set("x-device", s.device_id);
  return stub.fetch(request);
});
export default app;
