import type { SqlDriver } from "./driver";
import { assertViewer } from "../context/visibility";
import { validateBaseUrl } from "../crypto/ssrf";
import { sealApiKey } from "../crypto/envelope";
import type { Clock } from "../ids";
export type ByokPublicView = {
  provider: string;
  baseUrl: string;
  smartModel: string;
  fastModel: string;
  keyMask: string;
  ownerMemberId: string;
  dailyBgTokenLimit: number;
  verifiedAt: number | null;
  updatedAt: number;
};

export type ByokSecretRecord = {
  provider: string;
  base_url: string;
  smart_model: string;
  fast_model: string;
  kek_version: number;
  encrypted_dek: string;
  encrypted_api_key: string;
  key_mask: string;
  owner_member_id: string;
  daily_bg_token_limit: number;
  verified_at: number | null;
  updated_at: number;
};

export async function configureByok(
  db: SqlDriver,
  clock: Clock,
  owner: string,
  kek: Uint8Array<ArrayBuffer>,
  config: {
    provider: string;
    baseUrl: string;
    smart: string;
    fast: string;
    key: string;
    dailyBgTokenLimit?: number;
    testOrigins?: readonly string[];
    verified?: boolean;
  },
) {
  const url = validateBaseUrl(config.baseUrl, config.testOrigins),
    box = await sealApiKey(kek, config.key);
  assertViewer(db, { viewerMemberId: owner, scope: "dm" });
  const now = clock.now();
  const limit = config.dailyBgTokenLimit ?? 200000;
  db.exec(
    "INSERT OR REPLACE INTO byok_configs(provider,base_url,smart_model,fast_model,encrypted_dek,encrypted_api_key,key_mask,owner_member_id,daily_bg_token_limit,verified_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,NULL,?)",
    [
      config.provider,
      url,
      config.smart,
      config.fast,
      box.encrypted_dek,
      box.encrypted_api_key,
      box.key_mask,
      owner,
      limit,
      now,
    ],
  );
  if (config.verified) markByokVerified(db, now);
  return { keyMask: box.key_mask, verified: !!config.verified };
}

export function getByokPublicView(
  db: SqlDriver,
  viewerMemberId: string,
): ByokPublicView | null {
  assertViewer(db, { viewerMemberId, scope: "dm" });
  const row = db.queryOne<ByokSecretRecord>(
    "SELECT provider,base_url,smart_model,fast_model,key_mask,owner_member_id,daily_bg_token_limit,verified_at,updated_at FROM byok_configs WHERE id='default'",
  );
  if (!row) return null;
  return {
    provider: row.provider,
    baseUrl: row.base_url,
    smartModel: row.smart_model,
    fastModel: row.fast_model,
    keyMask: row.key_mask,
    ownerMemberId: row.owner_member_id,
    dailyBgTokenLimit: row.daily_bg_token_limit,
    verifiedAt: row.verified_at,
    updatedAt: row.updated_at,
  };
}

export function getByokSecretRecord(db: SqlDriver): ByokSecretRecord | null {
  return db.queryOne<ByokSecretRecord>(
    "SELECT * FROM byok_configs WHERE id='default'",
  );
}

export function markByokVerified(db: SqlDriver, now: number) {
  db.exec(
    "UPDATE byok_configs SET verified_at=?,updated_at=? WHERE id='default'",
    [now, now],
  );
}

export const providerPresets = {
  deepseek: {
    baseUrl: "https://api.deepseek.com",
    smart: "deepseek-v4-pro",
    fast: "deepseek-flash",
  },
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    smart: "openai/gpt-4.1",
    fast: "openai/gpt-4.1-mini",
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    smart: "gpt-4.1",
    fast: "gpt-4.1-mini",
  },
  gemini: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    smart: "gemini-2.5-pro",
    fast: "gemini-2.5-flash",
  },
  custom: {},
} as const;
