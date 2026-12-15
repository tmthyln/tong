import { test, expect } from '@playwright/test'

// The three dictionary search modes against the local D1 dictionary. Needs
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
