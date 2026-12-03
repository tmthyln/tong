/**
 * Parity with the research repo's reference pipeline (`scripts/web/export_tong.py`): fixtures hold, per case, every prompt
 * (labels, window, input ids, word / query positions), the reference F / B matrices and the decoded links.
 *
 * Tests that need the model bundle (tokenizer, ONNX files) run when it exists locally: ALIGNER_BUNDLE, default
 * /argon/cross-lingual-alignment/web/e52b/tong/q4e. The end-to-end test (ORT-web, WASM in Node) also needs ALIGNER_E2E=1.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { AlignerConfig } from './config'
import { decodeLinks, resolveNested } from './decode'
import { counterpartRuns, wordsInRange } from './selection'
import { makeLabels } from './labels'
import { alignWords, planDirection, type AlignerBackend } from './pipeline'
import type { TokenizeFn } from './prompt'
import { sentenceEnds, windowFor } from './windows'
import { glinerSplit, segmentWords, wordAtOffset } from './words'

interface FixturePrompt {
  query_start: number; query_end: number; labels: string[]; doc_start: number; doc_end: number
  input_ids: number[]; word_idx: number[]; query_idx: number[]
}
interface FixtureCase {
  src_tokens: string[]; tgt_tokens: string[]; fwd: FixturePrompt[]; bwd: FixturePrompt[]
  F: number[][]; B: number[][]; links: Array<[number, number]>
}
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/e52b-q4e.json', import.meta.url), 'utf8')) as { config: AlignerConfig; cases: FixtureCase[] }
const cfg = fixtures.config
const BUNDLE = process.env.ALIGNER_BUNDLE ?? '/argon/cross-lingual-alignment/web/e52b/tong/q4e'
const hasBundle = existsSync(join(BUNDLE, 'tokenizer.json'))

const flat = (m: number[][]) => Float32Array.from(m.flat())

describe('aligner: labels, windows, words', () => {
  it('builds the reference labels', () => {
    for (const c of fixtures.cases) {
      for (const [q, prompts] of [[c.src_tokens, c.fwd], [c.tgt_tokens, c.bwd]] as const) {
        const labels = makeLabels(q, cfg.label_style)
        for (const p of prompts) expect(labels.slice(p.query_start, p.query_end)).toEqual(p.labels)
      }
    }
  })

  it('numbers repeated words and contexts', () => {
    expect(makeLabels(['a', 'b', 'A', 'b'], 'word')).toEqual(['a', 'b', 'A (2)', 'b (2)'])
    expect(makeLabels(['x', 'y', 'x', 'y', 'x', 'y'], 'ctx')).toEqual(['^ ‹x› y', 'x ‹y› x', 'y ‹x› y', 'x ‹y› x (2)', 'y ‹x› y (2)', 'x ‹y› $'])
  })

  it('places the reference windows (long chunks)', () => {
    let windowed = 0
    for (const c of fixtures.cases) {
      for (const [q, d, prompts] of [[c.src_tokens, c.tgt_tokens, c.fwd], [c.tgt_tokens, c.src_tokens, c.bwd]] as const) {
        const ends = sentenceEnds(d)
        for (const p of prompts) {
          expect(windowFor(p.query_start, p.query_end, q.length, d.length, ends, cfg.window_cap)).toEqual([p.doc_start, p.doc_end])
          if (p.doc_end - p.doc_start < d.length) windowed++
        }
      }
    }
    expect(windowed).toBeGreaterThan(0)
  })

  it('splits like GLiNER2 and segments Chinese with offsets', () => {
    expect(glinerSplit('Hello, U.S. e-mail foo_bar x@y.com 3.5 Ünïcode').map((w) => w.text))
      .toEqual(['hello', ',', 'u', '.', 's', '.', 'e-mail', 'foo_bar', 'x@y.com', '3', '.', '5', 'ünïcode'])
    const zh = '我喜欢在北京吃烤鸭。'
    const ws = segmentWords(zh, 'zh')
    expect(ws.map((w) => zh.slice(w.start, w.end))).toEqual(ws.map((w) => w.text))
    expect(ws.map((w) => w.text).join('')).toBe(zh)
    expect(ws.at(-1)!.text).toBe('。')
    // numerals are never split across words (ICU: 二 | 十九岁)
    expect(segmentWords('他今年二十九岁，在第一一直走了三个月，二〇〇五年', 'zh').map((w) => w.text))
      .toEqual(['他', '今年', '二十九岁', '，', '在', '第一', '一直', '走了', '三个月', '，', '二〇〇五年'])
  })
})

describe('aligner: caret -> word', () => {
  it('takes the character after the caret, or the word just ended', () => {
    const words: Array<[number, number]> = [[0, 2], [3, 5], [5, 6]]
    expect(wordAtOffset(words, 0)).toBe(0)
    expect(wordAtOffset(words, 2)).toBe(0)   // end of word 0, before the space
    expect(wordAtOffset(words, 5)).toBe(2)   // between adjacent words: the following one
    expect(wordAtOffset(words, 6)).toBe(2)
    expect(wordAtOffset(words, 9)).toBeNull()
  })
})

describe('aligner: selection -> counterparts', () => {
  const words: Array<[number, number]> = [[0, 2], [2, 4], [5, 9], [10, 12]]
  it('finds the words a selection touches', () => {
    expect(wordsInRange(words, 1, 3)).toEqual([0, 1])
    expect(wordsInRange(words, 4, 5)).toEqual([])
    expect(wordsInRange(words, 6, 11)).toEqual([2, 3])
  })
  it('merges linked words into consecutive runs, either direction', () => {
    const links: Array<[number, number, number]> = [[0, 3, 1], [0, 4, 1], [1, 5, 1], [2, 9, 1], [3, 0, 1]]
    expect(counterpartRuns(links, 'src', [0, 1, 2])).toEqual([[3, 5], [9, 9]])
    expect(counterpartRuns(links, 'tgt', [4, 5, 0])).toEqual([[0, 1], [3, 3]])
    expect(counterpartRuns(links, 'src', [7])).toEqual([])
  })
})

describe('aligner: decoding', () => {
  it('decodes the reference links from the reference matrices', () => {
    for (const c of fixtures.cases) {
      const links = decodeLinks(flat(c.F), flat(c.B), c.src_tokens.length, c.tgt_tokens.length,
        { tau: cfg.tau, tauHi: cfg.tau_hi, dedup: cfg.dedup }, c.src_tokens, c.tgt_tokens)
      expect(links).toEqual(c.links)
    }
  })

  it('pairs repeated words monotonically', () => {
    const one = 0.95
    // 'the' x2 on both sides, all-to-all at high confidence -> diagonal
    const F = Float32Array.from([one, one, one, one]), B = F
    expect(decodeLinks(F, B, 2, 2, { tau: 0.5, tauHi: 0.9, dedup: true }, ['the', 'the'], ['de', 'de'])).toEqual([[0, 0], [1, 1]])
  })

  it('keeps nested spans and drops crossing ones', () => {
    const s = (score: number, start: number, end: number, index: number) => ({ score, start, end, index })
    expect(resolveNested([s(0.9, 0, 2, 0), s(0.8, 1, 3, 1), s(0.7, 0, 1, 2), s(0.6, 0, 2, 3)]))
      .toEqual([{ score: 0.9, start: 0, end: 2 }, { score: 0.7, start: 0, end: 1 }])
  })
})

describe.skipIf(!hasBundle)('aligner: tokenizer + prompts (model bundle)', () => {
  let tokenize: TokenizeFn
  beforeAll(async () => {
    const { loadTokenizer } = await import('./tokenizer')
    tokenize = loadTokenizer(readFileSync(join(BUNDLE, 'tokenizer.json'), 'utf8'), readFileSync(join(BUNDLE, 'tokenizer_config.json'), 'utf8'))
  })

  it('builds the reference prompts token for token', () => {
    let n = 0
    for (const c of fixtures.cases) {
      for (const [q, d, prompts] of [[c.src_tokens, c.tgt_tokens, c.fwd], [c.tgt_tokens, c.src_tokens, c.bwd]] as const) {
        const jobs = planDirection(cfg, q, d, tokenize)
        expect(jobs.length).toBe(prompts.length)
        jobs.forEach((j, k) => {
          const p = prompts[k]!
          expect(j.prompt.ids).toEqual(p.input_ids)
          expect(j.prompt.wordIdx).toEqual(p.word_idx)
          expect(j.prompt.queryIdx).toEqual(p.query_idx)
          n++
        })
      }
    }
    expect(n).toBe(fixtures.cases.reduce((s, c) => s + c.fwd.length + c.bwd.length, 0))
  })
})

describe.skipIf(!hasBundle || !process.env.ALIGNER_E2E)('aligner: end to end on ORT-web WASM (model bundle)', () => {
  let backend: AlignerBackend
  beforeAll(async () => {
    const { loadTokenizer } = await import('./tokenizer')
    const { createOrtBackend } = await import('./ort-backend')
    const ort = await import('onnxruntime-web/wasm')
    ort.env.wasm.wasmPaths = join(process.cwd(), 'node_modules/onnxruntime-web/dist/')
    const read = (f: string) => readFileSync(join(BUNDLE, f))
    const tokenize = loadTokenizer(read('tokenizer.json').toString('utf8'), read('tokenizer_config.json').toString('utf8'))
    const vb = read('vocab_map.bin')
    backend = await createOrtBackend(ort, {
      encoder: new Uint8Array(read('encoder.onnx')), head: new Uint8Array(read('head.onnx')),
      vocabMap: new Int32Array(vb.buffer, vb.byteOffset, vb.byteLength / 4), config: cfg, tokenize, executionProviders: ['wasm'],
    })
  }, 300_000)

  it('reproduces the reference matrices and links', { timeout: 600_000 }, async () => {
    let worst = 0, linkDiff = 0, total = 0
    for (const c of fixtures.cases) {
      const r = await alignWords(cfg, backend, c.src_tokens, c.tgt_tokens, 4)
      const F = flat(c.F), B = flat(c.B)
      for (let i = 0; i < F.length; i++) worst = Math.max(worst, Math.abs(F[i]! - r.F[i]!), Math.abs(B[i]! - r.B[i]!))
      const ref = new Set(c.links.map(([a, b]) => `${a}-${b}`)), got = new Set(r.links.map(([a, b]) => `${a}-${b}`))
      linkDiff += [...ref].filter((x) => !got.has(x)).length + [...got].filter((x) => !ref.has(x)).length
      total += ref.size
    }
    process.stderr.write(`aligner e2e: max |score diff| ${worst.toExponential(2)}, link differences ${linkDiff} of ${total}\n`)
    // Same ONNX models; differences come from kernel order (ORT-web WASM vs native CPU) only.
    expect(worst).toBeLessThan(0.02)
    expect(linkDiff / total).toBeLessThan(0.005)
  })
})
