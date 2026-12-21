/**
 * Eval of the gate between word alignment and people: production's judge pass (server/lib/alignment-judge.ts,
 * shared/alignment/judgement.ts) and the agent's fix prompt, on gold alignments and on the local chapters. See README.md.
 *
 *   npm run eval:alignment-gate -- [gate] [pairs] [tong] [fix] [--judge=glide|clef] [--models=@cf/a,@cf/b] [--n=24] [--verbose]
 *
 * Auth: FASTINO_API_KEY (env or .dev.vars) for GLiDE; CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID or the wrangler login for
 * clef and the fix models.
 */
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { generateText } from 'ai'
import { createWorkersAI } from 'workers-ai-provider'
import { diffWords } from 'diff'
import { askFastino, judgeClassification, type AskFn, type JudgeOutcome } from '../../server/lib/alignment-judge'
import { ALIGNMENT_FIX_MAX_TOKENS, alignmentFixPrompt, parseAlignmentFix } from '../../server/lib/agent/alignment-followup'
import { mapLimit } from '../../server/lib/map-limit'
import { localDevDbPath } from '../../server/lib/test/sqlite-d1'
import { JUDGES, simplifyAnswers, type JudgeName } from '../../shared/alignment/clef'
import { classifyAlignment } from '../../shared/alignment/classify'
import { isMispaired, validatedIssues } from '../../shared/alignment/judgement'
import type { AlignmentClassification, AlignmentGroup, AlignmentIssue, ClassifyInput, GroupType, IssueKind, Link, Span } from '../../shared/alignment/types'
import { cachedRawRun, type CacheStats } from '../common/cache'
import { clients } from '../common/workers-ai'

const HERE = join(process.cwd(), 'eval/alignment-gate')
const args = process.argv.slice(2)
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=')
const parts = args.filter((a) => !a.startsWith('--'))
const want = (part: string) => !parts.length || parts.includes(part)
const verbose = args.includes('--verbose')
const judge = (flag('judge') ?? 'glide') as JudgeName
const N = Number(flag('n') ?? 24)

// ------------------------------------------------------------------ the judge, through the response cache

const stats: CacheStats = { hits: 0, misses: 0 }
const cache = { dir: join(HERE, 'data/cache') }
type RawAnswer = { answers?: Record<string, unknown>; usage?: { input_tokens?: number; prompt_tokens?: number } }
const fastinoKey = () => {
  const key = process.env.FASTINO_API_KEY ?? /^FASTINO_API_KEY=["']?([^"'\n]+)/m.exec(readFileSync('.dev.vars', 'utf8'))?.[1]
  if (!key) throw new Error('Set FASTINO_API_KEY (or use --judge=clef)')
  return key
}
const rawJudge = cachedRawRun(async (model: string, a: Record<string, unknown>) => (judge === 'glide'
  ? askFastino(fastinoKey(), a.state as string, a.questions as Record<string, unknown>)
  : clients().rawRun(model, { model: 'clef', ...a })), cache, stats)
const ask: AskFn = async (state, questions) => {
  const r = (await rawJudge(JUDGES[judge].model, { state, questions })) as RawAnswer
  return { answers: simplifyAnswers(r.answers ?? {}), tokens: r.usage?.input_tokens ?? r.usage?.prompt_tokens ?? 0 }
}
async function run(inp: ClassifyInput, c: AlignmentClassification): Promise<JudgeOutcome> {
  const r = await judgeClassification(ask, judge, inp, c, Infinity)
  if (r.error) throw new Error(r.error)
  return r
}

const pct = (a: number, b: number) => (b ? (a / b).toFixed(2) : '-')
const byKind = (issues: readonly AlignmentIssue[]) => {
  const n: Partial<Record<IssueKind, number>> = {}
  for (const i of issues) n[i.kind] = (n[i.kind] ?? 0) + 1
  return Object.entries(n).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'
}

// ------------------------------------------------------------------ benchmark (gold groups, the aligner's own links)

interface Rec {
  id: string; src_lang: string; tgt_lang: string; src: string[]; tgt: string[]
  groups: Array<{ s: number[]; t: number[]; type: GroupType }>; links: Link[]
}
const records = () => (JSON.parse(readFileSync('shared/alignment/fixtures/classify-bench.json', 'utf8')) as { records: Rec[] }).records

function joined(toks: string[], lang: string): { text: string; spans: Span[] } {
  const sep = lang === 'zh' ? '' : ' '
  let pos = 0
  const spans = toks.map((t) => { const s = [pos, pos + t.length] as const; pos += t.length + sep.length; return s })
  return { text: toks.join(sep), spans }
}
function inputOf(r: Rec, links = r.links): ClassifyInput {
  const s = joined(r.src, r.src_lang), t = joined(r.tgt, r.tgt_lang)
  return { srcText: s.text, tgtText: t.text, srcLang: r.src_lang, tgtLang: r.tgt_lang, srcWords: s.spans, tgtWords: t.spans, links }
}

const ERRORS: readonly GroupType[] = ['shifted', 'omission', 'addition']
const touches = (i: { src: readonly number[]; tgt: readonly number[] }, g: Rec['groups'][number]) => i.src.some((k) => g.s.includes(k)) || i.tgt.some((k) => g.t.includes(k))

/** What was shown before (every rule-made gap and check) and what is now, against the gold errors. */
async function gate() {
  const tally = { claims: 0, claimsReal: 0, shown: 0, shownReal: 0, errors: 0, found: 0, kicked: 0 }
  const shown: AlignmentIssue[] = [], wrong: string[] = []
  await mapLimit(records(), 6, async (r) => {
    const inp = inputOf(r), c = classifyAlignment(inp)
    const errors = r.groups.filter((g) => ERRORS.includes(g.type))
    const real = (i: { src: readonly number[]; tgt: readonly number[] }) => errors.some((g) => touches(i, g))
    const claims = [...c.issues, ...c.groups.filter((g) => g.type === 'omission' || g.type === 'addition')]
    const out = await run(inp, c)
    const now = validatedIssues(out.classification)
    tally.claims += claims.length
    tally.claimsReal += claims.filter(real).length
    tally.shown += now.length
    tally.shownReal += now.filter(real).length
    tally.errors += errors.length
    tally.found += errors.filter((g) => now.some((i) => touches(i, g))).length
    tally.kicked += out.kickedBack
    shown.push(...now)
    for (const i of now) if (!real(i)) wrong.push(`${r.id} [${i.kind}] ${i.message}`)
  })
  console.log(`\n## gate: ${records().length} benchmark pairs, the aligner's own links (${judge})`)
  console.log(`before (rule gaps + checks): ${tally.claims} shown, precision ${pct(tally.claimsReal, tally.claims)}`)
  console.log(`now (validated):             ${tally.shown} shown, precision ${pct(tally.shownReal, tally.shown)}, recall ${pct(tally.found, tally.errors)} of ${tally.errors} gold errors; ${byKind(shown)}; ${tally.kicked} links kicked back`)
  if (verbose) console.log(wrong.map((w) => `  not a gold error: ${w}`).join('\n'))
}

/** Gold mistranslations must survive the pairing question; correct translations linked to the wrong words must not. */
async function pairs() {
  const rnd = random(11)
  const sets: Record<string, Array<{ inp: ClassifyInput; g: { src: number[]; tgt: number[] } }>> = { 'gold mistranslations': [], 'mis-linked correct words': [] }
  for (const r of records()) {
    const inp = inputOf(r)
    for (const g of r.groups) if (g.type === 'shifted' && g.s.length && g.t.length) sets['gold mistranslations']!.push({ inp, g: { src: g.s, tgt: g.t } })
    const eq = r.groups.filter((g) => g.type === 'equivalent' && g.s.length && g.t.length)
    if (eq.length < 2) continue
    const a = Math.floor(rnd() * eq.length), b = (a + 1 + Math.floor(rnd() * (eq.length - 1))) % eq.length
    sets['mis-linked correct words']!.push({ inp, g: { src: eq[a]!.s, tgt: eq[b]!.t } })
  }
  console.log(`\n## pairs (${judge})`)
  for (const [name, items] of Object.entries(sets)) {
    const out = await mapLimit(items, 8, async ({ inp, g }) => {
      const group: AlignmentGroup = { ...g, type: 'equivalent', by: 'rule' }
      return (await run(inp, { version: 1, groups: [group], issues: [] })).classification
    })
    const kicked = out.filter((c) => isMispaired(c.groups[0]!)).length
    const shown = out.filter((c) => c.issues.some((i) => i.kind === 'mistranslation')).length
    console.log(`${name}: ${items.length}, shown as a mistranslation ${shown}, kicked back ${kicked}, not flagged ${items.length - shown - kicked}`)
  }
}

// ------------------------------------------------------------------ the local chapters

function random(seed: number) {
  return () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
}
interface Passage { id: number; inp: ClassifyInput }
function passages(): Passage[] {
  const path = process.env.DICT_DB ?? localDevDbPath()
  if (!path) throw new Error('No local database: run npm run dev and open a translated document once')
  const rows = new DatabaseSync(path, { readOnly: true }).prepare(
    'SELECT text_chunk_id AS id, source_text AS src, target_text AS tgt, alignment FROM chunk_alignment WHERE source_text IS NOT NULL ORDER BY text_chunk_id',
  ).all() as unknown as Array<{ id: number; src: string; tgt: string; alignment: string }>
  return rows.map((r) => ({ id: r.id, inp: { srcText: r.src, tgtText: r.tgt, srcLang: 'zh', tgtLang: 'en', ...(JSON.parse(r.alignment) as Pick<ClassifyInput, 'srcWords' | 'tgtWords' | 'links'>) } }))
}

/** The passage with target words `idx` replaced by `text` ('' = dropped with their links, as an aligner would see it). */
function replaceWords(inp: ClassifyInput, idx: readonly number[], text: string): ClassifyInput {
  const [s, e] = [inp.tgtWords[idx[0]!]![0], inp.tgtWords[idx.at(-1)!]![1]]
  const map = new Map<number, number>(), tgtWords: Span[] = []
  inp.tgtWords.forEach(([a, b], j) => {
    if (b <= s) { map.set(j, tgtWords.length); tgtWords.push([a, b]) }
    else if (a >= e) { map.set(j, tgtWords.length); tgtWords.push([a + text.length - (e - s), b + text.length - (e - s)]) }
    else if (j === idx[0] && text) { for (const k of idx) map.set(k, tgtWords.length); tgtWords.push([s, s + text.length]) }
  })
  const links = new Map<string, Link>()
  for (const [i, j, p] of inp.links) if (map.has(j)) links.set(`${i},${map.get(j)}`, [i, map.get(j)!, p])
  return { ...inp, tgtText: inp.tgtText.slice(0, s) + text + inp.tgtText.slice(e), tgtWords, links: [...links.values()] }
}

const SWAPS: Record<string, string> = {
  three: 'five', four: 'seven', six: 'nine', ten: 'twelve', two: 'three', hundred: 'thousand', father: 'uncle', child: 'soldier',
  mountain: 'river', left: 'right', old: 'young', man: 'woman', eyes: 'hands', light: 'darkness', smiled: 'wept', day: 'year',
}
interface Planted { id: number; kind: 'swap' | 'omission' | 'untranslated'; inp: ClassifyInput; src: number[]; was: string; now: string }

/** One error of each kind per passage, where it has a suitable word. */
function plant(ps: Passage[]): Planted[] {
  const rnd = random(5)
  return ps.flatMap(({ id, inp }) => {
    const groups = classifyAlignment(inp).groups.filter((g) => g.type === 'equivalent' && g.src.length && g.tgt.every((x, k) => !k || x === g.tgt[k - 1]! + 1))
    const tgt = (g: AlignmentGroup) => inp.tgtText.slice(inp.tgtWords[g.tgt[0]!]![0], inp.tgtWords[g.tgt.at(-1)!]![1])
    const src = (g: AlignmentGroup) => g.src.map((i) => inp.srcText.slice(...inp.srcWords[i]!)).join('')
    const pick = <T>(xs: T[]): T | undefined => xs[Math.floor(rnd() * xs.length)]
    const out: Planted[] = []
    const add = (kind: Planted['kind'], g: AlignmentGroup | undefined, now: (g: AlignmentGroup) => string) => {
      if (g) out.push({ id, kind, inp: replaceWords(inp, g.tgt, now(g)), src: g.src, was: tgt(g), now: now(g) })
    }
    add('swap', pick(groups.filter((g) => SWAPS[tgt(g).toLowerCase()])), (g) => SWAPS[tgt(g).toLowerCase()]!)
    const long = groups.filter((g) => src(g).length >= 3)
    add('omission', pick(long), () => '')
    add('untranslated', pick(groups.filter((g) => src(g).length >= 2)), src)
    return out
  })
}

const hits = (p: Planted, i: AlignmentIssue) => i.src.some((k) => p.src.includes(k)) || (i.kind === 'untranslated' && i.message.includes(p.now))

/** How much the reader shows for real drafts, before and now, and whether planted errors still get through. */
async function tong() {
  const ps = passages()
  let claims = 0, kicked = 0, usd = 0
  const shown: AlignmentIssue[] = []
  await mapLimit(ps, 6, async ({ id, inp }) => {
    const c = classifyAlignment(inp)
    claims += c.issues.length + c.groups.filter((g) => g.type === 'omission' || g.type === 'addition').length
    const r = await run(inp, c)
    kicked += r.kickedBack
    usd += r.usd
    const now = validatedIssues(r.classification)
    shown.push(...now)
    if (verbose) for (const i of now) console.log(`  ${id} [${i.kind} ${i.verdict!.p}] ${i.message}`)
  })
  console.log(`\n## tong: ${ps.length} passages of the local chapters (${judge})`)
  console.log(`shown before the gate ${claims}; now ${shown.length} (${byKind(shown)}); ${kicked} links kicked back; $${usd.toFixed(4)} (${(usd / ps.length).toFixed(5)} per passage)`)
  const planted = plant(ps)
  const found = await mapLimit(planted, 6, async (p) => ({ p, ok: validatedIssues((await run(p.inp, classifyAlignment(p.inp))).classification).some((i) => hits(p, i)) }))
  for (const kind of ['swap', 'omission', 'untranslated'] as const) {
    const of = found.filter((f) => f.p.kind === kind)
    console.log(`planted ${kind}: ${of.filter((f) => f.ok).length}/${of.length} confirmed`)
    if (verbose) for (const f of of) if (!f.ok) console.log(`  missed ${f.p.id}: ${f.p.src.map((i) => f.p.inp.srcText.slice(...f.p.inp.srcWords[i]!)).join('')} ${f.p.was} -> ${f.p.now || '(dropped)'}`)
  }
}

/** Does the agent's fix repair a confirmed planted error, and leave the rest of the draft alone? */
async function fix() {
  const models = flag('models')?.split(',') ?? ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/deepseek-ai/deepseek-v4.1-flash-1214', '@cf/google/gemma-4-26b-a4b-it']
  const { rawRun } = clients()
  const binding = { run: cachedRawRun((m: string, a: Record<string, unknown>) => rawRun(m, a), cache, stats) } as unknown as Ai
  const cases: Array<{ p: Planted; issues: AlignmentIssue[] }> = []
  for (const p of plant(passages())) {
    if (cases.length >= N) break
    const issues = validatedIssues((await run(p.inp, classifyAlignment(p.inp))).classification)
    if (issues.some((i) => hits(p, i))) cases.push({ p, issues: issues.filter((i) => hits(p, i)) })
  }
  console.log(`\n## fix: ${cases.length} drafts with a confirmed planted error`)
  const configs = [...models.map((m) => [m, ALIGNMENT_FIX_MAX_TOKENS] as const), [models[0]!, undefined] as const]
  for (const [model, maxOutputTokens] of configs) {
    const out = await mapLimit(cases, 4, async ({ p, issues }) => {
      const draft = p.inp.tgtText
      const { system, prompt } = alignmentFixPrompt({ documentId: 0, chunkId: p.id, sourceText: p.inp.srcText, draft, issues })
      const { text } = await generateText({ model: createWorkersAI({ binding })(model as Parameters<ReturnType<typeof createWorkersAI>>[0]), system, prompt, maxOutputTokens })
      const f = parseAlignmentFix(text, draft)
      if (!f) return { parsed: false, fixed: false, extra: 0, p, to: '' }
      const changes = f.translation ? diffWords(draft, f.translation) : []
      const removed = changes.filter((c) => c.removed).map((c) => c.value).join(' '), added = changes.filter((c) => c.added).map((c) => c.value).join(' ')
      // a wrong word must go; a dropped one must come back in some form
      const fixed = !!f.translation && (p.now ? removed.toLowerCase().includes(p.now.toLowerCase()) && !!added.trim() : !!added.trim())
      const words = (s: string) => s.split(/\s+/).filter(Boolean).length
      return { parsed: true, fixed, extra: Math.max(0, words(removed) + words(added) - words(p.now) - words(p.was)), p, to: added }
    })
    const n = out.length, extra = out.filter((o) => o.fixed).map((o) => o.extra).sort((a, b) => a - b)
    console.log(`${model} (max output ${maxOutputTokens ?? 'default'}): usable reply ${out.filter((o) => o.parsed).length}/${n}, fixed ${out.filter((o) => o.fixed).length}/${n}, other words changed: median ${extra[Math.floor(extra.length / 2)] ?? '-'}, max ${extra.at(-1) ?? '-'}`)
    if (verbose) for (const o of out) console.log(`  ${o.p.id} ${o.p.kind}: ${o.p.was} -> ${o.p.now || '(dropped)'} => ${o.parsed ? o.to.trim() || '(no change)' : 'UNPARSEABLE'} (+${o.extra})`)
  }
}

if (want('gate')) await gate()
if (want('pairs')) await pairs()
if (want('tong')) await tong()
if (want('fix')) await fix()
console.log(`\n${stats.hits} cached calls, ${stats.misses} new`)
