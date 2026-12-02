import type { SqlDriver } from "./driver";
import type { WebPage } from "../web/types";

type WebRequest = {
  id: string;
  memberId: string;
  ticketId: string | null;
  kind: "search" | "read";
  queryOrUrl: string;
  resultHash: string;
  cacheId: string | null;
  createdAt: number;
};
export function recordWebRequest(
  db: SqlDriver,
  row: WebRequest,
  page?: WebPage,
) {
  db.transaction(() => {
    if (page) {
      if (!row.cacheId) throw new Error("缺少网页缓存 ID");
      db.exec("DELETE FROM web_cache WHERE created_at < ?", [
        row.createdAt - 7 * 86400000,
      ]);
      db.exec(
        "INSERT INTO web_cache(id,url,title,markdown,created_at) VALUES(?,?,?,?,?)",
        [row.cacheId, page.url, page.title, page.markdown, row.createdAt],
      );
    }
    db.exec(
      "INSERT INTO web_requests(id,member_id,ticket_id,kind,query_or_url,result_hash,cache_id,created_at) VALUES(?,?,?,?,?,?,?,?)",
      [
        row.id,
        row.memberId,
        row.ticketId,
        row.kind,
        row.queryOrUrl,
        row.resultHash,
        row.cacheId,
        row.createdAt,
      ],
    );
  });
}
export function getWebCache(db: SqlDriver, id: string) {
  return db.queryOne<WebPage>(
    "SELECT url,title,markdown FROM web_cache WHERE id = ?",
    [id],
  );
}
export function deleteMemberWebData(db: SqlDriver, memberId: string) {
  db.transaction(() => {
    db.exec("DELETE FROM web_requests WHERE member_id = ?", [memberId]);
    db.exec(
      "DELETE FROM web_cache WHERE id NOT IN (SELECT cache_id FROM web_requests WHERE cache_id IS NOT NULL)",
    );
  });
}
