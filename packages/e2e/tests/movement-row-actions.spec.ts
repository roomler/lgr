import { test, expect, type Locator, type Page } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { apiGet, apiLogin, apiPost } from './helpers/api'
import { openSelect } from './helpers/vuetify'
import { rowOf } from './helpers/row-actions'

/**
 * Owner, 2026-12-09: a row of the movements list offers what the movement's page offers. Its ⋮ reads the movement
 * when it opens (`GET /warehouse/movement/:id`, the page's own read) and lists the page's buttons less its form's own,
 * by the one rule both ask (`movement-actions.ts`). Each does what the page's button does: the same bill and invoice
 * with their supplier and customer questions, the same revert question, and Edit opens the page editing the movement.
 * Owner, 2026-12-10: less the print too, which is the row's own printer button (`movement-print.spec.ts`).
 *
 * Every test makes its own article, contacts and movements, and finds its row by the movement's number.
 */

interface World {
  session: Awaited<ReturnType<typeof apiLogin>>
  stamp: string
  warehouseId: string
  productId: string
}

const idOf = (doc: any) => String(doc._id || doc.id)
const today = () => new Date().toISOString().slice(0, 10)

async function post(w: Pick<World, 'session'>, path: string, body: unknown = {}) {
  const res = await apiPost(w.session, path, body)
  const json = await res.json()
  expect(res.ok, `POST ${path}: ${res.status} ${JSON.stringify(json).slice(0, 300)}`).toBe(true)
  return json
}

async function world(tag: string): Promise<World> {
  const session = await apiLogin()
  const stamp = `${tag}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  const warehouses = (await apiGet(session, '/warehouse/warehouse?size=100')).warehouses || []
  const warehouseId = idOf(warehouses.find((x: any) => x.isDefault) || warehouses[0])
  const { product } = await post({ session }, '/warehouse/product', {
    sku: `E2E-RA-${stamp}`, name: `E2E row actions ${stamp}`, category: 'Test', type: 'goods', unit: 'pcs', sellingPrice: 2, purchasePrice: 1, taxRate: 20,
  })
  return { session, stamp, warehouseId, productId: idOf(product) }
}

async function contact(w: World, type: 'supplier' | 'customer') {
  const companyName = `E2E RA ${type} ${w.stamp}`
  const { contact: made } = await post(w, '/invoicing/contact', { type, companyName })
  return { id: idOf(made), companyName }
}

/** A movement of the world's article, confirmed unless `draft`: its id and number. */
async function movement(w: World, body: Record<string, unknown>, opts: { quantity?: number; draft?: boolean } = {}) {
  const quantity = opts.quantity ?? 5
  const { stockMovement } = await post(w, '/warehouse/movement', {
    date: today(), lines: [{ productId: w.productId, quantity, unitCost: 1, totalCost: quantity }], totalAmount: quantity, ...body,
  })
  const id = idOf(stockMovement)
  if (!opts.draft) await post(w, `/warehouse/movement/${id}/confirm`)
  return { id, number: stockMovement.movementNumber as string }
}

const movementOf = async (w: World, id: string) => (await apiGet(w.session, `/warehouse/movement/${id}`)).stockMovement

/** The list, searched down to the movement's own row. */
async function listRow(page: Page, number: string): Promise<Locator> {
  await page.goto(`/inventory/movements?q=${encodeURIComponent(number)}`)
  const row = rowOf(page, number)
  await expect(row).toHaveCount(1)
  return row
}

/** The row's ⋮, opened, once the movement's read has answered. ⚠ The menu is an overlay at the end of `<body>`. */
async function openMenu(row: Locator): Promise<Locator> {
  const page = row.page()
  await row.getByTestId('row-actions').click()
  const list = page.getByTestId('row-actions-list').filter({ visible: true }).last()
  await expect(list).toBeVisible()
  await expect(list.getByTestId('row-actions-loading')).toHaveCount(0)
  return list
}

/** What the open menu offers, by its items' keys (`row-action-<key>`), in order. */
const offered = (list: Locator) =>
  list.locator('[data-testid^="row-action-"]').evaluateAll(els => els.map(e => (e.getAttribute('data-testid') || '').replace('row-action-', '')))

test.describe('a movements list row offers its page\'s actions (owner, 2026-12-09)', () => {
  test('a completed receipt: the page\'s buttons, in their words and order, less its print', async ({ page }) => {
    const w = await world('same')
    const supplier = await contact(w, 'supplier')
    const r = await movement(w, { type: 'receipt', toWarehouseId: w.warehouseId, contactId: supplier.id })
    await loginForApp(page)

    // The words as written: a button's are drawn in capitals, which `innerText` would read.
    await page.goto(`/inventory/movements/${r.id}`)
    const buttons = page.locator('.form-actions-bar .form-action')
    await expect(buttons.first()).toBeVisible()
    const onPage = (await buttons.allTextContents()).map(s => s.trim())
    expect(onPage).toHaveLength(4)
    expect(onPage[3]).toBe('Print Stock Movement')

    // The row prints from its own printer button; its menu does not repeat it.
    const row = await listRow(page, r.number)
    await expect(row.getByTestId('movement-print')).toHaveAccessibleName('Print Stock Movement')
    const list = await openMenu(row)
    expect(await offered(list)).toEqual(['incoming-invoice', 'edit-booked', 'revert'])
    expect((await list.locator('.v-list-item-title').allTextContents()).map(s => s.trim())).toEqual(onPage.slice(0, 3))
  })

  test('a draft keeps its Confirm and Delete, and no menu', async ({ page }) => {
    const w = await world('draft')
    const d = await movement(w, { type: 'receipt', toWarehouseId: w.warehouseId }, { draft: true })
    await loginForApp(page)
    const row = await listRow(page, d.number)
    await expect(row.getByTestId('movement-confirm')).toBeVisible()
    await expect(row.getByTestId('movement-delete')).toBeVisible()
    await expect(row.getByTestId('movement-print')).toBeVisible()
    await expect(row.getByTestId('row-actions')).toHaveCount(0)
  })

  test('„Входяща фактура" on a receipt naming no supplier asks for one, then makes its bill', async ({ page }) => {
    const w = await world('bill')
    const supplier = await contact(w, 'supplier')
    const r = await movement(w, { type: 'receipt', toWarehouseId: w.warehouseId })
    await loginForApp(page)

    const list = await openMenu(await listRow(page, r.number))
    await list.getByTestId('row-action-incoming-invoice').click()
    const dialog = page.getByTestId('bill-supplier-dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByTestId('bill-supplier-confirm')).toBeDisabled()
    await openSelect(dialog, /Supplier/)
    await dialog.getByRole('combobox', { name: /Supplier/ }).fill(supplier.companyName)
    await page.getByRole('option').filter({ hasText: supplier.companyName }).first().click()
    await dialog.getByTestId('bill-supplier-confirm').click()

    await page.waitForURL(/\/invoicing\/bills\/[0-9a-f]{24}\/edit/)
    const billId = /\/bills\/([0-9a-f]{24})\/edit/.exec(page.url())![1]
    await expect(page.getByTestId('bill-receipts')).toContainText(r.number)
    const after = await movementOf(w, r.id)
    expect([after.contactId, after.bill?.id]).toEqual([supplier.id, billId])
  })

  test('„Фактура" on a dispatch no document holds makes its invoice', async ({ page }) => {
    const w = await world('sale')
    const customer = await contact(w, 'customer')
    await movement(w, { type: 'receipt', toWarehouseId: w.warehouseId }, { quantity: 10 })
    const d = await movement(w, { type: 'dispatch', fromWarehouseId: w.warehouseId, contactId: customer.id }, { quantity: 3 })
    await loginForApp(page)

    const list = await openMenu(await listRow(page, d.number))
    expect(await offered(list)).toEqual(['sales-invoice', 'edit-booked', 'revert'])
    await list.getByTestId('row-action-sales-invoice').click()

    await page.waitForURL(/\/invoicing\/invoices\/[0-9a-f]{24}\/edit/)
    const invoiceId = /\/invoices\/([0-9a-f]{24})\/edit/.exec(page.url())![1]
    await expect(page.getByTestId('invoice-dispatches')).toContainText(d.number)
    expect((await movementOf(w, d.id)).sale?.id).toBe(invoiceId)
  })

  test('Edit opens the movement\'s page editing it, once: the address drops the ask', async ({ page }) => {
    const w = await world('edit')
    const supplier = await contact(w, 'supplier')
    const r = await movement(w, { type: 'receipt', toWarehouseId: w.warehouseId, contactId: supplier.id })
    await loginForApp(page)

    const list = await openMenu(await listRow(page, r.number))
    await list.getByTestId('row-action-edit-booked').click()
    await expect(page).toHaveURL(new RegExp(`/inventory/movements/${r.id}$`))
    await expect(page.getByTestId('movement-booked-editing')).toBeVisible()
    await expect(page.getByTestId('movement-booked-save')).toBeVisible()
    await expect(page.getByTestId('movement-edit-booked')).toHaveCount(0)

    // Cancel loads it as it is: read only, with its Edit again. A reload does not edit it.
    await page.getByTestId('movement-booked-cancel').click()
    await expect(page.getByTestId('movement-booked-editing')).toHaveCount(0)
    await expect(page.getByTestId('movement-edit-booked')).toBeVisible()
    await page.reload()
    await expect(page.getByTestId('movement-edit-booked')).toBeVisible()
    await expect(page.getByTestId('movement-booked-editing')).toHaveCount(0)
  })

  test('Revert asks first, takes the movement back, and the list is read again', async ({ page }) => {
    const w = await world('revert')
    const r = await movement(w, { type: 'receipt', toWarehouseId: w.warehouseId })
    await loginForApp(page)

    const row = await listRow(page, r.number)
    const list = await openMenu(row)
    await list.getByTestId('row-action-revert').click()
    const dialog = page.getByTestId('revert-dialog')
    await expect(dialog).toContainText(r.number)
    const reread = page.waitForResponse(res => res.request().method() === 'GET' && /\/warehouse\/movement\?/.test(res.url()))
    await dialog.getByTestId('revert-confirm').click()
    await expect(dialog).toBeHidden()
    await reread

    expect((await movementOf(w, r.id)).reversedBy).toBeTruthy()
    // Taken back, its page offers a reverted movement its print alone, which the row has as its own button: the menu
    // says there is nothing to do, rather than vanish under the pointer.
    const after = await openMenu(row)
    expect(await offered(after)).toEqual([])
    await expect(after.getByTestId('row-actions-none')).toHaveText('Nothing to do here')
    await expect(row.getByTestId('movement-print')).toBeVisible()
  })
})
