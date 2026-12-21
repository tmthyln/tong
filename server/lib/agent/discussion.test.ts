import { describe, expect, it } from 'vitest'
import { appendMessage, commentDiscussionPrompt, MAX_THREAD_MESSAGES, parseDiscussionReply, suggestionDiscussionPrompt } from './discussion'

const msg = (author: string, text: string) => ({ author, text, at: '2026-12-20T00:00:00Z' })

describe('discussion prompts', () => {
  it('give the model the passage, the proposal and the conversation', () => {
    const p = suggestionDiscussionPrompt({
      source: '他爬上了悬崖。', draft: 'He scaled the cliff.', proposal: 'He climbed the cliff.', rationale: '爬 is climb',
      messages: [msg('ai:agent', 'I suggest “climbed”.'), msg('user:alice', 'Isn’t scaled fine?')],
    })
    expect(p.prompt).toContain('他爬上了悬崖。')
    expect(p.prompt).toContain('He climbed the cliff.')
    expect(p.prompt).toContain('User: Isn’t scaled fine?')
    expect(p.prompt).toContain('You (agent): I suggest')
    expect(p.system).toContain('WHOLE passage')
  })

  it('anchor a comment discussion to its quote', () => {
    const p = commentDiscussionPrompt({ source: '风很大。', draft: 'The wind was big.', quote: 'big', messages: [msg('user:alice', 'Is big right?')] })
    expect(p.prompt).toContain('The comment is on: "big"')
  })
})

describe('parseDiscussionReply', () => {
  it('reads the reply and an optional revision', () => {
    expect(parseDiscussionReply('```json\n{"reply": "Yes.", "translation": null}\n```')).toEqual({ reply: 'Yes.', translation: null })
    expect(parseDiscussionReply('{"reply": "Changed it.", "translation": "He climbed up the cliff."}'))
      .toEqual({ reply: 'Changed it.', translation: 'He climbed up the cliff.' })
  })

  it('takes plain text as the reply', () => {
    expect(parseDiscussionReply('Scaled is fine here.')).toEqual({ reply: 'Scaled is fine here.', translation: null })
  })
})

describe('appendMessage', () => {
  it('caps the thread', () => {
    let m = appendMessage(undefined, msg('user:a', '0'))
    for (let i = 1; i < MAX_THREAD_MESSAGES + 5; i++) m = appendMessage(m, msg('user:a', String(i)))
    expect(m).toHaveLength(MAX_THREAD_MESSAGES)
    expect(m[0]!.text).toBe('5')
  })
})

describe('parseDiscussionReply on broken JSON', () => {
  it('reads fields that hold raw newlines', () => {
    const r = parseDiscussionReply('{"reply": "Done.", "translation": "Para one.\n\nPara two."}')
    expect(r).toEqual({ reply: 'Done.', translation: 'Para one.\n\nPara two.' })
  })

  it('keeps the reply but drops a translation cut off at the output limit', () => {
    const r = parseDiscussionReply('{"reply": "I will change it.", "translation": "Bashu has long held the renown of')
    expect(r).toEqual({ reply: 'I will change it.', translation: null })
  })
})
