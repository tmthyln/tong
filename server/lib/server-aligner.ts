/**
 * Word alignment on the server, for drafts that land with no page open (an import, a background retranslation). Drafts
 * written with the document open are aligned by the browser, which is there anyway; whoever comes second finds the
 * alignment stored and skips it. AlignDocumentWorkflow drives this, one step per chunk.
 */
import { parseHTML } from 'linkedom'
import { MODEL_ID } from '../../src/aligner/config'
import type { TextAlignment } from '../../src/aligner/protocol'
import { renderChunkHtml } from '../../shared/translation/render-chunk'
import { SRC_LANG, TGT_LANG, sha256Hex, startChunkJudgement, storeAlignment } from './alignment-store'
import { headDraft } from './drafts'
import { removeOverlaps } from './entity-extraction'

/** Container instances documents are spread over (= the container's max_instances in wrangler.toml). */
export const ALIGNER_SLOTS = 4

export interface AlignDocumentParams {
  documentId: number
  /** Absent = every chunk of the document. */
  chunkIds?: number[]
  /** Whose translation agent gets the confirmed issues; absent when nobody is there (an import). */
  userId?: string
  reason: 'import' | 'retranslation'
}

/** Start aligning in the background. Never throws: the drafts are written, and opening the document aligns them too. */
export async function startAlignment(env: Env, params: AlignDocumentParams): Promise<void> {
  try {
    await env.ALIGN_DOCUMENT_WORKFLOW.create({ params })
  } catch (e) {
    console.error('[align] could not start', params.documentId, e)
  }
}

/** The passage's text as the page shows it: what the browser aligns and hashes. */
export async function renderedSource(db: D1Database, chunkId: number, content: string): Promise<string> {
  const { results } = await db.prepare(
    `SELECT id, entity_type AS nodeType, extracted_text AS text, chunk_start_index AS startIndex, chunk_end_index AS endIndex
     FROM extracted_entity WHERE source_chunk_id = ? AND chunk_start_index IS NOT NULL AND chunk_end_index IS NOT NULL AND extracted_text IS NOT NULL`,
  ).bind(chunkId).all<{ id: number; nodeType: string; text: string; startIndex: number; endIndex: number }>()
  const html = renderChunkHtml(content, removeOverlaps(results).map((e) => ({ start: e.startIndex, end: e.endIndex, id: 0, title: '' })))
  return parseHTML(`<!doctype html><html><body><div id="chunk">${html}</div></body></html>`).document.getElementById('chunk')?.textContent ?? ''
}

export type AlignFn = (src: string, tgt: string) => Promise<Pick<TextAlignment, 'model' | 'srcWords' | 'tgtWords' | 'links'>>

/** Ask the aligner container (server/containers/aligner.ts). A document always uses the same instance. */
export function containerAligner(env: Env, documentId: number): AlignFn {
  return async (src, tgt) => {
    const stub = env.ALIGNER_CONTAINER.get(env.ALIGNER_CONTAINER.idFromName(`slot-${documentId % ALIGNER_SLOTS}`))
    const res = await stub.fetch('http://aligner/align', { method: 'POST', body: JSON.stringify({ src, tgt, srcLang: SRC_LANG, tgtLang: TGT_LANG }) })
    if (!res.ok) throw new Error(`aligner container: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`)
    return (await res.json()) as TextAlignment
  }
}

export type AlignOutcome = 'aligned' | 'current' | 'no-draft' | 'superseded'

/** Align a chunk's current shared draft, store it and start judging it; nothing to do when a browser already has. */
export async function alignChunk(env: Env, chunkId: number, userId: string | null, align: AlignFn): Promise<AlignOutcome> {
  const chunk = await env.DB.prepare('SELECT content FROM text_chunk WHERE id = ?').bind(chunkId).first<{ content: string }>()
  const draft = await headDraft(env.DB, chunkId, [null])
  if (!chunk || !draft?.content.trim()) return 'no-draft'
  const src = await renderedSource(env.DB, chunkId, chunk.content)
  if (!src.trim()) return 'no-draft'
  if (await isAligned(env.DB, chunkId, src, draft.content)) return 'current'

  const a = await align(src, draft.content)
  if (a.model !== MODEL_ID) throw new Error(`aligner container runs ${a.model}, the page expects ${MODEL_ID}`)
  // The draft may have been edited, or a page may have aligned it, meanwhile: never store over that.
  if ((await headDraft(env.DB, chunkId, [null]))?.content !== draft.content) return 'superseded'
  if (await isAligned(env.DB, chunkId, src, draft.content)) return 'current'
  const saved = await storeAlignment(env.DB, chunkId, { model: a.model, sourceText: src, targetText: draft.content, alignment: a })
  if (saved) await startChunkJudgement(env, saved.row, saved.classification, userId)
  return saved ? 'aligned' : 'superseded'
}

async function isAligned(db: D1Database, chunkId: number, src: string, tgt: string): Promise<boolean> {
  const row = await db.prepare(
    'SELECT 1 FROM chunk_alignment WHERE text_chunk_id = ? AND model = ? AND source_hash = ? AND target_hash = ? AND classification IS NOT NULL',
  ).bind(chunkId, MODEL_ID, await sha256Hex(src), await sha256Hex(tgt)).first()
  return row != null
}
