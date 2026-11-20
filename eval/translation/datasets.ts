/**
 * Datasets for the translation eval (zh → en, human references). `build`
 * materialises each one under data/ from its local source so runs are
 * reproducible and offline:
 *
 * - wmt23     WMT23 zh-en news/social/book test set (sacrebleu `-t wmt23`),
 *             sentence level, with document ids — so every sentence has its
 *             real preceding/following sentences for the contextual arm.
 * - flores    FLORES-200 passages (Simplified Chinese → English) as packaged in
 *             Belebele (the HF datasets cache): paragraph level, ~150 zh chars,
 *             the closest to the app's chunks.
 * - ragtrans  RAGtrans en2zh test split, inverted (the human zh translation is
 *             the source, the English original the reference), with the
 *             record's English document as retrieved context. Secondary: the
 *             source is translationese and the doc effect was lexical in the
 *             earlier pilot.
 *
 * Samples are seeded; sizes are fixed so cells are comparable across models.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'

export const DATA_DIR = join(process.cwd(), 'eval/translation/data')

export interface ExampleContext {
  /** Same-document sentences before/after the source (wmt23). */
  preceding?: string[]
  following?: string[]
  /** Retrieved reference document, in the target language (ragtrans). */
  doc?: string
}

export interface Example {
  id: string
  src: string
  ref: string
  /** Document/genre tag, for slicing. */
  genre?: string
  context?: ExampleContext
}

export interface Dataset {
  name: string
  examples: Example[]
}

export const DATASETS = ['wmt23', 'flores', 'ragtrans'] as const
export type DatasetName = (typeof DATASETS)[number]

const SIZES: Record<DatasetName, number> = { wmt23: 200, flores: 150, ragtrans: 100 }
const SEED = 7
const PRECEDING = 3
const FOLLOWING = 2
const DOC_MAX_CHARS = 6000

/** Python with sacrebleu (and, for `score`, unbabel-comet). */
export function evalPython(): string {
  if (process.env.EVAL_TRANSLATION_PYTHON) return process.env.EVAL_TRANSLATION_PYTHON
  const sibling = join(homedir(), 'dev/contextual-translation-dataset/.venv/bin/python')
  return existsSync(sibling) ? sibling : 'python3'
}

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function sample<T>(xs: T[], n: number, seed = SEED): T[] {
  const r = rng(seed)
  const a = [...xs]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a.slice(0, n)
}

/**
 * WMT23 zh-en mixes news outlets, technical documents (the GB 18030 standard,
 * the GCC manual, Xiaomi product pages) and Amazon product reviews. Collapse
 * the docid family into those three buckets so results can be sliced.
 */
export function wmtGenre(docid: string): 'news' | 'tech' | 'reviews' {
  const family = docid.replace(/[-_.]\d.*$/, '').replace(/\.\d+$/, '')
  if (/^(gb|GCC|xm)$/.test(family)) return 'tech'
  if (/\.(com|macao)$|-zh$|^wdr$|^rfi/.test(family)) return 'news'
  return 'reviews'
}

// ------------------------------------------------------------------ builders

function buildWmt23(): Dataset {
  const out = execFileSync(evalPython(), ['-m', 'sacrebleu', '-t', 'wmt23', '-l', 'zh-en', '--echo', 'src', 'ref', 'docid'], {
    encoding: 'utf8',
    maxBuffer: 64 << 20,
  })
  const rows = out
    .trim()
    .split('\n')
    .map((l, i) => {
      const [src, ref, docid] = l.split('\t')
      return { i, src: src.trim(), ref: ref.trim(), docid }
    })
  const byDoc = new Map<string, typeof rows>()
  for (const r of rows) byDoc.set(r.docid, [...(byDoc.get(r.docid) ?? []), r])
  const usable = rows.filter((r) => r.src.length >= 6 && r.ref.length >= 6)
  const picked = sample(usable, SIZES.wmt23).sort((a, b) => a.i - b.i)
  const examples: Example[] = picked.map((r) => {
    const doc = byDoc.get(r.docid)!
    const k = doc.findIndex((d) => d.i === r.i)
    return {
      id: `wmt23-${r.i}`,
      src: r.src,
      ref: r.ref,
      genre: wmtGenre(r.docid),
      context: { preceding: doc.slice(Math.max(0, k - PRECEDING), k).map((d) => d.src), following: doc.slice(k + 1, k + 1 + FOLLOWING).map((d) => d.src) },
    }
  })
  return { name: 'wmt23', examples }
}

function belebeleDir(): string {
  const root = process.env.HF_HOME ? join(process.env.HF_HOME, 'hub') : join(homedir(), '.cache/huggingface/hub')
  const snaps = join(root, 'datasets--facebook--belebele/snapshots')
  if (!existsSync(snaps)) throw new Error(`Belebele not in the HF cache (${snaps}); download facebook/belebele zho_Hans + eng_Latn first`)
  const snap = readdirSync(snaps)[0]
  return join(snaps, snap, 'data')
}

function buildFlores(): Dataset {
  const dir = belebeleDir()
  const load = (f: string) => readFileSync(join(dir, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { link: string; question_number: number; flores_passage: string })
  const en = new Map(load('eng_Latn.jsonl').map((r) => [`${r.link}|${r.question_number}`, r.flores_passage]))
  const seen = new Set<string>()
  const passages: Array<{ key: string; src: string; ref: string }> = []
  for (const r of load('zho_Hans.jsonl')) {
    const ref = en.get(`${r.link}|${r.question_number}`)
    if (!ref || seen.has(ref)) continue
    seen.add(ref)
    passages.push({ key: r.link, src: r.flores_passage.trim(), ref: ref.trim() })
  }
  const examples: Example[] = sample(passages, SIZES.flores).map((p, i) => ({ id: `flores-${i}`, src: p.src, ref: p.ref, genre: /wikinews|news/i.test(p.key) ? 'news' : /wikijunior|junior/i.test(p.key) ? 'junior' : /voyage/i.test(p.key) ? 'voyage' : 'other' }))
  return { name: 'flores', examples }
}

function buildRagtrans(): Dataset {
  const dir = process.env.RAGTRANS_DIR ?? join(homedir(), 'dev/contextual-translation-dataset/ragtrans_data')
  const path = join(dir, 'RAGtrans_en2zh_test.jsonl')
  if (!existsSync(path)) throw new Error(`RAGtrans test split not found at ${path} (set RAGTRANS_DIR)`)
  const rows = readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((l, i) => ({ i, ...(JSON.parse(l) as { src: string; tgt: string; en_doc: string }) }))
  const examples: Example[] = sample(rows, SIZES.ragtrans)
    .sort((a, b) => a.i - b.i)
    .map((r) => ({ id: `ragtrans-${r.i}`, src: r.tgt.trim(), ref: r.src.trim(), genre: 'wiki', context: { doc: r.en_doc.slice(0, DOC_MAX_CHARS) } }))
  return { name: 'ragtrans', examples }
}

// ------------------------------------------------------------------ api

const path = (name: string) => join(DATA_DIR, `${name}.json`)

export function buildDataset(name: DatasetName): Dataset {
  const ds = name === 'wmt23' ? buildWmt23() : name === 'flores' ? buildFlores() : buildRagtrans()
  writeFileSync(path(name), JSON.stringify(ds, null, 1))
  return ds
}

export function loadDataset(name: string): Dataset {
  if (!(DATASETS as readonly string[]).includes(name)) throw new Error(`unknown dataset ${name} (${DATASETS.join(', ')})`)
  if (!existsSync(path(name))) return buildDataset(name as DatasetName)
  return JSON.parse(readFileSync(path(name), 'utf8')) as Dataset
}
