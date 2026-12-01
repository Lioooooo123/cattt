const encoder = new TextEncoder();
export function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
function decode(s: string) {
  return Uint8Array.from(
    atob(s.replaceAll("-", "+").replaceAll("_", "/")),
    (c) => c.charCodeAt(0),
  );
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
        decode(parts[2]),
        encoder.encode(parts.slice(0, 2).join(".")),
      ))
    )
      return null;
    const claims = JSON.parse(new TextDecoder().decode(decode(parts[1])));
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
