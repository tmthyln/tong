/**
 * Compare the aligner container (README.md) with the alignments the browser stored in the local database, and time it.
 *   npx esbuild container-aligner/compare.ts --bundle --platform=node --format=esm --outfile=container-aligner/build/compare.mjs
 *   DICT_DB=<local D1 sqlite file> node container-aligner/build/compare.mjs [http://localhost:8099] [--n=43]
 */
import { DatabaseSync } from 'node:sqlite'
import { classifyAlignment } from '../shared/alignment/classify'
import type { ClassifyInput } from '../shared/alignment/types'
import type { TextAlignment } from '../src/aligner/protocol'

const url = process.argv[2] ?? 'http://localhost:8099'
const n = Number(process.argv.find((a) => a.startsWith('--n='))?.slice(4) ?? 1000)
const rows = (new DatabaseSync(process.env.DICT_DB!, { readOnly: true }).prepare(
  'SELECT text_chunk_id AS id, source_text AS src, target_text AS tgt, alignment FROM chunk_alignment WHERE source_text IS NOT NULL ORDER BY text_chunk_id',
).all() as unknown as Array<{ id: number; src: string; tgt: string; alignment: string }>).slice(0, n)

const claims = (src: string, tgt: string, a: Pick<TextAlignment, 'srcWords' | 'tgtWords' | 'links'>) => {
  const inp: ClassifyInput = { srcText: src, tgtText: tgt, srcLang: 'zh', tgtLang: 'en', ...a }
  const c = classifyAlignment(inp)
  return new Set([...c.issues.map((i) => i.message), ...c.groups.filter((g) => g.type === 'omission' || g.type === 'addition').map((g) => `${g.type} ${g.src}|${g.tgt}`)])
}
const key = (l: readonly number[]) => `${l[0]}-${l[1]}`

let sameWords = 0, links = 0, onlyBrowser = 0, onlyServer = 0, claimsB = 0, claimDiff = 0, worst = 0
const ms: number[] = [], cpu: number[] = []
for (const r of rows) {
  const b = JSON.parse(r.alignment) as TextAlignment
  const res = await fetch(`${url}/align`, { method: 'POST', body: JSON.stringify({ src: r.src, tgt: r.tgt }) })
  if (!res.ok) throw new Error(`${r.id}: HTTP ${res.status} ${await res.text()}`)
  const s = (await res.json()) as TextAlignment & { ms: number; cpuMs: number }
  ms.push(s.ms)
  cpu.push(s.cpuMs)
  if (JSON.stringify([s.srcWords, s.tgtWords]) !== JSON.stringify([b.srcWords, b.tgtWords])) {
    const at = s.srcWords.findIndex((w, i) => String(w) !== String(b.srcWords[i]))
    console.log(`  ${r.id}: words differ (source ${b.srcWords.length} vs ${s.srcWords.length}) at “${r.src.slice(...(b.srcWords[at] ?? [0, 0]))}” vs “${r.src.slice(...(s.srcWords[at] ?? [0, 0]))}”`)
    continue
  }
  sameWords++
  const B = new Map(b.links.map((l) => [key(l), l[2]])), S = new Map(s.links.map((l) => [key(l), l[2]]))
  links += B.size
  onlyBrowser += [...B.keys()].filter((k) => !S.has(k)).length
  onlyServer += [...S.keys()].filter((k) => !B.has(k)).length
  for (const [k, p] of B) if (S.has(k)) worst = Math.max(worst, Math.abs(p - S.get(k)!))
  const cb = claims(r.src, r.tgt, b), cs = claims(r.src, r.tgt, s)
  claimsB += cb.size
  claimDiff += [...cb].filter((x) => !cs.has(x)).length + [...cs].filter((x) => !cb.has(x)).length
}
const sorted = [...ms].sort((a, b) => a - b), mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length
console.log(`${rows.length} passages: same words ${sameWords}; links ${links}, only in browser's ${onlyBrowser}, only in server's ${onlyServer}, max confidence difference ${worst.toFixed(3)}; claims ${claimsB}, differing ${claimDiff}`)
console.log(`time per passage: median ${sorted[Math.floor(sorted.length / 2)]} ms, max ${sorted.at(-1)} ms, mean ${mean(ms).toFixed(0)} ms; CPU ${mean(cpu).toFixed(0)} ms`)
