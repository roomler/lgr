import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import ExcelJS from 'exceljs'
import { loginForApp } from './helpers/login'
import { apiDelete, apiLogin, apiPost } from './helpers/api'
import { okJson } from './helpers/bills'

/**
 * The Products list's Export (owner, 2026-12-10): the ticked articles, everything the filter shows on every page, or
 * every active article, as Excel or PDF, with the columns the person ticks and arranges.
 *
 * Five articles of this spec's own (`E2E-PX-<stamp>-01..05`, found by that prefix; their names sort the same way).
 * What it pins, as the person at the list sees it: two ticked articles come out as exactly those two rows, in the
 * list's order (not the order they were ticked in), under the headings chosen, in the order arranged; the next export
 * starts from those columns; the filter's scope brings every row the list counts, on every page.
 *
 * The limits (a PDF holds 5,000 articles) are proven by `unit/product-export-dialog.test.ts`: no seed comes near them.
 * Serial: the cases share the articles.
 */
test.describe.configure({ mode: 'serial' })
test.use({ viewport: { width: 1600, height: 900 } })

const stamp = Date.now().toString(36)
const prefix = `E2E-PX-${stamp}`
const N = 5
const pad = (i: number) => String(i).padStart(2, '0')
const skuOf = (n: number) => `${prefix}-${pad(n)}`
const nameOf = (n: number) => `E2E export ${pad(n)} ${stamp}`
// Letters in it, so the sheet keeps it as the text it is.
const barcodeOf = (n: number) => `BC${stamp}${pad(n)}`

let admin: Awaited<ReturnType<typeof apiLogin>>
const products: string[] = []

test.beforeAll(async () => {
  admin = await apiLogin()
  for (let i = 1; i <= N; i++) {
    const { product } = await okJson(await apiPost(admin, '/warehouse/product', {
      sku: skuOf(i), name: nameOf(i), barcode: barcodeOf(i), category: 'General', type: 'goods', unit: 'pcs',
      purchasePrice: 2.5, sellingPrice: 4, taxRate: 20,
    }))
    products.push(product._id || product.id)
  }
})

// The articles deactivate; the browser's remembered columns go with its context.
test.afterAll(async () => {
  for (const id of products) await apiDelete(admin, `/warehouse/product/${id}`).catch(() => null)
})

async function openList(page: any) {
  await page.goto(`/inventory/products?q=${prefix}`)
  const table = page.locator('.v-data-table').first()
  await expect(table.locator('tbody tr')).toHaveCount(N, { timeout: 15000 })
  return table
}
const rowOf = (table: any, n: number) => table.locator('tbody tr').filter({ hasText: skuOf(n) })
const tickRow = (table: any, n: number) => rowOf(table, n).locator('.v-selection-control').first().click()

/** A cell as the text it shows: ExcelJS gives rich text and formulas as objects. */
function cellText(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'object') {
    const o = v as any
    if (Array.isArray(o.richText)) return o.richText.map((r: any) => r.text).join('')
    if ('text' in o) return String(o.text)
    if ('result' in o) return String(o.result)
  }
  return String(v)
}

/** Every row of the first sheet, empty ones too, as text. The whole buffer: ExcelJS's stream reader corrupts Cyrillic. */
async function sheetRows(download: any): Promise<string[][]> {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(readFileSync(await download.path()) as any)
  const rows: string[][] = []
  workbook.worksheets[0].eachRow({ includeEmpty: true }, (row) => {
    rows.push(((row.values as unknown[]) ?? []).slice(1).map(cellText))
  })
  return rows
}

/** The table under the heading row: that row holds the chosen headings and nothing else; the rows run to an empty one. */
function tableUnder(rows: string[][], headings: string[]): string[][] {
  const at = rows.findIndex((r) => headings.every((h, i) => r[i] === h))
  expect(at, `a heading row ${JSON.stringify(headings)} in ${JSON.stringify(rows.slice(0, 10))}`).toBeGreaterThanOrEqual(0)
  expect(rows[at].filter(Boolean)).toEqual(headings)
  const body: string[][] = []
  for (const r of rows.slice(at + 1)) {
    if (!r.some(Boolean)) break
    body.push(r.slice(0, headings.length))
  }
  return body
}

async function download(page: any, dialog: any) {
  const file = page.waitForEvent('download')
  const request = page.waitForRequest((r: any) => r.method() === 'POST' && /\/warehouse\/product\/export$/.test(r.url()))
  await dialog.getByTestId('product-export-download').click()
  const sent = (await request).postDataJSON()
  const done = await file
  expect(done.suggestedFilename()).toMatch(/\.xlsx$/)
  // It closes when the file is there.
  await expect(dialog).toHaveCount(0)
  return { sent, rows: await sheetRows(done) }
}

test('two ticked articles, the columns arranged, then the whole filter: rows, order and headings as asked', async ({ page }) => {
  await loginForApp(page)
  const table = await openList(page)

  // Ticked out of order: the file keeps the list's order, not the order of the ticks.
  await tickRow(table, 4)
  await tickRow(table, 2)
  await expect(page.getByTestId('selection-count')).toContainText('2')

  await page.getByTestId('products-export').click()
  const dialog = page.getByTestId('product-export-dialog')
  await expect(dialog).toBeVisible()
  // What is ticked is what it offers first; Excel is the default.
  await expect(dialog.getByTestId('product-export-scope-selected').locator('input')).toBeChecked()
  await expect(dialog.getByTestId('product-export-scope-selected')).toContainText('(2)')
  await expect(dialog.getByTestId('product-export-scope-filter')).toContainText(`(${N})`)
  // Every active article is counted with one question to the server: a number, not "…".
  await expect(dialog.getByTestId('product-export-scope-all')).toContainText(/\(\d/)
  await expect(dialog.getByTestId('product-export-format-xlsx').locator('input')).toBeChecked()

  // Three columns: SKU, Name and the Barcode the grid does not show, then Name moved to the front.
  const column = (key: string) => dialog.getByTestId(`line-column-${key}`)
  const listed = dialog.getByTestId('product-export-columns').locator('.v-list-item[data-testid^="line-column-"]')
  await dialog.getByTestId('product-export-clear').click()
  await expect(dialog.getByTestId('product-export-download')).toBeDisabled()
  await expect(dialog.getByTestId('product-export-no-columns')).toBeVisible()
  for (const key of ['sku', 'name', 'barcode']) await column(key).locator('.v-selection-control').first().click()
  await expect(dialog.getByTestId('product-export-columns-count')).toContainText('3')
  for (let i = 0; i < 40 && (await listed.first().getAttribute('data-testid')) !== 'line-column-name'; i++) {
    await column('name').getByTestId('line-column-up').click()
  }
  await expect(listed.first()).toHaveAttribute('data-testid', 'line-column-name')
  const titleOf = async (key: string) => (await column(key).locator('.v-list-item-title').innerText()).trim()
  const headings = [await titleOf('name'), await titleOf('sku'), await titleOf('barcode')]
  // The extra column's heading is a word of the app's, not a key.
  expect(headings[2]).toBe('Barcode')

  const first = await download(page, dialog)
  expect(first.sent).toMatchObject({ scope: 'selected', format: 'xlsx', columns: ['name', 'sku', 'barcode'] })
  // The ticked ids alone, and no filter: a filter there would mean "all that match".
  expect([...first.sent.productIds].sort()).toEqual([products[1], products[3]].sort())
  expect(first.sent.filter).toBeUndefined()
  expect(tableUnder(first.rows, headings)).toEqual([
    [nameOf(2), skuOf(2), barcodeOf(2)],
    [nameOf(4), skuOf(4), barcodeOf(4)],
  ])

  // The next export starts from the columns of this one, in their order (the unticked ones sit beside their neighbours
  // in the catalogue, as in the grid's own column picker).
  await page.getByTestId('products-export').click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId('product-export-columns-count')).toContainText('3')
  await expect(listed.nth(0)).toHaveAttribute('data-testid', 'line-column-name')
  const ticked = await listed.evaluateAll((rows) => rows
    .filter((r) => (r.querySelector('input[type="checkbox"]') as HTMLInputElement | null)?.checked)
    .map((r) => r.getAttribute('data-testid')))
  expect(ticked).toEqual(['line-column-name', 'line-column-sku', 'line-column-barcode'])

  // The filter, every page: as many rows as the list counts, in its order.
  // A v-radio is its own selection control: the test id is on it.
  await dialog.getByTestId('product-export-scope-filter').click()
  await expect(dialog.getByTestId('product-export-scope-filter').locator('input')).toBeChecked()
  const second = await download(page, dialog)
  expect(second.sent).toMatchObject({ scope: 'filter', columns: ['name', 'sku', 'barcode'] })
  expect(second.sent.productIds).toBeUndefined()
  expect(second.sent.filter).toMatchObject({ search: prefix })
  const all = tableUnder(second.rows, headings)
  expect(all).toHaveLength(N)
  expect(all.map((r) => r[1])).toEqual(Array.from({ length: N }, (_, i) => skuOf(i + 1)))
})
