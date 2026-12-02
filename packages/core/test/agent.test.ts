import { test, expect } from "bun:test";
import { z } from "zod";
import { createClient, type Call, type ChatMessage, type Model } from "../src/agent/llm-client";
import { runTurn } from "../src/agent/turn-runner";
import { advanceYardIntent } from "../src/world/yard";
import { compileBehavior } from "../src/world/behavior";
import { uuidv7 } from "../src/ids";
import { redact } from "../src/crypto/envelope";
import { BunSqliteDriver } from "../src/storage/bun-sqlite";
import { applyHouseholdMigrations } from "../src/storage/migrations";
import { HouseholdService } from "../src/household/household-service";
function fixedClock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => ++t };
}
function call(id: string, name: string): Call {
  return { id, type: "function", function: { name, arguments: '{"q":"花"}' } };
}
function run(
  model: Model,
  signal: AbortSignal,
  tool: () => void,
  events: string[],
) {
  return runTurn({
    model,
    messages: [],
    signal,
    clock: { now: () => 0 },
    tools: new Map([
      ["search", { schema: z.object({ q: z.string() }), execute: tool }],
    ]),
    delta: (_, offset) => events.push("delta:" + offset),
    flush: (text) => events.push("flush:" + text.length),
    finish: (status) => events.push(status),
  });
}
test("整批工具先预检，最多一次自纠", async () => {
  let rounds = 0,
    calls = 0;
  const events: string[] = [];
  await run(
    async () => ({
      text: "",
      calls:
        ++rounds === 1
          ? [call("1", "search"), call("2", "bad")]
          : rounds === 2
            ? [call("1", "search")]
            : [],
    }),
    new AbortController().signal,
    () => {
      calls++;
    },
    events,
  );
  expect(rounds).toBe(3);
  expect(calls).toBe(1);
  rounds = 0;
  await expect(
    run(
      async () => {
        rounds++;
        return { text: "", calls: [call("1", "bad")] };
      },
      new AbortController().signal,
      () => {},
      events,
    ),
  ).rejects.toThrow();
  expect(rounds).toBe(2);
  expect(events.at(-1)).toBe("failed");
});
test("200 字节即时刷盘，取消保留尾块并结束", async () => {
  const ctrl = new AbortController(),
    events: string[] = [];
  await expect(
    run(
      async (_, { signal, delta }) => {
        delta("甲".repeat(67));
        delta("乙");
        ctrl.abort();
        signal.throwIfAborted();
        return { text: "", calls: [] };
      },
      ctrl.signal,
      () => {},
      events,
    ),
  ).rejects.toThrow();
  expect(events).toEqual([
    "delta:0",
    "flush:67",
    "delta:67",
    "flush:68",
    "cancelled",
  ]);
});
test("SSE 跨包、CRLF、用量回调、错误脱敏", async () => {
  const parts = [
    'data: {"choices":[{"delta":{"content":"早安"}}]}\r\n\r\n',
    'data: {"choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n',
    "data: [DONE]\n\n",
  ];
  const bytes = new TextEncoder().encode(parts.join(""));
  let usage = 0;
  const client = createClient({
    key: "test-secret",
    baseUrl: "https://example.org",
    model: "m",
    onUsage: (u) => (usage = u.prompt + u.completion),
    fetcher: Object.assign(
      async (_: unknown, init?: RequestInit) => {
        expect(init?.redirect).toBe("manual");
        return new Response(
          new ReadableStream({
            start(c) {
              for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
              c.close();
            },
          }),
        );
      },
      { preconnect: fetch.preconnect },
    ),
  });
  expect((await client([], { signal: new AbortController().signal, delta: () => {} })).text).toBe(
    "早安",
  );
  expect(usage).toBe(5);
  expect(
    redact(
      { authorization: "Bearer test-secret", message: "bad test-secret" },
      ["test-secret"],
    ),
  ).toEqual({ authorization: "****", message: "bad ****" });
});
test("确定性懒推进、水碗与 UUIDv7 假钟", () => {
  const prior = { action: "watch", since: 0 } as const,
    input = {
      now: 180000,
      hour: 23,
      rain: true,
      water: false,
      behavior: compileBehavior("quiet", {}),
    };
  expect(advanceYardIntent(prior, input)).toMatchObject({
    action: "sleep",
    since: 180000,
  });
  expect(advanceYardIntent(prior, { ...input, water: true }).action).toBe(
    "drink",
  );
  expect(uuidv7({ now: () => 1 })).toMatch(/^00000000-0001-7...-[89ab]/);
});

import { scenario } from "../eval/suite";
test("家庭服务取消实际模型流并持久化尚未节流落盘的尾块", async () => {
  const { db, h, dm } = scenario();
  const { turnId } = h.send("A", dm("A"), "c", "在吗");
  let wake!: () => void;
  const started = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const drive = h.driveTurn(
    turnId,
    async (_messages, { signal, delta }) => {
      delta("在呢");
      wake();
      await new Promise<void>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      );
      return { text: "", calls: [] };
    },
    () => {},
  );
  await started;
  h.cancel("A", turnId);
  await drive;
  expect(
    db.queryOne("SELECT status,content FROM messages WHERE id=?", [turnId]),
  ).toEqual({ status: "cancelled", content: "在呢" });
  db.close();
});
test("插话在现有流结束后只启动一次续接", async () => {
  const { db, h, group } = scenario();
  const first = h.send("A", group, "first", "看花吗");
  let rounds = 0;
  const model: Model = async (messages, { delta }) => {
    rounds++;
    if (rounds === 1) h.send("B", group, "second", "也带上我");
    else expect(messages.at(-1)?.content).toContain("也带上我");
    delta("好");
    return { text: "好", calls: [] };
  };
  await h.driveTurn(first.turnId, model, () => {});
  expect(rounds).toBe(2);
  expect(
    db.query("SELECT id FROM messages WHERE status='streaming'"),
  ).toHaveLength(0);
  db.close();
});
test("稀疏流在 800ms 刷盘，无需等待下一个 delta", async () => {
  const events: string[] = [];
  await run(
    async (_messages, { delta }) => {
      delta("好");
      await Bun.sleep(850);
      expect(events).toEqual(["delta:0", "flush:1"]);
      return { text: "好", calls: [] };
    },
    new AbortController().signal,
    () => {},
    events,
  );
  expect(events.at(-1)).toBe("done");
});
test("模型错误响应细分 BYOK 错误码且不泄露供应商诊断", async () => {
  const sentinel = "fixture-secret-from-provider";
  const cases = [
    [401, "byok_unauthorized"],
    [403, "byok_unauthorized"],
    [402, "byok_quota_exceeded"],
    [429, "model_rate_limited"],
    [500, "model_error"],
  ] as const;
  for (const [status, expected] of cases) {
    const model = createClient({
      baseUrl: "https://example.org",
      key: sentinel,
      model: "m",
      fetcher: async () => new Response(sentinel, { status }),
    });
    await expect(
      model([], { signal: new AbortController().signal, delta: () => {} }),
    ).rejects.toThrow(new RegExp(`^${expected}$`));
  }
});

test("withApiKey 透传业务异常并返回泛型结果，群聊 driveTurn 带多轮历史与说话人标注", async () => {
  const { sealApiKey, withApiKey } = await import("../src/crypto/envelope");
  const { DomainError } = await import("../src/types");
  const kek = new Uint8Array(32).fill(9);
  const box = await sealApiKey(kek, "sk-live-secret-9999");
  const result = await withApiKey(kek, box, async (key) => key.length);
  expect(result).toBe("sk-live-secret-9999".length);
  await expect(
    withApiKey(kek, box, async () => {
      throw new DomainError("byok_quota_exceeded");
    }),
  ).rejects.toThrow(/^byok_quota_exceeded$/);

  const db = new BunSqliteDriver();
  applyHouseholdMigrations(db);
  const service = new HouseholdService(db, fixedClock());
  service.join("a", "阿明");
  service.join("b", "阿花");
  const group = db.queryOne<{ id: string }>(
    "SELECT id FROM conversations WHERE kind='group'",
  )!;
  const r1 = service.send("a", group.id, "h-1", "今晚想吃火锅");
  service.finish(r1.turnId, "done", "好呀，阿明想吃火锅。");
  const r2 = service.send("b", group.id, "h-2", "我想吃清汤锅");
  let seenMessages: ChatMessage[] = [];
  await service.driveTurn(
    r2.turnId,
    async (messages: ChatMessage[]) => {
      seenMessages = messages;
      return { text: "鸳鸯锅刚好照顾到你们俩。", calls: [] };
    },
    () => {},
  );
  expect(seenMessages.map((m) => m.role)).toEqual([
    "system",
    "user",
    "assistant",
    "user",
  ]);
  expect(seenMessages[1]!.content).toBe("[阿明] 今晚想吃火锅");
  expect(seenMessages[3]!.content).toBe("[阿花] 我想吃清汤锅");
});

test("手动改错保留 search_terms，且群聊静默拦截任一成员的回避话题", async () => {
  const { applyExtraction } = await import("../src/memory/pipeline");
  const { ContextAssembler } = await import("../src/context/assembler");
  const db = new BunSqliteDriver();
  applyHouseholdMigrations(db);
  const clock = fixedClock();
  const service = new HouseholdService(db, clock);
  service.join("a", "阿明");
  service.join("b", "阿花");
  const dmA = db.queryOne<{ id: string }>(
    "SELECT id FROM conversations WHERE kind='dm' AND owner_member_id='a'",
  )!;
  const dmB = db.queryOne<{ id: string }>(
    "SELECT id FROM conversations WHERE kind='dm' AND owner_member_id='b'",
  )!;
  const m1 = service.send("a", dmA.id, "m-1", "我喝乌龙奶茶五分糖").userMessage;
  const [memId] = applyExtraction(db, clock, { type: "message", id: m1.id, rev: 1 }, [
    {
      action: "ADD",
      kind: "preference",
      subject: "a",
      predicate: "奶茶甜度",
      content: "乌龙奶茶五分糖",
      search_terms: "下午茶 饮品 喝什么",
      quote: "乌龙奶茶五分糖",
      relay_policy: "shared",
    },
  ]);
  service.editMemory("a", memId!, "乌龙奶茶三分糖");
  const assembled1 = new ContextAssembler(db, clock).assemble(
    { viewerMemberId: "a", scope: "group" },
    "下午茶喝什么",
  );
  expect(assembled1.memories.some((m) => m.content === "乌龙奶茶三分糖")).toBe(
    true,
  );

  // B 在私聊里设了关于前任的回避话题，群聊里哪怕有共享记忆提及前任也不应被主动召回
  const mb = service.send("b", dmB.id, "m-2", "以后别提考研了").userMessage;
  applyExtraction(db, clock, { type: "message", id: mb.id, rev: 1 }, [
    {
      action: "ADD",
      kind: "boundary",
      subject: "b",
      predicate: "考研",
      content: "不想再提考研",
      search_terms: "考研 复习",
      quote: "别提考研",
      relay_policy: "no_relay",
    },
  ]);
  const ma2 = service.send("a", dmA.id, "m-3", "去年备考考研很辛苦").userMessage;
  applyExtraction(db, clock, { type: "message", id: ma2.id, rev: 1 }, [
    {
      action: "ADD",
      kind: "event",
      subject: "a",
      predicate: "去年备考",
      content: "去年备考考研很辛苦",
      search_terms: "去年 复习",
      quote: "去年备考考研很辛苦",
      relay_policy: "shared",
    },
  ]);
  const groupAssembled = new ContextAssembler(db, clock).assemble(
    { viewerMemberId: "a", scope: "group" },
    "聊聊去年复习的事",
  );
  expect(groupAssembled.memories.some((m) => m.content.includes("考研"))).toBe(
    false,
  );
});

test("全流累计字节上限、请求超时与重启孤儿轮次回收", async () => {
  // 1. 累计字节跨多个小 SSE 事件超限时立即中断
  const smallEvent =
    'data: {"choices":[{"delta":{"content":"aaaa"},"finish_reason":null}]}\n\n';
  const enc = new TextEncoder();
  const cappedModel = createClient({
    baseUrl: "https://example.org",
    key: "sk-test",
    model: "m",
    maxResponseBytes: 120,
    fetcher: async () =>
      new Response(
        new ReadableStream({
          start(ctrl) {
            for (let i = 0; i < 5; i++) ctrl.enqueue(enc.encode(smallEvent));
            ctrl.close();
          },
        }),
        { status: 200 },
      ),
  });
  await expect(
    cappedModel([], { signal: new AbortController().signal, delta: () => {} }),
  ).rejects.toThrow(/^model_error$/);

  // 2. 模型挂起超过 requestTimeoutMs 时中止并转为 model_error（非取消）
  const parent = new AbortController();
  const slowModel = createClient({
    baseUrl: "https://example.org",
    key: "sk-test",
    model: "m",
    requestTimeoutMs: 40,
    fetcher: async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  });
  await expect(slowModel([], { signal: parent.signal, delta: () => {} })).rejects.toThrow(
    /^model_error$/,
  );
  expect(parent.signal.aborted).toBe(false);

  // 3. 实例重启时 recoverOrphanedTurns 自动回收遗留的 streaming 轮次
  const db = new BunSqliteDriver();
  applyHouseholdMigrations(db);
  const clock = fixedClock();
  const s1 = new HouseholdService(db, clock);
  s1.join("a", "阿明");
  const dm = db.queryOne<{ id: string }>(
    "SELECT id FROM conversations WHERE kind='dm'",
  )!;
  const sent = s1.send("a", dm.id, "orphan-1", "还在吗");
  s1.flush(sent.turnId, "半截回复");

  // 模拟 DO 重启后的全新实例（内存 live map 为空）
  const s2 = new HouseholdService(db, clock);
  expect(s2.recoverOrphanedTurns()).toEqual([sent.turnId]);
  expect(s2.snapshots("a")).toEqual([]);
  const row = db.queryOne<{ status: string; content: string }>(
    "SELECT status,content FROM messages WHERE id=?",
    [sent.turnId],
  )!;
  expect(row.status).toBe("failed");
  expect(row.content).toBe("半截回复");
});

test("uuidv7 同一毫秒内单调递增，保证同刻写入的消息按写入顺序排序", () => {
  const frozen = { now: () => 1_700_000_000_000 };
  const ids = Array.from({ length: 200 }, () => uuidv7(frozen));
  expect([...ids].sort()).toEqual(ids);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids.every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab]/.test(id))).toBe(true);
});

test("uuidv7 计数用尽、时钟回拨与多时钟交替仍保持单调", () => {
  const frozen = { now: () => 1_700_000_000_000 };
  const burst = Array.from({ length: 5000 }, () => uuidv7(frozen));
  expect([...burst].sort()).toEqual(burst);
  let t = 2_000;
  const jumpy = { now: () => t };
  const other = { now: () => 9_999 };
  const a = uuidv7(jumpy);
  uuidv7(other);
  t = 1_999;
  const b = uuidv7(jumpy);
  t = 2_000;
  const c = uuidv7(jumpy);
  expect([a, b, c]).toEqual([a, b, c].sort());
  expect(new Set([a, b, c]).size).toBe(3);
});

test("DeepSeek 端点关闭思考模式；探针接受 length 截断", async () => {
  const bodies: Record<string, unknown>[] = [];
  const stream = (finish: string) =>
    new Response(
      [
        'data: {"choices":[{"delta":{"reasoning_content":"想","content":null}}]}\n\n',
        `data: {"choices":[{"finish_reason":"${finish}"}]}\n\n`,
        "data: [DONE]\n\n",
      ].join(""),
    );
  const fetcher = async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return stream("length");
  };
  const deepseek = { provider: "deepseek" as const, key: "k", baseUrl: "https://api.deepseek.com", model: "deepseek-flash", maxOutputTokens: 8, fetcher };
  // 普通调用：length 截断仍算失败
  await expect(createClient(deepseek)([], { signal: new AbortController().signal, delta: () => {} })).rejects.toThrow();
  // 探针：只验证鉴权与模型可达，截断也算通过
  await createClient({ ...deepseek, probe: true })([], { signal: new AbortController().signal, delta: () => {} });
  expect(bodies.every((b) => JSON.stringify(b.thinking) === '{"type":"disabled"}')).toBe(true);
  // 非 DeepSeek 端点不带 thinking 字段
  await createClient({ ...deepseek, provider: "openai", probe: true })([], { signal: new AbortController().signal, delta: () => {} });
  expect(bodies.at(-1)?.thinking).toBeUndefined();
});

test("发给模型的 tools 去掉 $schema；上游错误记录状态与脱敏摘要", async () => {
  let sent: { tools?: { function: { parameters: Record<string, unknown> } }[] } = {};
  const logs: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => logs.push(args);
  try {
    const client = createClient({
      key: "sk-secret-123",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-v4-pro",
      fetcher: async (_url, init) => {
        sent = JSON.parse(String(init.body));
        return new Response('{"error":{"message":"bad request sk-secret-123"}}', { status: 400 });
      },
    });
    await expect(client([], { tools: [{ type: "function", function: { name: "t", parameters: { $schema: "x", type: "object" } } }], signal: new AbortController().signal, delta: () => {} })).rejects.toThrow();
  } finally {
    console.error = original;
  }
  expect(sent.tools?.[0]?.function.parameters).toEqual({ type: "object" });
  const line = JSON.stringify(logs);
  expect(line).toContain("400");
  expect(line).toContain("bad request");
  expect(line).not.toContain("sk-secret-123");
});

test("上游超大错误体只读开头", async () => {
  let pulled = 0;
  const huge = new ReadableStream<Uint8Array>({
    pull(c) {
      pulled++;
      if (pulled > 1000) return c.close();
      c.enqueue(new TextEncoder().encode("x".repeat(1024)));
    },
  });
  const original = console.error;
  console.error = () => {};
  try {
    const client = createClient({ key: "k", baseUrl: "https://example.org", model: "m", fetcher: async () => new Response(huge, { status: 500 }) });
    await expect(client([], { signal: new AbortController().signal, delta: () => {} })).rejects.toThrow();
  } finally {
    console.error = original;
  }
  expect(pulled).toBeLessThan(10);
});

test("带推理历史的请求失败时不记录上游错误正文", async () => {
  const logs: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => logs.push(args);
  try {
    const client = createClient({
      key: "k",
      baseUrl: "https://api.deepseek.com",
      provider: "deepseek",
      model: "deepseek-v4-pro",
      fetcher: async () => new Response('{"error":"bad field 推理标记XYZ"}', { status: 400 }),
    });
    await expect(
      client([{ role: "assistant", content: "", reasoning_content: "推理标记XYZ" }], { signal: new AbortController().signal, delta: () => {} }),
    ).rejects.toThrow();
  } finally {
    console.error = original;
  }
  const line = JSON.stringify(logs);
  expect(line).toContain("400");
  expect(line).not.toContain("推理标记XYZ");
});

test("Eval 按 hostname 识别等价的 DeepSeek 地址", async () => {
  const { providerForBaseUrl } = await import("../src/llm/providers");
  expect(providerForBaseUrl("https://api.deepseek.com:443")).toBe("deepseek");
  expect(providerForBaseUrl("https://api.deepseek.com/")).toBe("deepseek");
  expect(providerForBaseUrl("https://example.org/v1")).toBe("custom");
});

test("模型连续调工具时，第五轮不再提供工具，逼出最终答复", async () => {
  const seen: (unknown[] | undefined)[] = [];
  const events: string[] = [];
  const text = await runTurn({
    model: async (_, options) => {
      seen.push(options.tools);
      return options.tools
        ? { text: "", calls: [call(String(seen.length), "search")] }
        : (options.delta("没找到相关内容"), { text: "没找到相关内容", calls: [] });
    },
    messages: [],
    definitions: [{ type: "function", function: { name: "search" } }],
    signal: new AbortController().signal,
    clock: { now: () => 0 },
    tools: new Map([["search", { schema: z.object({ q: z.string() }), execute: () => [] }]]),
    delta: () => {},
    flush: () => {},
    finish: (status) => events.push(status),
  });
  expect(text).toBe("没找到相关内容");
  expect(seen.map(Boolean)).toEqual([true, true, true, true, false]);
  expect(events).toEqual(["done"]);
});
