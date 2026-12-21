/**
 * The translation agent's pending suggestions for the document on screen — and, while comparing with another stream,
 * that stream's passages — as tracked changes in the editor: each proposed passage is diffed against the passage's
 * current text into hunks the user accepts or rejects one by one (or all at once). Accepted agent text goes into the
 * passage as the agent's (through the live room when connected) and, once no hunk is left, the suggestion is resolved
 * with the agent (`applied`: nothing more to write); merged text becomes the user's draft recording the other stream's.
 */
import { computed, onScopeDispose, reactive, ref, watch } from 'vue'
import type { Ref } from 'vue'
import type { Document } from '../types/document'
import type { Suggestion } from '../types/agent'
import { applyHunks, proposalHunks, type Hunk } from '../editor/proposals'
import { useTranslationAgent } from './useTranslationAgent'

export interface Proposal {
  id: string
  chunkId: number
  /** Where it comes from: the translation agent, or another stream being merged in. */
  source: 'agent' | 'merge'
  /** Who proposes it, as the card says (“Translation agent”, “From Main”). */
  label: string
  /** The agent's suggestion (null for a merge). */
  suggestion: Suggestion | null
  /** For a merge: the other stream's draft the text comes from. */
  mergeParentId?: number
  /** Hunks still to decide, against the passage's current text. */
  hunks: Hunk[]
  proposed: string
  rationale: string | null
  /**
   * Would replace most of the passage (a fragment proposed as the whole draft): shown in its card only, with a warning,
   * never as markup striking out the passage.
   */
  replacesMost: boolean
  /** Drawn in the editor: one proposal per passage at a time (the open one, else the newest). */
  inline: boolean
}

/** Same rule as the card used before (and the server's guard on new suggestions). */
export function replacesMost(current: string, proposed: string): boolean {
  const base = current.trim()
  return base.length >= 40 && proposed.trim().length < base.length * 0.5
}

/** How long a suggestion whose text is already in the passage waits for the tab that accepted it to say so. */
export const EQUAL_WAIT_MS = 5000

interface Review { accepted: number; rejected: number; rejectedKeys: Set<string> }

/** A passage of another stream to merge in, offered as a proposal. */
export interface MergeInput { chunkId: number; text: string; draftId: number; label: string }

export function useProposals(opts: {
  document: Ref<Document | null>
  /** False while a non-main stream is shown (suggestions are for main). */
  enabled: Ref<boolean>
  translations: Ref<Record<number, string>>
  /** Put text into a passage as the agent's; false when it could not (the passage changed meanwhile). */
  applyAsAgent: (chunkId: number, expect: string, text: string) => Promise<boolean>
  /** Another stream's passages being compared (merge mode), drawn ahead of the agent's suggestions. */
  merge?: Ref<MergeInput[] | null>
  /** Take merged text into a passage (a new draft recording `mergeParentId`). */
  applyMerge?: (chunkId: number, expect: string, text: string, mergeParentId: number) => Promise<boolean>
}) {
  const { state, resolveSuggestion, discussSuggestion } = useTranslationAgent()
  const reviews = reactive(new Map<string, Review>())
  const busy = ref(new Set<string>())
  /** The proposal whose card is open (hovered or clicked): its markup is highlighted. */
  const activeId = ref<string | null>(null)
  const resolving = new Set<string>()

  const review = (id: string): Review => {
    let r = reviews.get(id)
    if (!r) {
      r = { accepted: 0, rejected: 0, rejectedKeys: new Set() }
      reviews.set(id, r)
    }
    return r
  }

  const proposals = computed<Proposal[]>(() => {
    const doc = opts.document.value
    if (!doc) return []
    const out: Proposal[] = []
    const merges: Proposal[] = []
    for (const m of opts.merge?.value ?? []) {
      const id = `merge:${m.chunkId}:${m.draftId}`
      const current = opts.translations.value[m.chunkId] ?? ''
      const rejected = reviews.get(id)?.rejectedKeys
      const hunks = proposalHunks(current, m.text).filter((h) => !rejected?.has(h.key))
      if (!hunks.length) continue // nothing (left) to take from that stream here
      merges.push({ id, chunkId: m.chunkId, source: 'merge', label: m.label, suggestion: null, mergeParentId: m.draftId,
        hunks, proposed: m.text, rationale: null, replacesMost: false, inline: false })
    }
    for (const s of opts.enabled.value ? state.value?.suggestions ?? [] : []) {
      if (s.status !== 'pending' || s.payload.kind !== 'translation' || s.payload.documentId !== doc.id) continue
      const chunkId = s.payload.chunkId
      if (!doc.chunks.some((c) => c.id === chunkId)) continue
      const current = opts.translations.value[chunkId] ?? ''
      const rejected = reviews.get(s.id)?.rejectedKeys
      const hunks = proposalHunks(current, s.payload.translation).filter((h) => !rejected?.has(h.key))
      out.push({
        id: s.id, chunkId, source: 'agent', label: 'Translation agent', suggestion: s, hunks, proposed: s.payload.translation,
        rationale: s.payload.rationale ?? null, replacesMost: replacesMost(current, s.payload.translation), inline: false,
      })
    }
    // newest first per passage; the open one (else a merge being reviewed, else the newest whole-passage suggestion) is
    // drawn inline
    out.sort((a, b) => b.suggestion!.createdAt.localeCompare(a.suggestion!.createdAt))
    out.unshift(...merges)
    const drawn = new Set<number>()
    const active = out.find((p) => p.id === activeId.value && !p.replacesMost)
    if (active) {
      active.inline = true
      drawn.add(active.chunkId)
    }
    for (const p of out) {
      if (drawn.has(p.chunkId) || p.replacesMost) continue
      p.inline = true
      drawn.add(p.chunkId)
    }
    return out
  })

  const byChunk = computed(() => {
    const m = new Map<number, Proposal[]>()
    for (const p of proposals.value) (m.get(p.chunkId) ?? m.set(p.chunkId, []).get(p.chunkId)!).push(p)
    return m
  })

  const editorProposals = computed(() => proposals.value.filter((p) => p.inline).map((p) => ({
    id: p.id, chunkId: p.chunkId, hunks: p.hunks, active: activeId.value === p.id, busy: busy.value.has(p.id),
  })))

  function resolve(id: string, accepted: number, rejected: number) {
    if (resolving.has(id)) return
    resolving.add(id)
    // stays marked once it worked: the synced state that drops the suggestion arrives a moment later
    void resolveSuggestion(id, 'accept', { applied: { accepted, rejected } }).then((r) => { if (!r?.ok) resolving.delete(id) })
  }

  /**
   * A suggestion with nothing left to decide is resolved with the agent, once. Reviewed here: with this tab's counts.
   * Otherwise the passage says what was proposed without a decision here — accepted in another tab, which gets time to
   * report it, or typed by hand, which counts as accepted.
   */
  const equalSince = new Map<string, ReturnType<typeof setTimeout>>()
  watch([proposals, busy], ([list]) => {
    for (const p of list) {
      if (p.source !== 'agent' || busy.value.has(p.id)) continue
      const r = reviews.get(p.id)
      if (p.hunks.length) {
        clearTimeout(equalSince.get(p.id))
        equalSince.delete(p.id)
      } else if (r && r.accepted + r.rejected > 0) resolve(p.id, r.accepted, r.rejected)
      else if (!equalSince.has(p.id)) {
        equalSince.set(p.id, setTimeout(() => {
          equalSince.delete(p.id)
          const now = find(p.id)
          if (now && !now.hunks.length) resolve(p.id, 1, 0)
        }, EQUAL_WAIT_MS))
      }
    }
  })
  onScopeDispose(() => { for (const t of equalSince.values()) clearTimeout(t) })

  function find(id: string) {
    return proposals.value.find((p) => p.id === id)
  }

  async function apply(p: Proposal, hunks: Hunk[]) {
    const current = opts.translations.value[p.chunkId] ?? ''
    busy.value = new Set(busy.value).add(p.id)
    try {
      const text = applyHunks(current, hunks)
      const ok = p.source === 'merge'
        ? await (opts.applyMerge?.(p.chunkId, current, text, p.mergeParentId!) ?? Promise.resolve(false))
        : await opts.applyAsAgent(p.chunkId, current, text)
      if (ok) review(p.id).accepted += hunks.length
      replyError.value = { ...replyError.value, [p.id]: ok ? null : 'Not applied: the passage changed, or the connection is down. Try again.' }
      return ok
    } finally {
      const b = new Set(busy.value)
      b.delete(p.id)
      busy.value = b
    }
  }

  async function acceptHunk(id: string, i: number) {
    const p = find(id)
    const h = p?.hunks[i]
    if (p && h && !busy.value.has(id)) await apply(p, [h])
  }

  function rejectHunk(id: string, i: number) {
    const p = find(id)
    const h = p?.hunks[i]
    if (!p || !h || busy.value.has(id)) return
    const r = review(id)
    r.rejectedKeys.add(h.key)
    r.rejected += 1
  }

  async function acceptAll(id: string) {
    const p = find(id)
    if (p && p.hunks.length && !busy.value.has(id)) await apply(p, p.hunks)
  }

  function rejectAll(id: string) {
    const p = find(id)
    if (!p || busy.value.has(id)) return
    const r = review(id)
    for (const h of p.hunks) r.rejectedKeys.add(h.key)
    r.rejected += p.hunks.length
  }

  /** Reply on the suggestion's thread (the agent answers there, and may revise the proposal). */
  const replying = ref(new Set<string>())
  const replyError = ref<Record<string, string | null>>({})
  async function reply(id: string, text: string): Promise<boolean> {
    replying.value = new Set(replying.value).add(id)
    replyError.value = { ...replyError.value, [id]: null }
    try {
      const r = await discussSuggestion(id, text)
      if (!r.ok) replyError.value = { ...replyError.value, [id]: r.error ?? 'The agent could not answer.' }
      return r.ok
    } finally {
      const s = new Set(replying.value)
      s.delete(id)
      replying.value = s
    }
  }

  return {
    proposals,
    proposalsByChunk: byChunk,
    editorProposals,
    activeProposalId: activeId,
    proposalBusy: busy,
    acceptHunk,
    rejectHunk,
    acceptAllHunks: acceptAll,
    rejectAllHunks: rejectAll,
    replyToProposal: reply,
    proposalReplying: replying,
    proposalReplyError: replyError,
  }
}
