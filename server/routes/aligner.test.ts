import { describe, expect, it } from 'vitest'
import { parseAlignment } from './aligner'

const H = 'a'.repeat(64)
const ok = { model: 'e52b-q4e', sourceHash: H, targetHash: H, alignment: { srcWords: [[0, 2], [2, 3]], tgtWords: [[0, 5]], links: [[0, 0, 0.98], [1, 0, 0.5]] } }

describe('parseAlignment', () => {
  it('accepts a well-formed alignment', () => {
    expect(parseAlignment(ok)).toEqual(ok)
  })

  it('rejects bad hashes, models and spans', () => {
    expect(parseAlignment({ ...ok, sourceHash: 'xyz' })).toBeNull()
    expect(parseAlignment({ ...ok, model: 'a b' })).toBeNull()
    expect(parseAlignment({ ...ok, alignment: { ...ok.alignment, srcWords: [[2, 2]] } })).toBeNull()
    expect(parseAlignment(null)).toBeNull()
  })

  it('rejects links outside the word lists or with bad confidences', () => {
    expect(parseAlignment({ ...ok, alignment: { ...ok.alignment, links: [[2, 0, 0.9]] } })).toBeNull()
    expect(parseAlignment({ ...ok, alignment: { ...ok.alignment, links: [[0, 1, 0.9]] } })).toBeNull()
    expect(parseAlignment({ ...ok, alignment: { ...ok.alignment, links: [[0, 0, 1.5]] } })).toBeNull()
  })
})
