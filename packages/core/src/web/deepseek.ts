import { z } from "zod";
import { DomainError } from "../types";
import { validateBaseUrl } from "../crypto/ssrf";
import type { WebSearch } from "./types";

const searchResponse = z.object({
  results: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      snippet: z.string(),
      summary: z.string(),
      date: z.string().nullable(),
    }),
  ),
});
const pageResponse = z.object({ title: z.string(), content: z.string() });

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new DomainError("model_error");
  let size = 0;
  let text = "";
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024 * 1024) throw new DomainError("model_error");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export function createDeepSeekWebSearch({
  key,
  fetcher = fetch,
  baseUrl = "https://api.deepseek.com",
}: {
  key: () => Promise<string>;
  fetcher?: (url: string, init: RequestInit) => Promise<Response>;
  baseUrl?: string;
}): WebSearch {
  const base = validateBaseUrl(baseUrl);
  async function post<T>(
    path: string,
    body: object,
    schema: z.ZodType<T>,
  ): Promise<T> {
    try {
      const response = await fetcher(base + "/v1/tools/" + path, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: "Bearer " + (await key()),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        switch (response.status) {
          case 401:
          case 403:
            throw new DomainError("byok_unauthorized");
          case 402:
            throw new DomainError("byok_quota_exceeded");
          case 429:
            throw new DomainError("model_rate_limited");
          default:
            throw new DomainError("model_error");
        }
      }
      return schema.parse(await readJson(response));
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("model_error");
    }
  }
  return {
    async search(query, { count }) {
      const { results } = await post(
        "search",
        { query, count, need_content: false },
        searchResponse,
      );
      return results.map(({ date, ...hit }) => ({ ...hit, publishedAt: date }));
    },
    async read(url) {
      const { title, content } = await post("fetch", { url }, pageResponse);
      return {
        url,
        title,
        markdown: Array.from(content).slice(0, 12000).join(""),
      };
    },
  };
}
