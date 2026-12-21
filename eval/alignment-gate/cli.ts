/**
 * Eval of the gate between word alignment and people: production's judge pass (server/lib/alignment-judge.ts,
 * shared/alignment/judgement.ts) and the agent's fix prompt, on gold alignments and on the local chapters. See README.md.
 *
 *   npm run eval:alignment-gate -- [gate] [firstlook] [recover] [pairs] [tong] [fix] [--judge=glide|clef] [--no-first-look] [--models=@cf/a,@cf/b] [--n=24] [--verbose]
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
import { JUDGES, MISTRANSLATION_MIN_P, readout, simplifyAnswers, type JudgeName } from '../../shared/alignment/clef'
import { groupText } from '../../shared/alignment/checks'
import { classifyAlignment } from '../../shared/alignment/classify'
import { recoveredPairs } from '../../shared/alignment/counterparts'
import { firstLookRequests, firstLookVerdict, FIRST_LOOK_MIN_P } from '../../shared/alignment/first-look'
import { askQuestions, claimState, isCheck, isMispaired, issueAsk, pendingJudgements, trustedLinks, validatedIssues, withRaisedIssues } from '../../shared/alignment/judgement'
import { isStop } from '../../shared/alignment/lexicon'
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
/** Linked pairs looked at together first, as in production; `--no-first-look` = the full question for every pair. */
const firstLook = JUDGES[judge].firstLook && !args.includes('--no-first-look')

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
  const r = await judgeClassification(ask, judge, inp, c, Infinity, new Date(), firstLook)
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
/** `sentences`: what prompts and thresholds were chosen on. `paragraphs`: held out for the second pass. */
const SETS = { sentences: 'shared/alignment/fixtures/classify-bench.json', paragraphs: 'eval/alignment-gate/fixtures/para-bench.json' }
const records = (set: keyof typeof SETS = 'sentences') => (JSON.parse(readFileSync(SETS[set], 'utf8')) as { records: Rec[] }).records

/** The same judgement as if the second pass (shared/alignment/counterparts.ts) did not exist. */
const withoutSecondPass = (inp: ClassifyInput, c: AlignmentClassification): AlignmentClassification => {
  const groups = c.groups.map(({ found: _, ...g }) => g)
  return { ...c, groups, issues: withRaisedIssues(inp, groups, c.issues.filter(isCheck)) }
}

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
async function gate(set: keyof typeof SETS) {
  const tally = { claims: 0, claimsReal: 0, errors: 0, kicked: 0 }
  const now = { shown: [] as AlignmentIssue[], real: 0, found: 0, wrong: [] as string[], missed: [] as string[] }
  const firstOnly: typeof now = { shown: [], real: 0, found: 0, wrong: [], missed: [] }
  await mapLimit(records(set), 6, async (r) => {
    const inp = inputOf(r), c = classifyAlignment(inp)
    const errors = r.groups.filter((g) => ERRORS.includes(g.type))
    const real = (i: { src: readonly number[]; tgt: readonly number[] }) => errors.some((g) => touches(i, g))
    const claims = [...c.issues, ...c.groups.filter((g) => g.type === 'omission' || g.type === 'addition')]
    const out = await run(inp, c)
    tally.claims += claims.length
    tally.claimsReal += claims.filter(real).length
    tally.errors += errors.length
    tally.kicked += out.kickedBack
    for (const [t, result] of [[now, out.classification], [firstOnly, withoutSecondPass(inp, out.classification)]] as const) {
      const shown = validatedIssues(result)
      t.shown.push(...shown)
      t.real += shown.filter(real).length
      t.found += errors.filter((g) => shown.some((i) => touches(i, g))).length
      for (const i of shown) if (!real(i)) t.wrong.push(`${r.id} [${i.kind}] ${i.message}`)
      for (const g of errors) if (!shown.some((i) => touches(i, g))) t.missed.push(`${r.id} [${g.type}] ${g.s.map((k) => r.src[k]).join(' ')} | ${g.t.map((k) => r.tgt[k]).join(' ')}`)
    }
  })
  console.log(`\n## gate: ${records(set).length} benchmark ${set}, the aligner's own links (${judge})`)
  console.log(`before (rule gaps + checks): ${tally.claims} shown, precision ${pct(tally.claimsReal, tally.claims)}`)
  for (const [name, t] of [['validated, first pass only', firstOnly], ['validated, both passes', now]] as const) {
    console.log(`${name}: ${t.shown.length} shown, precision ${pct(t.real, t.shown.length)}, recall ${pct(t.found, tally.errors)} of ${tally.errors} gold errors; ${byKind(t.shown)}`)
  }
  console.log(`${tally.kicked} links kicked back`)
  if (verbose) {
    console.log(now.wrong.map((w) => `  not a gold error${firstOnly.wrong.includes(w) ? '' : ' (new)'}: ${w}`).join('\n'))
    console.log(firstOnly.wrong.filter((w) => !now.wrong.includes(w)).map((w) => `  no longer shown, was wrong: ${w}`).join('\n'))
    console.log(now.missed.filter((w) => !firstOnly.missed.includes(w)).map((w) => `  lost gold error: ${w}`).join('\n'))
  }
}

/** The second pass against gold: links the aligner missed that it brings back, and wrong ones it adds. */
async function recover(set: keyof typeof SETS) {
  const n = { right: 0, grammar: 0, wrong: 0, gaps: 0, gapsLinked: 0, both: 0, bothFound: 0, dropped: 0, droppedFound: 0 }
  const links = { before: { n: 0, ok: 0 }, after: { n: 0, ok: 0 }, gold: 0 }
  const lines: string[] = []
  const rnd = random(7)
  await mapLimit(records(set), 6, async (r) => {
    const inp = inputOf(r), c = (await run(inp, classifyAlignment(inp))).classification
    const pairs = recoveredPairs(c.groups)
    const aligned = r.groups.filter((g) => g.s.length && g.t.length)
    const has = (xs: readonly number[], ys: readonly number[]) => xs.some((x) => ys.includes(x))
    const joins = (p: { src: number[]; tgt: number[] }) => aligned.some((g) => has(p.src, g.s) && has(p.tgt, g.t))
    // what gold calls the words of a pair: grammar only on the side that was a gap = the link hides no error
    const words = (g: Rec['groups'][number]) => `${g.s.map((k) => r.src[k]).join(' ')}|${g.t.map((k) => r.tgt[k]).join(' ')}`
    for (const p of pairs) {
      const gapOnSrc = p.found.gap === p.src
      const about = r.groups.filter((g) => (gapOnSrc ? has(p.src, g.s) : has(p.tgt, g.t)))
      const how = joins(p) ? 'right' : about.every((g) => g.type === 'function') ? 'grammar' : 'wrong'
      n[how]++
      lines.push(`  ${how.padEnd(7)} ${r.id} ${p.p.toFixed(2)} ${p.found.joined ? 'joined' : `loose, ${p.found.type}`} ${words({ s: p.src, t: p.tgt, type: 'equivalent' })}   gold ${about.map((g) => `${g.type} ${words(g)}`).join('; ')}`)
    }
    // gaps whose gold counterpart is somewhere in the other text, and content groups missed on both sides
    for (const g of c.groups.filter((x) => (x.type === 'omission' || x.type === 'addition'))) {
      const gold = aligned.filter((x) => x.type !== 'function' && (has(g.src, x.s) || has(g.tgt, x.t)))
      if (!gold.length) continue
      n.gaps++
      if (pairs.some((p) => gold.some((x) => has(p.src, x.s) && has(p.tgt, x.t)) && (has(p.src, g.src) || has(p.tgt, g.tgt)))) n.gapsLinked++
    }
    const isContent = (g: Rec['groups'][number]) => g.type !== 'function' && !g.s.every((k) => isStop(r.src[k]!, r.src_lang)) && !g.t.every((k) => isStop(r.tgt[k]!, r.tgt_lang))
    for (const g of aligned) {
      if (!isContent(g) || r.links.some(([i, j]) => g.s.includes(i) || g.t.includes(j))) continue
      n.both++
      if (pairs.some((p) => has(p.src, g.s) && has(p.tgt, g.t))) n.bothFound++
    }
    const gold = new Set(aligned.flatMap((g) => g.s.flatMap((i) => g.t.map((j) => `${i},${j}`))))
    const count = (ls: readonly Link[], t: { n: number; ok: number }) => { t.n += ls.length; t.ok += ls.filter(([i, j]) => gold.has(`${i},${j}`)).length }
    links.gold += gold.size
    count(trustedLinks(withoutSecondPass(inp, c), inp.links), links.before)
    count(trustedLinks(c, inp.links), links.after)
    // one correct content pair per text, unlinked by hand: is it linked again?
    const eq = aligned.filter((g) => g.type === 'equivalent' && isContent(g) && g.s.every((i) => r.links.some((l) => l[0] === i && g.t.includes(l[1]))) && g.t.every((j) => r.links.some((l) => l[1] === j && g.s.includes(l[0]))))
    const g = eq[Math.floor(rnd() * eq.length)]
    if (!g) return
    const cut = inputOf(r, r.links.filter(([i, j]) => !g.s.includes(i) && !g.t.includes(j)))
    n.dropped++
    if (recoveredPairs((await run(cut, classifyAlignment(cut))).classification.groups).some((p) => has(p.src, g.s) && has(p.tgt, g.t))) n.droppedFound++
    else lines.push(`  not relinked ${r.id} ${words(g)}`)
  })
  const f = (t: { n: number; ok: number }) => `precision ${pct(t.ok, t.n)}, recall ${pct(t.ok, links.gold)}, F1 ${((2 * t.ok) / (t.n + links.gold)).toFixed(3)}`
  console.log(`\n## recover: ${records(set).length} benchmark ${set} (${judge})`)
  console.log(`pairs added ${n.right + n.grammar + n.wrong}: ${n.right} right, ${n.grammar} on words gold calls grammar only, ${n.wrong} wrong`)
  console.log(`unlinked words with a gold counterpart: ${n.gapsLinked}/${n.gaps} spans linked; content groups missed on both sides: ${n.bothFound}/${n.both}; unlinked by hand: ${n.droppedFound}/${n.dropped}`)
  console.log(`word links: before ${links.before.n} (${f(links.before)}); after ${links.after.n} (${f(links.after)})`)
  if (verbose) console.log(lines.sort().join('\n'))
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
  let claims = 0, kicked = 0, usd = 0, firstOnly = 0
  const shown: AlignmentIssue[] = [], linked = { loose: 0, joined: 0 }
  await mapLimit(ps, 6, async ({ id, inp }) => {
    const c = classifyAlignment(inp)
    claims += c.issues.length + c.groups.filter((g) => g.type === 'omission' || g.type === 'addition').length
    const r = await run(inp, c)
    kicked += r.kickedBack
    usd += r.usd
    const now = validatedIssues(r.classification)
    shown.push(...now)
    firstOnly += validatedIssues(withoutSecondPass(inp, r.classification)).length
    const pairs = recoveredPairs(r.classification.groups)
    for (const p of pairs) linked[p.found.joined ? 'joined' : 'loose']++
    if (verbose) {
      for (const i of now) console.log(`  ${id} [${i.kind} ${i.verdict!.p}] ${i.message}`)
      for (const p of pairs) console.log(`  ${id} linked ${p.p} ${p.found.joined ? 'joined' : `loose, ${p.found.type}`}: ${groupText(inp.srcText, inp.srcWords, p.src)} | ${groupText(inp.tgtText, inp.tgtWords, p.tgt)}`)
    }
  })
  console.log(`\n## tong: ${ps.length} passages of the local chapters (${judge})`)
  console.log(`shown before the gate ${claims}; first pass only ${firstOnly}, now ${shown.length} (${byKind(shown)}); ${kicked} links kicked back; $${usd.toFixed(4)} (${(usd / ps.length).toFixed(5)} per passage)`)
  console.log(`linked by the second pass: ${linked.loose} pairs unlinked on both sides, ${linked.joined} joined to a linked neighbour`)
  const planted = plant(ps)
  const found = await mapLimit(planted, 6, async (p) => {
    const c = (await run(p.inp, classifyAlignment(p.inp))).classification
    const confirmed = (x: AlignmentClassification) => validatedIssues(x).some((i) => hits(p, i))
    return { p, ok: confirmed(c), first: confirmed(withoutSecondPass(p.inp, c)) }
  })
  for (const kind of ['swap', 'omission', 'untranslated'] as const) {
    const of = found.filter((f) => f.p.kind === kind)
    console.log(`planted ${kind}: ${of.filter((f) => f.ok).length}/${of.length} confirmed (first pass only ${of.filter((f) => f.first).length})`)
    if (verbose) for (const f of of) if (!f.ok) console.log(`  ${f.first ? 'hidden by the second pass' : 'missed'} ${f.p.id}: ${f.p.src.map((i) => f.p.inp.srcText.slice(...f.p.inp.srcWords[i]!)).join('')} ${f.p.was} -> ${f.p.now || '(dropped)'}`)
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

// ------------------------------------------------------------------ the grouped first look

/**
 * What the first look (shared/alignment/first-look.ts) would clear, against the full question asked of every pair: the
 * flags it loses, what it costs. `deen` and the planted errors were not used to design it.
 */
async function firstlook() {
  interface Case { inp: ClassifyInput; groups: AlignmentGroup[]; which: number[]; gold?: (g: AlignmentGroup) => GroupType | undefined }
  const has = (xs: readonly number[], ys: readonly number[]) => xs.some((x) => ys.includes(x))
  /** The linked pairs production would look at: content words, without those a check asks about anyway. */
  const caseOf = (inp: ClassifyInput, gold?: Case['gold']): Case => {
    const c = classifyAlignment(inp), checked = new Set(c.issues.filter((i) => isCheck(i) && issueAsk(i) === 'link').map((i) => `${i.src}|${i.tgt}`))
    const which = pendingJudgements(c).groups.filter((k) => { const g = c.groups[k]!; return g.src.length && g.tgt.length && !checked.has(`${g.src}|${g.tgt}`) })
    return { inp, groups: c.groups, which, gold }
  }
  const bench = (set: keyof typeof SETS) => records(set).map((r) => caseOf(inputOf(r), (g) => {
    const about = r.groups.filter((x) => has(g.src, x.s) && has(g.tgt, x.t))
    return about.find((x) => x.type === 'shifted')?.type ?? about[0]?.type
  }))
  const deen = (JSON.parse(readFileSync(join(HERE, 'fixtures/deen-bench.json'), 'utf8')) as { records: Rec[] }).records.map((r): Case => {
    const aligned = r.groups.filter((g) => g.s.length && g.t.length && g.type !== 'function') // no aligner links: gold pairs
    const type = new Map(aligned.map((g) => [`${g.s}|${g.t}`, g.type]))
    const groups = aligned.map((g): AlignmentGroup => ({ src: g.s, tgt: g.t, type: 'equivalent', by: 'rule' }))
    return { inp: inputOf(r), groups, which: groups.map((_, k) => k), gold: (g) => type.get(`${g.src}|${g.tgt}`) }
  })
  /** Several errors per chapter passage: a word swapped for a wrong one, or for another phrase of the passage. */
  const planted = (how: 'swap' | 'phrase') => {
    const rnd = random(how === 'swap' ? 3 : 4)
    return passages().map(({ inp }): Case => {
      const text = (x: ClassifyInput, g: AlignmentGroup) => groupText(x.tgtText, x.tgtWords, g.tgt)
      const solid = (g: AlignmentGroup) => g.type === 'equivalent' && g.src.length > 0 && g.tgt.length > 0 && g.tgt.every((x, k) => !k || x === g.tgt[k - 1]! + 1)
      const all = classifyAlignment(inp).groups.filter(solid)
      const targets = all.filter((g) => (how === 'swap' ? SWAPS[text(inp, g).toLowerCase()] : g.src.length >= 1 && groupText(inp.srcText, inp.srcWords, g.src).length >= 2))
      const chosen = targets.map((g) => [rnd(), g] as const).sort((a, b) => a[0] - b[0]).slice(0, 5).map(([, g]) => g)
      let now = inp
      const done: number[][] = []
      for (const t of chosen) {
        const g = classifyAlignment(now).groups.find((x) => solid(x) && String(x.src) === String(t.src))
        const other = targets[Math.floor(rnd() * targets.length)]!
        const to = how === 'swap' ? SWAPS[text(inp, t).toLowerCase()]! : text(inp, other)
        if (!g || to.toLowerCase() === text(inp, t).toLowerCase()) continue
        now = replaceWords(now, g.tgt, to)
        done.push(t.src)
      }
      const c = caseOf(now)
      return { ...c, gold: (g) => (done.some((d) => String(d) === String(g.src)) ? 'shifted' : undefined) }
    }).filter((c) => c.which.some((k) => c.gold!(c.groups[k]!)))
  }
  const sets: Array<[string, Case[], boolean]> = [
    ['benchmark sentences', bench('sentences'), true], ['benchmark paragraphs', bench('paragraphs'), true], ['German-English, gold pairs (held out)', deen, true],
    ['local chapters', passages().map((p) => caseOf(p.inp)), true],
    ['planted wrong words (held out)', planted('swap'), false], ['planted wrong phrases (held out)', planted('phrase'), false],
  ]
  console.log(`\n## firstlook (${judge}): the full question for every pair, against a first look (p >= ${FIRST_LOOK_MIN_P} goes on)`)
  for (const [name, cases, everyPair] of sets) {
    const n = { pairs: 0, again: 0, flags: 0, lost: 0, gold: 0, goldFull: 0, goldKept: 0, before: 0, after: 0, asked: 0 }
    const partial = { full: [0, 0], first: [0, 0], gold: 0 }
    const lost: string[] = []
    await mapLimit(cases, 6, async ({ inp, groups, which, gold }) => {
      const cleared = new Map<number, GroupType>()
      for (const r of firstLookRequests(inp, groups, which)) {
        const a = await ask(r.state, r.questions)
        n.after += a.tokens
        for (const [q, ks] of Object.entries(r.groups)) { const v = firstLookVerdict(a.answers[q]); if (v) for (const k of ks) cleared.set(k, v.type) }
      }
      n.pairs += which.length
      n.again += which.filter((k) => !cleared.has(k)).length
      await mapLimit(everyPair ? which : which.filter((k) => gold!(groups[k]!) === 'shifted'), 4, async (k) => {
        const g = groups[k]!, a = await ask(claimState(inp, g, 'link'), askQuestions('link', inp.srcLang)), v = readout(a.answers, judge)
        const flagged = v.type === 'shifted' && v.pShift >= MISTRANSLATION_MIN_P, type = gold?.(g), kept = !cleared.has(k)
        n.asked++
        n.before += a.tokens
        if (kept) n.after += a.tokens
        if (flagged) { n.flags++; if (!kept) { n.lost++; lost.push(`  lost: ${groupText(inp.srcText, inp.srcWords, g.src)} -> ${groupText(inp.tgtText, inp.tgtWords, g.tgt)} (${v.pShift.toFixed(2)}${type ? `, gold ${type}` : ''})`) } }
        if (type === 'shifted') { n.gold++; if (flagged) { n.goldFull++; if (kept) n.goldKept++ } }
        if (type === 'partial') partial.gold++
        for (const [t, x] of [[v.type, partial.full], [cleared.get(k) ?? v.type, partial.first]] as const) if (t === 'partial') { x[0]!++; if (type === 'partial') x[1]!++ }
      })
    })
    console.log(`${name}: ${n.pairs} pairs, ${pct(n.again, n.pairs)} asked again; flags of the full question ${n.flags}, lost ${n.lost}`
      + (n.gold ? `; real errors ${n.gold}, found before ${n.goldFull}, now ${n.goldKept}` : '')
      + (everyPair ? `; tokens per pair ${Math.round(n.before / n.asked)} -> ${Math.round(n.after / n.pairs)} (${pct(n.after, n.before)})` : '')
      + (partial.gold ? `; “partial” P/R ${pct(partial.full[1]!, partial.full[0]!)}/${pct(partial.full[1]!, partial.gold)} -> ${pct(partial.first[1]!, partial.first[0]!)}/${pct(partial.first[1]!, partial.gold)}` : ''))
    if (lost.length && (verbose || lost.length <= 10)) console.log(lost.join('\n'))
  }
}

if (want('gate')) for (const set of ['sentences', 'paragraphs'] as const) await gate(set)
if (want('firstlook')) await firstlook()
if (want('recover')) for (const set of ['sentences', 'paragraphs'] as const) await recover(set)
if (want('pairs')) await pairs()
if (want('tong')) await tong()
if (want('fix')) await fix()
console.log(`\n${stats.hits} cached calls, ${stats.misses} new`)
