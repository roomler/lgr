import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import ExcelJS from 'exceljs'
import { loginForApp } from './helpers/login'
import { apiDelete, apiGet, apiLogin, apiPost } from './helpers/api'
import { okJson } from './helpers/bills'
import { openSelect } from './helpers/vuetify'

/**
 * The Products page's Import (owner, 2026-12-14, #1225): the Excel file the page's Export writes, edited as a person
 * edits it, back through the Import dialog, which previews what it would change and applies what is ticked.
 *
 * Three articles of this spec's own (`E2E-PI-<stamp>-01..03`): goods with stock in the main warehouse, goods with two
 * price tiers (one follows the purchase price, one is fixed by hand), and a service. A Bulgarian session: the file's
 * headings are Cyrillic, as a shop's are. The file is the Export dialog's own download (its headings, its columns),
 * then these cells are edited with exceljs: the first article's code, unit, min. quantity and stock (its tariff code
 * emptied, which changes nothing), the second's „Цена 2" and category, the third's category (the same new one, made
 * once), and a row with an SKU no article has.
 *
 * What it pins, as the person sees it: the preview's counts, the new category, the unknown SKU, the Stock column's
 * warehouse chosen in the select (the org has three, so the file names none and the dialog starts at "none"), the
 * quantity left unticked until ticked, a tick that survives the preview running again; then the apply with a link to
 * its inventory count. Over the API: exactly the edited fields changed, the stock is the file's, a re-run of the same
 * file changes nothing. `integration/product-import.flow.test.ts` holds every field kind and refusal.
 * Serial: the cases share the articles and the file.
 */
test.describe.configure({ mode: 'serial' })
test.use({ viewport: { width: 1600, height: 900 }, locale: 'bg-BG' })

const stamp = Date.now().toString(36)
const prefix = `E2E-PI-${stamp}`
const pad = (i: number) => String(i).padStart(2, '0')
const skuOf = (n: number) => `${prefix}-${pad(n)}`
const UNKNOWN = skuOf(99)
const NEW_CATEGORY = `E2E Внос ${stamp}`
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

let admin: Awaited<ReturnType<typeof apiLogin>>
let mainWarehouse = ''
const ids: string[] = []
const before: any[] = []
/** The edited file, kept for the re-run. */
let edited: Buffer

const stored = async (i: number) => (await apiGet(admin, `/warehouse/product/${ids[i]}`)).product
async function quantities(i: number): Promise<Record<string, number>> {
  const answer = await apiGet(admin, `/warehouse/stock-level?productId=${ids[i]}&size=100`)
  const levels: any[] = answer.stockLevels ?? answer.items ?? []
  return Object.fromEntries(levels.map((l) => [String(l.warehouseId), Number(l.quantity)]))
}

test.beforeAll(async () => {
  admin = await apiLogin()
  const warehouses: any[] = (await apiGet(admin, '/warehouse/warehouse?size=100')).warehouses ?? []
  mainWarehouse = String((warehouses.find((w) => w.isDefault) ?? warehouses[0])._id)
  expect(warehouses.filter((w) => w.isActive !== false && !w.isExternal).length, 'the seed has more than one warehouse').toBeGreaterThan(1)

  const articles = [
    { code: `A-${stamp}`, tariffCode: '73181595', category: 'General', type: 'goods', unit: 'pcs', minStockLevel: 1, purchasePrice: 2.5, sellingPrice: 4 },
    {
      code: `B-${stamp}`, category: 'General', type: 'goods', unit: 'pcs', purchasePrice: 10, sellingPrice: 15,
      priceTiers: [
        { name: 'Цена 1', percent: 25, finalPrice: 12.5, manualOverride: false },
        { name: 'Цена 2', percent: 100, finalPrice: 20, manualOverride: true },
      ],
    },
    { code: `C-${stamp}`, category: 'General', type: 'service', unit: 'h', purchasePrice: 0, sellingPrice: 30 },
  ]
  for (const [i, a] of articles.entries()) {
    const { product } = await okJson(await apiPost(admin, '/warehouse/product', { sku: skuOf(i + 1), name: `E2E import ${pad(i + 1)} ${stamp}`, taxRate: 20, ...a }))
    ids.push(String(product._id || product.id))
  }
  // The first article's stock: 7 received into the main warehouse.
  const { stockMovement } = await okJson(await apiPost(admin, '/warehouse/movement', {
    type: 'receipt', date: new Date().toISOString(), toWarehouseId: mainWarehouse,
    lines: [{ productId: ids[0], quantity: 7, unitCost: 2.5, totalCost: 17.5 }], totalAmount: 17.5,
  }))
  await okJson(await apiPost(admin, `/warehouse/movement/${stockMovement._id || stockMovement.id}/confirm`, {}))
  for (let i = 0; i < ids.length; i++) before.push(await stored(i))
})

// The articles deactivate; the category the import made goes.
test.afterAll(async () => {
  for (const id of ids) await apiDelete(admin, `/warehouse/product/${id}`).catch(() => null)
  const { productCategories = [] } = await apiGet(admin, `/warehouse/product-category?search=${encodeURIComponent(NEW_CATEGORY)}`).catch(() => ({}))
  for (const c of productCategories.filter((c: any) => c.name === NEW_CATEGORY)) {
    await apiDelete(admin, `/warehouse/product-category/${c._id || c.id}`).catch(() => null)
  }
})

/** The Export dialog's own file of the list's three articles, with these columns; its request names their order. */
async function exportFile(page: any, columns: string[]): Promise<{ columns: string[]; bytes: Buffer }> {
  await page.getByTestId('products-export').click()
  const dialog = page.getByTestId('product-export-dialog')
  await expect(dialog).toBeVisible()
  await dialog.getByTestId('product-export-clear').click()
  for (const key of columns) await dialog.getByTestId(`line-column-${key}`).locator('.v-selection-control').first().click()
  await expect(dialog.getByTestId('product-export-columns-count')).toContainText(String(columns.length))
  const file = page.waitForEvent('download')
  const request = page.waitForRequest((r: any) => r.method() === 'POST' && /\/warehouse\/product\/export$/.test(r.url()))
  await dialog.getByTestId('product-export-download').click()
  const sent = (await request).postDataJSON()
  const done = await file
  await expect(dialog).toHaveCount(0)
  expect(sent).toMatchObject({ scope: 'filter', format: 'xlsx' })
  return { columns: sent.columns, bytes: readFileSync(await done.path()) }
}

/** The file with its cells edited as a person edits them in Excel: by SKU and column key; `null` empties a cell. */
async function editFile(bytes: Buffer, columns: string[], cells: Record<string, Record<string, unknown>>, extraRow: Record<string, unknown>): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(bytes as any)
  const ws = wb.worksheets[0]
  const col = (key: string) => {
    const at = columns.indexOf(key)
    expect(at, `the file has a ${key} column`).toBeGreaterThanOrEqual(0)
    return at + 1
  }
  const found = new Set<string>()
  let last = 0
  ws.eachRow((row, n) => {
    last = n
    const sku = String(row.getCell(col('sku')).value ?? '')
    if (!cells[sku]) return
    found.add(sku)
    for (const [key, value] of Object.entries(cells[sku])) row.getCell(col(key)).value = value as any
  })
  expect([...found].sort(), 'every edited SKU is a row of the file').toEqual(Object.keys(cells).sort())
  const extra = ws.getRow(last + 1)
  for (const [key, value] of Object.entries(extraRow)) extra.getCell(col(key)).value = value as any
  return Buffer.from(await wb.xlsx.writeBuffer())
}

const COLUMNS = ['sku', 'code', 'tariffCode', 'name', 'category', 'type', 'unit', 'stock', 'minStockLevel', 'purchasePrice', 'sellingPrice', 'tier_1', 'tier_2']

test('an exported file, edited, previews what it changes and applies exactly that, the stock as a count', async ({ page }) => {
  await loginForApp(page)
  await page.goto(`/inventory/products?q=${prefix}`)
  await expect(page.locator('.v-data-table').first().locator('tbody tr')).toHaveCount(3, { timeout: 15000 })

  const exported = await exportFile(page, COLUMNS)
  expect([...exported.columns].sort()).toEqual([...COLUMNS].sort())
  edited = await editFile(exported.bytes, exported.columns, {
    [skuOf(1)]: { code: `A2-${stamp}`, tariffCode: null, unit: 'kg', minStockLevel: 5, stock: 12 },
    [skuOf(2)]: { tier_2: 22, category: NEW_CATEGORY },
    [skuOf(3)]: { category: NEW_CATEGORY },
  }, { sku: UNKNOWN, code: 'nobody' })

  await page.getByTestId('products-import').click()
  const dialog = page.getByTestId('product-import-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId('product-import-apply')).toBeDisabled()
  // Choosing the file is what previews it.
  await dialog.getByTestId('product-import-file').locator('input[type=file]').setInputFiles({ name: 'products.xlsx', mimeType: XLSX, buffer: edited })

  // The counts: the three articles and the unknown row read, three matched, three changing.
  await expect(dialog.getByTestId('product-import-rows')).toHaveText(/:\s*4$/, { timeout: 15000 })
  await expect(dialog.getByTestId('product-import-matched')).toHaveText(/:\s*3$/)
  await expect(dialog.getByTestId('product-import-changed')).toHaveText(/:\s*3$/)
  const changes = (key: string) => dialog.getByTestId(`product-import-changes-${key}`)
  const tick = (key: string) => dialog.getByTestId(`product-import-tick-${key}`)
  for (const [key, n] of Object.entries({ code: 1, tariffCode: 0, category: 2, type: 0, unit: 1, minStockLevel: 1, purchasePrice: 0, sellingPrice: 0, tier_1: 0, tier_2: 1, quantity: 0 })) {
    await expect(changes(key), key).toHaveText(new RegExp(`:\\s*${n}$`))
  }
  // Every field the file carries is ticked but the quantity: a stock change is asked for.
  for (const key of ['code', 'tariffCode', 'category', 'type', 'unit', 'minStockLevel', 'tier_2']) await expect(tick(key).locator('input'), key).toBeChecked()
  await expect(tick('quantity').locator('input')).not.toBeChecked()
  // The name is a column the import does not take, and no heading is unknown.
  await expect(dialog.getByTestId('product-import-field-name')).toHaveCount(0)
  await expect(dialog.getByTestId('product-import-unknown')).toHaveCount(0)
  await expect(dialog.getByTestId('product-import-new-categories')).toContainText(NEW_CATEGORY)
  await expect(dialog.getByTestId('product-import-new-categories').locator('.v-chip')).toHaveCount(1)
  const notFound = dialog.getByTestId('product-import-report-notFound')
  await expect(notFound).toBeVisible()
  await notFound.locator('.v-expansion-panel-title').click()
  await expect(notFound).toContainText(UNKNOWN)

  // The org has three warehouses and the file names none: the Stock column is of none until one is chosen.
  const warehouse = dialog.getByTestId('product-import-warehouse')
  // A select's input holds the chosen item's title.
  await expect(warehouse.locator('input')).toHaveValue(/^Без склад/)
  await expect(dialog.getByTestId('product-import-stock-none')).toBeVisible()
  // A tick the person moved stays through the preview the warehouse runs again.
  await tick('tariffCode').click()
  await expect(tick('tariffCode').locator('input')).not.toBeChecked()
  await openSelect(dialog, /Склад на колона/)
  await page.getByRole('option', { name: 'Main Warehouse' }).click()
  await expect(warehouse.locator('input')).toHaveValue('Main Warehouse')
  const stockRow = dialog.getByTestId(`product-import-stock-${mainWarehouse}`)
  await expect(stockRow).toContainText('Main Warehouse', { timeout: 15000 })
  await expect(stockRow.locator('td').nth(1)).toHaveText('1')
  await expect(stockRow.locator('td').nth(2)).toHaveText('+5')
  await expect(changes('quantity')).toHaveText(/:\s*1$/)
  await expect(tick('tariffCode').locator('input')).not.toBeChecked()
  await expect(tick('code').locator('input')).toBeChecked()
  await expect(tick('quantity').locator('input')).not.toBeChecked()
  await tick('quantity').click()
  await expect(tick('quantity').locator('input')).toBeChecked()

  // (Chrome does not hand a test the body of a multipart request with a file: what the apply asked is read from its result.)
  await dialog.getByTestId('product-import-apply').click()
  await expect(dialog.getByTestId('product-import-done')).toHaveText(/:\s*3$/, { timeout: 30000 })
  await expect(dialog.getByTestId('product-import-done-categories')).toContainText(NEW_CATEGORY)
  await expect(dialog.getByTestId('product-import-done-count')).toHaveCount(1)
  await expect(dialog.getByTestId('product-import-done-count')).toContainText('Main Warehouse')
  const countLink = dialog.getByTestId('product-import-count-link')
  await expect(countLink).toHaveAttribute('href', /\/inventory\/inventory-counts\/[0-9a-f]{24}\/edit$/)
  await expect(dialog.getByTestId('product-import-movement-link')).toHaveAttribute('href', /\/inventory\/movements\/[0-9a-f]{24}$/)
  const countId = /inventory-counts\/([0-9a-f]{24})\//.exec((await countLink.getAttribute('href')) ?? '')![1]
  await dialog.getByTestId('product-import-cancel').click()
  await expect(dialog).toHaveCount(0)

  // Exactly the edited fields changed.
  const [a, b, c] = [await stored(0), await stored(1), await stored(2)]
  const { productCategories = [] } = await apiGet(admin, `/warehouse/product-category?search=${encodeURIComponent(NEW_CATEGORY)}`)
  const made = productCategories.filter((x: any) => x.name === NEW_CATEGORY)
  expect(made).toHaveLength(1)
  const madeId = String(made[0]._id || made[0].id)
  const FIELDS = ['sku', 'name', 'barcode', 'description', 'code', 'tariffCode', 'category', 'categoryId', 'type', 'tags', 'unit', 'minStockLevel', 'maxStockLevel', 'purchasePrice', 'sellingPrice', 'taxRate', 'isActive']
  const pick = (p: any) => Object.fromEntries(FIELDS.map((k) => [k, p[k] ?? null]))
  expect(pick(a)).toEqual({ ...pick(before[0]), code: `A2-${stamp}`, unit: 'kg', minStockLevel: 5 })
  expect(pick(b)).toEqual({ ...pick(before[1]), category: NEW_CATEGORY, categoryId: madeId })
  expect(pick(c)).toEqual({ ...pick(before[2]), category: NEW_CATEGORY, categoryId: madeId })
  expect(a.priceTiers).toEqual(before[0].priceTiers)
  expect(c.priceTiers).toEqual(before[2].priceTiers)
  // „Цена 2" set by hand, as the form sets it: fixed, its margin over the purchase price; „Цена 1" as it was.
  const tier = (p: any, name: string) => p.priceTiers.find((t: any) => t.name === name)
  expect(tier(b, 'Цена 2')).toMatchObject({ finalPrice: 22, manualOverride: true, percent: 120 })
  expect(tier(b, 'Цена 1')).toEqual(tier(before[1], 'Цена 1'))
  expect(b.priceTiers.length).toBe(before[1].priceTiers.length)

  // The stock is the file's, in the warehouse chosen alone, booked by a completed count.
  expect(await quantities(0)).toMatchObject({ [mainWarehouse]: 12 })
  expect(Object.entries(await quantities(0)).filter(([w, q]) => w !== mainWarehouse && q !== 0)).toEqual([])
  const { inventoryCount } = await apiGet(admin, `/warehouse/inventory-count/${countId}`)
  expect(inventoryCount).toMatchObject({ status: 'completed', warehouseId: mainWarehouse })
  expect(inventoryCount.lines).toHaveLength(1)
  expect(inventoryCount.lines[0]).toMatchObject({ productId: ids[0], countedQuantity: 12 })
  // The unknown SKU is reported, never created.
  const unknown = await apiGet(admin, `/warehouse/product?search=${encodeURIComponent(UNKNOWN)}`)
  expect((unknown.products ?? unknown.items ?? []).filter((p: any) => p.sku === UNKNOWN)).toEqual([])
})

test('the same file again changes nothing: a re-run is safe', async ({ page }) => {
  await loginForApp(page)
  await page.goto(`/inventory/products?q=${prefix}`)
  await page.getByTestId('products-import').click()
  const dialog = page.getByTestId('product-import-dialog')
  await dialog.getByTestId('product-import-file').locator('input[type=file]').setInputFiles({ name: 'products.xlsx', mimeType: XLSX, buffer: edited })
  await expect(dialog.getByTestId('product-import-matched')).toHaveText(/:\s*3$/, { timeout: 15000 })
  await expect(dialog.getByTestId('product-import-changed')).toHaveText(/:\s*0$/)
  await expect(dialog.getByTestId('product-import-new-categories')).toHaveCount(0)
  await expect(dialog.getByTestId('product-import-apply')).toBeDisabled()
})
