import { test, expect } from '@playwright/test'

// Project Gutenberg import. As with webpage import, the success path is mocked
// at the API boundary (the real route downloads the book and starts one ingest
// workflow per chapter — covered by vitest); validation hits the real route,
// which rejects non-Gutenberg URLs before any fetch or D1 write. Catalog
// search is always mocked (the real route proxies gutenberg.org).
const SEARCH_RESULTS = [
  { id: 23962, title: '西遊記 (Chinese)', author: "Cheng'en Wu", url: 'https://www.gutenberg.org/ebooks/23962' },
  { id: 24264, title: '紅樓夢 (Chinese)', author: 'Xueqin Cao', url: 'https://www.gutenberg.org/ebooks/24264' },
]

const IMPORTED = {
  message: 'Book imported and processing started',
  ebookId: 23962,
  title: '西遊記',
  author: "Cheng'en Wu",
  chapterCount: 100,
  alreadyExists: false,
  folderId: 4242,
  documentIds: Array.from({ length: 100 }, (_, i) => i + 1),
  skippedChapters: 0,
}

test.describe('import from Project Gutenberg', () => {
  let searches: URLSearchParams[]

  test.beforeEach(async ({ page }) => {
    searches = []
    await page.route('**/api/library/gutenberg/search?*', async (route) => {
      const params = new URL(route.request().url()).searchParams
      searches.push(params)
      const q = params.get('q') ?? ''
      const results = q ? SEARCH_RESULTS.filter((r) => r.title.includes(q)) : SEARCH_RESULTS
      await route.fulfill({ json: { query: q, results, nextStart: null } })
    })
  })

  test('lists Chinese books on open, searches, and imports the picked book', async ({ page }) => {
    let requestBody: unknown = null
    await page.route('**/api/library/gutenberg', async (route) => {
      requestBody = route.request().postDataJSON()
      await route.fulfill({ status: 201, json: IMPORTED })
    })

    await page.goto('/library')
    await page.getByTestId('import-gutenberg-button').click()

    const results = page.getByTestId('gutenberg-search-result')
    await expect(results).toHaveCount(2)
    expect(searches[0].get('q')).toBe('')
    expect(searches[0].get('chinese')).toBe('1')
    await expect(page.getByTestId('import-gutenberg-submit')).toBeDisabled()

    await page.getByTestId('gutenberg-search-input').locator('input').fill('西遊')
    await page.getByTestId('gutenberg-search-input').locator('input').press('Enter')
    await expect(results).toHaveCount(1)
    await expect(results.first()).toContainText("Cheng'en Wu · #23962")

    await results.first().click()
    await page.getByTestId('import-gutenberg-submit').click()

    await expect(page.getByText('Imported “西遊記” as 100 chapter documents. Processing started.')).toBeVisible()
    expect(requestBody).toEqual({ url: 'https://www.gutenberg.org/ebooks/23962', knowledgeScopeId: null })
  })

  test('shows when nothing matches and can search all languages', async ({ page }) => {
    await page.goto('/library')
    await page.getByTestId('import-gutenberg-button').click()
    await expect(page.getByTestId('gutenberg-search-result')).toHaveCount(2)

    await page.getByTestId('gutenberg-chinese-only').locator('input').uncheck()
    await expect.poll(() => searches.length).toBe(1) // empty query + all languages: no request
    await page.getByTestId('gutenberg-search-input').locator('input').fill('nothing here')
    await page.getByTestId('gutenberg-search-input').locator('input').press('Enter')
    await expect(page.getByTestId('gutenberg-search-empty')).toBeVisible()
    expect(searches.at(-1)?.get('chinese')).toBe('0')
  })

  test('creates a knowledge scope inline and imports into it', async ({ page }) => {
    // Signed in (public users can't create scopes); scope list and create are mocked.
    await page.route('**/api/auth/me', (route) =>
      route.fulfill({ json: { userId: 'user:e2e', userType: 'authenticated' } })
    )
    let scopes: { id: number; name: string; parentId: number | null; children: never[] }[] = []
    let createdBody: unknown = null
    await page.route('**/api/knowledge-scope', async (route) => {
      if (route.request().method() === 'POST') {
        createdBody = route.request().postDataJSON()
        scopes = [{ id: 77, name: '四大名著', parentId: null, children: [] }]
        await route.fulfill({ status: 201, json: { id: 77, name: '四大名著', parentId: null } })
      } else {
        await route.fulfill({ json: { tree: scopes } })
      }
    })
    let importBody: unknown = null
    await page.route('**/api/library/gutenberg', async (route) => {
      importBody = route.request().postDataJSON()
      await route.fulfill({ status: 201, json: IMPORTED })
    })

    await page.goto('/library')
    await page.getByTestId('import-gutenberg-button').click()
    await page.getByTestId('gutenberg-search-result').first().click()

    const picker = page.getByRole('dialog').getByTestId('scope-picker')
    await picker.locator('input').fill('四大名著')
    await page.getByTestId('scope-picker-create').click()
    await expect(picker.locator('.v-autocomplete__selection')).toHaveText('四大名著')
    expect(createdBody).toEqual({ name: '四大名著' })

    await page.getByTestId('import-gutenberg-submit').click()
    await expect(page.getByText('Imported “西遊記” as 100 chapter documents. Processing started.')).toBeVisible()
    expect(importBody).toEqual({ url: 'https://www.gutenberg.org/ebooks/23962', knowledgeScopeId: 77 })
  })

  test('public users can pick but not create scopes', async ({ page }) => {
    await page.route('**/api/auth/me', (route) => route.fulfill({ json: { userId: 'public', userType: 'public' } }))
    await page.goto('/library')
    await page.getByTestId('import-gutenberg-button').click()
    const picker = page.getByRole('dialog').getByTestId('scope-picker')
    await picker.locator('input').fill('a scope that does not exist')
    await expect(page.getByText('No matching scopes')).toBeVisible()
    await expect(page.getByTestId('scope-picker-create')).toHaveCount(0)
  })

  test('rejects a non-Gutenberg URL via the real API and keeps the dialog open', async ({ page }) => {
    await page.goto('/library')
    await page.getByTestId('import-gutenberg-button').click()

    const dialog = page.getByRole('dialog')
    await expect(dialog.getByText('Import from Project Gutenberg')).toBeVisible()

    await page.getByTestId('gutenberg-tab-url').click()
    await page.getByTestId('import-gutenberg-input').locator('input').fill('https://example.com/ebooks/1')
    await page.getByTestId('import-gutenberg-submit').click()

    await expect(dialog.getByText(/Not a Project Gutenberg URL/)).toBeVisible()
    await expect(dialog).toBeVisible()
  })

  test('submits the book URL and reports the imported chapters', async ({ page }) => {
    let requestBody: unknown = null
    await page.route('**/api/library/gutenberg', async (route) => {
      requestBody = route.request().postDataJSON()
      await route.fulfill({ status: 201, json: IMPORTED })
    })

    await page.goto('/library')
    await page.getByTestId('import-gutenberg-button').click()
    await page.getByTestId('gutenberg-tab-url').click()
    await page.getByTestId('import-gutenberg-input').locator('input').fill('https://gutenberg.org/ebooks/23962')
    const treeRefresh = page.waitForRequest(
      (req) => new URL(req.url()).pathname === '/api/library' && req.method() === 'GET'
    )
    await page.getByTestId('import-gutenberg-submit').click()

    await expect(page.getByText('Imported “西遊記” as 100 chapter documents. Processing started.')).toBeVisible()
    await treeRefresh
    await expect(page.getByRole('dialog')).toBeHidden()
    expect(requestBody).toEqual({ url: 'https://gutenberg.org/ebooks/23962', knowledgeScopeId: null })
  })
})
