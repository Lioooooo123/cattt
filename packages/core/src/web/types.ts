export type WebPage = { url: string; title: string; markdown: string };
export type WebHit = {
  title: string;
  url: string;
  snippet: string;
  summary: string;
  publishedAt: string | null;
};
export interface WebSearch {
  search(query: string, options: { count: number }): Promise<WebHit[]>;
  read(url: string): Promise<WebPage>;
}
