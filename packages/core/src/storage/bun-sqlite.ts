import { Database } from "bun:sqlite";
import type { Row, SqlDriver, SqlParam } from "./driver";
export class BunSqliteDriver implements SqlDriver {
  private db: Database;
  constructor(path = ":memory:") {
    this.db = new Database(path, { strict: true });
    this.exec("PRAGMA foreign_keys=ON");
    this.exec("PRAGMA journal_mode=WAL");
  }
  exec(sql: string, params: readonly SqlParam[] = []) {
    this.db.query(sql).run(...params);
  }
  query<T extends Row = Row>(sql: string, params: readonly SqlParam[] = []) {
    return this.db.query<T, SqlParam[]>(sql).all(...params);
  }
  queryOne<T extends Row = Row>(sql: string, params: readonly SqlParam[] = []) {
    return this.db.query<T, SqlParam[]>(sql).get(...params);
  }
  transaction<T>(
    fn: () => T & (T extends PromiseLike<unknown> ? never : unknown),
  ): T {
    return this.db.transaction(fn)();
  }
  close() {
    this.db.close();
  }
}
