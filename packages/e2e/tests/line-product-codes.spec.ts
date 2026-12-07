import { test, expect } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { activeContact, apiGet, apiLogin, apiPost } from './helpers/api'
import { okJson } from './helpers/bills'
import { closeColumnPicker } from './helpers/table'

/**
 * The article's codes (owner, 2026-12-07): its Code and its customs Tariff Code are columns of every line grid and of
 * the product dialog, off until a person ticks them. A line stores neither: a cell shows the article's CURRENT codes,
 * read by id in one request (and only while a code column is shown), blank for an article without one.
 */

test.use({ viewport: { width: 1366, height: 900 } })

interface World {
  ean: string
  tariff: string
  withCodes: any
  without: any
  billId: string
  movementId: string
  orderId: string
  internalOrderId: string
}

/** Two articles (one with a 13-digit code and a 10-digit tariff code, one with neither) and a document of each grid for them. */
let made: Promise<World> | undefined
function world(): Promise<World> {
  made ??= (async () => {
    const s = await apiLogin()
    const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
    const ean = `38${String(Date.now()).slice(-8)}${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`
    const tariff = `7318${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`
    const article = async (n: number, codes: Record<string, string>) => (await okJson(await apiPost(s, '/warehouse/product', {
      sku: `E2E-CODE-${stamp}-${n}`, name: `E2E code article ${stamp} ${n}`, category: 'General', type: 'goods', unit: 'pcs',
      purchasePrice: 2.5, sellingPrice: 4, taxRate: 20, ...codes,
    }))).product
    const withCodes = await article(1, { code: ean, tariffCode: tariff })
    const without = await article(2, {})
    const supplier = await activeContact(s, 'supplier')
    const customer = await activeContact(s, 'customer')
    const warehouses = (await apiGet(s, '/warehouse/warehouse?size=100')).warehouses || []
    const warehouse = warehouses.find((w: any) => w.isDefault) || warehouses[0]
    expect(supplier && customer && warehouse, 'the seed has an active supplier, a customer and a warehouse').toBeTruthy()
    const today = new Date().toISOString().slice(0, 10)
    const line = (p: any) => ({ productId: p._id, warehouseId: warehouse._id, description: p.name, quantity: 2, unit: 'pcs', unitPrice: 2.75, taxRate: 20 })

    const { invoice } = await okJson(await apiPost(s, '/invoices', {
      type: 'invoice', direction: 'incoming', contactId: supplier._id, issueDate: today, currency: 'EUR',
      lines: [line(withCodes), line(without)], subtotal: 11, total: 13.2,
    }))
    const { stockMovement } = await okJson(await apiPost(s, '/warehouse/movement', {
      type: 'receipt', date: today, toWarehouseId: warehouse._id, contactId: supplier._id,
      lines: [withCodes, without].map((p) => ({ productId: p._id, quantity: 2, unitCost: 2.5, totalCost: 5 })), totalAmount: 10,
    }))
    const { order } = await okJson(await apiPost(s, '/invoicing/orders', {
      issueDate: today, currency: 'EUR', tags: [],
      supplierGroups: [{ supplierId: supplier._id, lines: [withCodes, without].map((p) => ({
        productId: p._id, description: p.name, quantity: 2, unit: 'pcs', allocations: [{ warehouseId: warehouse._id, quantity: 2 }],
      })) }],
    }))
    const { internalOrder } = await okJson(await apiPost(s, '/invoicing/internal-orders', {
      contactId: customer._id, issueDate: today, requestedDeliveryDate: today,
      lines: [withCodes, without].map((p) => ({ productId: p._id, description: p.name, quantity: 2, unit: 'pcs' })),
    }))
    return {
      ean, tariff, withCodes, without,
      billId: invoice.id || invoice._id,
      movementId: stockMovement._id || stockMovement.id,
      orderId: order._id || order.id,
      internalOrderId: internalOrder._id || internalOrder.id,
    }
  })()
  return made
}

/** The headings of a table, as written (a heading may be drawn in capitals). */
async function headings(table: any): Promise<string[]> {
  const texts: string[] = await table.locator('thead th').evaluateAll((els: Element[]) => els.map((el) => el.textContent || ''))
  return texts.map((t) => t.replace(/\s+/g, ' ').trim())
}

/** Ticks Code and Tariff Code in the grid's column dialog, and closes it. */
async function showCodes(page: any) {
  await page.getByTestId('line-columns-button').first().click()
  const dialog = page.getByTestId('line-column-picker')
  await expect(dialog).toBeVisible()
  for (const key of ['code', 'tariffCode']) {
    const checkbox = dialog.getByTestId(`line-column-${key}`).getByRole('checkbox')
    await expect(checkbox).not.toBeChecked()
    await checkbox.click()
    await expect(checkbox).toBeChecked()
  }
  await dialog.getByRole('button', { name: /^Close$/ }).click()
  await expect(dialog).toBeHidden()
}

/** Code reads whole: on one line, and not cut by the ellipsis. */
async function readsWhole(cell: any) {
  const box = await cell.evaluate((el: HTMLElement) => ({ scroll: el.scrollWidth, client: el.clientWidth, lines: el.getClientRects().length }))
  expect(box.scroll, `not cut: ${JSON.stringify(box)}`).toBeLessThanOrEqual(box.client)
  expect(box.lines).toBe(1)
}

/** The requests for articles by id (`GET /warehouse/product?ids=…`) naming this one. */
function readsOf(page: any, productId: string): string[] {
  const urls: string[] = []
  page.on('request', (r: any) => {
    const url = r.url()
    if (r.method() === 'GET' && /\/warehouse\/product\?/.test(url) && /[?&]ids=/.test(url) && url.includes(productId)) urls.push(url)
  })
  return urls
}

test('a bill: Code and Tariff Code are off until ticked, then show each line\'s article\'s, read in one request', async ({ page }) => {
  const w = await world()
  await loginForApp(page)
  const reads = readsOf(page, w.withCodes._id)
  await page.goto(`/invoicing/bills/${w.billId}/edit`)
  const table = page.locator('.line-table')
  await expect(table.locator('tbody tr').first()).toBeVisible({ timeout: 15000 })
  await page.waitForLoadState('networkidle')
  expect(await headings(table)).not.toContain('Code')
  expect(await headings(table)).not.toContain('Tariff Code')
  await expect(table.getByTestId('line-code')).toHaveCount(0)

  const before = reads.length
  await showCodes(page)
  const heads = await headings(table)
  expect(heads.slice(heads.indexOf('Description'), heads.indexOf('Description') + 3)).toEqual(['Description', 'Code', 'Tariff Code'])

  const rows = table.locator('tbody tr')
  await expect(rows.nth(0).getByTestId('line-code')).toHaveText(w.ean)
  await expect(rows.nth(0).getByTestId('line-tariffCode')).toHaveText(w.tariff)
  // An article without codes: blank.
  await expect(rows.nth(1).getByTestId('line-code')).toHaveText('')
  await expect(rows.nth(1).getByTestId('line-tariffCode')).toHaveText('')
  await readsWhole(rows.nth(0).getByTestId('line-code'))
  await readsWhole(rows.nth(0).getByTestId('line-tariffCode'))
  // Every line's article in ONE request, never one per line.
  expect(reads.length - before, reads.join('\n')).toBe(1)
  expect(reads.at(-1)).toContain(w.without._id)

  // Kept: the next visit shows them at once.
  await page.reload()
  await expect(table.locator('tbody tr').first().getByTestId('line-code')).toHaveText(w.ean, { timeout: 15000 })
})

test('a new invoice: an article found by its code on a line shows its codes', async ({ page }) => {
  const w = await world()
  await loginForApp(page)
  await page.goto('/invoicing/invoices/new')
  const table = page.locator('.line-table')
  await expect(table.locator('tbody tr').first()).toBeVisible({ timeout: 15000 })
  await showCodes(page)

  const input = page.locator('[data-testid="product-field"]').first().locator('input').first()
  await input.click()
  await input.fill(w.ean)
  // The line's own search (`ProductLineDescription`): its hits are its overlay's items.
  const option = page.locator('.pld-overlay .pld-item').filter({ hasText: w.withCodes.name }).first()
  await expect(option).toBeVisible({ timeout: 10000 })
  await option.click()
  const row = table.locator('tbody tr').first()
  await expect(row.getByTestId('line-code')).toHaveText(w.ean)
  await expect(row.getByTestId('line-tariffCode')).toHaveText(w.tariff)
})

test('the product dialog finds an article by its code and offers Tariff Code on its cog', async ({ page }) => {
  const w = await world()
  await loginForApp(page)
  await page.goto('/invoicing/bills/new')
  await page.locator('[data-testid="product-details"]').first().click()
  const picker = page.getByTestId('product-picker')
  await expect(picker).toBeVisible()
  await picker.locator('[data-testid="filter-search"] input').fill(w.ean)
  const rows = picker.locator('.picker-table tbody tr')
  await expect(rows).toHaveCount(1, { timeout: 10000 })
  await expect(rows.first()).toContainText(w.withCodes.sku)
  expect(await headings(picker.locator('.picker-table'))).not.toContain('Tariff Code')

  await picker.getByTestId('product-picker-columns').click()
  const columns = page.getByRole('dialog').filter({ has: page.getByTestId('column-picker-close') })
  for (const title of ['Code', 'Tariff Code']) {
    await columns.locator('.v-list-item').filter({ has: page.locator('.v-list-item-title', { hasText: new RegExp(`^${title}$`) }) }).getByRole('checkbox').click()
  }
  await closeColumnPicker(columns)
  const heads = await headings(picker.locator('.picker-table'))
  expect(heads.indexOf('Tariff Code')).toBe(heads.indexOf('Code') + 1)
  await expect(rows.first().getByTestId('product-code-cell')).toHaveText(w.ean)
  await expect(rows.first().getByTestId('product-tariff-code-cell')).toHaveText(w.tariff)
  await readsWhole(rows.first().getByTestId('product-code-cell'))
})

test('a goods receipt: one column dialog, its codes beside the article, the product columns still there', async ({ page }) => {
  const w = await world()
  await loginForApp(page)
  await page.goto(`/inventory/movements/${w.movementId}`)
  const table = page.locator('table').filter({ has: page.locator('th', { hasText: 'Unit Cost' }) })
  await expect(table.locator('tbody tr').first()).toBeVisible({ timeout: 15000 })
  await showCodes(page)
  const heads = await headings(table)
  expect(heads.slice(0, 4)).toEqual(['Product', 'Code', 'Tariff Code', 'Stock'])
  const rows = table.locator('tbody tr')
  await expect(rows.nth(0).getByTestId('line-code')).toHaveText(w.ean)
  await expect(rows.nth(0).getByTestId('line-tariffCode')).toHaveText(w.tariff)
  await expect(rows.nth(1).getByTestId('line-code')).toHaveText('')
  // Every heading has its cell: the quantity is under „Quantity".
  const qty = heads.indexOf('Quantity')
  await expect(rows.nth(0).locator('td').nth(qty).locator('input')).toHaveValue('2')
  // The total sits under „Total".
  const footer = table.locator('tfoot tr td')
  const spans: number[] = await footer.evaluateAll((tds: Element[]) => tds.map((td) => (td as HTMLTableCellElement).colSpan))
  expect(spans.reduce((a, b) => a + b, 0)).toBe(heads.length)
  expect(spans[0]).toBe(heads.indexOf('Total'))

  // With product update on, the product columns are in the same dialog, and in the grid after the line's.
  await page.locator('.v-chip').filter({ hasText: 'Without product update' }).locator('input[type="checkbox"]').click()
  await expect(table.locator('thead th').filter({ hasText: /^Buying Price$/ })).toHaveCount(1)
  await page.getByTestId('line-columns-button').click()
  const dialog = page.getByTestId('line-column-picker')
  await expect(dialog.getByTestId('line-column-gr:purchasePrice')).toBeVisible()
  await dialog.getByRole('button', { name: /^Close$/ }).click()
})

for (const screen of [
  { name: 'a supplier order', path: (w: World) => `/invoicing/orders/${w.orderId}/edit` },
  { name: 'a customer order', path: (w: World) => `/invoicing/internal-orders/${w.internalOrderId}/edit` },
]) {
  test(`${screen.name}: the tree's line rows show their article's codes, and its totals stay under their columns`, async ({ page }) => {
    const w = await world()
    await loginForApp(page)
    await page.goto(screen.path(w))
    const tree = page.getByTestId('order-tree').first()
    await expect(tree.locator('[data-testid="tree-row"][data-kind="line"]').first()).toBeVisible({ timeout: 15000 })
    const plain = await headings(tree)
    await showCodes(page)
    const heads = await headings(tree)
    // After the article; the tree's own columns as they were (one it can say another way may give its room up).
    expect(heads.slice(0, 3)).toEqual([plain[0], 'Code', 'Tariff Code'])
    expect(heads.slice(3)).toEqual(plain.slice(1).filter((h) => heads.includes(h)))
    const lines = tree.locator('[data-testid="tree-row"][data-kind="line"]')
    await expect(lines.nth(0).getByTestId('line-code')).toHaveText(w.ean)
    await expect(lines.nth(0).getByTestId('line-tariffCode')).toHaveText(w.tariff)
    await expect(lines.nth(1).getByTestId('line-code')).toHaveText('')
    await readsWhole(lines.nth(0).getByTestId('line-code'))
    // Every row spans the table's columns, the totals too.
    const spans: number[][] = await tree.locator('tbody tr').evaluateAll((trs: Element[]) =>
      trs.map((tr) => Array.from(tr.children).map((td) => (td as HTMLTableCellElement).colSpan)))
    for (const row of spans) expect(row.reduce((a, b) => a + b, 0)).toBe(heads.length)
    const totals = tree.getByTestId('tree-totals').locator('td')
    expect(await totals.first().evaluate((td) => (td as HTMLTableCellElement).colSpan)).toBe(3)
  })
}
