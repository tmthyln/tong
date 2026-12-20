import { test, expect, type Page, type Route } from '@playwright/test'

// The document page's translation editor (one CodeMirror editor for all passages). The document, the user and the
// translation API are mocked, so nothing real is read or written.

const DOC_ID = 987654
const ME = 'user:e2e'

interface Draft { draftNumber: number; translator: string; dateLastModified: string; content: string }

function chunk(id: number, order: number, content: string, drafts: Draft[]) {
  const latest = drafts.at(-1) ?? null
  return {
    id, order, startIndex: 0, endIndex: content.length, content, charCount: content.length, uniqueCharCount: content.length,
    entities: [],
    translation: latest?.content ?? null,
    translationDraftNumber: latest?.draftNumber ?? null,
    translationTranslator: latest?.translator ?? null,
    translationDateLastModified: latest?.dateLastModified ?? null,
    availableTranslationDrafts: drafts.map((d) => d.draftNumber),
    translationDrafts: drafts.map((d) => ({ draftNumber: d.draftNumber, translator: d.translator, dateLastModified: d.dateLastModified, preview: d.content.slice(0, 120) })),
  }
}

const DRAFTS: Record<number, Draft[]> = {
  1: [{ draftNumber: 1, translator: 'ai:gemma4', dateLastModified: '2026-12-01T00:00:00Z', content: 'The **sect** was famous.' }],
  2: [
    { draftNumber: 1, translator: 'ai:gemma4', dateLastModified: '2026-12-01T00:00:00Z', content: 'He climbed the cliff.' },
    { draftNumber: 2, translator: ME, dateLastModified: '2026-12-02T00:00:00Z', content: 'He scaled the cliff.' },
  ],
  3: [],
}

function documentJson() {
  return {
    id: DOC_ID, title: '编辑器测试', filename: 'editor.md', mimetype: 'text/markdown',
    dateUploaded: '2026-12-01T00:00:00Z', dateLastAccessed: null, dateLastModified: null,
    charCount: 60, uniqueCharCount: 40, parentId: null, knowledgeScopeId: null, extractedContent: '',
    entities: [], relationships: [], chunkRelationships: [],
    chunks: [
      chunk(1, 0, '唐门名声在外。\n\n它很有名，而且历史悠久，门下弟子众多。', DRAFTS[1]!),
      chunk(2, 1, '他爬上了悬崖。', DRAFTS[2]!),
      chunk(3, 2, '风很大。', DRAFTS[3]!),
    ],
  }
}

async function mockPage(page: Page) {
  const puts: Array<{ chunkId: number; content: string; baseDraft: number | null }> = []
  await page.route('**/api/auth/me', (r) => r.fulfill({ json: { userId: ME, userType: 'authenticated' } }))
  await page.route(`**/api/library/document/${DOC_ID}`, (r) => r.fulfill({ json: documentJson() }))
  await page.route(`**/api/library/document/${DOC_ID}/**`, (r) => r.fulfill({ json: [] }))
  await page.route('**/api/aligner/**', (r) => r.fulfill({ status: 404, json: {} }))
  await page.route('**/api/library/chunk/*/translation*', async (route: Route) => {
    const url = new URL(route.request().url())
    const chunkId = Number(url.pathname.split('/')[4])
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON() as { content: string; baseDraft: number | null }
      puts.push({ chunkId, ...body })
      const drafts = DRAFTS[chunkId]!
      const latest = drafts.at(-1)
      const overwrite = latest && latest.translator === ME && body.baseDraft === latest.draftNumber
      const draftNumber = overwrite ? latest.draftNumber : (latest?.draftNumber ?? 0) + 1
      return route.fulfill({ json: { draftNumber, translator: ME, dateLastModified: '2026-12-20T00:00:00Z', created: !overwrite } })
    }
    const n = Number(url.searchParams.get('draft'))
    return route.fulfill({ json: { content: DRAFTS[chunkId]!.find((d) => d.draftNumber === n)?.content ?? '' } })
  })
  await page.addInitScript(() => localStorage.setItem('pref:documentMode', 'translation'))
  await page.goto(`/document/${DOC_ID}`)
  await expect(page.locator('.translation-editor .cm-content')).toBeVisible()
  return { puts }
}

const passageLines = (page: Page, chunkId: number) => page.locator(`.translation-editor .cm-line[data-passage-id="${chunkId}"]`)

test.describe('translation editor', () => {
  test('shows every passage in one editor, markdown rendered, rows lined up with the source', async ({ page }) => {
    await mockPage(page)
    await expect(passageLines(page, 1)).toHaveText(['The sect was famous.'])
    await expect(passageLines(page, 1).locator('.cm-md-strong')).toHaveText('sect')
    await expect(passageLines(page, 2)).toHaveText(['He scaled the cliff.'])
    await expect(page.locator('.cm-passage-placeholder')).toHaveText('Translate passage 3…')
    // the second and third passages start level with their source passages
    for (const id of [2, 3]) {
      const src = await page.locator(`[data-row-inner="${id}"]`).boundingBox()
      const tgt = await passageLines(page, id).first().boundingBox()
      expect(Math.abs(src!.y - tgt!.y)).toBeLessThan(2)
    }
  })

  test('saves an edit to its own passage, building on the latest draft', async ({ page }) => {
    const { puts } = await mockPage(page)
    await passageLines(page, 2).click()
    await page.keyboard.press('End')
    await page.keyboard.type(' Slowly.')
    await expect(page.locator('[data-rail-inner="2"]')).toContainText('Saved', { timeout: 6000 })
    expect(puts).toEqual([{ chunkId: 2, content: 'He scaled the cliff. Slowly.', baseDraft: 2 }])
  })

  test('keeps passage boundaries when everything is selected and deleted', async ({ page }) => {
    await mockPage(page)
    await passageLines(page, 1).click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Delete')
    await expect(page.locator('.cm-passage-placeholder')).toHaveText(['Translate passage 1…', 'Translate passage 2…', 'Translate passage 3…'])
    await page.keyboard.type('Wind.')
    await expect(passageLines(page, 1)).toHaveText(['Wind.'])
    await page.keyboard.press('ControlOrMeta+z')
    await expect(passageLines(page, 2)).toHaveText(['He scaled the cliff.'])
  })

  test('Alt+Down moves to the next passage, and typing there fills the empty passage', async ({ page }) => {
    const { puts } = await mockPage(page)
    await passageLines(page, 2).click()
    await page.keyboard.press('Alt+ArrowDown')
    await page.keyboard.type('The wind was strong.')
    await expect(passageLines(page, 3)).toHaveText(['The wind was strong.'])
    await page.locator('.cm-content').blur()
    await expect.poll(() => puts.map((p) => p.chunkId)).toEqual([3])
    expect(puts[0]).toEqual({ chunkId: 3, content: 'The wind was strong.', baseDraft: null })
  })

  test('compares an earlier draft and restores it as a new draft', async ({ page }) => {
    const { puts } = await mockPage(page)
    await page.locator('[data-rail-inner="2"]').getByRole('button', { name: 'History of passage 2' }).click()
    await page.getByRole('listitem').filter({ hasText: 'Draft 1' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('Passage 2: draft 1 → current text')
    await expect(dialog.locator('del')).toHaveText('climbed')
    await expect(dialog.locator('ins')).toHaveText('scaled')
    await dialog.getByRole('button', { name: 'Restore draft 1' }).click()
    await expect(passageLines(page, 2)).toHaveText(['He climbed the cliff.'])
    await expect.poll(() => puts).toEqual([{ chunkId: 2, content: 'He climbed the cliff.', baseDraft: 1 }])
  })
})
