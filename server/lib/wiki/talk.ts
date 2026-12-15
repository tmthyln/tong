/**
 * Talk pages (spec §7): per-page threads and posts in D1. Critiques, questions
 * and proposals from people and agents; proposals are accepted per post and
 * incorporated by a revision (pipeline.ts `talk` / `feedback` modes).
 */
import type { StoredSection, TalkKind, TalkPost, TalkProposal, TalkStance, TalkStatus, TalkThread } from '../../../shared/wiki/types'
import { fnv1a } from './facts'
import { plainText } from './parse'
export type { TalkKind, TalkPost, TalkProposal, TalkStance, TalkStatus, TalkThread }

const now = () => new Date().toISOString()
const json = <T>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback
  try {
    return JSON.parse(s) as T
  } catch {
    return fallback
  }
}

interface ThreadRow {
  id: number
  page_id: number
  revision_id: number | null
  section_ordinal: number | null
  section_heading: string | null
  quote: string | null
  kind: string
  topic: string
  status: string
  author: string | null
  fingerprint: string | null
  accepted_post_id: number | null
  incorporated_revision_id: number | null
  date_created: string
  date_updated: string
}

interface PostRow {
  id: number
  thread_id: number
  author: string | null
  kind: string
  body: string
  stance: string | null
  proposal_json: string | null
  date_created: string
}

const toThread = (r: ThreadRow, posts: TalkPost[]): TalkThread => ({
  id: r.id,
  pageId: r.page_id,
  revisionId: r.revision_id,
  sectionOrdinal: r.section_ordinal,
  sectionHeading: r.section_heading,
  quote: r.quote,
  kind: r.kind as TalkKind,
  topic: r.topic,
  status: r.status as TalkStatus,
  author: r.author,
  fingerprint: r.fingerprint,
  acceptedPostId: r.accepted_post_id,
  incorporatedRevisionId: r.incorporated_revision_id,
  dateCreated: r.date_created,
  dateUpdated: r.date_updated,
  posts,
})

const toPost = (r: PostRow): TalkPost => ({
  id: r.id,
  threadId: r.thread_id,
  author: r.author,
  kind: r.kind as TalkPost['kind'],
  body: r.body,
  stance: (r.stance as TalkStance | null) ?? null,
  proposal: json<TalkProposal | null>(r.proposal_json, null),
  dateCreated: r.date_created,
})

export interface NewThread {
  pageId: number
  revisionId: number | null
  sectionOrdinal?: number | null
  sectionHeading?: string | null
  quote?: string | null
  kind: TalkKind
  topic: string
  author: string | null
  fingerprint?: string | null
  /** The opening post. */
  body: string
  stance?: TalkStance | null
  proposal?: TalkProposal | null
}

export async function createThread(db: D1Database, t: NewThread): Promise<TalkThread> {
  const at = now()
  const row = await db
    .prepare(
      `INSERT INTO wiki_talk_thread (page_id, revision_id, section_ordinal, section_heading, quote, kind, topic, status, author, fingerprint, date_created, date_updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?) RETURNING *`,
    )
    .bind(t.pageId, t.revisionId, t.sectionOrdinal ?? null, t.sectionHeading ?? null, t.quote ?? null, t.kind, t.topic.slice(0, 160), t.author, t.fingerprint ?? null, at, at)
    .first<ThreadRow>()
  const post = await addPost(db, { threadId: row!.id, author: t.author, kind: t.proposal ? 'proposal' : 'comment', body: t.body, stance: t.stance ?? null, proposal: t.proposal ?? null })
  return toThread(row!, [post])
}

export async function addPost(
  db: D1Database,
  p: { threadId: number; author: string | null; kind?: TalkPost['kind']; body: string; stance?: TalkStance | null; proposal?: TalkProposal | null; usage?: Record<string, unknown> },
): Promise<TalkPost> {
  const at = now()
  const row = await db
    .prepare(
      `INSERT INTO wiki_talk_post (thread_id, author, kind, body, stance, proposal_json, usage_json, date_created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    )
    .bind(p.threadId, p.author, p.kind ?? (p.proposal ? 'proposal' : 'comment'), p.body, p.stance ?? null, p.proposal ? JSON.stringify(p.proposal) : null, p.usage ? JSON.stringify(p.usage) : null, at)
    .first<PostRow>()
  await db.prepare('UPDATE wiki_talk_thread SET date_updated = ? WHERE id = ?').bind(at, p.threadId).run()
  return toPost(row!)
}

export async function listThreads(db: D1Database, pageId: number, opts: { status?: TalkStatus[] } = {}): Promise<TalkThread[]> {
  const where = opts.status?.length ? ` AND status IN (${opts.status.map(() => '?').join(', ')})` : ''
  const threads = await db
    .prepare(`SELECT * FROM wiki_talk_thread WHERE page_id = ?${where} ORDER BY date_updated DESC, id DESC`)
    .bind(pageId, ...(opts.status ?? []))
    .all<ThreadRow>()
  if (!threads.results.length) return []
  const posts = await db
    .prepare(`SELECT p.* FROM wiki_talk_post p JOIN wiki_talk_thread t ON t.id = p.thread_id WHERE t.page_id = ?${where.replace(/status/g, 't.status')} ORDER BY p.id`)
    .bind(pageId, ...(opts.status ?? []))
    .all<PostRow>()
  const byThread = new Map<number, TalkPost[]>()
  for (const p of posts.results) byThread.set(p.thread_id, [...(byThread.get(p.thread_id) ?? []), toPost(p)])
  return threads.results.map((t) => toThread(t, byThread.get(t.id) ?? []))
}

export async function getThread(db: D1Database, id: number): Promise<TalkThread | null> {
  const t = await db.prepare('SELECT * FROM wiki_talk_thread WHERE id = ?').bind(id).first<ThreadRow>()
  if (!t) return null
  const posts = await db.prepare('SELECT * FROM wiki_talk_post WHERE thread_id = ? ORDER BY id').bind(id).all<PostRow>()
  return toThread(t, posts.results.map(toPost))
}

export async function getPost(db: D1Database, id: number): Promise<TalkPost | null> {
  const p = await db.prepare('SELECT * FROM wiki_talk_post WHERE id = ?').bind(id).first<PostRow>()
  return p ? toPost(p) : null
}

/** Set a thread's status, with a status post recording who and why (when given). */
export async function setThreadStatus(
  db: D1Database,
  id: number,
  status: TalkStatus,
  opts: { author?: string | null; note?: string; acceptedPostId?: number | null; revisionId?: number | null } = {},
): Promise<boolean> {
  const sets = ['status = ?', 'date_updated = ?']
  const binds: Array<string | number | null> = [status, now()]
  if (opts.acceptedPostId !== undefined) {
    sets.push('accepted_post_id = ?')
    binds.push(opts.acceptedPostId)
  }
  if (opts.revisionId !== undefined) {
    sets.push('incorporated_revision_id = ?')
    binds.push(opts.revisionId)
  }
  const r = await db.prepare(`UPDATE wiki_talk_thread SET ${sets.join(', ')} WHERE id = ?`).bind(...binds, id).run()
  if ((r.meta.changes ?? 0) === 0) return false
  if (opts.note) await addPost(db, { threadId: id, author: opts.author ?? null, kind: 'status', body: opts.note })
  return true
}

/** Open thread counts per page in a scope (wiki index badges). */
export async function openThreadCounts(db: D1Database, scopeId: number): Promise<Map<number, number>> {
  const rows = await db
    .prepare(
      `SELECT t.page_id, COUNT(*) AS n FROM wiki_talk_thread t JOIN wiki_page p ON p.id = t.page_id
       WHERE p.knowledge_scope_id = ? AND t.status IN ('open', 'accepted', 'outdated') GROUP BY t.page_id`,
    )
    .bind(scopeId)
    .all<{ page_id: number; n: number }>()
  return new Map(rows.results.map((r) => [r.page_id, r.n]))
}

// ── the verifier's threads ──────────────────────────────────────────────────

export const VERIFIER = 'agent:verifier'

/** Dedupe key of a verifier thread: the sentence's plain text. */
export const verifierFingerprint = (md: string) => `verify:${fnv1a(plainText(md).replace(/\s+/g, ' ').trim())}`

/**
 * After a revision is saved: one critique per unsupported sentence that has no
 * thread yet (a declined or resolved one is not reopened), and open verifier
 * threads whose sentence is no longer unsupported are resolved. No LLM call: the
 * verdicts come from the revision's own verification.
 */
export async function syncVerifierThreads(db: D1Database, pageId: number, revisionId: number, sections: StoredSection[]): Promise<{ opened: number; resolved: number }> {
  const unsupported = sections.flatMap((s) =>
    s.sentences.filter((t) => t.verdict === 'unsupported').map((t) => ({ section: s, sentence: t, fp: verifierFingerprint(t.md) })),
  )
  const existing = await db
    .prepare(`SELECT id, fingerprint, status FROM wiki_talk_thread WHERE page_id = ? AND author = ? AND fingerprint IS NOT NULL`)
    .bind(pageId, VERIFIER)
    .all<{ id: number; fingerprint: string; status: string }>()
  const known = new Set(existing.results.map((r) => r.fingerprint))
  const current = new Set(unsupported.map((u) => u.fp))
  let opened = 0
  let resolved = 0
  for (const u of unsupported) {
    if (known.has(u.fp)) continue
    known.add(u.fp)
    const text = plainText(u.sentence.md).trim()
    await createThread(db, {
      pageId,
      revisionId,
      sectionOrdinal: u.section.ordinal,
      sectionHeading: u.section.heading,
      quote: text.slice(0, 400),
      kind: 'critique',
      topic: `Unsupported: ${text.slice(0, 80)}${text.length > 80 ? '…' : ''}`,
      author: VERIFIER,
      fingerprint: u.fp,
      body: `The cited passages (${u.sentence.citations.join(', ') || 'none'}) do not support this sentence${u.section.heading ? ` in "${u.section.heading}"` : ' in the lead'}. It should be corrected to what the passages say, re-sourced, or removed.`,
    })
    opened++
  }
  for (const r of existing.results) {
    if (r.status !== 'open' || current.has(r.fingerprint)) continue
    await setThreadStatus(db, r.id, 'resolved', { author: VERIFIER, note: `Revision ${revisionId} no longer has this as an unsupported sentence.`, revisionId })
    resolved++
  }
  return { opened, resolved }
}
