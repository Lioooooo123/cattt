import { DomainError } from "../types";
export function validateBaseUrl(
  value: string,
  testOrigins: readonly string[] = [],
) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DomainError("invalid");
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["https:", "http:"].includes(url.protocol)
  )
    throw new DomainError("invalid");
  if (
    !testOrigins.includes(url.origin) &&
    (url.protocol !== "https:" ||
      !host.includes(".") ||
      !host
        .split(".")
        .every((label) =>
          /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
        ) ||
      /^[\d.]+$/.test(host) ||
      host.startsWith("[") ||
      /(^|\.)(localhost|local|internal)$/.test(host))
  )
    throw new DomainError("invalid");
  return url.href.replace(/\/$/, "");
}
