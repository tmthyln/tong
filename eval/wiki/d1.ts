/** Read-only D1 over node:sqlite, for running app code against the eval snapshot. */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

export function fileD1(path: string): D1Database {
  const db = new DatabaseSync(path, { readOnly: true })
  const prepare = (sql: string) => {
    let params: SQLInputValue[] = []
    const stmt = {
      bind(...p: unknown[]) {
        params = p.map((x) => (x === undefined ? null : x)) as SQLInputValue[]
        return stmt
      },
      async all<T>() {
        return { results: db.prepare(sql).all(...params) as T[], success: true, meta: {} }
      },
      async first<T>() {
        return (db.prepare(sql).get(...params) as T | undefined) ?? null
      },
      async run() {
        throw new Error('eval D1 is read-only')
      },
    }
    return stmt
  }
  return { prepare } as unknown as D1Database
}
