import { test, expect, type Locator, type Page } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { activeContact, apiGet, apiLogin, apiPost } from './helpers/api'
import { openSelect } from './helpers/vuetify'
import { rowOf } from './helpers/row-actions'

/**
 * Owner, 2026-12-10: ONE print of a stock movement, „Print Stock Movement", on its row in the movements list and on its
 * page, as on the bill that booked it. It asks which prices the sheet shows before it prints anything: none, one or
 * several, in an order, the prices of the moment the movement happened. One price goes to the server as `&priceLevel=`,
 * several as `&priceLevels=` in their order, and none as `&priceLevels=` with nothing in it (the sheet without prices).
 * The server names the file by the movement's number.
 *
 * Every test makes its own article and movements of it, and finds its row by the movement's number. What the PDF
 * says is the server's (its own tests read it); this holds what the page asks for and what it saves.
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
    sku: `E2E-SMP-${stamp}`, name: `E2E movement print ${stamp}`, category: 'Test', type: 'goods', unit: 'pcs', sellingPrice: 2, purchasePrice: 1, taxRate: 20,
  })
  return { session, stamp, warehouseId, productId: idOf(product) }
}

/** A completed movement of the world's article: its id and number. */
async function movement(w: World, body: Record<string, unknown>, quantity: number) {
  const { stockMovement } = await post(w, '/warehouse/movement', {
    date: today(), lines: [{ productId: w.productId, quantity, unitCost: 1, totalCost: quantity }], totalAmount: quantity, ...body,
  })
  const id = idOf(stockMovement)
  await post(w, `/warehouse/movement/${id}/confirm`)
  return { id, number: stockMovement.movementNumber as string }
}

/** The list, searched down to the movement's own row. */
async function listRow(page: Page, number: string): Promise<Locator> {
  await page.goto(`/inventory/movements?q=${encodeURIComponent(number)}`)
  const row = rowOf(page, number)
  await expect(row).toHaveCount(1)
  return row
}

/** The print dialog: its card, the price each row shows, and its „Печат". */
function printDialog(page: Page) {
  const dialog = page.getByTestId('stock-receipt-dialog')
  return { dialog, chosen: dialog.locator('.v-select__selection-text'), rows: dialog.getByTestId('stock-receipt-price-row'), confirm: dialog.getByTestId('stock-receipt-confirm') }
}

/**
 * „Печат" pressed (or Enter): the request the page makes for the movement's sheet, which must be answered with a PDF,
 * and the name the file is saved under.
 */
async function printed(page: Page, id: string, press: () => Promise<void>) {
  const request = page.waitForRequest((r) => r.url().includes(`/warehouse/movement/${id}/export`))
  const download = page.waitForEvent('download', { timeout: 30000 })
  await press()
  const asked = await request
  const answer = await asked.response()
  expect(answer?.status()).toBe(200)
  expect(answer?.headers()['content-type']).toContain('application/pdf')
  const params = new URL(asked.url()).searchParams
  return {
    locale: params.get('locale'), priceLevel: params.get('priceLevel'), priceLevels: params.get('priceLevels'),
    file: (await download).suggestedFilename(),
  }
}

test.describe('„Print Stock Movement" (owner, 2026-12-10)', () => {
  test('a row prints its movement at the prices chosen, in their order, and its menu has no Print', async ({ page }) => {
    const w = await world('order')
    const r = await movement(w, { type: 'receipt', toWarehouseId: w.warehouseId }, 5)
    await loginForApp(page)
    const row = await listRow(page, r.number)
    const { dialog, chosen, rows, confirm } = printDialog(page)

    // The row's printer asks; nothing is printed by opening it. A person who never chose starts on „Цена на едро".
    const print = row.getByTestId('movement-print')
    await expect(print).toHaveAccessibleName('Print Stock Movement')
    await print.click()
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('Print Stock Movement')
    await expect(chosen).toHaveText(['Цена на едро'])

    // Two prices, the selling price moved first: one request, the two levels in that order.
    await dialog.getByTestId('stock-receipt-add-price').click()
    await expect(rows).toHaveCount(2)
    await expect(confirm).toBeDisabled()
    await openSelect(dialog, /column 2/i)
    await page.getByRole('option', { name: 'Selling Price', exact: true }).click()
    await dialog.getByTestId('stock-receipt-price-up-2').click()
    await expect(chosen).toHaveText(['Selling Price', 'Цена на едро'])
    expect(await printed(page, r.id, () => confirm.click())).toEqual({
      locale: 'en', priceLevel: null, priceLevels: 'selling,Цена на едро', file: `${r.number}.pdf`,
    })
    await expect(dialog).toBeHidden()

    // The ⋮ offers what the page does but its print: the row's printer is the one print.
    await row.getByTestId('row-actions').click()
    const menu = page.getByTestId('row-actions-list').filter({ visible: true }).last()
    await expect(menu.getByTestId('row-actions-loading')).toHaveCount(0)
    await expect(menu.getByTestId('row-action-revert')).toBeVisible()
    await expect(menu.getByTestId('row-action-print')).toHaveCount(0)
  })

  test('with every price removed it prints without prices, and the next print starts without them', async ({ page }) => {
    const w = await world('none')
    const r = await movement(w, { type: 'receipt', toWarehouseId: w.warehouseId }, 5)
    await loginForApp(page)
    const row = await listRow(page, r.number)
    const { dialog, rows, confirm } = printDialog(page)
    const noPrices = dialog.getByTestId('stock-receipt-no-prices')

    await row.getByTestId('movement-print').click()
    await expect(rows).toHaveCount(1)
    await expect(noPrices).toHaveCount(0)
    // The last row has its remove too: with none, the dialog says the sheet prints without prices, and prints it.
    await dialog.getByTestId('stock-receipt-price-remove-1').click()
    await expect(rows).toHaveCount(0)
    await expect(noPrices).toHaveText('No price columns: the stock movement prints without prices.')
    await expect(confirm).toBeEnabled()
    expect(await printed(page, r.id, () => confirm.click())).toEqual({
      locale: 'en', priceLevel: null, priceLevels: '', file: `${r.number}.pdf`,
    })
    await expect(dialog).toBeHidden()

    // Remembered: the next print, of this movement or another, opens on none.
    await row.getByTestId('movement-print').click()
    await expect(dialog).toBeVisible()
    await expect(rows).toHaveCount(0)
    await expect(noPrices).toBeVisible()
    await dialog.getByTestId('stock-receipt-cancel').click()
    await expect(dialog).toBeHidden()
  })

  test('a dispatch and a transfer print from their rows, and a movement from its page; Enter prints', async ({ page }) => {
    const w = await world('kinds')
    const warehouses = (await apiGet(w.session, '/warehouse/warehouse?size=100')).warehouses || []
    const other = warehouses.find((x: any) => idOf(x) !== w.warehouseId && !x.isExternal && x.isActive !== false)
    expect(other, 'the seed has a second warehouse of its own').toBeTruthy()
    const customer = await activeContact(w.session, 'customer')
    expect(customer, 'the seed has an active customer').toBeTruthy()
    await movement(w, { type: 'receipt', toWarehouseId: w.warehouseId }, 10)
    const dispatch = await movement(w, { type: 'dispatch', fromWarehouseId: w.warehouseId, contactId: idOf(customer) }, 3)
    const transfer = await movement(w, { type: 'transfer', fromWarehouseId: w.warehouseId, toWarehouseId: idOf(other) }, 2)
    await loginForApp(page)
    const { dialog, confirm } = printDialog(page)

    for (const m of [dispatch, transfer]) {
      const row = await listRow(page, m.number)
      await row.getByTestId('movement-print').click()
      await expect(dialog).toBeVisible()
      // The dialog hands the focus to „Печат" once it is open: Enter prints what it opened on.
      await expect(confirm).toBeFocused()
      const asked = await printed(page, m.id, () => page.keyboard.press('Enter'))
      expect({ number: m.number, file: asked.file, priceLevel: asked.priceLevel }).toEqual({ number: m.number, file: `${m.number}.pdf`, priceLevel: 'Цена на едро' })
      await expect(dialog).toBeHidden()
    }

    // The movement's page: its „Print Stock Movement" asks the same and prints the same.
    await page.goto(`/inventory/movements/${transfer.id}`)
    const onPage = page.getByTestId('movement-print')
    await expect(onPage).toBeVisible({ timeout: 15000 })
    await expect(onPage).toHaveAccessibleName(/Print Stock Movement/)
    await onPage.click()
    await expect(dialog).toBeVisible()
    expect((await printed(page, transfer.id, () => confirm.click())).file).toBe(`${transfer.number}.pdf`)
    await expect(dialog).toBeHidden()
  })
})
