/**
 * Parse a generated article (constrained Markdown) into sections and sentences
 * with their citations and wikilinks.
 *
 *   lead paragraph … [E3][E7]
 *   ## Heading
 *   … [[唐三|Tang San]] joined [[唐门|the Tang Sect]]. [E2]
 *   - list item [E4]
 *   NOTES: remarks for the editor (not part of the article)
 *
 * Sentences keep their raw Markdown (`md`) so the client renders links and
 * citation markers itself; `p` groups sentences into paragraphs / list items.
 */

export interface ParsedSentence {
  /** Paragraph (or list item) index within the section. */
  p: number
  list?: boolean
  md: string
  /** Citation ids in order, deduplicated: 'E3', 'U1'. */
  citations: string[]
  /** Resolved wikilink entity ids. */
  links: number[]
}

export interface ParsedSection {
  ordinal: number
  heading: string | null
  md: string
  sentences: ParsedSentence[]
}

export interface ParsedArticle {
  sections: ParsedSection[]
  notes: string | null
  /** Citation markers that name no known passage / note (dropped from `citations`). */
  invalidCitations: string[]
  /** Wikilink labels that resolved to no entity (rendered as plain text). */
  unresolvedLinks: string[]
}

export const CITATION_RE = /\[((?:E|U)\d+)\]/g
export const WIKILINK_RE = /\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g

/**
 * Canonicalise citation markers models write in other shapes: `[[E16]]`,
 * `[E1, E16]`, `[[E1; U2]]`, `【E3】`, `(E3)` → `[E1][E16]`.
 */
export function normalizeCitations(s: string): string {
  const ids = (inner: string) =>
    inner
      .split(/[\s,;，、；]+/)
      .filter(Boolean)
      .map((id) => `[${id}]`)
      .join('')
  return s
    .replace(/\[\[\s*((?:[EU]\d+[\s,;，、；]*)+)\]\]/g, (_, inner) => ids(inner))
    .replace(/[\[【]\s*((?:[EU]\d+[\s,;，、；]+)+[EU]\d+)\s*[\]】]/g, (_, inner) => ids(inner))
    .replace(/【\s*([EU]\d+)\s*】/g, '[$1]')
    .replace(/[(（]\s*((?:[EU]\d+[\s,;，、；]*)+)[)）]/g, (_, inner) => ids(inner))
}

/** Split off a trailing `NOTES:` block and strip a leading `# Title` line or code fences. */
export function splitNotes(raw: string): { article: string; notes: string | null } {
  let s = normalizeCitations(raw).replace(/^\s*```(?:markdown|md)?\s*\n/i, '').replace(/\n```\s*$/, '')
  s = s.replace(/^\s*#\s+[^\n]*\n/, '')
  const m = /^\s*(?:\*\*)?NOTES:?(?:\*\*)?:?\s*/im.exec(s)
  if (!m) return { article: s.trim(), notes: null }
  return { article: s.slice(0, m.index).trim(), notes: s.slice(m.index + m[0].length).trim() || null }
}

/** Split Markdown text into sections at `## ` headings; the lead is ordinal 0 (heading null). */
export function splitSections(article: string): Array<{ heading: string | null; md: string }> {
  const out: Array<{ heading: string | null; md: string }> = []
  let heading: string | null = null
  let buf: string[] = []
  const flush = () => {
    const md = buf.join('\n').trim()
    if (md || heading !== null) out.push({ heading, md })
    buf = []
  }
  for (const line of article.split('\n')) {
    const h = /^#{2}\s+(.+?)\s*#*\s*$/.exec(line)
    if (h) {
      flush()
      heading = h[1].replace(WIKILINK_RE, (_, l, d) => d ?? l).trim()
    } else buf.push(line)
  }
  flush()
  // Ensure the lead slot exists even when the model opened with a heading.
  if (out.length === 0 || out[0].heading !== null) out.unshift({ heading: null, md: '' })
  return out
}

const TERMINATORS = new Set(['。', '！', '？', '.', '!', '?'])
const CLOSERS = new Set(['”', '’', '"', "'", '」', '』', ')', '）', '*', '_'])

/** Split a paragraph into sentences; citation markers right after a terminator stay with that sentence. */
export function splitSentences(text: string): string[] {
  const out: string[] = []
  let start = 0
  let i = 0
  let depth = 0 // inside [[…]] links, never split
  while (i < text.length) {
    if (text.startsWith('[[', i)) {
      depth++
      i += 2
      continue
    }
    if (depth > 0 && text.startsWith(']]', i)) {
      depth--
      i += 2
      continue
    }
    const ch = text[i]
    if (depth === 0 && TERMINATORS.has(ch)) {
      // ASCII '.' ends a sentence only before whitespace, a closer, a citation or the end (not "3.5", "e.g.x").
      const next = text[i + 1]
      if (ch === '.' && next !== undefined && !/[\s"'”’)\]\[*_]/.test(next)) {
        i++
        continue
      }
      let j = i + 1
      while (j < text.length && (TERMINATORS.has(text[j]) || CLOSERS.has(text[j]))) j++
      // Trailing citations: "… sect. [E3][E4]"
      for (;;) {
        const m = /^\s*\[(?:E|U)\d+\]/.exec(text.slice(j))
        if (!m) break
        j += m[0].length
      }
      out.push(text.slice(start, j).trim())
      start = j
      i = j
      continue
    }
    i++
  }
  const rest = text.slice(start).trim()
  if (rest) out.push(rest)
  return out.filter((s) => s.length > 0)
}

export interface ParseOptions {
  /** Known citation ids (passages + editor notes). */
  validCitations: Set<string>
  /** Resolve a wikilink label to an entity id. */
  resolveLink: (label: string) => number | null
}

export function parseArticle(raw: string, opts: ParseOptions): ParsedArticle {
  const { article, notes } = splitNotes(raw)
  const invalid = new Set<string>()
  const unresolved = new Set<string>()
  const sections: ParsedSection[] = splitSections(article).map((s, ordinal) => {
    const sentences: ParsedSentence[] = []
    // Paragraphs: blank-line separated; list items are their own paragraphs.
    const paragraphs: Array<{ text: string; list: boolean }> = []
    for (const block of s.md.split(/\n\s*\n/)) {
      const lines = block.split('\n').map((l) => l.trim()).filter(Boolean)
      let para: string[] = []
      for (const l of lines) {
        const li = /^[-*•]\s+(.*)$/.exec(l) ?? /^\d+[.)]\s+(.*)$/.exec(l)
        if (li) {
          if (para.length) paragraphs.push({ text: para.join(' '), list: false })
          para = []
          paragraphs.push({ text: li[1], list: true })
        } else if (/^#{3,}\s+/.test(l)) {
          if (para.length) paragraphs.push({ text: para.join(' '), list: false })
          para = []
          paragraphs.push({ text: `**${l.replace(/^#+\s+/, '')}**`, list: false })
        } else para.push(l)
      }
      if (para.length) paragraphs.push({ text: para.join(' '), list: false })
    }
    paragraphs.forEach((para, p) => {
      for (const md of splitSentences(para.text)) {
        const citations: string[] = []
        for (const m of md.matchAll(CITATION_RE)) {
          if (!opts.validCitations.has(m[1])) invalid.add(m[1])
          else if (!citations.includes(m[1])) citations.push(m[1])
        }
        const links: number[] = []
        for (const m of md.matchAll(WIKILINK_RE)) {
          const id = opts.resolveLink(m[1].trim())
          if (id === null) unresolved.add(m[1].trim())
          else if (!links.includes(id)) links.push(id)
        }
        // Drop invalid markers from the stored text so the client never renders a dead citation.
        const clean = md.replace(CITATION_RE, (all, id) => (opts.validCitations.has(id) ? all : '')).replace(/\s+([。.!?！？])/g, '$1').trim()
        if (clean) sentences.push({ p, ...(para.list ? { list: true } : {}), md: clean, citations, links })
      }
    })
    return { ordinal, heading: s.heading, md: s.md, sentences }
  })
  return { sections, notes, invalidCitations: [...invalid], unresolvedLinks: [...unresolved] }
}

/** Plain text of a sentence: links → display text, citations removed, emphasis stripped. */
export function plainText(md: string): string {
  return md
    .replace(WIKILINK_RE, (_, l, d) => (d ?? l).trim())
    .replace(CITATION_RE, '')
    .replace(/\*\*|__|\*|_/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}
