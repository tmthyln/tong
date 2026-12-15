import { test, expect } from '@playwright/test'

// The dictionary search modes against the local D1 dictionary. Needs
// CC-CEDICT loaded (Settings → Dictionary); ranking assertions also need the
// frequency data (Settings → Character Structure). Skips when the data is missing.
test.describe('dictionary search', () => {
  test.beforeEach(async ({ request }) => {
    const stats = await (await request.get('/api/dictionary/stats')).json() as { entries: number; wordFrequencies: number; decompositions: number }
    test.skip(!stats.entries || !stats.wordFrequencies || !stats.decompositions, 'dictionary data not loaded locally')
  })

  test('basic: pinyin and English readings, query in the URL', async ({ page }) => {
    await page.goto('/dictionary')
    const box = page.getByPlaceholder(/shui3/)
    await box.fill('fan')
    await expect(page).toHaveURL(/q=fan/)
    await expect(page.getByText('Understood as')).toBeVisible()
    await expect(page.getByText(/^Pinyin/).first()).toBeVisible()
    await expect(page.getByText('English meaning').first()).toBeVisible()

    await box.fill('water')
    await expect(page.locator('.entry-card').first().locator('.hw-primary')).toHaveText(/^(水)$/)
  })

  test('basic: no single entry offers Advanced, which splits the phrase', async ({ page }) => {
    await page.goto('/dictionary?mode=basic&q=' + encodeURIComponent('我爱你'))
    await page.getByRole('button', { name: /split it with Advanced/i }).click()
    await expect(page).toHaveURL(/mode=advanced/)
    const best = page.locator('.v-card.best .tile.word .tile-head')
    await expect(best).toHaveText(['我', '爱', '你'])
  })

  test('advanced: pinyin and English slots; a word opens its entries', async ({ page }) => {
    await page.goto('/dictionary?mode=advanced&q=woaini')
    await expect(page.locator('.v-card.best .tile.word .tile-head')).toHaveText(['我', '爱', '你'])
    await page.goto('/dictionary?mode=advanced&q=' + encodeURIComponent('喝[water]'))
    const tiles = page.locator('.v-card.best .tile.word')
    await expect(tiles.locator('.tile-head')).toHaveText(['喝', '水'])
    await tiles.nth(1).click()
    await expect(page.locator('.v-card.best .detail .entry-card').first()).toContainText('water')
  })

  test('structure: template slots, radical picker, character detail', async ({ page }) => {
    await page.goto('/dictionary?mode=structure&p=' + encodeURIComponent('⿰??'))
    // Typing a character fills the slot (it becomes a chip), so the next empty slot is first again.
    await page.getByPlaceholder('any').first().fill('女')
    await expect(page).toHaveURL(/p=%E2%BF%B0%E5%A5%B3/)
    await page.getByPlaceholder('any').first().fill('子')
    await expect(page).toHaveURL(/p=%E2%BF%B0%E5%A5%B3%E5%AD%90/)
    await expect(page.locator('.char-cell .cell-char')).toHaveText(['好'])
    await page.locator('.char-cell').first().click()
    await expect(page.getByText('Made of')).toBeVisible()

    await page.goto('/dictionary?mode=structure')
    await page.getByRole('button', { name: 'Choose…' }).click()
    await page.getByPlaceholder('水, 氵, water or 85').fill('氵')
    await page.getByPlaceholder('水, 氵, water or 85').press('Enter')
    await expect(page).toHaveURL(/r=85/)
    await expect(page.locator('.char-cell').first()).toBeVisible()
  })

  test('Back returns from a followed cross-reference and a tab switch', async ({ page }) => {
    await page.goto('/dictionary?mode=advanced&q=' + encodeURIComponent('图书馆'))
    await page.locator('.v-card.best .tile.word').first().click()
    await page.getByRole('button', { name: /Words with/ }).click()
    await expect(page).toHaveURL(/mode=basic/)
    await page.goBack()
    await expect(page).toHaveURL(/mode=advanced/)
    await expect(page.locator('.v-card.best .tile.word .tile-head').first()).toHaveText('图书馆')

    await page.getByRole('tab', { name: /Structure/ }).click()
    await expect(page).toHaveURL(/mode=structure/)
    await page.goBack()
    await expect(page).toHaveURL(/mode=advanced/)
    await expect(page.getByPlaceholder(/woaini/)).toHaveValue('图书馆')
  })
})

// Search by meaning (#17). The AI and vector endpoints are stubbed, so these run
// without the meaning index or Workers AI; only the dictionary itself is needed.
test.describe('dictionary: search by meaning', () => {
  const entry = (id: number, simplified: string, traditional: string, pinyin: string, definitions: string[], source: string) =>
    ({ id, simplified, traditional, pinyin, definitions, freq: 10, source })

  test.beforeEach(async ({ request, page }) => {
    const stats = await (await request.get('/api/dictionary/stats')).json() as { entries: number }
    test.skip(!stats.entries, 'dictionary data not loaded locally')
    await page.route('**/api/dictionary/meaning?**', async (route) => {
      const q = new URL(route.request().url()).searchParams.get('q') ?? ''
      const kind = new URL(route.request().url()).searchParams.get('kind')
      const results = kind === 'idiom'
        ? [entry(3, '杞人忧天', '杞人憂天', 'Qi3 ren2 you1 tian1', ['fig. to entertain groundless fears (idiom)'], 'ai')]
        : [
            entry(1, '妻管严', '妻管嚴', 'qi1 guan3 yan2', ['henpecked male'], 'ai'),
            entry(2, '怕老婆', '怕老婆', 'pa4 lao3 po5', ['henpecked'], 'ai'),
            entry(4, '惧', '懼', 'ju4', ['to fear'], 'related'),
          ]
      await route.fulfill({ json: { query: q, mode: 'describe', results, degraded: false, indexed: true } })
    })
  })

  test('Meaning tab: results, Related section, filters in the URL', async ({ page }) => {
    await page.goto('/dictionary?mode=meaning')
    await page.getByPlaceholder(/afraid of his wife/).fill('someone who is afraid of his wife')
    await expect(page.locator('.entry-card .hw-primary').first()).toHaveText(/妻管(严|嚴)/)
    await expect(page.getByRole('button', { name: /Related \(1\)/ })).toBeVisible()
    await expect(page.getByText(/checked against CC-CEDICT/).last()).toBeVisible()
    await page.getByText('Idioms', { exact: true }).click()
    await expect(page).toHaveURL(/k=idiom/)
    await expect(page.locator('.entry-card .hw-primary')).toHaveText([/杞人(忧|憂)天/])
  })

  test('Basic offers search by meaning and carries the English over', async ({ page }) => {
    await page.goto('/dictionary?mode=basic&q=' + encodeURIComponent('en:cheerful'))
    await page.getByRole('button', { name: /Search by meaning/ }).first().click()
    await expect(page).toHaveURL(/mode=meaning/)
    await expect(page.getByPlaceholder(/afraid of his wife/)).toHaveValue('cheerful')
    await page.goBack()
    await expect(page).toHaveURL(/mode=basic/)
  })

  test('entry cards show Similar words; a chip looks the word up', async ({ page }) => {
    await page.route('**/api/dictionary/entry/*/similar**', (route) => route.fulfill({
      json: { indexed: true, results: [{ ...entry(9, '开心', '開心', 'kai1 xin1', ['to feel happy'], 'related'), score: 0.8 }] },
    }))
    await page.goto('/dictionary?mode=basic&q=' + encodeURIComponent('高兴'))
    await page.getByRole('button', { name: 'Similar words' }).first().click()
    const chip = page.locator('.similar-chip').first()
    await expect(chip).toContainText('to feel happy')
    await chip.click()
    await expect(page).toHaveURL(/q=%E5%BC%80%E5%BF%83/)
  })
})
