import { describe, it, expect, vi } from 'vitest'
import { resolveDocumentCoreference } from './coreference'
import { promoteDocumentToScope } from './scope-promotion'
import { createSqliteD1, fixtures } from './testing/sqlite-d1'
import type { ChatRequest, LlmClient } from './extraction/llm'

function setup() {
  const { db, d1 } = createSqliteD1()
  const doc = fixtures.document(db)
  const c0 = fixtures.chunk(db, doc, 0, '劉備字玄德，涿郡人也。玄德與關羽結義。')
  const c1 = fixtures.chunk(db, doc, 1, '玄德曰：「雲長何在？」關羽至。張飛。')
  const ids = {
    liubei: fixtures.mentions(db, doc, c0, '劉備', 'PERSON'),
    xuande: [...fixtures.mentions(db, doc, c0, '玄德', 'PERSON'), ...fixtures.mentions(db, doc, c1, '玄德', 'PERSON')],
    guanyu: [...fixtures.mentions(db, doc, c0, '關羽', 'PERSON'), ...fixtures.mentions(db, doc, c1, '關羽', 'PERSON')],
    yunchang: fixtures.mentions(db, doc, c1, '雲長', 'PERSON'),
    zhangfei: fixtures.mentions(db, doc, c1, '張飛', 'PERSON'),
  }
  const env = { DB: d1, AI: { run: vi.fn() } } as unknown as Env
  const parentOf = (id: number) => (db.prepare('SELECT parent_id FROM extracted_entity WHERE id = ?').get(id) as { parent_id: number | null }).parent_id
  const docEntities = () => db.prepare(`SELECT id, label, entity_type FROM extracted_entity WHERE scope = 'document' ORDER BY id`).all() as Array<{ id: number; label: string; entity_type: string }>
  return { db, doc, env, ids, parentOf, docEntities }
}

function client(content: string | Error, requests: ChatRequest[] = []): LlmClient {
  return {
    async chat(req) {
      requests.push(req)
      if (content instanceof Error) throw content
      return { model: req.model, content, finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, neurons: 0 }, latencyMs: 0 }
    },
  }
}

describe('resolveDocumentCoreference', () => {
  it('sends one call over distinct surface forms and parents alias groups', async () => {
    const s = setup()
    const requests: ChatRequest[] = []
    // Forms in first-occurrence order: 1 劉備, 2 玄德, 3 關羽, 4 雲長, 5 張飛
    const result = await resolveDocumentCoreference(s.doc, s.env, {
      client: client('{"groups":[{"ids":[1,2],"label":"劉備"},{"ids":[3,4],"label":"關羽"}]}', requests),
    })
    expect(requests).toHaveLength(1)
    expect(requests[0].messages[1].content).toContain('2 | PERSON | ×3 | 玄德\n')
    expect(result).toEqual({ documentEntities: 3, chunkEntitiesLinked: 8, errors: [], vetoed: [] })
    const ents = s.docEntities()
    expect(ents.map((e) => e.label)).toEqual(['劉備', '關羽', '張飛'])
    for (const id of [...s.ids.liubei, ...s.ids.xuande]) expect(s.parentOf(id)).toBe(ents[0].id)
    for (const id of [...s.ids.guanyu, ...s.ids.yunchang]) expect(s.parentOf(id)).toBe(ents[1].id)
    // A name mentioned once is still an entity.
    expect(s.parentOf(s.ids.zhangfei[0])).toBe(ents[2].id)
  })

  it('is idempotent', async () => {
    const s = setup()
    const c = client('{"groups":[{"ids":[1,2],"label":"劉備"}]}')
    await resolveDocumentCoreference(s.doc, s.env, { client: c })
    await resolveDocumentCoreference(s.doc, s.env, { client: c })
    expect(s.docEntities().map((e) => e.label)).toEqual(['劉備', '關羽', '雲長', '張飛'])
  })

  it('falls back to identical-text grouping when the model fails', async () => {
    const s = setup()
    const result = await resolveDocumentCoreference(s.doc, s.env, { client: client(new Error('down')) })
    expect(result.errors).toHaveLength(1)
    // Every distinct name becomes an entity; nothing is merged across names.
    expect(s.docEntities().map((e) => e.label)).toEqual(['劉備', '玄德', '關羽', '雲長', '張飛'])
  })

  it('updates more than 100 mentions of one entity (D1 parameter cap)', async () => {
    const { db, d1 } = createSqliteD1()
    const doc = fixtures.document(db)
    const chunk = fixtures.chunk(db, doc, 0, '唐三。'.repeat(150))
    const ids = fixtures.mentions(db, doc, chunk, '唐三', 'PERSON')
    const result = await resolveDocumentCoreference(doc, { DB: d1 } as unknown as Env, { client: client('{"groups":[]}') })
    expect(result.chunkEntitiesLinked).toBe(150)
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM extracted_entity WHERE parent_id IS NOT NULL AND id IN (${ids.join(',')})`).get() as { n: number }).n
    expect(n).toBe(150)
  })

  it('never merges a person with a non-person', async () => {
    const { db, d1 } = createSqliteD1()
    const doc = fixtures.document(db)
    const chunk = fixtures.chunk(db, doc, 0, '唐三来自唐门，唐门是他的家。唐三笑了。')
    const tangsan = fixtures.mentions(db, doc, chunk, '唐三', 'PERSON')
    const tangmen = fixtures.mentions(db, doc, chunk, '唐门', 'ORGANIZATION')
    // Forms: 1 唐三, 2 唐门 — the model puts the sect under the person.
    const result = await resolveDocumentCoreference(doc, { DB: d1 } as unknown as Env, { client: client('{"groups":[{"ids":[1,2],"label":"唐三"}]}') })
    expect(result.vetoed).toHaveLength(1)
    const parent = (id: number) => (db.prepare('SELECT parent_id FROM extracted_entity WHERE id = ?').get(id) as { parent_id: number }).parent_id
    expect(parent(tangsan[0])).not.toBe(parent(tangmen[0]))
  })

  // Regression (production scope 1, 2026-12-16): the model, seeing names
  // without context, put all 64 mentions of 大师 in chapter 9 under 唐三 (and
  // 大师 under 老杰克 in chapters 4 and 5), although 大师 is his own scope entity.
  describe('against the knowledge scope', () => {
    const noGroups = client('{"groups":[]}')
    async function scopeWith(chapters: Array<{ text: string; names: Array<[string, string]>; groups?: string }>) {
      const { db, d1 } = createSqliteD1()
      const env = { DB: d1 } as unknown as Env
      const scope = fixtures.scope(db)
      for (const ch of chapters) {
        const doc = fixtures.document(db, scope)
        const chunk = fixtures.chunk(db, doc, 0, ch.text)
        for (const [text, type] of ch.names) fixtures.mentions(db, doc, chunk, text, type)
        await resolveDocumentCoreference(doc, env, { client: ch.groups ? client(ch.groups) : noGroups })
        await promoteDocumentToScope(doc, scope, env)
      }
      const target = fixtures.document(db, scope)
      const chunk = fixtures.chunk(db, target, 0, '大师看着唐三。唐三道：“大师，小三明白了。”大师点头。')
      const ids = {
        dashi: fixtures.mentions(db, target, chunk, '大师', 'PERSON'),
        tangsan: fixtures.mentions(db, target, chunk, '唐三', 'PERSON'),
        xiaosan: fixtures.mentions(db, target, chunk, '小三', 'PERSON'),
      }
      const parent = (id: number) => (db.prepare('SELECT parent_id FROM extracted_entity WHERE id = ?').get(id) as { parent_id: number }).parent_id
      return { db, env, target, ids, parent }
    }
    const separate = { text: '大师说：“唐三，大师在此。”唐三。', names: [['大师', 'PERSON'], ['唐三', 'PERSON']] as Array<[string, string]> }

    it('keeps two names apart when the other documents hold them as separate entities', async () => {
      const s = await scopeWith([separate, separate])
      // Forms in first-occurrence order: 1 大师, 2 唐三, 3 小三.
      const result = await resolveDocumentCoreference(s.target, s.env, { client: client('{"groups":[{"ids":[1,2,3],"label":"唐三"}]}') })
      expect(result.vetoed).toEqual(['scope: 唐三 (4 vs 0) and 大师 (4 vs 0) are separate entities elsewhere'])
      // 大师 has its own document entity; the nickname still joins 唐三.
      expect(s.parent(s.ids.dashi[0])).not.toBe(s.parent(s.ids.tangsan[0]))
      expect(s.parent(s.ids.xiaosan[0])).toBe(s.parent(s.ids.tangsan[0]))
      const labels = s.db.prepare(`SELECT label FROM extracted_entity WHERE scope = 'document' AND source_document_id = ? ORDER BY label`).all(s.target) as Array<{ label: string }>
      expect(labels.map((l) => l.label)).toEqual(['唐三', '大师'])
    })

    it('lets the model join a nickname the scope mostly joins already', async () => {
      // As in production: 小三 stands alone in two chapters (so it has its own
      // scope entity) but is under 唐三 in three, more often than not.
      const alone = { text: '小三。唐三。', names: [['小三', 'PERSON'], ['唐三', 'PERSON']] as Array<[string, string]> }
      const joined = { ...alone, groups: '{"groups":[{"ids":[1,2],"label":"唐三"}]}' }
      const s = await scopeWith([alone, joined, joined, joined, alone])
      const own = s.db.prepare(`SELECT COUNT(*) AS n FROM extracted_entity WHERE scope = 'scope' AND label = '小三'`).get() as { n: number }
      expect(own.n).toBe(1)
      const result = await resolveDocumentCoreference(s.target, s.env, { client: client('{"groups":[{"ids":[2,3],"label":"唐三"}]}') })
      expect(result.vetoed).toEqual([])
      expect(s.parent(s.ids.xiaosan[0])).toBe(s.parent(s.ids.tangsan[0]))
    })

    it('does not consult other knowledge scopes', async () => {
      const s = await scopeWith([separate, separate])
      s.db.prepare('UPDATE document SET knowledge_scope_id = NULL WHERE id = ?').run(s.target)
      await resolveDocumentCoreference(s.target, s.env, { client: client('{"groups":[{"ids":[1,2],"label":"唐三"}]}') })
      expect(s.parent(s.ids.dashi[0])).toBe(s.parent(s.ids.tangsan[0]))
    })
  })
})
