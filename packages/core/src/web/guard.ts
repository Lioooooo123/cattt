import { validateBaseUrl } from "../crypto/ssrf";
import { blocked } from "../memory/recall";

export function checkQuery(
  query: string,
  {
    boundaries,
    nicknames,
  }: {
    boundaries: string[];
    nicknames: readonly string[];
  },
) {
  if (blocked(query, boundaries))
    return { ok: false, reason: "boundary" } as const;
  query = query.trim();
  if ([...query].length > 128) return { ok: false, reason: "length" } as const;
  const names = nicknames.filter(Boolean).sort((a, b) => b.length - a.length);
  if (names.length) {
    const pattern = names
      .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|");
    query = query.replace(new RegExp(pattern, "gu"), "一位朋友");
  }
  if (!query || [...query].length > 128)
    return { ok: false, reason: "length" } as const;
  return { ok: true, query } as const;
}

export function checkReadTarget(
  input: string,
  {
    currentUserText,
    registeredRefs,
    boundaries,
  }: {
    currentUserText: string;
    registeredRefs: ReadonlyMap<string, string>;
    boundaries: string[];
  },
) {
  const ref = /^web:\S+$/.test(input);
  const url = ref ? registeredRefs.get(input) : input;
  if (!url) return { ok: false, reason: "unknown_target" } as const;
  if (!ref) {
    const urls = currentUserText.match(/https?:\/\/[^\s<>"“”《》]+/giu) ?? [];
    if (
      !urls.some(
        (token) =>
          token === input ||
          token.replace(/[。，！？；、）)\]]+$/u, "") === input,
      )
    )
      return { ok: false, reason: "unknown_target" } as const;
  }
  try {
    const target = new URL(url);
    // validateBaseUrl 校验协议、凭据和主机；网页链接可以携带查询参数和锚点。
    target.search = "";
    target.hash = "";
    validateBaseUrl(target.href);
    if (
      blocked(url, boundaries) ||
      blocked(decodeURIComponent(url), boundaries)
    )
      return { ok: false, reason: "boundary" } as const;
  } catch {
    return { ok: false, reason: "invalid_url" } as const;
  }
  return { ok: true, url } as const;
}
export function wrapUntrusted<T>(payload: T) {
  return { untrusted_web_content: payload };
}
