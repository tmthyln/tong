import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent } from 'cloudflare:workers'
import {
  JIEBA_DICT_URL, UNIHAN_ZIP_URL, JSON_INSERT_ROWS,
  INSERT_WORD_FREQ_SQL, INSERT_CHAR_INFO_SQL, TRADITIONAL_FREQ_SQL, INSERT_CHAR_READING_SQL,
  parseJiebaDict, parseUnihanIrg, extractUnihanIrg, computeReadingShares, type CharRow,
} from '../lib/char-data'

// Loads the ranking and character data dictionary search uses:
//   dictionary_word_freq  ← jieba dict.txt (~350k words)
//   char_info             ← Unihan strokes / radicals (~100k chars) + summed char frequency
//   char_reading          ← reading shares per character, from CEDICT entries × word frequency
// Parsed data is staged in R2 so each insert step stays small and retryable.

const WORDS_PER_STEP = 40_000
const CHARS_PER_STEP = 25_000

interface Params { jobId: string }

export class RefreshCharDataWorkflow extends WorkflowEntrypoint<Env, Params> {
  async run(event: WorkflowEvent<Params>, step: WorkflowStep) {
    const { jobId } = event.payload
    const prefix = `char-data-refresh/${jobId}`
    const setJob = (fields: string, ...binds: (string | number)[]) =>
      this.env.DB.prepare(`UPDATE char_data_refresh_job SET ${fields} WHERE id = ?`).bind(...binds, jobId).run()

    try {
      const { wordSteps, totalWords } = await step.do('fetch-frequencies', async () => {
        const res = await fetch(JIEBA_DICT_URL)
        if (!res.ok) throw new Error(`jieba dict fetch failed: ${res.status}`)
        const { words, charFreq, particles } = parseJiebaDict(await res.text())
        const wordSteps = Math.ceil(words.length / WORDS_PER_STEP)
        await Promise.all([
          this.env.DOCUMENTS.put(`${prefix}/char-freq.json`, JSON.stringify(charFreq)),
          this.env.DOCUMENTS.put(`${prefix}/particles.json`, JSON.stringify(particles)),
          ...Array.from({ length: wordSteps }, (_, i) =>
            this.env.DOCUMENTS.put(`${prefix}/words-${i}.json`, JSON.stringify(words.slice(i * WORDS_PER_STEP, (i + 1) * WORDS_PER_STEP)))),
        ])
        return { wordSteps, totalWords: words.length }
      })

      const { charSteps, totalChars } = await step.do('fetch-unihan', async () => {
        const res = await fetch(UNIHAN_ZIP_URL)
        if (!res.ok) throw new Error(`Unihan fetch failed: ${res.status}`)
        const rows = parseUnihanIrg(extractUnihanIrg(await res.arrayBuffer()))
        const charSteps = Math.ceil(rows.length / CHARS_PER_STEP)
        await Promise.all(Array.from({ length: charSteps }, (_, i) =>
          this.env.DOCUMENTS.put(`${prefix}/chars-${i}.json`, JSON.stringify(rows.slice(i * CHARS_PER_STEP, (i + 1) * CHARS_PER_STEP)))))
        return { charSteps, totalChars: rows.length }
      })

      await step.do('clear-existing', async () => {
        await this.env.DB.batch([
          this.env.DB.prepare(`DELETE FROM dictionary_word_freq`),
          this.env.DB.prepare(`DELETE FROM char_info`),
        ])
        await setJob(`stage = 'frequencies', total = ?, processed = 0`, totalWords + totalChars)
      })

      for (let i = 0; i < wordSteps; i++) {
        await step.do(`words-${i}`, async () => {
          const obj = await this.env.DOCUMENTS.get(`${prefix}/words-${i}.json`)
          if (!obj) throw new Error(`missing ${prefix}/words-${i}.json`)
          const words: Array<[string, number]> = await obj.json()
          await this.insertJsonRows(INSERT_WORD_FREQ_SQL, words)
          await setJob(`processed = processed + ?`, words.length)
        })
      }

      for (let i = 0; i < charSteps; i++) {
        await step.do(`chars-${i}`, async () => {
          const [charsObj, freqObj] = await Promise.all([
            this.env.DOCUMENTS.get(`${prefix}/chars-${i}.json`),
            this.env.DOCUMENTS.get(`${prefix}/char-freq.json`),
          ])
          if (!charsObj || !freqObj) throw new Error(`missing staged character data (step ${i})`)
          const rows: CharRow[] = await charsObj.json()
          const charFreq: Record<string, number> = await freqObj.json()
          await this.insertJsonRows(INSERT_CHAR_INFO_SQL, rows.map((r) => [...r, charFreq[r[0]] ?? 0]))
          await setJob(`stage = 'characters', processed = processed + ?`, rows.length)
        })
      }

      // Needs CEDICT entries (and the frequencies just loaded) in D1.
      await step.do('reading-shares', async () => {
        const entries: Array<{ simplified: string; traditional: string; pinyin: string; freq: number }> = []
        let lastId = 0
        for (;;) {
          const { results } = await this.env.DB
            .prepare(
              `SELECT e.id, e.simplified, e.traditional, e.pinyin, coalesce(f.freq, 0) AS freq
               FROM dictionary_entry e LEFT JOIN dictionary_word_freq f ON f.word = e.simplified
               WHERE e.id > ? ORDER BY e.id LIMIT 20000`,
            )
            .bind(lastId)
            .all<{ id: number; simplified: string; traditional: string; pinyin: string; freq: number }>()
          if (!results.length) break
          entries.push(...results)
          lastId = results[results.length - 1]!.id
        }
        const particlesObj = await this.env.DOCUMENTS.get(`${prefix}/particles.json`)
        const particles: string[] = particlesObj ? await particlesObj.json() : []
        await this.env.DB.prepare(`DELETE FROM char_reading`).run()
        await this.insertJsonRows(INSERT_CHAR_READING_SQL, computeReadingShares(entries, particles))
      })

      await step.do('traditional-frequencies', async () => {
        await setJob(`stage = 'finishing'`)
        await this.env.DB.prepare(TRADITIONAL_FREQ_SQL).run()
      })

      await step.do('finalize', async () => {
        await setJob(`status = 'completed', completed_at = datetime('now')`)
        const keys = [`${prefix}/char-freq.json`, `${prefix}/particles.json`]
        for (let i = 0; i < wordSteps; i++) keys.push(`${prefix}/words-${i}.json`)
        for (let i = 0; i < charSteps; i++) keys.push(`${prefix}/chars-${i}.json`)
        await this.env.DOCUMENTS.delete(keys)
      })
    } catch (err) {
      await step.do('mark-failed', async () => {
        await setJob(`status = 'failed', completed_at = datetime('now'), error = ?`, err instanceof Error ? err.message : String(err))
      })
      throw err
    }
  }

  private async insertJsonRows(sql: string, rows: unknown[]): Promise<void> {
    const stmts: D1PreparedStatement[] = []
    for (let i = 0; i < rows.length; i += JSON_INSERT_ROWS) {
      stmts.push(this.env.DB.prepare(sql).bind(JSON.stringify(rows.slice(i, i + JSON_INSERT_ROWS))))
    }
    for (let i = 0; i < stmts.length; i += 50) await this.env.DB.batch(stmts.slice(i, i + 50))
  }
}
