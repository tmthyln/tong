import { describe, expect, it } from 'vitest'
import { applyHunks, proposalHunks } from './proposals'

describe('proposalHunks', () => {
  it('finds word-level replacements, insertions and deletions', () => {
    const cur = 'He scaled the cliff quickly.'
    const hunks = proposalHunks(cur, 'He climbed the steep cliff.')
    expect(hunks.map((h) => [h.deleted, h.insert])).toEqual([['scaled', 'climbed'], ['cliff quickly', 'steep cliff']])
    expect(applyHunks(cur, hunks)).toBe('He climbed the steep cliff.')
  })

  it('merges changes separated only by whitespace', () => {
    const hunks = proposalHunks('a b c d', 'a x y d')
    expect(hunks.map((h) => [h.deleted, h.insert])).toEqual([['b c', 'x y']])
  })

  it('applies any subset of hunks', () => {
    const cur = 'one two three four five'
    const hunks = proposalHunks(cur, 'one 2 three four 5')
    expect(hunks).toHaveLength(2)
    expect(applyHunks(cur, [hunks[1]!])).toBe('one two three four 5')
    expect(applyHunks(cur, [hunks[0]!])).toBe('one 2 three four five')
  })

  it('keys repeated identical changes apart, and nothing for equal texts', () => {
    const hunks = proposalHunks('a b a b', 'a c a c')
    expect(new Set(hunks.map((h) => h.key)).size).toBe(hunks.length)
    expect(proposalHunks('same', 'same')).toEqual([])
  })
})

describe('whitespace-only differences', () => {
  it('are not hunks', () => {
    const hunks = proposalHunks('One.\n\nTwo is here.', 'One. Two is there.')
    expect(hunks.map((h) => [h.deleted, h.insert])).toEqual([['here', 'there']])
    expect(hunks[0]!.from).toBe('One.\n\nTwo is '.length) // offsets in the current text, whatever the whitespace
  })
})

describe('very different versions', () => {
  it('are one whole-passage replacement, not interleaved word hunks', () => {
    const cur = 'Bashu has long been praised as a land of plenty.'
    const hunks = proposalHunks(cur, 'The Tangmen is situated in a mysterious location, halfway up a mountain.')
    expect(hunks).toHaveLength(1)
    expect(hunks[0]).toMatchObject({ from: 0, to: cur.length, deleted: cur })
  })

  it('an empty passage gets the whole text as one insertion', () => {
    expect(proposalHunks('', 'New text.')).toMatchObject([{ from: 0, to: 0, insert: 'New text.' }])
  })
})
