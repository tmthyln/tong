// What RefreshDictionaryVectorsWorkflow has to do, kept out of the workflow file so
// it can be tested without `cloudflare:workers`: which entries need a (new) vector,
// which vectors belong to entries that no longer exist, and the batched embed /
// upsert / record step.

import { embedTitledDocuments } from '../embedding'
import { withRetry } from '../extraction/llm'
import { dictVectors, documentHash, entryDocument, entryKind, vectorKey, type EntryKind } from './vectors'

export interface VectorSourceEntry {
  id: number
  source: string
  traditional: string
  simplified: string
  pinyin: string
  definitions: string[]
}

export interface ExistingVector {
  vector_key: string
  entry_id: number
  text_hash: string
  /** The kind stored in the vector's metadata (null: recorded before kinds were). */
  kind: string | null
}

export interface VectorItem {
  key: string
  entryId: number
  title: string
  text: string
  hash: string
  kind: EntryKind
  len: number
}

export interface VectorPlan {
  embed: VectorItem[]
  /** Keys whose vectors should go: their entry is gone or has nothing left to embed. */
  remove: string[]
  /** Entries with no vector because nothing is left after cleaning (pure cross-references). */
  skipped: number
}

/** Builds a VectorPlan page by page, so the whole dictionary is never in memory with its definitions. */
export class VectorPlanner {
  private have: Map<string, ExistingVector>
  private keep = new Set<string>()
  private embed: VectorItem[] = []
  private skipped = 0
  constructor(private existing: ExistingVector[]) {
    this.have = new Map(existing.map((r) => [r.vector_key, r]))
  }

  async add(entries: VectorSourceEntry[]): Promise<void> {
    for (const e of entries) {
      const doc = entryDocument(e)
      if (!doc) { this.skipped++; continue }
      const key = await vectorKey(e)
      if (this.keep.has(key)) continue
      this.keep.add(key)
      const hash = await documentHash(doc)
      const kind = entryKind(e)
      const old = this.have.get(key)
      if (old && old.text_hash === hash && old.entry_id === e.id && old.kind === kind) continue
      this.embed.push({ key, entryId: e.id, ...doc, hash, kind, len: [...doc.title].length })
    }
  }

  /** Take full chunks of planned items as they accumulate (so a big first build never holds them all). */
  drain(size: number): VectorItem[][] {
    const chunks: VectorItem[][] = []
    while (this.embed.length >= size) chunks.push(this.embed.splice(0, size))
    return chunks
  }

  /** The rest: items not yet drained, keys to forget, entries skipped. */
  finish(): VectorPlan {
    const remove = this.existing.filter((r) => !this.keep.has(r.vector_key)).map((r) => r.vector_key)
    return { embed: this.embed, remove, skipped: this.skipped }
  }
}

export async function planVectorRefresh(entries: VectorSourceEntry[], existing: ExistingVector[]): Promise<VectorPlan> {
  const planner = new VectorPlanner(existing)
  await planner.add(entries)
  return planner.finish()
}

/** Per Workers AI call (the model's batch limit is ~100 inputs). */
export const EMBED_BATCH = 90
/** Calls in flight at once: more answers 3040 "Capacity temporarily exceeded". */
export const EMBED_CONCURRENCY = 8
/** Items per workflow step: one Vectorize upsert (≤ 1000) and one D1 write. */
export const ITEMS_PER_STEP = 720

const RECORD_SQL = `
  INSERT INTO dictionary_entry_vector (vector_key, entry_id, text_hash, kind)
  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]')
  FROM json_each(?) WHERE true
  ON CONFLICT (vector_key) DO UPDATE SET
    entry_id = excluded.entry_id, text_hash = excluded.text_hash, kind = excluded.kind, embedded_at = datetime('now')`

/** Embed a step's items, upsert their vectors, and record them in D1. */
export async function embedAndStoreVectors(env: Env, items: VectorItem[]): Promise<void> {
  if (!items.length) return
  const batches: VectorItem[][] = []
  for (let i = 0; i < items.length; i += EMBED_BATCH) batches.push(items.slice(i, i + EMBED_BATCH))
  const vectors: number[][][] = []
  for (let i = 0; i < batches.length; i += EMBED_CONCURRENCY) {
    const round = await Promise.all(batches.slice(i, i + EMBED_CONCURRENCY).map((b) =>
      withRetry(async () => {
        const v = await embedTitledDocuments(env, b.map((x) => ({ title: x.title, text: x.text })))
        if (v.length !== b.length) throw new Error(`expected ${b.length} embeddings, got ${v.length}`)
        return v
      }, 5)))
    vectors.push(...round)
  }
  const flat = vectors.flat()
  await dictVectors(env).upsert(items.map((x, i) => ({
    id: x.key,
    values: flat[i]!,
    metadata: { kind: x.kind, len: x.len, h: x.hash.slice(0, 12) },
  })))
  await env.DB.prepare(RECORD_SQL).bind(JSON.stringify(items.map((x) => [x.key, x.entryId, x.hash, x.kind]))).run()
}

/**
 * Forget keys this database no longer uses. Only the D1 mapping goes: the index is
 * shared with other environments (dev / production) that may still map the same
 * key, so its vectors stay. Unmapped vectors are ignored by entriesForKeys.
 */
export async function forgetVectors(env: Env, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 5000) {
    await env.DB.prepare(`DELETE FROM dictionary_entry_vector WHERE vector_key IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(keys.slice(i, i + 5000))).run()
  }
}

/** Every entry with its definitions, a page at a time. */
export async function forEachVectorSourcePage(env: Env, onPage: (entries: VectorSourceEntry[]) => Promise<void>): Promise<void> {
  let lastId = 0
  for (;;) {
    const { results } = await env.DB
      .prepare(`SELECT id, source, traditional, simplified, pinyin FROM dictionary_entry WHERE id > ? ORDER BY id LIMIT 20000`)
      .bind(lastId)
      .all<Omit<VectorSourceEntry, 'definitions'>>()
    if (!results.length) break
    const from = results[0]!.id
    const to = results[results.length - 1]!.id
    const defs = new Map<number, string[]>()
    const { results: rows } = await env.DB
      .prepare(`SELECT entry_id, definition FROM dictionary_definition WHERE entry_id BETWEEN ? AND ? ORDER BY entry_id, sort_order`)
      .bind(from, to)
      .all<{ entry_id: number; definition: string }>()
    for (const r of rows) {
      const list = defs.get(r.entry_id)
      if (list) list.push(r.definition)
      else defs.set(r.entry_id, [r.definition])
    }
    await onPage(results.map((r) => ({ ...r, definitions: defs.get(r.id) ?? [] })))
    lastId = to
  }
}

export async function loadExistingVectors(env: Env): Promise<ExistingVector[]> {
  const out: ExistingVector[] = []
  let last = ''
  for (;;) {
    const { results } = await env.DB
      .prepare(`SELECT vector_key, entry_id, text_hash, kind FROM dictionary_entry_vector WHERE vector_key > ? ORDER BY vector_key LIMIT 20000`)
      .bind(last)
      .all<ExistingVector>()
    if (!results.length) break
    out.push(...results)
    last = results[results.length - 1]!.vector_key
  }
  return out
}
