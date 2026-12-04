import {
  SELF,
  env,
  applyD1Migrations,
  runInDurableObject,
  runDurableObjectAlarm,
  type D1Migration,
} from "cloudflare:test";
import { beforeAll, it, expect } from "vitest";
import { dispatchTicket, applyExtraction, systemClock } from "@cattt/core";
import { DoSqlDriver } from "../src/do/sql-driver";
import {
  base64url,
  decodeBase64Url,
  encodedJson,
  issueAppleNonce,
  verifyAppleNonce,
} from "../src/auth/jwt";
import {
  resetAppleJwksCache,
  verifyAppleIdentityToken,
} from "../src/auth/apple";
import type { Env } from "../src/env";
declare global {
  namespace Cloudflare {
    interface Env extends EdgeBindings {
      MIGRATIONS: D1Migration[];
      APPLE_TEST_PRIVATE_JWK: string;
    }
  }
}
type EdgeBindings = Env;
beforeAll(() => applyD1Migrations(env.DB, env.MIGRATIONS));
function api(
  path: string,
  token = "",
  body?: unknown,
  method = body ? "POST" : "GET",
  headers: Record<string, string> = {},
) {
  return SELF.fetch("https://cattt.test/api/" + path, {
    method,
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}
async function json<T>(r: Promise<Response>): Promise<T> {
  const res = await r;
  expect(res.ok, await res.clone().text()).toBe(true);
  return res.json<T>();
}
async function user() {
  return json<{ accessToken: string; userId: string; refreshToken: string }>(
    api("auth/login", "", {
      email: crypto.randomUUID() + "@example.com",
      deviceId: "phone",
      nickname: "猫",
    }),
  );
}
async function home() {
  const a = await user(),
    b = await user();
  const { householdId } = await json<{ householdId: string }>(
    api("households", a.accessToken, {}),
  );
  const invite = () =>
    json<{ code: string }>(api("households/invites", a.accessToken, {}));
  const { code } = await invite();
  expect(code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
  await json(api("households/join", b.accessToken, { code }));
  const { conversations } = await json<{
    conversations: { id: string; kind: string }[];
  }>(api("bootstrap", a.accessToken));
  return {
    a,
    b,
    invite,
    dm: conversations.find((c) => c.kind === "dm")!.id,
    group: conversations.find((c) => c.kind === "group")!.id,
    stub: env.HOUSEHOLDS.getByName(householdId),
  };
}
function activeZone() {
  const offset = new Date().getUTCHours() - 12;
  return offset === 0 ? "UTC" : "Etc/GMT" + (offset > 0 ? "+" : "") + offset;
}
const key = "sk-integration-secret-1234";
const config = {
  key,
  provider: "custom",
  baseUrl: "https://model.example.com",
  smart: "smart",
  fast: "fast",
};
async function ws(token: string) {
  const r = await api("ws", token, undefined, "GET", { Upgrade: "websocket" });
  expect(r.status).toBe(101);
  const socket = r.webSocket!,
    events: { type: string; delta?: string; turnId?: string }[] = [];
  socket.accept();
  socket.addEventListener("message", (e) => {
    events.push(JSON.parse(String(e.data)));
  });
  await expect.poll(() => events.some((e) => e.type === "presence")).toBe(true);
  return { socket, events };
}
it("建院、组队、容量与跨家庭隔离", async () => {
  const h = await home(),
    c = await user();
  const r = await api("households/join", c.accessToken, await h.invite());
  expect(await r.json()).toEqual({ error: "capacity" });
  const other = await home();
  expect(
    (await api("conversations/" + other.dm + "/messages", h.a.accessToken))
      .status,
  ).toBe(403);
});
it("单聊增量与终态仅送本人，群聊送两人", async () => {
  const h = await home();
  await json(api("byok", h.a.accessToken, config, "PUT"));
  const a = await ws(h.a.accessToken),
    b = await ws(h.b.accessToken);
  const baseline = b.events.length;
  for (const id of [h.dm, h.group]) {
    const { turnId } = await json<{ turnId: string }>(
      api("conversations/" + id + "/messages", h.a.accessToken, {
        client_op_id: crypto.randomUUID(),
        content: "你好",
      }),
    );
    await expect
      .poll(() =>
        a.events.some((e) => e.turnId === turnId && e.type === "turn.done"),
      )
      .toBe(true);
    expect(
      a.events.some((e) => e.turnId === turnId && e.type === "turn.delta"),
    ).toBe(true);
    if (id === h.dm) expect(b.events.slice(baseline)).toEqual([]);
    else
      await expect
        .poll(() =>
          b.events.some((e) => e.turnId === turnId && e.type === "turn.delta"),
        )
        .toBe(true);
  }
  a.socket.close();
  b.socket.close();
});
it("重连快照及增量隔离", async () => {
  const h = await home();
  await json(api("byok", h.a.accessToken, config, "PUT"));
  const a = await ws(h.a.accessToken);
  const send = await json<{ turnId: string; seq: number }>(
    api("conversations/" + h.dm + "/messages", h.a.accessToken, {
      client_op_id: "recover",
      content: "私聊原文",
    }),
  );
  await expect
    .poll(
      () =>
        a.events.some(
          (e) => e.turnId === send.turnId && e.type === "turn.delta",
        ),
      { interval: 5 },
    )
    .toBe(true);
  a.socket.close();
  const socket = await ws(h.a.accessToken);
  expect(
    socket.events.find(
      (e) => e.type === "turn.snapshot" && e.turnId === send.turnId,
    ),
  ).toMatchObject({ content: "喵", offset: 1 });
  await expect
    .poll(() =>
      socket.events.find(
        (e) => e.type === "turn.delta" && e.turnId === send.turnId,
      ),
    )
    .toMatchObject({ delta: "你好", offset: 1 });
  await json(
    api(
      "diaries",
      h.a.accessToken,
      { date: "2026-12-01", catAllowed: true, content: "私密日记" },
      "PUT",
    ),
  );
  const events = await json<
    { seq: number; entity_id: string; payload_json: string }[]
  >(api("sync?after_seq=" + (send.seq - 2), h.b.accessToken));
  expect(events.every((e) => e.seq > send.seq - 2)).toBe(true);
  expect(JSON.stringify(events)).not.toMatch(/私聊原文|私密日记/);
  expect(events.some((e) => e.entity_id === send.turnId)).toBe(false);
  socket.socket.close();
});
it("BYOK 只暴露掩码，密文落盘", async () => {
  const h = await home();
  await json(api("byok", h.a.accessToken, config, "PUT"));
  const result = await json<{ keyMask: string }>(api("byok", h.a.accessToken));
  expect(result.keyMask).toBe("****1234");
  expect(JSON.stringify(result)).not.toContain(key);
  const stored = await runInDurableObject(h.stub, (_, s) =>
    s.storage.sql.exec("SELECT * FROM byok_configs").one(),
  );
  expect(JSON.stringify(stored)).not.toContain(key);
  const error = await api(
    "byok",
    h.a.accessToken,
    { ...config, baseUrl: "http://localhost" },
    "PUT",
  );
  expect(error.ok).toBe(false);
  expect(await error.text()).not.toContain(key);
});
async function seed(token: string) {
  return json<{ id: string }>(
    api(
      "diaries",
      token,
      { date: "2026-12-02", content: "我在赶上线", catAllowed: true },
      "PUT",
    ),
  );
}
const episode = {
  action: "ADD",
  kind: "episode",
  subject: null,
  predicate: "近况",
  content: "赶上线",
  quote: "赶上线",
  relay_policy: "no_relay",
};
it("时间轮过期后重排下一项", async () => {
  const h = await home(),
    { id } = await seed(h.a.accessToken);
  await runInDurableObject(h.stub, async (obj, state) => {
    const db = new DoSqlDriver(state.storage);
    applyExtraction(db, systemClock, { type: "diary", id, rev: 1 }, [episode]);
    db.exec("UPDATE memories SET valid_until=1");
    db.exec("UPDATE scheduled_jobs SET run_at=1");
    db.exec(
      "INSERT INTO scheduled_jobs VALUES('later','ticket_due',?,'{}','pending',0,0)",
      [Date.now() + 60000],
    );
    await state.storage.setAlarm(Date.now() + 60000);
  });
  expect(await runDurableObjectAlarm(h.stub)).toBe(true);
  await runInDurableObject(h.stub, async (_, s) => {
    expect(s.storage.sql.exec("SELECT status FROM memories").one().status).toBe(
      "expired",
    );
    expect(await s.storage.getAlarm()).toBe(
      s.storage.sql
        .exec("SELECT run_at FROM scheduled_jobs WHERE id='later'")
        .one().run_at,
    );
  });
});
it("汇报幂等且撤回后拒发", async () => {
  const h = await home(),
    { id } = await seed(h.a.accessToken);
  const run = () =>
    runInDurableObject(h.stub, (_, s) =>
      dispatchTicket(new DoSqlDriver(s.storage), systemClock, {
        creator: h.a.userId,
        target: h.dm,
        kind: "delegation",
        sources: [{ type: "diary", id, rev: 1 }],
      }),
    );
  const first = await run(),
    second = await run(),
    report = { content: "收到" };
  const published = await h.stub.submitWorkflowReport(first, report);
  expect(published).toBeTruthy();
  expect(await h.stub.submitWorkflowReport(first, report)).toBe(published);
  await json(
    api(
      "diaries",
      h.a.accessToken,
      { id, date: "2026-12-02", content: "我在赶上线", catAllowed: false },
      "PUT",
    ),
  );
  expect(await h.stub.submitWorkflowReport(second, report)).toBeNull();
  expect(
    await json<unknown[]>(
      api("conversations/" + h.dm + "/messages", h.a.accessToken),
    ),
  ).toHaveLength(1);
});
it("退院关闭连接、销毁私有数据与会话", async () => {
  const h = await home(),
    { id } = await seed(h.b.accessToken);
  await json(api("byok", h.b.accessToken, config, "PUT"));
  await runInDurableObject(h.stub, (_, s) =>
    applyExtraction(
      new DoSqlDriver(s.storage),
      systemClock,
      { type: "diary", id, rev: 1 },
      [episode],
    ),
  );
  const b = await ws(h.b.accessToken);
  const closed = new Promise((resolve) =>
    b.socket.addEventListener("close", resolve),
  );
  await json(api("households/leave", h.b.accessToken, {}));
  await closed;
  expect((await api("bootstrap", h.b.accessToken)).status).toBe(401);
  await runInDurableObject(h.stub, (_, s) => {
    for (const table of ["memories", "diaries", "byok_configs"])
      expect(
        s.storage.sql.exec("SELECT count(*) n FROM " + table).one().n,
      ).toBe(0);
    expect(
      s.storage.sql
        .exec("SELECT status FROM conversations WHERE kind='group'")
        .one().status,
    ).toBe("archived_readonly");
    expect(
      s.storage.sql
        .exec(
          "SELECT id FROM conversations WHERE owner_member_id=?",
          h.b.userId,
        )
        .toArray(),
    ).toEqual([]);
  });
});
it("refresh 仅能轮转一次，登出立即撤销", async () => {
  const u = await user(),
    body = { refreshToken: u.refreshToken };
  const rotated = await json<typeof u>(api("auth/refresh", "", body));
  expect((await api("auth/refresh", "", body)).status).toBe(401);
  await json(api("auth/logout", rotated.accessToken, {}));
  expect(
    (await api("auth/refresh", "", { refreshToken: rotated.refreshToken }))
      .status,
  ).toBe(401);
  expect((await api("households", u.accessToken, {})).status).toBe(401);
});
it.each([
  [401, "byok_unauthorized"],
  [402, "byok_quota_exceeded"],
  [429, "model_rate_limited"],
])("模型 %s 失败仅广播脱敏错误", async (status, code) => {
  const h = await home();
  await json(
    api(
      "byok",
      h.a.accessToken,
      { ...config, baseUrl: "https://model.example.com/" + status },
      "PUT",
    ),
  );
  const a = await ws(h.a.accessToken);
  const { turnId } = await json<{ turnId: string }>(
    api("conversations/" + h.dm + "/messages", h.a.accessToken, {
      client_op_id: "error",
      content: "喵",
    }),
  );
  await expect
    .poll(() =>
      a.events.find((e) => e.turnId === turnId && e.type === "turn.failed"),
    )
    .toMatchObject({ error: code });
  expect(JSON.stringify(a.events)).not.toContain(key);
  expect(
    await json(api("conversations/" + h.dm + "/messages", h.a.accessToken)),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: turnId, status: "failed" }),
    ]),
  );
  a.socket.close();
});
it("托付 Workflow 等待补充后经 DO 发布，每日猫日记走同一闸门", async () => {
  const h = await home();
  for (const kind of ["delegation", "cat_diary"] as const) {
    const target = kind === "cat_diary" ? h.group : h.dm;
    const runId = await runInDurableObject(h.stub, (_, s) =>
      dispatchTicket(new DoSqlDriver(s.storage), systemClock, {
        creator: h.a.userId,
        target,
        kind,
        sources: [],
      }),
    );
    const binding =
      kind === "delegation"
        ? env.DELEGATION_WORKFLOW
        : env.DAILY_CAT_DIARY_WORKFLOW;
    const instance = await binding.create({
      id: runId,
      params: {
        runId,
        objectId: h.stub.id.toString(),
        needsSupplement: kind === "delegation",
        report:
          kind === "cat_diary"
            ? { diaryDate: "2026-12-02", content: "今天一起坐在院子里" }
            : undefined,
      },
    });
    if (kind === "delegation")
      await instance.sendEvent({
        type: "user-supplement",
        payload: { content: "收到补充" },
      });
    await expect
      .poll(async () => (await instance.status()).status, { timeout: 10000 })
      .toBe("complete");
    expect(
      await runInDurableObject(
        h.stub,
        (_, s) =>
          s.storage.sql
            .exec("SELECT status FROM ticket_runs WHERE run_id=?", runId)
            .one().status,
      ),
    ).toBe("completed");
  }
});
it("消息防抖经 Alarm 派发抽取 Workflow 并排定到期回收", async () => {
  const h = await home();
  await json(api("byok", h.a.accessToken, config, "PUT"));
  await json(
    api("conversations/" + h.dm + "/messages", h.a.accessToken, {
      client_op_id: "extract",
      content: "我在赶上线",
    }),
  );
  await runInDurableObject(h.stub, (_, s) => {
    s.storage.sql.exec(
      "UPDATE scheduled_jobs SET run_at=1 WHERE kind='extract_debounce'",
    );
  });
  expect(await runDurableObjectAlarm(h.stub)).toBe(true);
  await expect
    .poll(
      () =>
        runInDurableObject(h.stub, (_, s) =>
          s.storage.sql.exec("SELECT content FROM memories").toArray(),
        ),
      { timeout: 10000 },
    )
    .toEqual([{ content: "赶上线" }]);
  expect(
    await runInDurableObject(h.stub, (_, s) => s.storage.getAlarm()),
  ).toBeGreaterThan(Date.now());
});
it("小院六地点、设备、预设探针、用量与事项隔离", async () => {
  const h = await home(),
    token = h.a.accessToken;
  for (const location of ["house", "tree", "bed", "grass", "pond", "fence"]) {
    expect(
      await json(api("yard/action", token, { type: "invite_seat", location })),
    ).toMatchObject({ location, companionSeat: { memberId: h.a.userId } });
  }
  expect(
    await json(api("yard/action", token, { type: "pour_water" })),
  ).toMatchObject({ waterLevel: 1 });
  expect(await json(api("yard/action", token, { type: "pet" }))).toMatchObject({
    mood: "happy",
  });
  expect(
    await json(
      api("yard/action", token, { type: "set_weather", weather: "rain" }),
    ),
  ).toMatchObject({ weather: "rain" });
  expect(await json(api("yard", token))).toMatchObject({
    intent: { weather: "rain" },
    members: [],
  });
  expect(
    await json(
      api("byok", token, { provider: "openai", key, verify: true }, "PUT"),
    ),
  ).toMatchObject({ verified: true });
  expect(await json(api("usage?days=30", token))).toHaveProperty(
    "remainingBackgroundTokens",
  );
  await json(
    api(
      "devices/push-token",
      token,
      { apnsToken: "a".repeat(64), environment: "sandbox" },
      "PUT",
    ),
  );
  expect(
    await env.DB.prepare(
      "SELECT user_id FROM device_push_tokens WHERE user_id=?",
    )
      .bind(h.a.userId)
      .first("user_id"),
  ).toBe(h.a.userId);
  await json(api("devices/push-token", token, undefined, "DELETE"));
  const ticket = await json<{ id: string }>(
    api("tickets", token, {
      kind: "reminder",
      target: h.dm,
      content: "喝水",
      dueAt: Date.now() + 60000,
    }),
  );
  expect(await json(api("tickets", h.b.accessToken))).toEqual([]);
  await json(api("tickets/" + ticket.id + "/cancel", token, {}));
  expect(await json(api("tickets", token))).toMatchObject([
    { status: "cancelled" },
  ]);
});
it("授权日记抽取、画像刷新与撤回修订复核", async () => {
  const h = await home(),
    token = h.a.accessToken;
  await json(api("byok", token, config, "PUT"));
  const diary = { date: "2026-12-02", content: "我在赶上线", catAllowed: true };
  const { id } = await json<{ id: string }>(
    api("diaries", token, diary, "PUT"),
  );
  await runDurableObjectAlarm(h.stub);
  await expect
    .poll(
      () =>
        runInDurableObject(
          h.stub,
          (_, s) =>
            s.storage.sql
              .exec("SELECT scope_key FROM profile_cards WHERE dirty=0")
              .toArray().length,
        ),
      { timeout: 10000 },
    )
    .toBe(3);
  expect(
    await runInDurableObject(
      h.stub,
      (_, s) =>
        s.storage.sql
          .exec(
            "SELECT id FROM memories WHERE source_entity_id=? AND status='active'",
            id,
          )
          .toArray().length,
    ),
  ).toBe(1);
  await json(api("diaries", token, { ...diary, id, catAllowed: false }, "PUT"));
  await h.stub.extractSource({ type: "diary", id, rev: 1 });
  expect(
    await runInDurableObject(h.stub, (_, s) =>
      s.storage.sql
        .exec(
          "SELECT id FROM memories WHERE source_entity_id=? AND status='active'",
          id,
        )
        .toArray(),
    ),
  ).toEqual([]);
});
it("托付模型请求补充后按成员权限续跑", async () => {
  const h = await home(),
    token = h.a.accessToken;
  await json(api("byok", token, config, "PUT"));
  const { id } = await json<{ id: string }>(
    api("tickets", token, {
      kind: "delegation",
      target: h.dm,
      content: "帮我想想明天做什么",
    }),
  );
  await runDurableObjectAlarm(h.stub);
  async function status() {
    return (await json<{ status: string }[]>(api("tickets", token)))[0]?.status;
  }
  await expect.poll(status, { timeout: 10000 }).toBe("waiting_input");
  expect(
    (
      await api("tickets/" + id + "/supplement", h.b.accessToken, {
        content: "公园",
      })
    ).status,
  ).toBe(403);
  await json(api("tickets/" + id + "/supplement", token, { content: "公园" }));
  const runId = await runInDurableObject(h.stub, (_, s) =>
    String(
      s.storage.sql
        .exec("SELECT run_id FROM ticket_runs WHERE ticket_id=?", id)
        .one().run_id,
    ),
  );
  await (
    await env.DELEGATION_WORKFLOW.get(runId)
  ).sendEvent({
    type: "user-supplement",
    payload: { round: 1, content: "九点" },
  });

  await expect
    .poll(
      async () =>
        (await json<{ question?: string }[]>(api("tickets", token)))[0]
          ?.question,
      { timeout: 10000 },
    )
    .toBe("几点去？");
  expect(await status()).toBe("waiting_input");
  await json(api("tickets/" + id + "/supplement", token, { content: "九点" }));
  await expect.poll(status, { timeout: 10000 }).toBe("published");
});
it("离线群聊通知携带有效 ES256 签名，APNs 410 清理设备", async () => {
  const h = await home();
  const noonZone = activeZone();
  await json(
    api("settings", h.b.accessToken, undefined, "GET", {
      "X-Timezone": noonZone,
    }),
  );
  await json(
    api(
      "devices/push-token",
      h.b.accessToken,
      { apnsToken: "b".repeat(64), environment: "sandbox" },
      "PUT",
    ),
  );
  await json(
    api("conversations/" + h.group + "/messages", h.a.accessToken, {
      content: "私有标记",
      client_op_id: "push",
    }),
  );
  await expect
    .poll(() =>
      env.DB.prepare(
        "SELECT apns_token FROM device_push_tokens WHERE user_id=?",
      )
        .bind(h.b.userId)
        .first(),
    )
    .toBeNull();
});
it("到期提醒发送固定 alert，BadDeviceToken 清理且探针失败脱敏", async () => {
  const h = await home(),
    token = h.a.accessToken;
  await json(
    api(
      "devices/push-token",
      token,
      { apnsToken: "c".repeat(64), environment: "production" },
      "PUT",
    ),
  );
  await json(
    api("tickets", token, {
      kind: "reminder",
      target: h.dm,
      content: "仅限单聊原文",
      dueAt: Date.now(),
    }),
  );
  await runDurableObjectAlarm(h.stub);
  await expect
    .poll(
      () =>
        env.DB.prepare("SELECT user_id FROM device_push_tokens WHERE user_id=?")
          .bind(h.a.userId)
          .first(),
      { timeout: 10000 },
    )
    .toBeNull();
  const res = await api(
    "byok",
    token,
    { ...config, verify: true, baseUrl: "https://model.example.com/401" },
    "PUT",
  );
  expect(await res.json()).toEqual({ error: "byok_unauthorized" });
  expect(await json(api("byok", token))).toBeNull();
});
it("猫日记时间轮从共享事实生成、发布、续排并结算 Fast 用量", async () => {
  const h = await home(),
    token = h.a.accessToken;
  await json(api("byok", token, config, "PUT"));
  const zone = activeZone();
  await json(
    api("settings", token, { allowProactive: true }, "PUT", {
      "X-Timezone": zone,
    }),
  );
  await json(
    api(
      "devices/push-token",
      token,
      { apnsToken: "d".repeat(64), environment: "sandbox" },
      "PUT",
    ),
  );
  const scheduled = await runInDurableObject(h.stub, (_, s) =>
    s.storage.sql
      .exec<{ run_at: number; day: string }>(
        "SELECT run_at,json_extract(payload_json,'$.diaryDate') day FROM scheduled_jobs WHERE kind='daily_cat_diary' AND status='pending'",
      )
      .one(),
  );
  expect(
    new Date(scheduled.run_at).toLocaleTimeString("en-GB", { timeZone: zone }),
  ).toBe("21:00:00");
  expect(
    new Date(scheduled.run_at).toLocaleDateString("en-CA", { timeZone: zone }),
  ).toBe(scheduled.day);
  await runInDurableObject(h.stub, (_, s) => {
    s.storage.sql.exec(
      "UPDATE scheduled_jobs SET run_at=1 WHERE kind='daily_cat_diary'",
    );
  });
  await runDurableObjectAlarm(h.stub);
  await expect
    .poll(
      () =>
        runInDurableObject(h.stub, (_, s) =>
          s.storage.sql.exec("SELECT summary FROM cat_diaries").toArray(),
        ),
      { timeout: 10000 },
    )
    .toEqual([{ summary: "今天和大家一起看了薄荷。" }]);
  await expect
    .poll(() =>
      env.DB.prepare("SELECT user_id FROM device_push_tokens WHERE user_id=?")
        .bind(h.a.userId)
        .first(),
    )
    .toBeNull();
  const bill = await json<{
    rows: {
      category: string;
      prompt_tokens: number;
      completion_tokens: number;
    }[];
  }>(api("usage?days=1", token));
  expect(bill.rows).toContainEqual(
    expect.objectContaining({
      category: "cat_diary",
      prompt_tokens: 8,
      completion_tokens: 4,
    }),
  );
  expect(
    await runInDurableObject(
      h.stub,
      (_, s) =>
        s.storage.sql
          .exec(
            "SELECT count(*) n FROM scheduled_jobs WHERE status='pending' AND kind='daily_cat_diary'",
          )
          .one().n,
    ),
  ).toBe(1);
});
it("聊天工具从当前成员和会话建约定并重排 Alarm", async () => {
  const h = await home(),
    token = h.a.accessToken;
  await json(api("byok", token, config, "PUT"));
  await json(
    api("conversations/" + h.dm + "/messages", token, {
      client_op_id: "tool-reminder",
      content: "请替我建提醒喝水",
    }),
  );
  await expect
    .poll(() => json(api("tickets", token)), { timeout: 10000 })
    .toMatchObject([{ kind: "reminder", target_conversation_id: h.dm }]);
  expect(
    await runInDurableObject(h.stub, (_, s) => s.storage.getAlarm()),
  ).toBeGreaterThan(0);
});

async function signAppleJwt(
  privateJwk: JsonWebKey,
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
) {
  const key = await crypto.subtle.importKey(
    "jwk",
    privateJwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const input = `${encodedJson(header)}.${encodedJson(claims)}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      new TextEncoder().encode(input),
    ),
  );
  return `${input}.${base64url(sig)}`;
}

it("healthz 免鉴权返回正常状态", async () => {
  const res = await SELF.fetch("https://cattt.test/healthz");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, service: "cattt-edge" });
});

it("内置 Sign in with Apple 无状态 HMAC nonce、防重放并精确覆盖边界负例", async () => {
  const priv = JSON.parse(env.APPLE_TEST_PRIVATE_JWK) as JsonWebKey;
  const nowSec = Math.floor(Date.now() / 1000);
  const issueNonce = () =>
    json<{ nonce: string; nonceHash: string; expiresAt: number }>(
      api("auth/apple/nonce", "", {}),
    );

  // Issuing nonces must NOT write to D1
  const countBefore = await env.DB.prepare(
    "SELECT COUNT(*) n FROM auth_nonces",
  ).first<{ n: number }>();
  const n1 = await issueNonce();
  const countAfterIssue = await env.DB.prepare(
    "SELECT COUNT(*) n FROM auth_nonces",
  ).first<{ n: number }>();
  expect(countAfterIssue?.n).toBe(countBefore?.n);

  const token1 = await signAppleJwt(
    priv,
    { alg: "RS256", kid: "apple-key-1" },
    {
      iss: "https://appleid.apple.com",
      aud: "com.maomao.app",
      sub: "apple-sub-001",
      iat: nowSec - 5,
      exp: nowSec + 600,
      nonce: n1.nonceHash,
    },
  );
  // Missing nonce or forged nonce is rejected with 0 D1 writes
  expect(
    (
      await api("auth/login", "", {
        identityToken: token1,
        deviceId: "iphone-1",
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await api("auth/login", "", {
        identityToken: token1,
        nonce: n1.nonce.slice(0, -4) + "AAAA",
        deviceId: "iphone-1",
      })
    ).status,
  ).toBe(401);
  expect(
    (await env.DB.prepare("SELECT COUNT(*) n FROM auth_nonces").first<{ n: number }>())
      ?.n,
  ).toBe(countBefore?.n);

  const first = await json<{ userId: string; accessToken: string }>(
    api("auth/login", "", {
      identityToken: token1,
      nonce: n1.nonce,
      deviceId: "iphone-1",
      nickname: "苹果猫",
    }),
  );

  // Replaying the exact same token + nonce MUST be rejected
  expect(
    (
      await api("auth/login", "", {
        identityToken: token1,
        nonce: n1.nonce,
        deviceId: "iphone-2",
        nickname: "苹果猫",
      })
    ).status,
  ).toBe(401);

  // A second independent login with a fresh nonce & token maps to the same userId
  const n2 = await issueNonce();
  const token2 = await signAppleJwt(
    priv,
    { alg: "RS256", kid: "apple-key-1" },
    {
      iss: "https://appleid.apple.com",
      aud: "com.maomao.mac",
      sub: "apple-sub-001",
      iat: nowSec,
      exp: nowSec + 600,
      nonce: n2.nonceHash,
    },
  );
  const second = await json<{ userId: string }>(
    api("auth/login", "", {
      identityToken: token2,
      nonce: n2.nonce,
      deviceId: "mac-1",
      nickname: "苹果猫",
    }),
  );
  expect(second.userId).toBe(first.userId);

  // Negative cases: each builds a token with its OWN matching unconsumed nonce,
  // mutating ONLY the single field under test so nothing passes by accident.
  const builders: ((nonceHash: string) => Promise<string>)[] = [
    // wrong aud
    (nh) =>
      signAppleJwt(
        priv,
        { alg: "RS256", kid: "apple-key-1" },
        {
          iss: "https://appleid.apple.com",
          aud: "com.other.app",
          sub: "apple-sub-001",
          iat: nowSec,
          exp: nowSec + 600,
          nonce: nh,
        },
      ),
    // wrong iss
    (nh) =>
      signAppleJwt(
        priv,
        { alg: "RS256", kid: "apple-key-1" },
        {
          iss: "https://evil.example.com",
          aud: "com.maomao.app",
          sub: "apple-sub-001",
          iat: nowSec,
          exp: nowSec + 600,
          nonce: nh,
        },
      ),
    // wrong alg
    (nh) =>
      signAppleJwt(
        priv,
        { alg: "HS256", kid: "apple-key-1" },
        {
          iss: "https://appleid.apple.com",
          aud: "com.maomao.app",
          sub: "apple-sub-001",
          iat: nowSec,
          exp: nowSec + 600,
          nonce: nh,
        },
      ),
    // expired exp
    (nh) =>
      signAppleJwt(
        priv,
        { alg: "RS256", kid: "apple-key-1" },
        {
          iss: "https://appleid.apple.com",
          aud: "com.maomao.app",
          sub: "apple-sub-001",
          iat: nowSec - 600,
          exp: nowSec - 10,
          nonce: nh,
        },
      ),
    // future iat
    (nh) =>
      signAppleJwt(
        priv,
        { alg: "RS256", kid: "apple-key-1" },
        {
          iss: "https://appleid.apple.com",
          aud: "com.maomao.app",
          sub: "apple-sub-001",
          iat: nowSec + 300,
          exp: nowSec + 900,
          nonce: nh,
        },
      ),
    // future nbf
    (nh) =>
      signAppleJwt(
        priv,
        { alg: "RS256", kid: "apple-key-1" },
        {
          iss: "https://appleid.apple.com",
          aud: "com.maomao.app",
          sub: "apple-sub-001",
          iat: nowSec,
          nbf: nowSec + 300,
          exp: nowSec + 900,
          nonce: nh,
        },
      ),
    // tampered signature: flip an actual decoded signature byte (never trailing base64url padding bits)
    async (nh) => {
      const good = await signAppleJwt(
        priv,
        { alg: "RS256", kid: "apple-key-1" },
        {
          iss: "https://appleid.apple.com",
          aud: "com.maomao.app",
          sub: "apple-sub-001",
          iat: nowSec,
          exp: nowSec + 600,
          nonce: nh,
        },
      );
      const parts = good.split(".");
      const sigBytes = decodeBase64Url(parts[2]);
      sigBytes[0] ^= 0xff;
      const mutated = `${parts[0]}.${parts[1]}.${base64url(sigBytes)}`;
      expect(mutated).not.toBe(good);
      return mutated;
    },
    // non-base64url encoding: keep identical valid signature bytes, only add standard base64 '=' padding
    async (nh) => {
      const good = await signAppleJwt(
        priv,
        { alg: "RS256", kid: "apple-key-1" },
        {
          iss: "https://appleid.apple.com",
          aud: "com.maomao.app",
          sub: "apple-sub-001",
          iat: nowSec,
          exp: nowSec + 600,
          nonce: nh,
        },
      );
      const parts = good.split(".");
      // RSA-2048 signature is 256 bytes -> 342 base64url chars -> standard base64 has "==" padding
      const paddedSig = parts[2] + "==";
      expect(paddedSig).not.toBe(parts[2]);
      return `${parts[0]}.${parts[1]}.${paddedSig}`;
    },
  ];
  for (const build of builders) {
    const nFresh = await issueNonce();
    const badToken = await build(nFresh.nonceHash);
    expect(
      (
        await api("auth/login", "", {
          identityToken: badToken,
          nonce: nFresh.nonce,
          deviceId: "iphone-1",
        })
      ).status,
    ).toBe(401);
  }

  // Nonce valid at request entry that expires DURING the 120ms JWKS fetch is rejected before D1 consumption
  resetAppleJwksCache(env.APPLE_JWKS_TRANSPORT);
  const countBeforeMidExp = await env.DB.prepare(
    "SELECT COUNT(*) n FROM auth_nonces",
  ).first<{ n: number }>();
  const midExp = await issueAppleNonce(
    "local-only-test-signing-secret-32-bytes",
    Date.now() + 60,
  );
  const midExpTok = await signAppleJwt(
    priv,
    { alg: "RS256", kid: "apple-key-1" },
    {
      iss: "https://appleid.apple.com",
      aud: "com.maomao.app",
      sub: "apple-sub-mid-exp",
      iat: nowSec,
      exp: nowSec + 600,
      nonce: midExp.nonceHash,
    },
  );
  // Request starts while midExp is still valid (~60ms left), JWKS fetch takes 120ms -> expired at consumption!
  expect(
    await verifyAppleNonce(
      "local-only-test-signing-secret-32-bytes",
      midExp.nonce,
      Date.now(),
    ),
  ).not.toBeNull();
  expect(
    (
      await api("auth/login", "", {
        identityToken: midExpTok,
        nonce: midExp.nonce,
        deviceId: "iphone-1",
      })
    ).status,
  ).toBe(401);
  expect(
    (await env.DB.prepare("SELECT COUNT(*) n FROM auth_nonces").first<{ n: number }>())
      ?.n,
  ).toBe(countBeforeMidExp?.n);

  // Oversized login body rejected before JSON parse with 413
  expect(
    (
      await api("auth/login", "", {
        identityToken: "x".repeat(20_000),
        deviceId: "iphone-1",
      })
    ).status,
  ).toBe(413);
});

it("Apple JWKS 冷启动并发可重试、故障保留旧键至24h停用上限、恢复后淘汰旧键", async () => {
  const gen = async (kid: string) => {
    const kp = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    return {
      pub: {
        ...(await crypto.subtle.exportKey("jwk", kp.publicKey)),
        kid,
        alg: "RS256",
      },
      priv: (await crypto.subtle.exportKey("jwk", kp.privateKey)) as JsonWebKey,
    };
  };
  const k1 = await gen("rot-key-1");
  const k2 = await gen("rot-key-2");
  let mode: "k1" | "error" | "k2only" = "k1";
  let fetchCount = 0;
  let releaseColdFetch: (() => void) | null = null;
  const transport = {
    fetch: async () => {
      fetchCount++;
      if (releaseColdFetch) {
        await new Promise<void>((r) => {
          const prev = releaseColdFetch!;
          releaseColdFetch = () => {
            prev();
            r();
          };
        });
      }
      if (mode === "error") return new Response("upstream down", { status: 503 });
      return Response.json({
        keys: mode === "k1" ? [k1.pub] : [k2.pub],
      });
    },
  } as unknown as Fetcher;

  const t0 = 1_800_000_000_000;
  const nowSec = Math.floor(t0 / 1000);
  const nonceHash = "a".repeat(64);
  const tok1 = await signAppleJwt(
    k1.priv,
    { alg: "RS256", kid: "rot-key-1" },
    {
      iss: "https://appleid.apple.com",
      aud: "com.maomao.app",
      sub: "u-k1",
      iat: nowSec,
      exp: nowSec + 48 * 3600,
      nonce: nonceHash,
    },
  );
  const tok2 = await signAppleJwt(
    k2.priv,
    { alg: "RS256", kid: "rot-key-2" },
    {
      iss: "https://appleid.apple.com",
      aud: "com.maomao.app",
      sub: "u-k2",
      iat: nowSec,
      exp: nowSec + 48 * 3600,
      nonce: nonceHash,
    },
  );

  try {
    // 1. Cold-start concurrent valid logins: 1st fetches & succeeds; 2nd gets retryable jwks_unavailable (not 401/invalid), only 1 upstream fetch
    let unblock!: () => void;
    const gate = new Promise<void>((r) => {
      unblock = r;
    });
    releaseColdFetch = () => {};
    const slowTransport = {
      fetch: async () => {
        fetchCount++;
        await gate;
        return Response.json({ keys: [k1.pub] });
      },
    } as unknown as Fetcher;
    const p1 = verifyAppleIdentityToken(
      tok1,
      "com.maomao.app",
      nonceHash,
      slowTransport,
      t0,
    );
    const p2 = verifyAppleIdentityToken(
      tok1,
      "com.maomao.app",
      nonceHash,
      slowTransport,
      t0,
    );
    // 2nd returns immediately with jwks_unavailable while 1st is in-flight
    expect(await p2).toEqual({ ok: false, reason: "jwks_unavailable" });
    expect(fetchCount).toBe(1);
    unblock();
    expect(await p1).toEqual({ ok: true, sub: "u-k1" });
    resetAppleJwksCache(slowTransport);

    // 2. Normal cache warm-up on main transport
    fetchCount = 0;
    releaseColdFetch = null;
    expect(
      await verifyAppleIdentityToken(tok1, "com.maomao.app", nonceHash, transport, t0),
    ).toEqual({ ok: true, sub: "u-k1" });
    expect(fetchCount).toBe(1);

    // 3. Inside 60s cooldown on fresh cache: unknown kid returns retryable jwks_unavailable with 0 refetches, old key works
    expect(
      await verifyAppleIdentityToken(
        tok2,
        "com.maomao.app",
        nonceHash,
        transport,
        t0 + 10_000,
      ),
    ).toEqual({ ok: false, reason: "jwks_unavailable" });
    expect(fetchCount).toBe(1);

    // 4. Past 1h TTL with upstream 503: refreshes once, preserves stale k1 within 24h cap, enforces failure cooldown
    mode = "error";
    const t2h = t0 + 2 * 3_600_000;
    expect(
      await verifyAppleIdentityToken(tok1, "com.maomao.app", nonceHash, transport, t2h),
    ).toEqual({ ok: true, sub: "u-k1" });
    expect(fetchCount).toBe(2);
    expect(
      await verifyAppleIdentityToken(
        tok2,
        "com.maomao.app",
        nonceHash,
        transport,
        t2h + 10_000,
      ),
    ).toEqual({ ok: false, reason: "jwks_unavailable" });
    expect(fetchCount).toBe(2);

    // 5. Past 24h hard stale cap with upstream still failing: stale k1 is NO LONGER trusted!
    const t25h = t0 + 25 * 3_600_000;
    expect(
      await verifyAppleIdentityToken(tok1, "com.maomao.app", nonceHash, transport, t25h),
    ).toEqual({ ok: false, reason: "jwks_unavailable" });
    expect(fetchCount).toBe(3);

    // 6. After cooldown when upstream recovers with ONLY k2: k2 succeeds; retired k1 triggers retryable during cooldown,
    // and after cooldown confirms k1 is absent -> permanently invalid
    mode = "k2only";
    const tRecover = t25h + 61_000;
    expect(
      await verifyAppleIdentityToken(
        tok2,
        "com.maomao.app",
        nonceHash,
        transport,
        tRecover,
      ),
    ).toEqual({ ok: true, sub: "u-k2" });
    expect(fetchCount).toBe(4);
    expect(
      await verifyAppleIdentityToken(
        tok1,
        "com.maomao.app",
        nonceHash,
        transport,
        tRecover + 61_000,
      ),
    ).toEqual({ ok: false, reason: "invalid" });
    expect(fetchCount).toBe(5);
  } finally {
    resetAppleJwksCache(transport);
  }
});

it("日记旧撤回重放发生在另一端重新授权之后时返回服务端最新权限且不覆写", async () => {
  const member = await user();
  expect((await api("households", member.accessToken, {})).status).toBe(201);
  const created = await (
    await api(
      "diaries",
      member.accessToken,
      {
        date: "2026-12-02",
        content: "跨设备权限日记",
        catAllowed: true,
        clientOpId: "op-create-1",
      },
      "PUT",
    )
  ).json<{ id: string; diary?: { id: string; cat_allowed: number } }>();
  expect(created.diary?.cat_allowed).toBe(1);

  // Device A revokes permission (response dropped on A), then Device B re-authorizes.
  const revoked = await (
    await api(
      "diaries",
      member.accessToken,
      {
        id: created.id,
        date: "2026-12-02",
        content: "跨设备权限日记",
        catAllowed: false,
        clientOpId: "op-revoke-a",
      },
      "PUT",
    )
  ).json<{ id: string; diary?: { id: string; cat_allowed: number } }>();
  expect(revoked.id).toBe(created.id);
  expect(revoked.diary?.cat_allowed).toBe(0);

  const reauth = await (
    await api(
      "diaries",
      member.accessToken,
      {
        id: created.id,
        date: "2026-12-02",
        content: "跨设备权限日记",
        catAllowed: true,
        clientOpId: "op-reauth-b",
      },
      "PUT",
    )
  ).json<{ id: string; diary?: { id: string; cat_allowed: number } }>();
  expect(reauth.diary?.cat_allowed).toBe(1);

  // Device A replays the old revoke op -> MUST return latest authoritative diary (`cat_allowed=1`)
  const replayed = await (
    await api(
      "diaries",
      member.accessToken,
      {
        id: created.id,
        date: "2026-12-02",
        content: "跨设备权限日记",
        catAllowed: false,
        clientOpId: "op-revoke-a",
      },
      "PUT",
    )
  ).json<{ id: string; diary?: { id: string; cat_allowed: number } }>();
  expect(replayed.id).toBe(created.id);
  expect(replayed.diary?.cat_allowed).toBe(1);

  const boot = await (await api("bootstrap", member.accessToken)).json<{
    diaries: Array<{ id: string; cat_allowed: number }>;
  }>();
  expect(boot.diaries).toHaveLength(1);
  expect(boot.diaries[0]?.cat_allowed).toBe(1);
});
it("异常断开（1006）时 webSocketClose 不抛错且仍广播在线人数", async () => {
  const h = await home();
  const b = await ws(h.b.accessToken);
  const before = b.events.filter((e) => e.type === "presence").length;
  await runInDurableObject(h.stub, (obj) => {
    const closed: number[] = [];
    const fake = {
      close(code: number) {
        if ([1005, 1006, 1015].includes(code)) throw new TypeError("reserved close code");
        closed.push(code);
      },
    } as unknown as WebSocket;
    expect(() =>
      (obj as unknown as { webSocketClose(ws: WebSocket, code: number): void }).webSocketClose(fake, 1006),
    ).not.toThrow();
    expect(closed).toEqual([1000]);
  });
  await expect
    .poll(() => b.events.filter((e) => e.type === "presence").length)
    .toBeGreaterThan(before);
  b.socket.close();
});

it("DeepSeek 聊天用家庭密钥阅读本轮原文链接，退院清除缓存", async () => {
  const h = await home();
  await json(
    api("byok", h.a.accessToken, { provider: "deepseek", key }, "PUT"),
  );
  const a = await ws(h.a.accessToken);
  const { turnId } = await json<{ turnId: string }>(
    api("conversations/" + h.dm + "/messages", h.a.accessToken, {
      client_op_id: crypto.randomUUID(),
      content: "读一下 https://example.com/tea",
    }),
  );
  await expect
    .poll(() => a.events.filter((e) => e.turnId === turnId))
    .toContainEqual(expect.objectContaining({ type: "turn.done" }));
  a.socket.close();
  const cache = () =>
    runInDurableObject(h.stub, (_o, s) =>
      s.storage.sql.exec("SELECT markdown FROM web_cache").toArray(),
    );
  expect(await cache()).toEqual([{ markdown: "山茶花" }]);
  await json(api("households/leave", h.a.accessToken, {}));
  expect(await cache()).toEqual([]);
});

it("伴侣动作经 Alarm 和 Fast 研判发布到接收者单聊，重放不重复", async () => {
  const h = await home();
  const act = () => json(api("yard/action", h.a.accessToken, { type: "pet" }));
  const rows = (sql: string) =>
    runInDurableObject(h.stub, (_, s) => s.storage.sql.exec(sql).toArray());
  await act();
  expect(await rows("SELECT id FROM scheduled_jobs WHERE id='triage'")).toEqual(
    [],
  );
  await json(
    api("settings", h.b.accessToken, { allowProactive: true }, "PUT", {
      "X-Timezone": activeZone(),
    }),
  );
  expect(
    await rows("SELECT tz FROM member_settings WHERE allow_proactive=1"),
  ).toEqual([{ tz: activeZone() }]);
  await json(api("byok", h.a.accessToken, config, "PUT"));
  await act();
  await rows("UPDATE scheduled_jobs SET run_at=1 WHERE id='triage'");
  await runDurableObjectAlarm(h.stub);
  const messages = () =>
    rows(
      "SELECT owner_member_id,content FROM messages JOIN conversations ON conversations.id=messages.conversation_id WHERE sender_kind='cat'",
    );
  await expect
    .poll(messages, { timeout: 10000 })
    .toEqual([{ owner_member_id: h.b.userId, content: "来坐坐吗？" }]);
  const [event] = await rows(
    "SELECT batch_id FROM agent_events WHERE status='done'",
  );
  await h.stub.triage(String(event!.batch_id));
  expect(await messages()).toHaveLength(1);
});

it("托付第二轮并发及持久化重放只查一次，第三轮经 Workflow 发布网页引用", async () => {
  const h = await home();
  await json(
    api("byok", h.a.accessToken, { provider: "deepseek", key }, "PUT"),
  );
  const { runId } = await json<{ runId: string }>(
    api("tickets", h.a.accessToken, {
      kind: "delegation",
      target: h.dm,
      content: "调查茶花",
    }),
  );
  expect(await h.stub.workerRound(runId, 1)).toEqual({ kind: "continue" });
  const rounds = await Promise.all([
    h.stub.workerRound(runId, 2),
    h.stub.workerRound(runId, 2),
  ]);
  expect(rounds).toEqual([{ kind: "continue" }, { kind: "continue" }]);
  await runDurableObjectAlarm(h.stub);
  await expect
    .poll(() => json(api("tickets", h.a.accessToken)), { timeout: 10000 })
    .toMatchObject([{ status: "published" }]);
  await runInDurableObject(h.stub, (_, s) => {
    const sql = s.storage.sql;
    expect(sql.exec("SELECT count(*) n FROM ticket_rounds").one().n).toBe(3);
    expect(sql.exec("SELECT count(*) n FROM ticket_steps").one().n).toBe(5);
    expect(
      sql
        .exec("SELECT count(*) n FROM usage_ledger WHERE category='delegation'")
        .one().n,
    ).toBe(3);
    expect(
      sql.exec("SELECT count(*) n FROM web_requests WHERE kind='search'").one()
        .n,
    ).toBe(1);
    const last = JSON.parse(
      String(
        sql.exec("SELECT outcome_json FROM ticket_rounds WHERE round=3").one()
          .outcome_json,
      ),
    );
    expect(last.outcome.refs).toMatchObject([expect.stringMatching(/^web:/)]);
  });
});
it("巡检仅终止超时的运行中托付，创建者单聊只通知一次", async () => {
  const h = await home();
  await runInDurableObject(h.stub, async (obj, s) => {
    const db = new DoSqlDriver(s.storage);
    for (const kind of [
      "delegation",
      "delegation",
      "reminder",
      "cat_diary",
    ] as const) {
      const runId = dispatchTicket(db, systemClock, {
        creator: h.a.userId,
        target: h.group,
        kind,
        sources: [],
      });
      if (!db.queryOne("SELECT 1 FROM ticket_run_starts"))
        await obj.waiting(runId, true);
      db.exec("INSERT INTO ticket_run_starts VALUES(?,1)", [runId]);
    }
    await obj.alarm();
    await obj.alarm();
    expect(
      db.query("SELECT id FROM tickets WHERE status='failed'"),
    ).toHaveLength(1);
    expect(
      db.query("SELECT id FROM tickets WHERE status='waiting_input'"),
    ).toHaveLength(1);
    expect(
      db.query(
        "SELECT conversation_id FROM messages WHERE content LIKE '这件事我卡住了%'",
      ),
    ).toEqual([{ conversation_id: h.dm }]);
    expect(
      db.query("SELECT id FROM scheduled_jobs WHERE kind='watchdog'"),
    ).toHaveLength(0);
  });
});

it("模型请求期间取消或退院，整轮丢弃", async () => {
  for (const action of ["cancel", "leave"]) {
    const h = await home();
    await json(api("byok", h.a.accessToken, config, "PUT"));
    const ticket = await json<{ id: string; runId: string }>(
      api("tickets", h.a.accessToken, {
        kind: "delegation",
        target: h.dm,
        content: "持续调查",
      }),
    );
    const pending = h.stub.workerRound(ticket.runId, 1);
    await expect
      .poll(
        () =>
          runInDurableObject(
            h.stub,
            (_, s) =>
              s.storage.sql
                .exec(
                  "SELECT count(*) n FROM usage_ledger WHERE category='delegation'",
                )
                .one().n,
          ),
        { interval: 5 },
      )
      .toBe(1);
    if (action === "cancel")
      await json(api("tickets/" + ticket.id + "/cancel", h.a.accessToken, {}));
    else await h.stub.leave(h.a.userId);
    expect(await pending).toEqual({ kind: "cancelled" });
    await runInDurableObject(h.stub, (_, s) => {
      for (const table of [
        "ticket_steps",
        "ticket_rounds",
        ...(action === "leave" ? ["ticket_run_starts"] : []),
      ])
        expect(
          s.storage.sql.exec("SELECT count(*) n FROM " + table).one().n,
        ).toBe(0);
    });
  }
});
it("八轮工具调用后 Workflow 用已有材料收尾", async () => {
  const h = await home();
  await json(api("byok", h.a.accessToken, config, "PUT"));
  await json(
    api("tickets", h.a.accessToken, {
      kind: "delegation",
      target: h.dm,
      content: "持续调查",
    }),
  );
  await runDurableObjectAlarm(h.stub);
  await expect
    .poll(() => json(api("tickets", h.a.accessToken)), { timeout: 15000 })
    .toMatchObject([{ status: "published" }]);
  await runInDurableObject(h.stub, (_, s) => {
    expect(
      s.storage.sql.exec("SELECT count(*) n FROM ticket_rounds").one().n,
    ).toBe(9);
    expect(
      s.storage.sql
        .exec("SELECT count(*) n FROM ticket_steps WHERE role='progress'")
        .one().n,
    ).toBe(8);
  });
});

it("请求补充时安排的跟进作业能恢复同一次等待", async () => {
  const h = await home();
  await json(api("byok", h.a.accessToken, config, "PUT"));
  await json(
    api("tickets", h.a.accessToken, {
      kind: "delegation",
      target: h.dm,
      content: "安排跟进",
    }),
  );
  await runDurableObjectAlarm(h.stub);
  await expect
    .poll(() => json(api("tickets", h.a.accessToken)), { timeout: 10000 })
    .toMatchObject([{ status: "waiting_input" }]);
  await runInDurableObject(h.stub, (_, s) => {
    expect(
      s.storage.sql
        .exec(
          "SELECT count(*) n FROM scheduled_jobs WHERE kind='ticket_followup' AND status='pending'",
        )
        .one().n,
    ).toBe(1);
    s.storage.sql.exec(
      "UPDATE scheduled_jobs SET run_at=1 WHERE kind='ticket_followup'",
    );
  });
  await runDurableObjectAlarm(h.stub);
  await expect
    .poll(() => json(api("tickets", h.a.accessToken)), { timeout: 10000 })
    .toMatchObject([{ status: "published" }]);
});

it("转告单轮只读授权来源，提醒零模型直发", async () => {
  const h = await home();
  await json(api("byok", h.a.accessToken, config, "PUT"));
  const { id } = await json<{ id: string }>(
    api(
      "diaries",
      h.a.accessToken,
      { date: "2026-12-02", content: "明天九点", catAllowed: true },
      "PUT",
    ),
  );
  for (const ticket of [
    { kind: "relay", sources: [{ type: "diary", id, rev: 1 }] },
    { kind: "reminder", dueAt: Date.now() },
  ])
    await json(
      api("tickets", h.a.accessToken, {
        ...ticket,
        target: h.dm,
        content: "复述约定",
      }),
    );
  await runDurableObjectAlarm(h.stub);
  await expect
    .poll(() => json(api("tickets", h.a.accessToken)), { timeout: 10000 })
    .toMatchObject([{ status: "published" }, { status: "published" }]);
  await runInDurableObject(h.stub, (_, s) => {
    expect(
      s.storage.sql.exec("SELECT count(*) n FROM ticket_rounds").one().n,
    ).toBe(0);
    expect(
      s.storage.sql
        .exec("SELECT count(*) n FROM usage_ledger WHERE category='delegation'")
        .one().n,
    ).toBe(1);
  });
});

it("院子动作按 Idempotency-Key 重放时不重复推进状态与伴侣事件", async () => {
  const h = await home();
  const rows = (sql: string) =>
    runInDurableObject(h.stub, (_, s) => s.storage.sql.exec(sql).toArray());
  await json(api("settings", h.b.accessToken, { allowProactive: true }, "PUT"));
  const act = () =>
    json(
      api("yard/action", h.a.accessToken, { type: "pour_water" }, "POST", {
        "Idempotency-Key": "op-1",
      }),
    );
  const first = await act();
  const before = await rows("SELECT value_json FROM soul_state");
  expect(await act()).toEqual(first);
  expect(await rows("SELECT value_json FROM soul_state")).toEqual(before);
  expect(
    await rows("SELECT count(*) n FROM agent_events WHERE source='partner_action'"),
  ).toEqual([{ n: 1 }]);
  expect(await rows("SELECT count(*) n FROM yard_action_ops")).toEqual([{ n: 1 }]);
  const reused = await api("yard/action", h.a.accessToken, { type: "pet" }, "POST", {
    "Idempotency-Key": "op-1",
  });
  expect(reused.status).toBe(409);
  expect(await rows("SELECT value_json FROM soul_state")).toEqual(before);
});

it("白天巡检经 Alarm 与 Workflow 向后台在线的成员发送有路由的通知", async () => {
  const h = await home(),
    token = h.a.accessToken;
  await json(
    api("settings", token, { allowProactive: true }, "PUT", {
      "X-Timezone": activeZone(),
    }),
  );
  await json(api("byok", token, config, "PUT"));
  await json(
    api(
      "devices/push-token",
      token,
      { apnsToken: "e".repeat(64), environment: "sandbox" },
      "PUT",
    ),
  );
  const { socket, events } = await ws(token);
  socket.send(JSON.stringify({ scene: "away" }));
  await expect.poll(() => JSON.stringify(events)).toContain('"scene":"away"');
  const due = (id: string) =>
    runInDurableObject(h.stub, (_, s) => {
      s.storage.sql.exec("UPDATE scheduled_jobs SET run_at=1 WHERE id=?", id);
    });
  await due("checkin:" + h.a.userId);
  await runDurableObjectAlarm(h.stub);
  expect(await json(api("inbox/status", token))).toMatchObject({
    allowProactive: true,
    pendingEvents: 1,
  });
  await due("triage");
  await runDurableObjectAlarm(h.stub);
  await expect
    .poll(
      () =>
        env.DB.prepare("SELECT user_id FROM device_push_tokens WHERE user_id=?")
          .bind(h.a.userId)
          .first(),
      { timeout: 10000 },
    )
    .toBeNull();
  expect(await json(api("inbox/status", token))).toMatchObject({
    todaySpeaks: 1,
    todayPushes: 1,
    pendingEvents: 0,
    recentDecisions: [{ source: "daily_checkin", decision: "speak" }],
  });
  socket.close();
});
