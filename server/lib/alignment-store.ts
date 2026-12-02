/**
 * Server side of alignment classification: entities for the checks, (re)classification of a stored alignment, and
 * persistence in `chunk_alignment` (migration 0023). The classification logic itself is shared/alignment.
 */
import type { TranslationAgent } from '../agent/translation-agent'
import { newIssues } from './agent/alignment-followup'
import { reclassify } from '../../shared/alignment/classify'
import { issueKey, type AlignmentClassification, type ClassifyInput, type Link, type Span } from '../../shared/alignment/types'

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** The chunk's entity mentions with a preferred translation (their own, else their document-scope parent's). */
export async function chunkEntities(db: D1Database, chunkId: number): Promise<Array<{ text: string; preferred: string }>> {
  const { results } = await db.prepare(
    `SELECT DISTINCT e.extracted_text AS text, COALESCE(e.preferred_translation, p.preferred_translation) AS preferred
     FROM extracted_entity e LEFT JOIN extracted_entity p ON p.id = e.parent_id
     WHERE e.source_chunk_id = ? AND e.extracted_text IS NOT NULL
       AND COALESCE(e.preferred_translation, p.preferred_translation) IS NOT NULL`,
  ).bind(chunkId).all<{ text: string; preferred: string }>()
  return results
}

export interface AlignmentRow {
  text_chunk_id: number
  model: string
  source_hash: string
  target_hash: string
  alignment: string
  source_text: string | null
  target_text: string | null
  classification: string | null
  followed_up: string | null
}

export const SRC_LANG = 'zh'
export const TGT_LANG = 'en'

export function classifyInput(
  srcText: string, tgtText: string,
  a: { srcWords: Span[]; tgtWords: Span[]; links: Link[] },
  entities: ClassifyInput['entities'],
): ClassifyInput {
  return { srcText, tgtText, srcLang: SRC_LANG, tgtLang: TGT_LANG, srcWords: a.srcWords, tgtWords: a.tgtWords, links: a.links, entities }
}

export const parseClassification = (s: string | null): AlignmentClassification | null =>
  s ? (JSON.parse(s) as AlignmentClassification) : null

/** Deterministic classification of a stored alignment, keeping an earlier clef judgement of the same alignment. */
export async function classifyRow(db: D1Database, row: AlignmentRow): Promise<AlignmentClassification | null> {
  if (row.source_text == null || row.target_text == null) return null
  const a = JSON.parse(row.alignment) as { srcWords: Span[]; tgtWords: Span[]; links: Link[] }
  const entities = await chunkEntities(db, row.text_chunk_id)
  return reclassify(classifyInput(row.source_text, row.target_text, a, entities), parseClassification(row.classification))
}

export async function saveClassification(db: D1Database, chunkId: number, model: string, c: AlignmentClassification, followedUp?: string[]) {
  await db.prepare(
    `UPDATE chunk_alignment SET classification = ?${followedUp ? ', followed_up = ?' : ''} WHERE text_chunk_id = ? AND model = ?`,
  ).bind(...[JSON.stringify(c), ...(followedUp ? [JSON.stringify(followedUp)] : []), chunkId, model]).run()
}

/**
 * Hand a chunk's new actionable issues to the user's translation agent (once per issue: keys kept in
 * chunk_alignment.followed_up). Returns the updated key list, or null when there was nothing new.
 */
export async function followUpIssues(
  env: Env, userId: string, chunkId: number, model: string,
  sourceText: string, draft: string, c: AlignmentClassification | null, followedUp: string[], source: 'checks' | 'clef',
): Promise<string[] | null> {
  const fresh = newIssues(c, followedUp)
  if (!fresh.length) return null
  const doc = await env.DB.prepare('SELECT source_document_id AS id FROM text_chunk WHERE id = ?').bind(chunkId).first<{ id: number }>()
  if (!doc) return null
  // lazy: `agents` pulls in cloudflare:* modules, which would stop this module (and its routes) loading in Node tests
  const { getAgentByName } = await import('agents')
  const agent = await getAgentByName<Env, TranslationAgent>(env.TRANSLATION_AGENT, userId)
  await agent.followUpAlignmentIssues({ documentId: doc.id, chunkId, sourceText, draft, issues: fresh, source })
  const keys = [...followedUp, ...fresh.map(issueKey)]
  await env.DB.prepare('UPDATE chunk_alignment SET followed_up = ? WHERE text_chunk_id = ? AND model = ?')
    .bind(JSON.stringify(keys), chunkId, model).run()
  return keys
}
