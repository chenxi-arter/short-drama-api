// TypeORM QueryRunner 的原生查询没有返回类型。每处查询显式标明所取列或写入结果。
export type Db = { query(sql: string, params?: unknown[]): Promise<unknown> };
export type WriteResult = { affectedRows: number };
export function query<T>(db: Db, sql: string, params?: unknown[]): Promise<T> {
  return db.query(sql, params) as Promise<T>;
}
