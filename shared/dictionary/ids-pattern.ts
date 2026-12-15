// Structural templates for character search (shared by the template builder and the Worker).
//
// A template is an IDS tree whose leaves are either a component character or an
// empty slot (null = anything). As text it is written in IDS order with ? for an
// empty slot: "⿰氵?" (water on the left), "⿱艹⿰??" (grass on top of a left-right pair).

export type TemplateNode =
  | { type: 'op'; operator: string; children: Array<TemplateNode | null> }
  | { type: 'char'; character: string }
  | null

export const IDS_OPERATOR_ARITY: Record<string, number> = {
  '⿰': 2, '⿱': 2, '⿴': 2, '⿵': 2, '⿶': 2, '⿷': 2, '⿸': 2, '⿹': 2, '⿺': 2, '⿻': 2,
  '⿲': 3, '⿳': 3,
}

export const IDS_OPERATOR_LABELS: Record<string, { name: string; slots: string[] }> = {
  '⿰': { name: 'Left · right', slots: ['Left', 'Right'] },
  '⿱': { name: 'Top · bottom', slots: ['Top', 'Bottom'] },
  '⿲': { name: 'Left · middle · right', slots: ['Left', 'Middle', 'Right'] },
  '⿳': { name: 'Top · middle · bottom', slots: ['Top', 'Middle', 'Bottom'] },
  '⿴': { name: 'Full surround', slots: ['Outside', 'Inside'] },
  '⿵': { name: 'Surround, open below', slots: ['Outside', 'Inside'] },
  '⿶': { name: 'Surround, open above', slots: ['Outside', 'Inside'] },
  '⿷': { name: 'Surround, open right', slots: ['Outside', 'Inside'] },
  '⿸': { name: 'Surround from top-left', slots: ['Outside', 'Inside'] },
  '⿹': { name: 'Surround from top-right', slots: ['Outside', 'Inside'] },
  '⿺': { name: 'Surround from bottom-left', slots: ['Outside', 'Inside'] },
  '⿻': { name: 'Overlaid', slots: ['Over', 'Under'] },
}

const SLOT_CHARS = new Set(['?', '？', '_', '＿', '*', '＊'])

/** Parse "⿰氵?" into a template; returns an error message for malformed input. */
export function parseIdsPattern(text: string): { node: TemplateNode; error: string | null } {
  const chars = [...text.replace(/\s+/g, '')]
  if (!chars.length) return { node: null, error: null }
  let pos = 0
  const read = (): TemplateNode => {
    if (pos >= chars.length) throw new Error('The layout needs more parts (type ? for an empty one)')
    const c = chars[pos++]!
    if (SLOT_CHARS.has(c)) return null
    const arity = IDS_OPERATOR_ARITY[c]
    if (arity) {
      const children: TemplateNode[] = []
      for (let i = 0; i < arity; i++) children.push(read())
      return { type: 'op', operator: c, children }
    }
    return { type: 'char', character: c }
  }
  try {
    const node = read()
    if (pos < chars.length) {
      const extra = chars.slice(pos).join('')
      return { node, error: node?.type === 'op' ? `"${extra}" is extra: ${node.operator} already has its parts` : `Start with a layout (⿰, ⿱ …) to combine parts, or put "${text.trim()}" in Contains` }
    }
    return { node, error: null }
  } catch (e) {
    return { node: null, error: e instanceof Error ? e.message : 'Invalid pattern' }
  }
}

export function formatIdsPattern(node: TemplateNode): string {
  if (node === null) return '?'
  if (node.type === 'char') return node.character
  return node.operator + node.children.map(formatIdsPattern).join('')
}

/** Validate an untrusted template (request body). */
export function validateTemplate(node: unknown, depth = 0, count = { n: 0 }): string | null {
  if (node === null) return null
  if (depth > 6) return 'Template too deep (max 6 levels)'
  if (++count.n > 25) return 'Template too large (max 25 parts)'
  if (typeof node !== 'object') return 'Invalid template node'
  const n = node as Record<string, unknown>
  if (n.type === 'char') {
    return typeof n.character === 'string' && [...n.character].length === 1 ? null : 'A component must be a single character'
  }
  if (n.type === 'op') {
    const arity = typeof n.operator === 'string' ? IDS_OPERATOR_ARITY[n.operator] : undefined
    if (!arity) return `Unknown layout operator: ${String(n.operator)}`
    if (!Array.isArray(n.children) || n.children.length !== arity) return `${n.operator} needs ${arity} parts`
    for (const c of n.children) {
      const err = validateTemplate(c, depth + 1, count)
      if (err) return err
    }
    return null
  }
  return 'Invalid template node type'
}

/** True when the template constrains anything (a component, or a layout operator). */
export function templateIsEmpty(node: TemplateNode): boolean {
  return node === null
}
