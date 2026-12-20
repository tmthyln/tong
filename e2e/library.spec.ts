import { test, expect, type Page } from '@playwright/test'

// Library page usability (dogfooding round, 2026-12-19). The library API is
// mocked so the tests can use a library larger than the local one, and never
// change real data.

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

function doc(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `第${id}章 标题`,
    original_doc_filename: `book_${id}.md`,
    original_doc_mimetype: 'text/markdown',
    date_uploaded: '2026-12-01T00:00:00.000Z',
    date_last_accessed: null,
    extracted_doc_char_count: 1000 + id,
    extracted_doc_unique_char_count: 300,
    parent_id: id <= 3 ? 1 : null,
    processing_status: 'ready',
    ...overrides,
  }
}

// 25 documents: more than one page of the API's default size (20).
const DOCS = Array.from({ length: 25 }, (_, i) =>
  doc(i + 1, i === 4 ? { original_doc_mimetype: DOCX, title: 'Word notes' } : {})
)

const TREE = [
  {
    id: 'group-1',
    name: '测试之书',
    type: 'folder',
    groupType: 'book',
    children: DOCS.slice(0, 3).map((d) => ({
      id: `doc-${d.id}`,
      name: d.title,
      type: 'document',
      documentId: d.id,
      charCount: d.extracted_doc_char_count,
    })),
  },
  ...DOCS.slice(3).map((d) => ({
    id: `doc-${d.id}`,
    name: d.title,
    type: 'document',
    documentId: d.id,
    charCount: d.extracted_doc_char_count,
  })),
]

const FOLDERS = [
  { id: 1, name: '测试之书', parentId: null, groupType: 'book', knowledgeScopeId: null },
  { id: 2, name: 'Other shelf', parentId: null, groupType: 'collection', knowledgeScopeId: null },
]

async function mockLibrary(page: Page) {
  const patches: unknown[] = []
  await page.route('**/api/library**', async (route) => {
    const url = new URL(route.request().url())
    const method = route.request().method()
    if (url.pathname === '/api/library' && method === 'GET') {
      return route.fulfill({ json: { tree: TREE } })
    }
    if (url.pathname === '/api/library/document' && method === 'GET') {
      // Page like the real endpoint: limit (default 20, max 100) + nextToken.
      const limit = Math.min(100, Number(url.searchParams.get('limit') ?? 20))
      const start = Number(url.searchParams.get('nextToken') ?? 0)
      const page = DOCS.slice(start, start + limit)
      const next = start + limit < DOCS.length ? String(start + limit) : null
      return route.fulfill({ json: { documents: page, nextToken: next } })
    }
    if (url.pathname === '/api/library/folder' && method === 'GET') {
      return route.fulfill({ json: { folders: FOLDERS } })
    }
    if (url.pathname.startsWith('/api/library/document/') && method === 'PATCH') {
      patches.push(route.request().postDataJSON())
      return route.fulfill({ json: { success: true } })
    }
    return route.fallback()
  })
  return patches
}

test.describe('library page', () => {
  test('lists every document, not just the first page', async ({ page }) => {
    await mockLibrary(page)
    await page.goto('/library')
    const table = page.getByTestId('documents-table')
    await expect(table.getByText('1-10 of 25')).toBeVisible()

    // The oldest documents are reachable through the filter.
    await page.getByTestId('document-search').locator('input').fill('第25章')
    await expect(table.getByText('1-1 of 1')).toBeVisible()
    await expect(table.getByRole('link', { name: '第25章 标题' })).toBeVisible()
  })

  test('shows titles, folders and readable file types', async ({ page }) => {
    await mockLibrary(page)
    await page.goto('/library')
    const table = page.getByTestId('documents-table')
    await page.getByTestId('document-search').locator('input').fill('Word notes')
    const row = table.locator('tbody tr').first()
    await expect(row.getByRole('link', { name: 'Word notes' })).toBeVisible()
    await expect(row.getByText('book_5.md')).toBeVisible()
    await expect(row.getByText('Word', { exact: true })).toBeVisible()
    await expect(row.getByText('vnd.openxmlformats')).toHaveCount(0)

    await page.getByTestId('document-search').locator('input').fill('第1章')
    await expect(table.locator('tbody tr').first().getByText('测试之书')).toBeVisible()
  })

  test('the move dialog starts at the current folder and never moves by accident', async ({ page }) => {
    const patches = await mockLibrary(page)
    await page.goto('/library')
    await page.getByTestId('document-search').locator('input').fill('第2章')
    await page.getByTestId('documents-table').locator('tbody tr').first().getByTitle('Move to folder').click()

    const dialog = page.getByRole('dialog')
    await expect(dialog.getByTestId('move-current-folder')).toHaveText('Currently in: 测试之书')
    await expect(dialog.getByTestId('move-submit')).toBeDisabled()

    // Clearing the destination means "out of every folder".
    await dialog.getByTestId('move-folder-select').getByRole('button', { name: /clear/i }).click()
    await expect(dialog.getByTestId('move-submit')).toBeEnabled()
    await dialog.getByTestId('move-submit').click()
    await expect(dialog).toBeHidden()
    expect(patches).toEqual([{ folderId: null }])
  })

  test('tree rows have a visible actions button', async ({ page }) => {
    await mockLibrary(page)
    await page.goto('/library')
    await page.getByRole('button', { name: 'Actions for 测试之书' }).click()
    await expect(page.getByText('Upload to Folder')).toBeVisible()
    await expect(page.getByText('Edit Folder')).toBeVisible()
  })

  test('remembers expanded folders across navigation', async ({ page }) => {
    await mockLibrary(page)
    await page.goto('/library')
    const tree = page.getByTestId('library-tree')
    // Click the row's right side: the left nav rail expands on hover over the row's start.
    await tree.getByText('3 documents').click()
    await expect(tree.getByRole('link', { name: '第1章 标题' })).toBeVisible()

    await page.reload()
    await expect(page.getByTestId('library-tree').getByRole('link', { name: '第1章 标题' })).toBeVisible()
  })

  test('polls while a document is still processing', async ({ page }) => {
    let calls = 0
    await page.route('**/api/library**', async (route) => {
      const url = new URL(route.request().url())
      if (url.pathname === '/api/library') return route.fulfill({ json: { tree: [] } })
      if (url.pathname === '/api/library/document') {
        calls++
        const status = calls === 1 ? 'processing' : 'ready'
        return route.fulfill({ json: { documents: [doc(1, { parent_id: null, processing_status: status })], nextToken: null } })
      }
      return route.fallback()
    })
    await page.goto('/library')
    const table = page.getByTestId('documents-table')
    await expect(table.getByText('Processing')).toBeVisible()
    await expect(table.getByText('Ready')).toBeVisible({ timeout: 10_000 })
  })
})

test.describe('failed processing', () => {
  test('marks a failed document, says which step failed, and retries extraction', async ({ page }) => {
    const reingested: string[] = []
    let retried = false
    await page.route('**/api/library**', async (route) => {
      const url = new URL(route.request().url())
      if (url.pathname === '/api/library') return route.fulfill({ json: { tree: [] } })
      if (url.pathname === '/api/library/document') {
        const failedExtraction = doc(1, {
          parent_id: null,
          title: 'Scanned chapter',
          processing_status: retried ? 'pending' : 'failed',
          processing_failures: retried ? [] : [{ kind: 'document_stored', error: 'Unsupported mimetype: application/zip' }],
        })
        const failedLater = doc(2, {
          parent_id: null,
          title: 'Half done',
          processing_status: 'failed',
          processing_failures: [{ kind: 'chunk_embedding', error: '3 of 9 chunk embeddings rejected' }],
        })
        return route.fulfill({ json: { documents: [failedExtraction, failedLater], nextToken: null } })
      }
      if (url.pathname.endsWith('/reingest')) {
        reingested.push(url.pathname)
        retried = true
        return route.fulfill({ status: 202, json: { documentId: 1, workflowId: 'wf' } })
      }
      return route.fallback()
    })

    await page.goto('/library')
    const table = page.getByTestId('documents-table')
    await expect(table.getByTestId('status-failed')).toHaveCount(2)

    const halfDone = table.locator('tbody tr', { hasText: 'Half done' })
    await halfDone.getByTestId('status-failed').hover()
    await expect(page.getByText('Embedding failed: 3 of 9 chunk embeddings rejected')).toBeVisible()
    // Only a failed extraction can be retried from scratch.
    await expect(halfDone.getByTestId('retry-ingest')).toHaveCount(0)

    const scanned = table.locator('tbody tr', { hasText: 'Scanned chapter' })
    await scanned.getByTestId('retry-ingest').click()
    await expect(page.getByText('Processing “Scanned chapter” again.')).toBeVisible()
    await expect(scanned.getByText('Pending')).toBeVisible()
    expect(reingested).toEqual(['/api/library/document/1/reingest'])
    await page.screenshot({ path: 'test-results/library-failed-status.png' })
  })
})
