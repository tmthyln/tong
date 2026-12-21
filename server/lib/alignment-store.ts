/**
 * Server side of alignment classification: entities for the checks, (re)classification of a stored alignment, and
 * persistence in `chunk_alignment` (migration 0023). The classification logic itself is shared/alignment.
 */
import type { TranslationAgent } from '../agent/translation-agent'
import { newIssues } from './agent/alignment-followup'
import { headDraft } from './drafts'
import { JUDGE_CAP_USD, judgeFor, type JudgeEnv } from './alignment-judge'
import { reclassify } from '../../shared/alignment/classify'
import { pendingCount, pendingJudgements, validatedIssues } from '../../shared/alignment/judgement'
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

/** The row's alignment as classification input, or null when its texts were not stored (before migration 0023). */
export async function rowInput(db: D1Database, row: AlignmentRow, entities?: ClassifyInput['entities']): Promise<ClassifyInput | null> {
  if (row.source_text == null || row.target_text == null) return null
  const a = JSON.parse(row.alignment) as { srcWords: Span[]; tgtWords: Span[]; links: Link[] }
  return classifyInput(row.source_text, row.target_text, a, entities ?? await chunkEntities(db, row.text_chunk_id))
}

/**
 * Deterministic classification of an alignment, keeping the verdicts of `prev` (the chunk's stored row: the same
 * alignment, or an earlier draft's) that still apply.
 */
export async function classifyRow(db: D1Database, row: AlignmentRow, prev: AlignmentRow | null): Promise<AlignmentClassification | null> {
  const inp = await rowInput(db, row)
  if (!inp) return null
  const old = parseClassification(prev?.classification ?? null)
  const oldInp = prev && old ? await rowInput(db, prev, inp.entities) : null
  return oldInp ? reclassify(inp, old, oldInp) : reclassify(inp, null)
}

/**
 * Store (replace) a chunk's alignment for a model, classified, keeping the verdicts on sentences that did not change.
 * Null when there is no such chunk.
 */
export async function storeAlignment(db: D1Database, chunkId: number, a: {
  model: string; sourceText: string; targetText: string; alignment: { srcWords: unknown[]; tgtWords: unknown[]; links: unknown[] }
}): Promise<{ row: AlignmentRow; classification: AlignmentClassification | null } | null> {
  const [sh, th] = await Promise.all([sha256Hex(a.sourceText), sha256Hex(a.targetText)])
  const prev = await db.prepare('SELECT * FROM chunk_alignment WHERE text_chunk_id = ? AND model = ?')
    .bind(chunkId, a.model).first<AlignmentRow>()
  const row: AlignmentRow = {
    text_chunk_id: chunkId, model: a.model, source_hash: sh, target_hash: th,
    alignment: JSON.stringify({ srcWords: a.alignment.srcWords, tgtWords: a.alignment.tgtWords, links: a.alignment.links }),
    source_text: a.sourceText, target_text: a.targetText, classification: null, followed_up: prev?.followed_up ?? null,
  }
  const classification = await classifyRow(db, row, prev)
  row.classification = classification ? JSON.stringify(classification) : null
  const { meta } = await db.prepare(
    `INSERT INTO chunk_alignment (text_chunk_id, model, source_hash, target_hash, alignment, date_created, source_text, target_text, classification, followed_up)
     SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM text_chunk WHERE id = ?
     ON CONFLICT (text_chunk_id, model) DO UPDATE SET
       source_hash = excluded.source_hash, target_hash = excluded.target_hash, alignment = excluded.alignment,
       date_created = excluded.date_created, source_text = excluded.source_text, target_text = excluded.target_text,
       classification = excluded.classification`,
  ).bind(a.model, sh, th, row.alignment, new Date().toISOString(), a.sourceText, a.targetText, row.classification, row.followed_up, chunkId).run()
  return meta.changes ? { row, classification } : null
}

/** Whether the alignment is of the chunk's current shared translation: the only one worth judging. */
export async function isCurrentDraft(db: D1Database, row: AlignmentRow): Promise<boolean> {
  return (await headDraft(db, row.text_chunk_id, [null]))?.content === row.target_text
}

/** What judging the document's chunks has cost today (UTC). */
export async function spentToday(db: D1Database, documentId: number, at = new Date()): Promise<number> {
  const r = await db.prepare(
    `SELECT SUM(json_extract(a.classification, '$.judged.spent.usd')) AS usd
     FROM chunk_alignment a JOIN text_chunk t ON t.id = a.text_chunk_id
     WHERE t.source_document_id = ? AND json_extract(a.classification, '$.judged.spent.day') = ?`,
  ).bind(documentId, at.toISOString().slice(0, 10)).first<{ usd: number | null }>()
  return r?.usd ?? 0
}

/** Work left for a judge run on this row: claims without a verdict, unlinked words not looked up, or confirmed issues the agent has not been given. */
export function needsJudging(c: AlignmentClassification | null, followedUp: readonly string[]): boolean {
  if (!c) return false
  return pendingCount(c) > 0 || newIssues(c, followedUp).length > 0
}

export const parseKeys = (s: string | null | undefined) => JSON.parse(s ?? '[]') as string[]

/**
 * An alignment was just stored: start judging it (JudgeAlignmentWorkflow), unless nothing is pending or the document's
 * daily cap is reached. The instance id is derived from what is pending, so two open tabs storing the same alignment
 * start one run; the hour lets a failed run be tried again later. With no user (aligned on the server, no page open) the
 * confirmed issues wait for whoever opens the document next.
 */
export async function startChunkJudgement(env: Env, row: AlignmentRow, c: AlignmentClassification | null, userId: string | null, at = new Date()): Promise<boolean> {
  const followed = parseKeys(row.followed_up)
  if (!c || !needsJudging(c, followed) || (userId == null && !pendingCount(c))) return false
  const doc = await env.DB.prepare('SELECT source_document_id AS id FROM text_chunk WHERE id = ?').bind(row.text_chunk_id).first<{ id: number }>()
  if (!doc || (await spentToday(env.DB, doc.id, at)) >= JUDGE_CAP_USD) return false
  const work = JSON.stringify([row.source_hash, row.target_hash, pendingJudgements(c), newIssues(c, followed).map(issueKey)])
  const id = `chunk-${row.text_chunk_id}-${at.toISOString().slice(0, 13)}-${(await sha256Hex(work)).slice(0, 24)}`
  try {
    await env.JUDGE_ALIGNMENT_WORKFLOW.create({
      id, params: { documentId: doc.id, userId, chunkIds: [row.text_chunk_id], runId: null, capUsd: JUDGE_CAP_USD, judge: judgeFor(env as JudgeEnv) },
    })
    return true
  } catch (e) {
    if (/already exists/i.test(String(e))) return true // another tab's request started it
    console.error('[judge] could not start', row.text_chunk_id, e)
    return false
  }
}

/**
 * Store a judgement, only over the alignment it was made of: a newer draft may have been aligned meanwhile, and its
 * words have other indices. Returns false when superseded.
 */
export async function saveJudgement(db: D1Database, row: AlignmentRow, c: AlignmentClassification): Promise<boolean> {
  const { meta } = await db.prepare(
    `UPDATE chunk_alignment SET classification = ? WHERE text_chunk_id = ? AND model = ? AND source_hash = ? AND target_hash = ?`,
  ).bind(JSON.stringify(c), row.text_chunk_id, row.model, row.source_hash, row.target_hash).run()
  return meta.changes > 0
}

/**
 * Hand a chunk's confirmed issues to the user's translation agent, each once (keys in chunk_alignment.followed_up; an
 * issue that went away is forgotten, so it counts as new if it comes back). The keys are written first, over the ones
 * read: of two runs that overlap (the document opened while a passage is stored) only one hands the issues over. Throws
 * when the agent could not produce an answer, giving the claim back. Returns how many were handed over.
 */
export async function followUpIssues(env: Env, userId: string, documentId: number, row: AlignmentRow, c: AlignmentClassification): Promise<number> {
  const followed = parseKeys(row.followed_up)
  const confirmed = validatedIssues(c)
  const current = new Set(confirmed.map(issueKey))
  const kept = followed.filter((k) => current.has(k))
  const fresh = newIssues(c, followed)
  if (!fresh.length && kept.length === followed.length) return 0
  const setKeys = async (to: string | null, from: string | null) => (await env.DB.prepare(
    'UPDATE chunk_alignment SET followed_up = ? WHERE text_chunk_id = ? AND model = ? AND target_hash = ? AND followed_up IS ?',
  ).bind(to, row.text_chunk_id, row.model, row.target_hash, from).run()).meta.changes > 0
  const claim = JSON.stringify([...kept, ...fresh.map(issueKey)])
  if (!(await setKeys(claim, row.followed_up)) || !fresh.length) return 0
  try {
    // lazy: `agents` pulls in cloudflare:* modules, which would stop this module (and its routes) loading in Node tests
    const { getAgentByName } = await import('agents')
    const agent = await getAgentByName<Env, TranslationAgent>(env.TRANSLATION_AGENT, userId)
    const r = await agent.followUpAlignmentIssues({
      documentId, chunkId: row.text_chunk_id, sourceText: row.source_text!, draft: row.target_text!, issues: fresh,
      earlier: confirmed.filter((i) => kept.includes(issueKey(i))),
    })
    if (r.outcome === 'failed') throw new Error(`agent follow-up failed: ${r.reason ?? 'no usable reply'}`)
  } catch (e) {
    await setKeys(row.followed_up, claim)
    throw e
  }
  return fresh.length
}
