const algorithm = "AES-GCM";
type Bytes = Uint8Array<ArrayBuffer>;
async function importKey(raw: Bytes) {
  if (raw.length !== 32) throw Error("密钥长度无效");
  return crypto.subtle.importKey("raw", raw, algorithm, false, [
    "encrypt",
    "decrypt",
  ]);
}
async function seal(key: CryptoKey, raw: Bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: algorithm, iv }, key, raw),
  );
  return btoa(String.fromCharCode(...iv, ...ciphertext));
}
async function open(key: CryptoKey, encoded: string) {
  const data = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: algorithm, iv: data.slice(0, 12) },
      key,
      data.slice(12),
    ),
  );
}
export function maskApiKey(value: string) {
  return value.length > 8 ? "****" + value.slice(-4) : "****";
}
export async function sealApiKey(kek: Bytes, apiKey: string) {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  try {
    return {
      encrypted_dek: await seal(await importKey(kek), raw),
      encrypted_api_key: await seal(
        await importKey(raw),
        new TextEncoder().encode(apiKey),
      ),
      key_mask: maskApiKey(apiKey),
    };
  } finally {
    raw.fill(0);
  }
}
type Envelope = Awaited<ReturnType<typeof sealApiKey>>;
export async function withApiKey<T>(
  kek: Bytes,
  box: Envelope,
  use: (key: string) => Promise<T>,
): Promise<T> {
  let dek: Uint8Array;
  let secret: Uint8Array;
  try {
    dek = await open(await importKey(kek), box.encrypted_dek);
    try {
      secret = await open(await importKey(dek as Bytes), box.encrypted_api_key);
    } finally {
      dek.fill(0);
    }
  } catch {
    throw Error("密钥操作失败");
  }
  try {
    return await use(new TextDecoder().decode(secret));
  } finally {
    secret.fill(0);
  }
}
export function redact(
  value: unknown,
  secrets: readonly string[] = [],
): unknown {
  if (typeof value === "string")
    return secrets
      .filter(Boolean)
      .reduce((s, key) => s.replaceAll(key, "****"), value)
      .replace(/Bearer\s+\S+|sk-[\w-]+/gi, "****");
  if (Array.isArray(value)) return value.map((v) => redact(v, secrets));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        /api.?key|authorization|secret|token|password|kek|dek/i.test(k)
          ? "****"
          : redact(v, secrets),
      ]),
    );
  return value;
}
