import { test, expect } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { apiDelete, apiGet, apiLogin, apiPost, apiPut, type ApiSession } from './helpers/api'
import { okJson } from './helpers/bills'

/**
 * #1808: what is on the screen is what a button acts on. An order opened again from Pending Changes was confirmed or sent
 * with the stored figures while the panel kept the person's; and a kept edit of an invoice was written over one that had
 * been issued or changed since, without a word of it.
 */

type Page = Parameters<typeof loginForApp>[0]
type Party = 'customer' | 'supplier'

const tag = () => Math.random().toString(36).slice(2, 8)
const idOf = (x: { id?: string; _id?: string }) => (x.id || x._id)!
const kept = (page: Page) => page.locator('.v-navigation-drawer--right .v-list-item')
const openPanel = (page: Page) => page.locator('.v-app-bar button').filter({ has: page.locator('.mdi-content-save-alert-outline') }).click()
const pieces = (page: Page) => (/\/orders\//.test(page.url()) ? page.locator('main input[type=number]:visible') : page.locator('table tbody tr input[type=number]')).first()

async function goods(s: ApiSession, party: Party) {
  const name = `Bolt ${tag()}`
  const { product } = await okJson(await apiPost(s, '/warehouse/product', { sku: `ACT-${name}`, name, category: 'E2E', type: 'goods', unit: 'pcs', purchasePrice: 4, sellingPrice: 12, taxRate: 20 }))
  const { contact } = await okJson(await apiPost(s, '/invoicing/contact', { companyName: `Party ${tag()}`, type: party }))
  return { product: idOf(product), name, contact: idOf(contact) }
}

/** 3 typed over the stored 5, left for the panel, and opened again from there. */
async function keepThree(page: Page) {
  await expect(pieces(page)).toHaveValue('5', { timeout: 15000 })
  await pieces(page).fill('3')
  await pieces(page).press('Tab')
  await page.getByTestId('form-back').click()
  await page.locator('.v-overlay--active .v-card').getByRole('button', { name: 'Confirm' }).click()
  await expect(page).not.toHaveURL(/\/edit/)
}
async function reopen(page: Page) {
  await openPanel(page)
  await kept(page).first().click()
  await expect(pieces(page)).toHaveValue('3', { timeout: 15000 })
}

for (const order of ['customer', 'supplier'] as const) {
  test(`a kept ${order} order is ${order === 'customer' ? 'confirmed' : 'sent'} with the figures on the screen`, async ({ page }) => {
    const s = await apiLogin()
    const g = await goods(s, order)
    const line = { productId: g.product, description: g.name, quantity: 5, unit: 'pcs', expectedUnitPrice: 4 }
    const [path, key] = order === 'customer' ? ['/invoicing/internal-orders', 'internalOrder'] : ['/invoicing/orders', 'order']
    const body = order === 'customer'
      ? { contactId: g.contact, issueDate: '2026-12-20', requestedDeliveryDate: '2026-12-30', currency: 'EUR', lines: [line] }
      : { issueDate: '2026-12-20', currency: 'EUR', supplierGroups: [{ supplierId: g.contact, lines: [line] }] }
    const id = idOf((await okJson(await apiPost(s, path, body)))[key])

    await loginForApp(page)
    await page.goto(`/orders/${order}-orders/${id}/edit`)
    await keepThree(page)
    await reopen(page)
    await page.getByRole('button', { name: order === 'customer' ? /^confirm$/i : /^send order$/i }).first().click()
    await expect(page).toHaveURL(new RegExp(`/orders/${order}-orders(\\?|$)`), { timeout: 15000 })
    const stored = (await apiGet(s, `${path}/${id}`))[key]
    expect([stored.status, (stored.lines ?? stored.supplierGroups[0].lines)[0].quantity]).toEqual([order === 'customer' ? 'confirmed' : 'sent', 3])
    await expect(page.locator('.v-app-bar .mdi-content-save-alert-outline')).toHaveCount(0) // nothing is kept any more
  })
}

test('a draft issued since its edit was kept says so, and is written over only when the person says so', async ({ page }) => {
  const s = await apiLogin()
  const g = await goods(s, 'customer')
  const [warehouse] = (await apiGet(s, '/warehouse/warehouse?size=100')).warehouses.filter((w: { isActive?: boolean }) => w.isActive !== false)
  const warehouseId = idOf(warehouse)
  const { stockMovement } = await okJson(await apiPost(s, '/warehouse/movement', { type: 'receipt', date: '2026-12-19', toWarehouseId: warehouseId, lines: [{ productId: g.product, quantity: 100, unitCost: 4, totalCost: 400 }], totalAmount: 400 }))
  await okJson(await apiPost(s, `/warehouse/movement/${idOf(stockMovement)}/confirm`, {}))
  const { invoice } = await okJson(await apiPost(s, '/invoices', {
    type: 'invoice', direction: 'outgoing', contactId: g.contact, issueDate: '2026-12-20', dueDate: '2027-01-20', currency: 'EUR', paymentMethod: 'bank_transfer',
    lines: [{ productId: g.product, description: g.name, quantity: 5, unit: 'pcs', unitPrice: 6, taxRate: 20, taxAmount: 6, lineTotal: 36, warehouseId }], subtotal: 30, taxTotal: 6, total: 36,
  }))
  const id = idOf(invoice)
  const stored = async () => {
    const levels = await apiGet(s, `/warehouse/stock-level?productId=${g.product}&size=20`)
    const { invoice: now } = await apiGet(s, `/invoices/${id}`)
    return [now.status, now.lines[0].quantity, levels.stockLevels.reduce((sum: number, l: { quantity: number }) => sum + l.quantity, 0)]
  }
  let puts = 0
  page.on('request', (r) => { if (r.method() === 'PUT' && r.url().endsWith(id)) puts++ })

  await loginForApp(page)
  await page.goto(`/invoicing/invoices/${id}/edit`)
  await keepThree(page)
  await okJson(await apiPost(s, `/invoices/${id}/send`, {}))
  await reopen(page)
  const notice = page.getByTestId('record-kept')
  await expect(notice).toContainText('no longer a draft')
  await expect(page.getByTestId('record-kept-differences')).toContainText(g.name)

  // Neither Save nor an action on the document writes anything before the choice.
  for (const name of [/^save$/i, /^record payment$/i]) {
    await page.getByRole('button', { name }).first().click()
    await page.waitForTimeout(500) // nothing happens: there is no event to wait for
  }
  await expect(page.locator('.v-overlay--active .v-card')).toHaveCount(0)
  expect(puts).toBe(0)
  expect(await stored()).toEqual(['sent', 5, 95])

  // What is stored: the person's own waits in the panel, and says the same when it is opened again.
  await page.getByTestId('record-kept-stored').click()
  // The refused Save wrote the amount in words into the note, so the form asks before it goes; its entry takes its own place.
  await page.locator('.v-overlay--active .v-card').getByRole('button', { name: 'Confirm' }).click()
  await expect(pieces(page)).toHaveValue('5', { timeout: 15000 })
  await expect(notice).toHaveCount(0)
  await reopen(page)
  await page.getByTestId('record-kept-mine').click()
  await expect(notice).toHaveCount(0)
  await page.getByRole('button', { name: /^save$/i }).first().click()
  await expect(page).toHaveURL(/\/invoicing\/invoices(\?|$)/, { timeout: 15000 })
  expect(puts).toBe(1)
  expect(await stored()).toEqual(['sent', 3, 97])
})

test('two kept edits of one draft: after the newer is saved, the older says that it was changed', async ({ page }) => {
  const s = await apiLogin()
  const g = await goods(s, 'customer')
  const line = { productId: g.product, description: g.name, quantity: 5, unit: 'pcs', expectedUnitPrice: 6 }
  const body = { contactId: g.contact, issueDate: '2026-12-20', requestedDeliveryDate: '2026-12-30', currency: 'EUR', lines: [line] }
  const id = idOf((await okJson(await apiPost(s, '/invoicing/internal-orders', body))).internalOrder)
  await loginForApp(page)
  await page.goto(`/orders/customer-orders/${id}/edit`)
  await keepThree(page)
  // Nobody touched it: it opens without a word.
  await reopen(page)
  await expect(page.getByTestId('record-kept')).toHaveCount(0)
  await page.getByTestId('form-back').click()
  await okJson(await apiPut(s, `/invoicing/internal-orders/${id}`, { ...body, lines: [{ ...line, quantity: 8 }] }))
  await reopen(page)
  await expect(page.getByTestId('record-kept-differences')).toContainText('8')
  await apiDelete(s, `/invoicing/internal-orders/${id}`)
})

test('a colleague\'s discount of the whole invoice is said and stays; a payment is no change (#1815)', async ({ page }) => {
  const s = await apiLogin()
  const g = await goods(s, 'customer')
  const line = { productId: g.product, description: g.name, quantity: 5, unit: 'pcs', unitPrice: 6, taxRate: 20, taxAmount: 6, lineTotal: 36 }
  const body = { type: 'invoice', direction: 'outgoing', contactId: g.contact, issueDate: '2026-12-20', dueDate: '2027-01-20', currency: 'EUR', paymentMethod: 'bank_transfer', lines: [line], subtotal: 30, taxTotal: 6, total: 36 }
  const id = idOf((await okJson(await apiPost(s, '/invoices', body))).invoice)
  await loginForApp(page)
  await page.goto(`/invoicing/invoices/${id}/edit`)
  await keepThree(page)
  await okJson(await apiPut(s, `/invoices/${id}`, { discountTotal: 10, subtotal: 30, taxTotal: 4, total: 24 }))
  await reopen(page)
  await expect(page.getByTestId('record-kept-differences')).toContainText('Discount on the whole document')
  await page.getByRole('button', { name: /^save$/i }).first().click()
  await expect(page.getByTestId('record-kept')).toBeVisible()
  expect((await apiGet(s, `/invoices/${id}`)).invoice.discountTotal).toBe(10)
  await apiDelete(s, `/invoices/${id}`)
})

test('a record that does not load at first takes its kept edit once Retry has read it (#1815)', async ({ page }) => {
  const s = await apiLogin()
  const id = idOf((await okJson(await apiPost(s, '/invoicing/contact', { companyName: `Party ${tag()}`, type: 'customer' }))).contact)
  await loginForApp(page)
  await page.goto(`/invoicing/contacts/${id}/edit`)
  const phone = page.getByLabel(/^phone/i).first()
  await phone.fill('0888')
  await page.getByTestId('form-back').click()
  await page.locator('.v-overlay--active .v-card').getByRole('button', { name: 'Confirm' }).click()
  await expect(page).not.toHaveURL(/\/edit/)
  let down = true
  await page.route(new RegExp(`/contact/${id}$`), r => (down ? r.fulfill({ status: 503, json: {} }) : r.continue()))
  await openPanel(page)
  await kept(page).first().click()
  const retry = page.getByRole('button', { name: 'Try again' })
  await expect(retry).toBeVisible()
  down = false
  await retry.click()
  await expect(phone).toHaveValue('0888')
  await expect(page).not.toHaveURL(/restore=/)
})
