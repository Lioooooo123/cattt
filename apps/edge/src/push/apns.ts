import { base64url, encodedJson } from "../auth/jwt";
import type { Env } from "../env";
export async function notifyPublished(
  env: Env,
  recipients: string[],
  entityId: string,
) {
  const {
    APNS_PRIVATE_KEY: pem,
    APNS_TEAM_ID: iss,
    APNS_KEY_ID: kid,
    APNS_TOPIC: topic,
  } = env;
  if (!pem || !iss || !kid || !topic) return;
  const raw = Uint8Array.from(
    atob(pem.replace(/-----[^-]+-----|\s/g, "")),
    (c) => c.charCodeAt(0),
  );
  const key = await crypto.subtle.importKey(
    "pkcs8",
    raw,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const body =
    encodedJson({ alg: "ES256", kid }) +
    "." +
    encodedJson({ iss, iat: Math.floor(Date.now() / 1000) });
  const jwt =
    body +
    "." +
    base64url(
      new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          key,
          new TextEncoder().encode(body),
        ),
      ),
    );
  for (const id of recipients) {
    const tokens = await env.DB.prepare(
      "SELECT apns_token,environment FROM device_push_tokens WHERE user_id=?",
    )
      .bind(id)
      .all<{ apns_token: string; environment: string }>();
    for (const t of tokens.results) {
      await fetch(
        `https://api${t.environment === "sandbox" ? ".sandbox" : ""}.push.apple.com/3/device/${encodeURIComponent(t.apns_token)}`,
        {
          method: "POST",
          redirect: "error",
          headers: {
            authorization: "bearer " + jwt,
            "apns-topic": topic,
            "apns-push-type": "background",
            "apns-priority": "5",
          },
          body: JSON.stringify({ aps: { "content-available": 1 }, entityId }),
        },
      ).catch(() => undefined); // 离线设备仍可通过增量同步读取结果。
    }
  }
}
