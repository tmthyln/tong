// Structural character search: single characters by shape.
//
// Constraints (all ANDed):
//   template    an IDS layout with component / empty slots ("⿰氵?"), matched at the
//               character's top level (exact) or anywhere in its decomposition (contains)
//   components  characters that must appear anywhere in the decomposition
//   strokes     total stroke count range (Unihan kTotalStrokes)
//   radicals    Kangxi radical numbers (Unihan kRSUnicode)
// A component also matches its positional forms when `variants` is on (水 → 氵 氺).
// Results are dictionary characters by default, most frequent first, with readings
// and a short gloss.

import { validateTemplate, type TemplateNode } from '../../../shared/dictionary/ids-pattern'
import { componentVariants } from '../../../shared/dictionary/radicals'
import { ENTRY_COLUMNS, ENTRY_FROM, fetchDefinitions, isCrossReference, type EntryRow } from './entries'

export interface StructureParams {
  template?: unknown
  /** How the template is anchored: 'exact' = the character's own layout, 'contains' = anywhere. */
  mode?: 'exact' | 'contains'
  components?: string[]
  strokes?: { min?: number | null; max?: number | null }
  radicals?: number[]
  /** Match positional forms of a radical component (水 → 氵 氺). Default true. */
  variants?: boolean
  /** Only characters that have a dictionary entry. Default true. */
  dictionaryOnly?: boolean
  limit?: number
}

export interface StructureChar {
  character: string
  codepoint: string
  strokes: number | null
  radical: number | null
  freq: number
  /** Readings, commonest first (numbered pinyin). */
  pinyin: string[]
  /** First senses of the commonest entry. */
  gloss: string | null
  /** The other script's form, when different (绿 for 綠). */
  variant: string | null
}

export interface StructureResult {
  chars: StructureChar[]
  total: number
  /** Component forms actually searched (after variant expansion), per component. */
  expanded: Record<string, string[]>
  notes: string[]
  error?: string
}

interface Sql { ctes: string[]; binds: (string | number)[] }

function charNodeCondition(alias: string, chars: string[], sql: Sql): string {
  sql.binds.push(JSON.stringify(chars))
  const p = `?${sql.binds.length}`
  // A component is the root node of its own decomposition: an op node for 可, a char node for 口.
  return `(${alias}.id IN (SELECT root_node_id FROM char_ids WHERE character IN (SELECT value FROM json_each(${p})) AND obsolete = 0 AND root_node_id IS NOT NULL)
           OR (${alias}.node_type = 'char' AND ${alias}.character IN (SELECT value FROM json_each(${p}))))`
}

function buildTemplate(node: Exclude<TemplateNode, null>, alias: string, joins: string[], conds: string[], sql: Sql, variants: boolean, expanded: Record<string, string[]>) {
  if (node.type === 'char') {
    const forms = variants ? componentVariants(node.character) : [node.character]
    if (forms.length > 1) expanded[node.character] = forms
    conds.push(charNodeCondition(alias, forms, sql))
    return
  }
  sql.binds.push(node.operator)
  conds.push(`${alias}.node_type = 'op' AND ${alias}.operator = ?${sql.binds.length}`)
  node.children.forEach((child, i) => {
    if (child === null) return
    const link = `l${alias.slice(1)}_${i}`
    const childAlias = `${alias}_${i}`
    joins.push(
      `JOIN char_ids_node_link ${link} ON ${link}.parent_id = ${alias}.id AND ${link}.position = ${i}`,
      `JOIN char_ids_node ${childAlias} ON ${childAlias}.id = ${link}.child_id`,
    )
    buildTemplate(child, childAlias, joins, conds, sql, variants, expanded)
  })
}

export async function structureSearch(env: Env, params: StructureParams): Promise<StructureResult> {
  const variants = params.variants ?? true
  const dictionaryOnly = params.dictionaryOnly ?? true
  const limit = Math.max(1, Math.min(params.limit ?? 300, 1000))
  const out: StructureResult = { chars: [], total: 0, expanded: {}, notes: [] }

  const template = (params.template ?? null) as TemplateNode
  const templateError = validateTemplate(template)
  if (templateError) return { ...out, error: templateError }
  const components = [...new Set((params.components ?? []).flatMap((c) => [...c]).filter((c) => !/\s/.test(c)))].slice(0, 8)
  const num = (v: unknown) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
  const min = num(params.strokes?.min)
  const max = num(params.strokes?.max)
  const radicals = (params.radicals ?? []).map(Number)
  if (radicals.some((n) => !Number.isInteger(n) || n < 1 || n > 214)) return { ...out, error: 'Radical numbers go from 1 to 214' }
  if (!template && !components.length && min === null && max === null && !radicals.length) {
    return { ...out, error: 'Add a component, a layout, a stroke count or a radical' }
  }

  const sql: Sql = { ctes: [], binds: [] }
  const sets: string[] = []

  if (template) {
    const joins: string[] = []
    const conds: string[] = []
    buildTemplate(template, 'n0', joins, conds, sql, variants, out.expanded)
    sql.ctes.push(`t_match(node_id) AS (SELECT DISTINCT n0.id FROM char_ids_node n0 ${joins.join(' ')} WHERE ${conds.join(' AND ')})`)
    if (params.mode === 'exact') {
      sets.push(`SELECT character FROM char_ids WHERE obsolete = 0 AND root_node_id IN (SELECT node_id FROM t_match)`)
    } else {
      sql.ctes.push(`t_anc(node_id) AS (SELECT node_id FROM t_match UNION SELECT l.parent_id FROM char_ids_node_link l JOIN t_anc a ON l.child_id = a.node_id)`)
      sets.push(`SELECT character FROM char_ids WHERE obsolete = 0 AND root_node_id IN (SELECT node_id FROM t_anc)`)
    }
  }

  components.forEach((c, k) => {
    const forms = variants ? componentVariants(c) : [c]
    out.expanded[c] = forms
    sql.binds.push(JSON.stringify(forms))
    const p = `?${sql.binds.length}`
    sql.ctes.push(`c${k}(node_id) AS (
      SELECT root_node_id FROM char_ids WHERE character IN (SELECT value FROM json_each(${p})) AND obsolete = 0 AND root_node_id IS NOT NULL
      UNION SELECT l.parent_id FROM char_ids_node_link l JOIN c${k} a ON l.child_id = a.node_id)`)
    sets.push(`SELECT character FROM char_ids WHERE obsolete = 0 AND root_node_id IN (SELECT node_id FROM c${k})`)
  })

  const where: string[] = []
  if (min !== null) { sql.binds.push(min); where.push(`ci.strokes >= ?${sql.binds.length}`) }
  if (max !== null) { sql.binds.push(max); where.push(`ci.strokes <= ?${sql.binds.length}`) }
  if (radicals.length) { sql.binds.push(JSON.stringify(radicals)); where.push(`ci.radical IN (SELECT value FROM json_each(?${sql.binds.length}))`) }
  if (components.length) {
    // Not the components themselves (or their forms).
    sql.binds.push(JSON.stringify(Object.values(out.expanded).flat()))
    where.push(`x.character NOT IN (SELECT value FROM json_each(?${sql.binds.length}))`)
  }
  if (dictionaryOnly) {
    where.push(`(EXISTS (SELECT 1 FROM dictionary_entry e WHERE e.simplified = x.character)
                 OR EXISTS (SELECT 1 FROM dictionary_entry e WHERE e.traditional = x.character))`)
  }
  // CJK compatibility ideographs (U+F900–FAFF, U+2F800–2FA1F) duplicate unified ones.
  where.push(`unicode(x.character) NOT BETWEEN 63744 AND 64255 AND unicode(x.character) NOT BETWEEN 194560 AND 195103`)
  sql.ctes.push(`cand(character) AS (${sets.length ? sets.join(' INTERSECT ') + (sets.length === 1 ? ' GROUP BY character' : '') : 'SELECT character FROM char_info'})`)

  if ((min !== null || max !== null || radicals.length)) {
    const loaded = await env.DB.prepare(`SELECT count(*) AS n FROM char_info`).first<number>('n')
    if (!loaded) out.notes.push('Stroke and radical data is not loaded yet (Settings → Character Structure → Frequencies, strokes & radicals).')
  }

  sql.binds.push(limit)
  const query = `WITH RECURSIVE ${sql.ctes.join(',\n')}
    SELECT x.character, coalesce(ci.codepoint, '') AS codepoint, ci.strokes, ci.radical,
           coalesce(ci.freq, 0) AS freq, count(*) OVER () AS total
    FROM cand x LEFT JOIN char_info ci ON ci.character = x.character
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY freq DESC, ci.strokes, x.character
    LIMIT ?${sql.binds.length}`
  const { results } = await env.DB.prepare(query).bind(...sql.binds).all<{
    character: string; codepoint: string; strokes: number | null; radical: number | null; freq: number; total: number
  }>()
  out.total = results[0]?.total ?? 0
  if (!results.length) return out

  // Readings and glosses from the dictionary.
  const chars = results.map((r) => r.character)
  const json = JSON.stringify(chars)
  const { results: rows } = await env.DB
    .prepare(`SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM}
              WHERE e.id IN (SELECT id FROM dictionary_entry WHERE simplified IN (SELECT value FROM json_each(?1))
                             UNION SELECT id FROM dictionary_entry WHERE traditional IN (SELECT value FROM json_each(?1)))`)
    .bind(json)
    .all<EntryRow>()
  const defs = await fetchDefinitions(env, rows.map((r) => r.id))
  const byChar = new Map<string, Array<EntryRow & { defs: string[] }>>()
  for (const r of rows) {
    for (const ch of new Set([r.simplified, r.traditional])) {
      const list = byChar.get(ch) ?? []
      list.push({ ...r, defs: defs.get(r.id) ?? [] })
      byChar.set(ch, list)
    }
  }

  out.chars = results.map((r) => {
    const entries = (byChar.get(r.character) ?? []).sort((a, b) =>
      Number(isCrossReference(a.defs)) - Number(isCrossReference(b.defs)) ||
      Number(/^[A-Z]/.test(a.pinyin)) - Number(/^[A-Z]/.test(b.pinyin)) ||
      b.freq - a.freq)
    const main = entries[0]
    const other = main ? (main.simplified === r.character ? main.traditional : main.simplified) : null
    return {
      character: r.character,
      codepoint: r.codepoint || `U+${r.character.codePointAt(0)!.toString(16).toUpperCase()}`,
      strokes: r.strokes,
      radical: r.radical,
      freq: r.freq,
      pinyin: [...new Set(entries.map((e) => e.pinyin.toLowerCase()))].slice(0, 4),
      gloss: main ? main.defs.slice(0, 3).join('; ') : null,
      variant: other && other !== r.character ? other : null,
    }
  })
  return out
}

/** Short English gloss per radical number, from each radical character's commonest entry (水 → "water"). */
export async function radicalGlosses(env: Env): Promise<Record<number, string>> {
  const { RADICALS } = await import('../../../shared/dictionary/radicals')
  const chars = RADICALS.map((r) => r.char)
  const { results } = await env.DB
    .prepare(`SELECT e.simplified, e.traditional, e.pinyin, coalesce(f.freq, 0) AS freq,
                     (SELECT group_concat(definition, '; ') FROM (SELECT definition FROM dictionary_definition d WHERE d.entry_id = e.id ORDER BY sort_order LIMIT 3)) AS defs
              FROM dictionary_entry e LEFT JOIN dictionary_word_freq f ON f.word = e.simplified
              WHERE e.traditional IN (SELECT value FROM json_each(?1)) OR e.simplified IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(chars))
    .all<{ simplified: string; traditional: string; pinyin: string; freq: number; defs: string | null }>()
  const out: Record<number, string> = {}
  RADICALS.forEach((r) => {
    const candidates = results
      .filter((e) => (e.traditional === r.char || e.simplified === r.char) && e.defs && !/^(surname|variant of|old variant|used in)/i.test(e.defs))
      .sort((a, b) => Number(/^[A-Z]/.test(a.pinyin)) - Number(/^[A-Z]/.test(b.pinyin)) || b.freq - a.freq)
    // "radical in Chinese characters (Kangxi radical 85)" notes say nothing useful.
    const defs = candidates[0]?.defs?.split('; ').filter((d) => !/radical/i.test(d)).slice(0, 2).join('; ')
    if (defs) out[r.number] = defs
  })
  return out
}

export interface CharDetail {
  character: string
  codepoint: string
  strokes: number | null
  radical: number | null
  radicalStrokes: number | null
  freq: number
  /** Decompositions (one per regional variant), e.g. "⿰氵可". */
  decompositions: Array<{ ids: string; tags: string | null }>
  /** Distinct direct components across decompositions. */
  components: string[]
}

const IDS_OPS = /[⿰-⿻]/u

export async function charDetail(env: Env, character: string): Promise<CharDetail | null> {
  const [ids, info] = await env.DB.batch([
    env.DB.prepare(`SELECT codepoint, ids_string, tags FROM char_ids WHERE character = ? AND obsolete = 0 ORDER BY id`).bind(character),
    env.DB.prepare(`SELECT codepoint, strokes, radical, radical_strokes, freq FROM char_info WHERE character = ?`).bind(character),
  ]) as [D1Result<{ codepoint: string; ids_string: string | null; tags: string | null }>, D1Result<{ codepoint: string; strokes: number | null; radical: number | null; radical_strokes: number | null; freq: number }>]
  const ci = info.results[0]
  if (!ids.results.length && !ci) return null
  const decompositions = ids.results.filter((r) => r.ids_string).map((r) => ({ ids: r.ids_string!, tags: r.tags }))
  const components = [...new Set(decompositions.flatMap((d) => [...d.ids].filter((c) => !IDS_OPS.test(c) && !/[①-⑳]/u.test(c))))]
  return {
    character,
    codepoint: ci?.codepoint ?? ids.results[0]!.codepoint,
    strokes: ci?.strokes ?? null,
    radical: ci?.radical ?? null,
    radicalStrokes: ci?.radical_strokes ?? null,
    freq: ci?.freq ?? 0,
    decompositions,
    components,
  }
}
