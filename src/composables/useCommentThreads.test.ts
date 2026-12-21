/** Comment threads in the room's Yjs document: created on a stretch, anchored through edits, replied to, resolved. */
import { describe, expect, it, vi } from 'vitest'
import { nextTick, ref, shallowRef } from 'vue'
import * as Y from 'yjs'
import type { RoomHandle } from './useTranslationRoom'
import type { Document } from '../types/document'

const agent = vi.hoisted(() => ({ discussComment: vi.fn() }))
vi.mock('./useTranslationAgent', () => ({ useTranslationAgent: () => ({ discussComment: agent.discussComment }) }))

import { useCommentThreads } from './useCommentThreads'

function room(text: string): RoomHandle {
  const doc = new Y.Doc()
  const t = doc.getText('translation')
  t.insert(0, text)
  return { name: 'r', doc, text: t, awareness: null as unknown as RoomHandle['awareness'], undoManager: new Y.UndoManager(t) }
}

const DOC = { id: 1, chunks: [{ id: 7 }] } as unknown as Document

describe('useCommentThreads', () => {
  it('anchors a thread to its stretch through edits before and inside it', async () => {
    const h = room('<!--seg:7-->\nHe ranked third in seniority among them.')
    const c = useCommentThreads(shallowRef(h), ref(DOC), ref('user:alice'))
    const at = h.text.toString().indexOf('seniority')
    const id = (c.startCommentDraft(7, at, at + 'seniority'.length), c.submitCommentDraft('Is this right?')!)
    await nextTick()
    expect(c.commentThreads.value[0]).toMatchObject({ id, chunkId: 7, quote: 'seniority', messages: [{ author: 'user:alice', text: 'Is this right?' }] })
    h.text.insert(h.text.toString().indexOf('He'), 'Then ')
    const t = c.commentThreads.value[0]!
    expect(h.text.toString().slice(t.range!.from, t.range!.to)).toBe('seniority')
    // text typed right after the stretch does not join it
    h.text.insert(t.range!.to, ' order')
    const t2 = c.commentThreads.value[0]!
    expect(h.text.toString().slice(t2.range!.from, t2.range!.to)).toBe('seniority')
    expect(c.commentThreadsByChunk.value.get(7)).toHaveLength(1)
  })

  it('posts replies, the agent’s answer, and hides resolved threads', async () => {
    const h = room('<!--seg:7-->\nThe wind was big.')
    const c = useCommentThreads(shallowRef(h), ref(DOC), ref('user:alice'))
    const at = h.text.toString().indexOf('big')
    const id = (c.startCommentDraft(7, at, at + 3), c.submitCommentDraft('Big?')!)
    c.replyToComment(id, 'Or strong?')
    agent.discussComment.mockResolvedValueOnce({ ok: true, reply: '“Strong” fits wind better.', suggestionId: null })
    expect(await c.askAgentAboutComment(id)).toBeNull()
    expect(agent.discussComment).toHaveBeenCalledWith(expect.objectContaining({ documentId: 1, chunkId: 7, quote: 'big' }))
    expect(c.commentThreads.value[0]!.messages.map((m) => m.author)).toEqual(['user:alice', 'user:alice', 'ai:agent'])
    c.resolveComment(id)
    expect(c.commentThreads.value).toEqual([])
  })

  it('has nothing without the room', () => {
    const c = useCommentThreads(shallowRef(null), ref(DOC), ref('user:alice'))
    c.startCommentDraft(7, 0, 3)
    expect(c.submitCommentDraft('x')).toBeNull()
    expect(c.commentThreads.value).toEqual([])
  })

  it('keeps a comment being written on its text while others edit', () => {
    const h = room('<!--seg:7-->\nThe wind was big.')
    const c = useCommentThreads(shallowRef(h), ref(DOC), ref('user:alice'))
    const at = h.text.toString().indexOf('big')
    c.startCommentDraft(7, at, at + 3)
    h.text.insert(h.text.toString().indexOf('The'), 'All night long. ')
    c.submitCommentDraft('Big?')
    const t = c.commentThreads.value[0]!
    expect(h.text.toString().slice(t.range!.from, t.range!.to)).toBe('big')
    expect(c.commentDraft.value).toBeNull()
  })

  it('keeps replies made at the same time in two tabs', () => {
    const a = room('<!--seg:7-->\nThe wind was big.')
    const ca = useCommentThreads(shallowRef(a), ref(DOC), ref('user:alice'))
    ca.startCommentDraft(7, 13, 16)
    const id = ca.submitCommentDraft('First')!
    const doc = new Y.Doc()
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(a.doc))
    const b: RoomHandle = { ...a, doc, text: doc.getText('translation') }
    const cb = useCommentThreads(shallowRef(b), ref(DOC), ref('user:bob'))
    ca.replyToComment(id, 'from Alice')
    cb.replyToComment(id, 'from Bob')
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(b.doc))
    expect(ca.commentThreads.value[0]!.messages.map((m) => m.text).sort()).toEqual(['First', 'from Alice', 'from Bob'])
  })
})
