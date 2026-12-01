import type { Row, SqlDriver, SqlParam } from "@cattt/core";
function bindings(params: readonly SqlParam[]) {
  return params.map((v) => (v instanceof Uint8Array ? v.slice().buffer : v));
}
export class DoSqlDriver implements SqlDriver {
  constructor(private storage: DurableObjectStorage) {}
  exec(sql: string, params: readonly SqlParam[] = []) {
    this.storage.sql.exec(sql, ...bindings(params));
  }
  query<T extends Row = Row>(
    sql: string,
    params: readonly SqlParam[] = [],
  ): T[] {
    return this.storage.sql
      .exec(sql, ...bindings(params))
      .toArray()
      .map(
        (row) =>
          Object.fromEntries(
            Object.entries(row).map(([k, v]) => [
              k,
              v instanceof ArrayBuffer ? new Uint8Array(v) : v,
            ]),
          ) as T,
      );
  }
  queryOne<T extends Row = Row>(sql: string, params: readonly SqlParam[] = []) {
    return this.query<T>(sql, params)[0] ?? null;
  }
  transaction<T>(
    fn: () => T & (T extends PromiseLike<unknown> ? never : unknown),
  ): T {
    return this.storage.transactionSync(fn);
  }
}
