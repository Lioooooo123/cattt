const encoder = new TextEncoder();
export function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
export function decodeBase64Url(s: string) {
  if (!s || !/^[A-Za-z0-9_-]+$/.test(s)) throw Error("Invalid base64url");
  const normalized = s.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}
export async function sha256Hex(input: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(input)),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}
export async function issueAppleNonce(secret: string, expiresAt: number) {
  const id = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const payload = `${id}.${expiresAt}`;
  const sig = base64url(
    new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        await signingKey(secret),
        encoder.encode(`apple-nonce:${payload}`),
      ),
    ),
  );
  const nonce = `${payload}.${sig}`;
  return { nonce, nonceHash: await sha256Hex(nonce), expiresAt };
}
export async function verifyAppleNonce(
  secret: string,
  nonce: string,
  nowMs = Date.now(),
): Promise<{ expiresAt: number; nonceHash: string } | null> {
  try {
    const parts = nonce.split(".");
    if (parts.length !== 3) return null;
    const [id, expRaw, sig] = parts;
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(id) || !/^\d{1,16}$/.test(expRaw))
      return null;
    const expiresAt = Number(expRaw);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= nowMs) return null;
    const valid = await crypto.subtle.verify(
      "HMAC",
      await signingKey(secret),
      decodeBase64Url(sig),
      encoder.encode(`apple-nonce:${id}.${expRaw}`),
    );
    if (!valid) return null;
    return { expiresAt, nonceHash: await sha256Hex(nonce) };
  } catch {
    return null;
  }
}
export function encodedJson(obj: unknown) {
  return base64url(encoder.encode(JSON.stringify(obj)));
}
function signingKey(secret: string) {
  if (!secret || encoder.encode(secret).length < 32)
    throw Error("JWT signing configuration");
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}
const header = encodedJson({ alg: "HS256", typ: "JWT" });
export async function accessToken(secret: string, sub: string, sid: string) {
  const body =
    header +
    "." +
    encodedJson({ sub, sid, exp: Math.floor(Date.now() / 1000) + 900 });
  return (
    body +
    "." +
    base64url(
      new Uint8Array(
        await crypto.subtle.sign(
          "HMAC",
          await signingKey(secret),
          encoder.encode(body),
        ),
      ),
    )
  );
}
export async function verifyAccess(secret: string, token: string) {
  const key = await signingKey(secret);
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== header) return null;
    if (
      !(await crypto.subtle.verify(
        "HMAC",
        key,
        decodeBase64Url(parts[2]),
        encoder.encode(parts.slice(0, 2).join(".")),
      ))
    )
      return null;
    const claims = JSON.parse(
      new TextDecoder().decode(decodeBase64Url(parts[1])),
    );
    if (
      typeof claims.sub === "string" &&
      typeof claims.sid === "string" &&
      Number.isSafeInteger(claims.exp) &&
      claims.exp > Date.now() / 1000
    )
      return { sub: String(claims.sub), sid: String(claims.sid) };
  } catch {}
  return null;
}
export function newRefresh() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}
export async function hashToken(token: string) {
  return base64url(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", encoder.encode(token)),
    ),
  );
}
