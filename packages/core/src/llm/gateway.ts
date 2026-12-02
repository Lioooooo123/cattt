import { meteredClient } from "../agent/budget";
import { withApiKey } from "../crypto/envelope";
import type { Clock } from "../ids";
import { getByokSecretRecord } from "../storage/byok-configs";
import type { SqlDriver } from "../storage/driver";
import type { Category } from "../storage/usage-ledger";
import { DomainError } from "../types";
import { createClient, type ClientConfig, type Model } from "./llm-client";
import { providers, type ProviderId, type Thinking } from "./providers";

export function createModelGateway({ db, clock, kek, fetcher }: {
  db: SqlDriver;
  clock: Clock;
  kek: Uint8Array<ArrayBuffer>;
  fetcher?: ClientConfig["fetcher"];
}) {
  return {
    model(req: { slot: "smart" | "fast"; purpose: Category; thinking: Thinking; maxOutputTokens: number }): Model {
      return async (messages, options) => {
        const record = getByokSecretRecord(db);
        if (!record) throw new DomainError("byok_unauthorized");
        return withApiKey(kek, record, (key) =>
          meteredClient(db, clock, req.purpose, {
            key, fetcher, baseUrl: record.base_url,
            provider: Object.hasOwn(providers, record.provider) ? record.provider as ProviderId : "custom",
            model: req.slot === "smart" ? record.smart_model : record.fast_model,
            thinking: req.thinking, maxOutputTokens: req.maxOutputTokens,
          })(messages, options),
        );
      };
    },
    async probe(config: { provider: ProviderId; baseUrl: string; key: string; fast: string }) {
      await createClient({ ...config, model: config.fast, fetcher, maxOutputTokens: 8, probe: true })(
        [{ role: "user", content: "回复好" }],
        { signal: new AbortController().signal, delta: () => {} },
      );
    },
  };
}
