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
import type { Env } from "../src/env";
declare global {
  namespace Cloudflare {
    interface Env extends EdgeBindings {
      MIGRATIONS: D1Migration[];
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
  await expect.poll(status, { timeout: 10000 }).toBe("published");
});
it("离线群聊通知携带有效 ES256 签名，APNs 410 清理设备", async () => {
  const h = await home();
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
