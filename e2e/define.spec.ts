import { test, expect } from '@playwright/test'

// The reader's Define popup: dictionary results first, then the AI context step
// (stubbed here: no model calls). Uses the first local document; skips without one.
test.describe('reader: Define', () => {
  let documentId: number | null = null

  test.beforeEach(async ({ request }) => {
    const res = await request.get('/api/library/document?limit=1')
    const data = res.ok() ? await res.json() as { documents?: Array<{ id: number }> } : {}
    documentId = data.documents?.[0]?.id ?? null
    test.skip(documentId == null, 'no local document')
  })

  test('shows dictionary entries, then the entry and sense that fit in context', async ({ page }) => {
    const bodies: Array<{ term: string; before: string; after: string; ai: boolean }> = []
    await page.route('**/api/dictionary/define', async (route) => {
      const body = route.request().postDataJSON() as { term: string; before: string; after: string; ai: boolean }
      bodies.push(body)
      const entries = [
        { id: 1, traditional: body.term, simplified: body.term, pinyin: 'xing2', definitions: ['to walk', 'to go'] },
        { id: 2, traditional: body.term, simplified: body.term, pinyin: 'hang2', definitions: ['row', 'line of business'] },
      ]
      const steps = [{ step: 'headword', outcome: 'hit' }, { step: 'context', outcome: 'hit' }]
      const base = { term: body.term, entries, parts: null, context: null, reasons: ['readings'], needsAi: true, steps }
      if (body.ai) await new Promise((r) => setTimeout(r, 300))
      await route.fulfill({
        json: body.ai
          ? { ...base, ai: { word: body.term, entryId: 2, senses: [1], gloss: null, model: 'stub' }, steps: [...steps, { step: 'ai', outcome: 'hit' }] }
          : base,
      })
    })

    await page.goto(`/document/${documentId}`)
    const chunk = page.locator('.translation-chunk-text').first()
    await expect(chunk).toBeVisible()
    // Select two characters inside the first chunk (after the first one, so there is context on both sides).
    const selected = await chunk.evaluate((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      let n: Node | null
      while ((n = walker.nextNode())) {
        const text = n.textContent ?? ''
        const i = text.search(/\p{Script=Han}{4}/u)
        if (i < 0) continue
        const r = document.createRange()
        r.setStart(n, i + 1)
        r.setEnd(n, i + 3)
        const s = getSelection()!
        s.removeAllRanges()
        s.addRange(r)
        el.closest('.translation-layout')!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
        return r.toString()
      }
      return null
    })
    test.skip(!selected, 'no Chinese text in the first chunk')

    await page.locator('.selection-toolbar').getByRole('button', { name: 'Define' }).click()
    const popup = page.locator('.define-popup')
    await expect(popup.getByText('xing2')).toBeVisible()
    await expect(popup.getByText('Checking the context…')).toBeVisible()
    // The AI's pick moves to the top, marked, with its sense emphasised.
    await expect(popup.getByText('fits here')).toBeVisible()
    await expect(popup.locator('.dict-popup-entry').first()).toContainText('hang2')
    await expect(popup.locator('.dict-popup-entry').first().locator('.define-sense--dim')).toHaveText(/row/)
    await expect(popup.getByLabel('Lookup steps')).toContainText('AI')

    expect(bodies.map((b) => b.ai)).toEqual([false, true])
    expect(bodies[0]!.term).toBe(selected)
    expect(bodies[0]!.before.length + bodies[0]!.after.length).toBeGreaterThan(0)
  })
})
