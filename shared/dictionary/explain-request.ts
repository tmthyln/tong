// What Explain is told about a Define result (server/lib/dictionary/define.ts):
// the entry that fits first, and the word / senses / gloss / phrase parts it was
// resolved to. Shared by the reader's popup (DefinePopup.vue) and eval/explain.

export interface ExplainEntryLike {
  id: number
  traditional: string
  simplified: string
  pinyin: string
  definitions: string[]
}

export interface DefineResultLike<E extends ExplainEntryLike = ExplainEntryLike> {
  entries: E[]
  parts: Array<{ text: string; entries: E[] }> | null
  context: Array<{ text: string; entries: E[] }> | null
  ai?: { word: string; entryId: number | null; senses: number[]; gloss: string | null; split?: boolean }
  aiEntry?: E
}

export interface ExplainRequest {
  entries: ExplainEntryLike[]
  resolved: {
    word?: string
    split?: boolean
    senses?: string[]
    gloss?: string
    /** id 0: text no entry covers. */
    parts?: ExplainEntryLike[]
  }
}

/** The entry the AI settled on, wherever it came from (the selection's, a context word's, or its own lookup). */
export function pickedEntry<E extends ExplainEntryLike>(res: DefineResultLike<E>): E | null {
  const id = res.ai?.entryId
  if (id == null) return null
  const all = [...res.entries, ...(res.context ?? []).flatMap((p) => p.entries), ...(res.aiEntry ? [res.aiEntry] : [])]
  return all.find((e) => e.id === id) ?? null
}

export function explainRequest(res: DefineResultLike): ExplainRequest {
  const top = pickedEntry(res)
  const entries = [...(top ? [top] : []), ...res.entries.filter((e) => e.id !== top?.id)]
  const phrase = !entries.length && res.parts?.length ? res.parts : null
  const ai = res.ai
  return {
    entries: phrase ? phrase.flatMap((p) => p.entries.slice(0, 1)) : entries,
    resolved: {
      word: ai?.word,
      split: ai?.split,
      senses: top && ai?.senses.length ? ai.senses.map((i) => top.definitions[i]!).filter(Boolean) : undefined,
      gloss: ai && ai.entryId == null && !ai.split && ai.gloss ? ai.gloss : undefined,
      parts: phrase
        ? phrase.map((p) => p.entries[0] ?? { id: 0, traditional: p.text, simplified: p.text, pinyin: '', definitions: [] })
        : undefined,
    },
  }
}
