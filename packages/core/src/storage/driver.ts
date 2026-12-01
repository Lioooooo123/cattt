export type SqlParam = string | number | null | Uint8Array;
export type Row = Record<string, unknown>;
export interface SqlDriver {
  exec(sql: string, params?: readonly SqlParam[]): void;
  query<T extends Row = Row>(sql: string, params?: readonly SqlParam[]): T[];
  queryOne<T extends Row = Row>(
    sql: string,
    params?: readonly SqlParam[],
  ): T | null;
  transaction<T>(
    fn: () => T & (T extends PromiseLike<unknown> ? never : unknown),
  ): T;
}
