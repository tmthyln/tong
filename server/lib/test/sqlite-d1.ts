// A minimal D1Database over node:sqlite, so dictionary search runs its real SQL
// in vitest — against a small fixture database or, with DICT_E2E=1, a copy of
// the local dev database (.wrangler/state/.../*.sqlite).

import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

type Bind = SQLInputValue

class Stmt {
  constructor(private db: DatabaseSync, readonly sql: string, private args: Bind[] = []) {}
  bind(...args: unknown[]): Stmt {
    return new Stmt(this.db, this.sql, args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? Number(a) : (a as Bind))))
  }
  async all<T>(): Promise<{ results: T[]; success: true; meta: Record<string, unknown> }> {
    return { results: this.db.prepare(this.sql).all(...this.args) as T[], success: true, meta: {} }
  }
  async first<T>(col?: string): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.args) as Record<string, unknown> | undefined
    if (!row) return null
    return (col ? row[col] : row) as T
  }
  async run(): Promise<{ success: true; meta: { changes: number } }> {
    const r = this.db.prepare(this.sql).run(...this.args)
    return { success: true, meta: { changes: Number(r.changes) } }
  }
  async raw<T>(): Promise<T[]> {
    const s = this.db.prepare(this.sql)
    s.setReturnArrays(true)
    return s.all(...this.args) as T[]
  }
}

export function sqliteD1(db: DatabaseSync): D1Database {
  return {
    prepare: (sql: string) => new Stmt(db, sql),
    batch: async (stmts: Stmt[]) => Promise.all(stmts.map((s) => (/^\s*(select|with)/i.test(s.sql) ? s.all() : s.run().then((r) => ({ ...r, results: [] }))))),
    exec: async (sql: string) => { db.exec(sql); return { count: 0, duration: 0 } },
  } as unknown as D1Database
}

const MIGRATIONS = join(import.meta.dirname, '../../../migrations')

/** In-memory database with the dictionary-related migrations applied. */
export function dictionaryFixtureDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  for (const f of ['0008_dictionary.sql', '0014_char_ids.sql', '0024_dictionary-search.sql', '0027_dictionary-vectors.sql']) {
    db.exec(readFileSync(join(MIGRATIONS, f), 'utf8'))
  }
  return db
}

/** The local dev D1 database (largest sqlite file under .wrangler), or null. */
export function localDevDbPath(): string | null {
  const dir = join(import.meta.dirname, '../../../.wrangler/state/v3/d1/miniflare-D1DatabaseObject')
  if (!existsSync(dir)) return null
  const files = readdirSync(dir).filter((f) => f.endsWith('.sqlite')).map((f) => join(dir, f))
  files.sort((a, b) => statSync(b).size - statSync(a).size)
  return files[0] ?? null
}

/** Insert CEDICT-style entries (and their FTS rows) into a fixture database. */
export function insertEntries(db: DatabaseSync, entries: Array<{ t: string; s: string; p: string; d: string[]; freq?: number }>): void {
  const ins = db.prepare(`INSERT INTO dictionary_entry (traditional, simplified, pinyin, source) VALUES (?, ?, ?, 'cedict:1') RETURNING id`)
  const def = db.prepare(`INSERT INTO dictionary_definition (entry_id, definition, sort_order) VALUES (?, ?, ?)`)
  const fts = db.prepare(`INSERT INTO dictionary_fts (rowid, simplified, traditional, pinyin, definitions_text) VALUES (?, ?, ?, ?, ?)`)
  const freq = db.prepare(`INSERT OR REPLACE INTO dictionary_word_freq (word, freq) VALUES (?, ?)`)
  for (const e of entries) {
    const { id } = ins.get(e.t, e.s, e.p) as { id: number }
    e.d.forEach((d, i) => def.run(id, d, i))
    fts.run(id, e.s, e.t, e.p, e.d.join(' '))
    if (e.freq) freq.run(e.s, e.freq)
  }
}

/**
 * Insert IDS decompositions (character → IDS string, null = atomic) as the
 * refresh-char-ids workflow stores them: one root node per character, nested
 * layout nodes per decomposition, leaves linked to the component's root node.
 */
export function insertIds(db: DatabaseSync, chars: Record<string, string | null>): void {
  const node = db.prepare(`INSERT INTO char_ids_node (node_type, operator, character) VALUES (?, ?, ?) RETURNING id`)
  const row = db.prepare(`INSERT INTO char_ids (codepoint, character, ids_string, tags, obsolete, root_node_id) VALUES (?, ?, ?, NULL, 0, ?)`)
  const link = db.prepare(`INSERT OR IGNORE INTO char_ids_node_link (parent_id, child_id, position) VALUES (?, ?, ?)`)
  const arity: Record<string, number> = { '⿰': 2, '⿱': 2, '⿴': 2, '⿵': 2, '⿶': 2, '⿷': 2, '⿸': 2, '⿹': 2, '⿺': 2, '⿻': 2, '⿲': 3, '⿳': 3 }
  const root = new Map<string, number>()
  for (const [ch, ids] of Object.entries(chars)) {
    const { id } = (ids ? node.get('op', [...ids][0]!, null) : node.get('char', null, ch)) as { id: number }
    root.set(ch, id)
    row.run(`U+${ch.codePointAt(0)!.toString(16).toUpperCase()}`, ch, ids, id)
  }
  for (const [ch, ids] of Object.entries(chars)) {
    if (!ids) continue
    const cs = [...ids]
    let pos = 1
    const build = (parent: number, n: number) => {
      for (let i = 0; i < n; i++) {
        const c = cs[pos++]!
        if (arity[c]) {
          const { id } = node.get('op', c, null) as { id: number }
          link.run(parent, id, i)
          build(id, arity[c]!)
        } else {
          link.run(parent, root.get(c)!, i)
        }
      }
    }
    build(root.get(ch)!, arity[cs[0]!]!)
  }
}

/** In-memory database with every migration applied, in order. */
export function migratedDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, f), 'utf8'))
  }
  return db
}

/** Insert a document with the given chunk texts; returns its id and the chunk ids in order. */
export function insertDocument(db: DatabaseSync, chunks: string[]): { documentId: number; chunkIds: number[] } {
  const { id: documentId } = db.prepare(
    `INSERT INTO document (original_doc_location, original_doc_filename, original_doc_mimetype, original_doc_content_hash, date_uploaded)
     VALUES ('r2://test', 'test.md', 'text/markdown', 'hash', '2026-01-01') RETURNING id`,
  ).get() as { id: number }
  const ins = db.prepare(
    `INSERT INTO text_chunk (source_document_id, chunk_order, extracted_doc_start_index, extracted_doc_end_index, content, char_count, unique_char_count)
     VALUES (?, ?, 0, ?, ?, ?, ?) RETURNING id`,
  )
  const chunkIds = chunks.map((c, i) => (ins.get(documentId, i, c.length, c, c.length, new Set(c).size) as { id: number }).id)
  return { documentId, chunkIds }
}
