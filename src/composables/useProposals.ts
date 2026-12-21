/**
 * The translation agent's pending suggestions for the document on screen, as tracked changes in the editor: each
 * suggestion's proposed passage is diffed against the passage's current text into hunks the user accepts or rejects one
 * by one (or all at once). Accepted text goes into the passage as the agent's (through the live room when connected);
 * once no hunk is left the suggestion is resolved with the agent (`applied`: nothing more to write).
 */
import { computed, reactive, ref, watch } from 'vue'
import type { Ref } from 'vue'
import type { Document } from '../types/document'
import type { Suggestion } from '../types/agent'
import { applyHunks, proposalHunks, type Hunk } from '../editor/proposals'
import { useTranslationAgent } from './useTranslationAgent'

export interface Proposal {
  id: string
  chunkId: number
  suggestion: Suggestion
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

interface Review { accepted: number; rejected: number; rejectedKeys: Set<string> }

export function useProposals(opts: {
  document: Ref<Document | null>
  /** False while a non-main stream is shown (suggestions are for main). */
  enabled: Ref<boolean>
  translations: Ref<Record<number, string>>
  /** Put text into a passage as the agent's; false when it could not (the passage changed meanwhile). */
  applyAsAgent: (chunkId: number, expect: string, text: string) => Promise<boolean>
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
    if (!doc || !opts.enabled.value) return []
    const out: Proposal[] = []
    for (const s of state.value?.suggestions ?? []) {
      if (s.status !== 'pending' || s.payload.kind !== 'translation' || s.payload.documentId !== doc.id) continue
      const chunkId = s.payload.chunkId
      if (!doc.chunks.some((c) => c.id === chunkId)) continue
      const current = opts.translations.value[chunkId] ?? ''
      const rejected = reviews.get(s.id)?.rejectedKeys
      const hunks = proposalHunks(current, s.payload.translation).filter((h) => !rejected?.has(h.key))
      out.push({
        id: s.id, chunkId, suggestion: s, hunks, proposed: s.payload.translation, rationale: s.payload.rationale ?? null,
        replacesMost: replacesMost(current, s.payload.translation), inline: false,
      })
    }
    // newest first per passage; the open one (else the newest that is not a cut-down passage) is drawn inline
    out.sort((a, b) => b.suggestion.createdAt.localeCompare(a.suggestion.createdAt))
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

  /** A suggestion with nothing left to decide is resolved with the agent, once. */
  watch(proposals, (list) => {
    for (const p of list) {
      if (p.hunks.length || busy.value.has(p.id) || resolving.has(p.id)) continue
      const r = review(p.id)
      resolving.add(p.id)
      void resolveSuggestion(p.id, 'accept', { applied: { accepted: r.accepted, rejected: r.rejected } })
        .finally(() => resolving.delete(p.id))
    }
  })

  function find(id: string) {
    return proposals.value.find((p) => p.id === id)
  }

  async function apply(p: Proposal, hunks: Hunk[]) {
    const current = opts.translations.value[p.chunkId] ?? ''
    busy.value = new Set(busy.value).add(p.id)
    try {
      const ok = await opts.applyAsAgent(p.chunkId, current, applyHunks(current, hunks))
      if (ok) review(p.id).accepted += hunks.length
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
