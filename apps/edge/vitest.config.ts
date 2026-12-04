import {
  cloudflareTest,
  readD1Migrations,
} from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";
const signing = await crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["sign", "verify"],
);
const appleRsa = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);
const applePubJwk = {
  ...(await crypto.subtle.exportKey("jwk", appleRsa.publicKey)),
  kid: "apple-key-1",
  alg: "RS256",
  use: "sig",
};
const applePrivJwk = JSON.stringify(
  await crypto.subtle.exportKey("jwk", appleRsa.privateKey),
);
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        bindings: {
          TEST_EMAIL_LOGIN: "1",
          APPLE_CLIENT_IDS: "com.maomao.app,com.maomao.mac",
          APPLE_TEST_PRIVATE_JWK: applePrivJwk,
          JWT_SECRET: "local-only-test-signing-secret-32-bytes",
          CATTT_KEK_V1: btoa("0".repeat(32)),
          APNS_PRIVATE_KEY: btoa(
            String.fromCharCode(
              ...new Uint8Array(
                await crypto.subtle.exportKey("pkcs8", signing.privateKey),
              ),
            ),
          ),
          APNS_KEY_ID: "test",
          APNS_TOPIC: "app.cat",
          APNS_TEAM_ID: "team",
          MIGRATIONS: await readD1Migrations("./migrations"),
        },
        serviceBindings: {
          APPLE_JWKS_TRANSPORT: async () => {
            await new Promise((r) => setTimeout(r, 120));
            return Response.json({ keys: [applePubJwk] });
          },
          APNS_TRANSPORT: async (req) => {
            const jwt =
              req.headers.get("authorization")?.slice(7).split(".") ?? [];
            const valid =
              jwt.length === 3 &&
              (await crypto.subtle.verify(
                { name: "ECDSA", hash: "SHA-256" },
                signing.publicKey,
                Uint8Array.from(
                  atob(jwt[2].replaceAll("-", "+").replaceAll("_", "/")),
                  (c) => c.charCodeAt(0),
                ),
                new TextEncoder().encode(jwt.slice(0, 2).join(".")),
              ));
            const payload = (await req.json()) as {
              aps: Record<string, unknown>;
              conversationId?: string;
              kind?: string;
              entityId?: string;
            };
            if (
              valid &&
              req.headers.get("apns-push-type") === "alert" &&
              payload.entityId &&
              payload.conversationId &&
              ((req.url.endsWith("d".repeat(64)) &&
                payload.kind === "cat_diary") ||
                (req.url.endsWith("e".repeat(64)) &&
                  payload.kind === "proactive"))
            )
              return new Response(null, { status: 410 });
            if (
              valid &&
              req.headers.get("apns-push-type") === "alert" &&
              JSON.stringify(payload.aps.alert) ===
                JSON.stringify({ title: "团子", body: "约定时间到了" })
            )
              return Response.json(
                { reason: "BadDeviceToken" },
                { status: 400 },
              );
            return new Response(null, {
              status:
                valid &&
                req.headers.get("apns-push-type") === "background" &&
                payload.aps["content-available"] === 1 &&
                !JSON.stringify(payload).includes("私有标记")
                  ? 410
                  : 403,
            });
          },
          MODEL_TRANSPORT: async (request) => {
            if (new URL(request.url).pathname === "/v1/tools/search")
              return Response.json({
                results: [
                  {
                    title: "茶花",
                    url: "https://example.com/tea",
                    summary: "春季开花",
                    snippet: "",
                    date: null,
                  },
                ],
              });
            if (new URL(request.url).pathname === "/v1/tools/fetch") {
              const { url } = (await request.json()) as { url: string };
              if (
                url !== "https://example.com/tea" ||
                request.headers.get("authorization") !==
                  "Bearer sk-integration-secret-1234"
              )
                return new Response(null, { status: 403 });
              return Response.json({ title: "茶", content: "山茶花" });
            }
            const status = Number(new URL(request.url).pathname.split("/")[1]);
            if ([401, 402, 429].includes(status))
              return new Response("sk-integration-secret-1234", { status });
            const body = (await request.json()) as {
              model: string;
              messages: { content: string; role: string }[];
              tools?: { function: { name: string } }[];
            };
            const last = body.messages.at(-1)?.content;
            if (
              body.messages[1]?.content.includes("调查茶花") ||
              body.messages[1]?.content.includes("持续调查")
            ) {
              const count = body.messages.filter(
                (m) => m.role === "tool",
              ).length;
              const name = count === 0 ? "recall" : "web_search";
              const looping = body.messages[1]?.content.includes("持续调查");
              const call = body.tools && (looping || count < 2);
              const ref = last?.match(/web:[a-z0-9-]+/)?.[0];
              const delta = call
                ? {
                    reasoning_content: "私有推理",
                    tool_calls: [
                      {
                        index: 0,
                        id: "t" + count,
                        function: {
                          name: looping ? "save_progress" : name,
                          arguments: JSON.stringify(
                            looping ? { note: "已查" } : { query: "茶花" },
                          ),
                        },
                      },
                    ],
                  }
                : {
                    content: JSON.stringify({
                      content: "调查完成",
                      refs: ref ? [ref] : [],
                    }),
                  };
              await new Promise((r) => setTimeout(r, 60));
              return new Response(
                "data: " +
                  JSON.stringify({
                    choices: [
                      { delta, finish_reason: call ? "tool_calls" : "stop" },
                    ],
                    usage: { prompt_tokens: 8, completion_tokens: 4 },
                  }) +
                  "\n\n",
              );
            }
            if (
              body.messages[1]?.content.includes("安排跟进") &&
              !body.messages.some(
                (m) => m.role === "user" && m.content === "九点",
              )
            ) {
              const delta = {
                content: JSON.stringify({
                  content: "几点？",
                  needsSupplement: true,
                }),
                tool_calls: [
                  {
                    index: 0,
                    id: "follow",
                    function: {
                      name: "set_followup",
                      arguments: JSON.stringify({
                        at: Date.now() + 60000,
                        note: "九点",
                      }),
                    },
                  },
                ],
              };
              return new Response(
                "data: " +
                  JSON.stringify({
                    choices: [{ delta, finish_reason: "tool_calls" }],
                  }) +
                  "\n\n",
              );
            }
            const toolCall =
              last === "请替我建提醒喝水"
                ? {
                    name: "create_reminder",
                    arguments: JSON.stringify({
                      content: "喝水",
                      dueAt: Date.now() + 60000,
                    }),
                  }
                : last === "读一下 https://example.com/tea"
                  ? {
                      name: "web_read",
                      arguments: JSON.stringify({
                        target: "https://example.com/tea",
                      }),
                    }
                  : null;
            if (
              toolCall &&
              body.tools?.some((t) => t.function.name === toolCall.name)
            ) {
              const call = { index: 0, id: "tool", function: toolCall };
              return new Response(
                "data: " +
                  JSON.stringify({
                    choices: [
                      {
                        delta: { tool_calls: [call] },
                        finish_reason: "tool_calls",
                      },
                    ],
                  }) +
                  "\n\n",
              );
            }
            const deltas = body.messages[0]?.content.includes("研判伴侣动作")
              ? [
                  JSON.stringify(
                    JSON.parse(last!).map((e: { eventId: string }) => ({
                      ...e,
                      decision: "speak",
                      reason: "互动",
                      draft: "来坐坐吗？",
                    })),
                  ),
                ]
              : body.messages[0]?.content.includes("按托付生成报告")
                ? [
                    JSON.stringify({
                      content: body.messages.some(
                        (m) => m.role === "user" && m.content.includes("公园"),
                      )
                        ? "几点去？"
                        : "去公园",
                      needsSupplement: !body.messages.some(
                        (m) => m.role === "user" && m.content.includes("九点"),
                      ),
                    }),
                  ]
                : body.messages[0]?.content.includes("短日记")
                  ? ["今天和大家一起看了薄荷。"]
                  : body.messages[0]?.content.includes("压缩画像")
                    ? ["这位成员在赶上线"]
                    : body.model === "fast"
                      ? [
                          JSON.stringify([
                            {
                              action: "ADD",
                              kind: "episode",
                              subject: null,
                              predicate: "近况",
                              quote: "赶上线",
                              content: "赶上线",
                              relay_policy: "no_relay",
                            },
                          ]),
                        ]
                      : ["喵", "你好"];
            return new Response(
              new ReadableStream({
                async start(controller) {
                  for (const delta of deltas) {
                    await new Promise((resolve) =>
                      setTimeout(resolve, delta === "你好" ? 350 : 100),
                    );
                    controller.enqueue(
                      new TextEncoder().encode(
                        "data: " +
                          JSON.stringify({
                            usage: { prompt_tokens: 8, completion_tokens: 4 },
                            choices: [
                              {
                                delta: { content: delta },
                                finish_reason:
                                  delta === deltas.at(-1) ? "stop" : null,
                              },
                            ],
                          }) +
                          "\n\n",
                      ),
                    );
                  }
                  controller.close();
                },
              }),
            );
          },
        },
      },
    }),
  ],
});
