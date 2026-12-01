import {
  cloudflareTest,
  readD1Migrations,
} from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        bindings: {
          TEST_EMAIL_LOGIN: "1",
          JWT_SECRET: "local-only-test-signing-secret-32-bytes",
          CATTT_KEK_V1: btoa("0".repeat(32)),
          MIGRATIONS: await readD1Migrations("./migrations"),
        },
        serviceBindings: {
          MODEL_TRANSPORT: async (request) => {
            const status = Number(new URL(request.url).pathname.split("/")[1]);
            if ([401, 402, 429].includes(status))
              return new Response("sk-integration-secret-1234", { status });
            const body = (await request.json()) as { model: string };
            const deltas =
              body.model === "fast"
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
