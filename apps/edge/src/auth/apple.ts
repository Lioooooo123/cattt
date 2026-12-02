import { decodeBase64Url } from "./jwt";

const APPLE_ISS = "https://appleid.apple.com";
const APPLE_JWKS_URL = "https://appleid.apple.com/auth/keys";
const CACHE_TTL_MS = 3_600_000;
const MAX_STALE_MS = 24 * 3_600_000;
const REFRESH_COOLDOWN_MS = 60_000;
const FETCH_TIMEOUT_MS = 5_000;
const CLOCK_SKEW_SEC = 60;
const MAX_TOKEN_LENGTH = 8_192;
const MAX_KID_LENGTH = 128;

type AppleJwk = JsonWebKey & { kid?: string; alg?: string };

type CacheEntry = {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
  lastAttemptAt: number;
};

export type AppleVerifyResult =
  | { ok: true; sub: string }
  | { ok: false; reason: "invalid" | "jwks_unavailable" };

const DEFAULT_CACHE_KEY = {};
const jwksCaches = new WeakMap<object, CacheEntry>();

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function parseAllowedClientIds(raw: string): Set<string> {
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

function getCacheEntry(transport?: Fetcher): CacheEntry {
  const cacheKey = transport ?? DEFAULT_CACHE_KEY;
  let entry = jwksCaches.get(cacheKey);
  if (!entry) {
    entry = { keys: new Map(), fetchedAt: -Infinity, lastAttemptAt: -Infinity };
    jwksCaches.set(cacheKey, entry);
  }
  return entry;
}

async function fetchAppleJwks(
  transport?: Fetcher,
): Promise<Map<string, CryptoKey>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = transport
      ? await transport.fetch(APPLE_JWKS_URL, { signal: controller.signal })
      : await fetch(APPLE_JWKS_URL, { signal: controller.signal });
    if (!res.ok) throw Error(`Apple JWKS fetch failed: ${res.status}`);
    const data = (await res.json()) as { keys?: AppleJwk[] };
    const map = new Map<string, CryptoKey>();
    for (const jwk of data.keys ?? []) {
      if (
        !jwk.kid ||
        jwk.kid.length > MAX_KID_LENGTH ||
        jwk.kty !== "RSA" ||
        !jwk.n ||
        !jwk.e
      )
        continue;
      if (jwk.alg && jwk.alg !== "RS256") continue;
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      map.set(jwk.kid, key);
    }
    return map;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveKey(
  kid: string,
  nowMs: number,
  transport?: Fetcher,
): Promise<{ key: CryptoKey | null; unavailable: boolean }> {
  const entry = getCacheEntry(transport);
  const expired = nowMs - entry.fetchedAt >= CACHE_TTL_MS;
  const cachedHit = entry.keys.get(kid);
  if (!expired && cachedHit) return { key: cachedHit, unavailable: false };

  let refreshed = false;
  let refreshFailed = false;
  const canAttempt = nowMs - entry.lastAttemptAt >= REFRESH_COOLDOWN_MS;
  if (canAttempt) {
    // Stamp before I/O so concurrent requests and upstream failures share the
    // cooldown window without sharing cross-request fetch Promises.
    entry.lastAttemptAt = nowMs;
    try {
      const fresh = await fetchAppleJwks(transport);
      if (fresh.size > 0) {
        entry.keys = fresh;
        entry.fetchedAt = nowMs;
        refreshed = true;
      } else {
        refreshFailed = true;
      }
    } catch {
      refreshFailed = true;
    }
  }

  const beyondHardCap = nowMs - entry.fetchedAt > MAX_STALE_MS;
  if (entry.keys.size === 0 || beyondHardCap) {
    return { key: null, unavailable: true };
  }

  const hit = entry.keys.get(kid) ?? null;
  if (hit) return { key: hit, unavailable: false };
  // Only classify a missing kid as invalid after a clean refresh confirmed its absence.
  // If refresh failed or was suppressed by cooldown, return retryable unavailability so
  // legitimate key rotations during cooldown are never rejected as permanent 401s.
  if (refreshed) return { key: null, unavailable: false };
  return { key: null, unavailable: true };
}

export function resetAppleJwksCache(transport?: Fetcher) {
  jwksCaches.delete(transport ?? DEFAULT_CACHE_KEY);
}

export async function verifyAppleIdentityToken(
  identityToken: string,
  allowedClientIdsRaw: string,
  expectedNonceHash: string,
  transport?: Fetcher,
  nowMs = Date.now(),
): Promise<AppleVerifyResult> {
  if (
    !identityToken ||
    identityToken.length > MAX_TOKEN_LENGTH ||
    !/^[a-f0-9]{64}$/.test(expectedNonceHash)
  )
    return { ok: false, reason: "invalid" };
  const allowed = parseAllowedClientIds(allowedClientIdsRaw);
  if (allowed.size === 0) return { ok: false, reason: "invalid" };
  try {
    const parts = identityToken.split(".");
    if (parts.length !== 3) return { ok: false, reason: "invalid" };
    const header = JSON.parse(decoder.decode(decodeBase64Url(parts[0]))) as {
      alg?: unknown;
      kid?: unknown;
    };
    if (
      header.alg !== "RS256" ||
      typeof header.kid !== "string" ||
      !header.kid ||
      header.kid.length > MAX_KID_LENGTH
    )
      return { ok: false, reason: "invalid" };
    const claims = JSON.parse(decoder.decode(decodeBase64Url(parts[1]))) as {
      iss?: unknown;
      sub?: unknown;
      aud?: unknown;
      exp?: unknown;
      iat?: unknown;
      nbf?: unknown;
      nonce?: unknown;
    };
    const nowSec = nowMs / 1000;
    if (claims.iss !== APPLE_ISS) return { ok: false, reason: "invalid" };
    if (typeof claims.sub !== "string" || !claims.sub)
      return { ok: false, reason: "invalid" };
    if (typeof claims.aud !== "string" || !allowed.has(claims.aud))
      return { ok: false, reason: "invalid" };
    if (
      typeof claims.iat !== "number" ||
      !Number.isFinite(claims.iat) ||
      claims.iat > nowSec + CLOCK_SKEW_SEC
    )
      return { ok: false, reason: "invalid" };
    if (
      typeof claims.exp !== "number" ||
      !Number.isFinite(claims.exp) ||
      claims.exp <= nowSec ||
      claims.exp < claims.iat
    )
      return { ok: false, reason: "invalid" };
    if (
      claims.nbf !== undefined &&
      (typeof claims.nbf !== "number" ||
        !Number.isFinite(claims.nbf) ||
        claims.nbf > nowSec + CLOCK_SKEW_SEC)
    )
      return { ok: false, reason: "invalid" };
    if (claims.nonce !== expectedNonceHash)
      return { ok: false, reason: "invalid" };

    const sigBytes = decodeBase64Url(parts[2]);
    const { key, unavailable } = await resolveKey(
      header.kid,
      nowMs,
      transport,
    );
    if (!key)
      return {
        ok: false,
        reason: unavailable ? "jwks_unavailable" : "invalid",
      };
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      sigBytes,
      encoder.encode(`${parts[0]}.${parts[1]}`),
    );
    return valid
      ? { ok: true, sub: claims.sub }
      : { ok: false, reason: "invalid" };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}
