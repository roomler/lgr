import { test, expect, type Page } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { activeContact, apiGet, apiLogin, apiPost, apiPut, type ApiSession } from './helpers/api'
import { okJson } from './helpers/bills'

/**
 * #1841: a bill whose goods have a price below zero is asked about before they come in, by the page's own requests: „no"
 * leaves the bill as it was and says so, „yes" sends the same request with the answer.
 */
async function bill(s: ApiSession, unitPrice: number): Promise<{ id: string; name: string; body: any; stock: () => Promise<number> }> {
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  const supplier = await activeContact(s, 'supplier')
  const warehouses = (await apiGet(s, '/warehouse/warehouse?size=100')).warehouses
  const warehouse = warehouses.find((w: any) => w.isDefault) || warehouses[0]
  const { product } = await okJson(await apiPost(s, '/warehouse/product', { sku: `E2E-BZ-${stamp}`, name: `E2E screw ${stamp}`, category: 'General', type: 'goods', unit: 'pcs', purchasePrice: 0.95, sellingPrice: 2, taxRate: 20 }))
  const lines = [{ productId: product._id, warehouseId: warehouse._id, description: product.name, quantity: 3200, unit: 'pcs', unitPrice, taxRate: 20 }]
  const body = { lines, subtotal: 3200 * unitPrice, total: 3840 * unitPrice }
  const { invoice } = await okJson(await apiPost(s, '/invoices', { type: 'invoice', direction: 'incoming', contactId: supplier._id, issueDate: new Date().toISOString().slice(0, 10), currency: 'EUR', reference: `BZ-${stamp}`, ...body }))
  const stock = async () => ((await apiGet(s, `/warehouse/stock-level?productId=${product._id}&size=10`)).stockLevels ?? []).reduce((n: number, l: any) => n + l.quantity, 0)
  return { id: invoice.id || invoice._id, name: product.name, body, stock }
}
/** What the page posts to the bill's receive. */
function receives(page: Page, id: string): unknown[] {
  const sent: unknown[] = []
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith(`/invoices/${id}/receive`)) sent.push(r.postDataJSON()) })
  return sent
}

test('„Save and receive" asks about a price below zero: „no" leaves the draft, „yes" receives it', async ({ page }) => {
  const s = await apiLogin(), b = await bill(s, -0.95)
  await loginForApp(page)
  const sent = receives(page, b.id)
  await page.goto(`/invoicing/bills/${b.id}/edit`, { waitUntil: 'networkidle' })
  const receive = page.getByRole('button', { name: 'Save and receive' }).last()
  const dialog = page.getByTestId('below-zero-dialog')

  await receive.click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId('below-zero-line')).toContainText(b.name)
  await expect(dialog.getByTestId('below-zero-line')).toContainText(/3,200 pcs at [-−]€0\.95/)
  await expect(dialog).toContainText('The stock would then be worth less than nothing. Is that right?')
  await dialog.getByTestId('below-zero-no').click()
  await expect(dialog).toBeHidden()
  await expect(page.getByTestId('form-refusal')).toContainText('Nothing came into stock: the goods have a price below zero.')
  expect([(await apiGet(s, `/invoices/${b.id}`)).invoice.status, await b.stock(), sent.length]).toEqual(['draft', 0, 1])

  await receive.click()
  await dialog.getByTestId('below-zero-yes').click()
  await expect.poll(async () => (await apiGet(s, `/invoices/${b.id}`)).invoice.status).toBe('received')
  expect([await b.stock(), sent.at(-1)]).toEqual([3200, { takeBelowZero: true }])
})

test('a received bill corrected to a price below zero is asked about before it is saved', async ({ page }) => {
  const s = await apiLogin(), b = await bill(s, 0.95)
  await okJson(await apiPost(s, `/invoices/${b.id}/receive`, {}))
  await loginForApp(page)
  await page.goto(`/invoicing/bills/${b.id}/edit`, { waitUntil: 'networkidle' })
  const inputs = page.locator('tbody input')
  await expect.poll(() => inputs.evaluateAll(all => all.findIndex(i => (i as HTMLInputElement).value.startsWith('0.95')))).toBeGreaterThan(-1)
  const price = inputs.nth(await inputs.evaluateAll(all => all.findIndex(i => (i as HTMLInputElement).value.startsWith('0.95'))))
  await price.fill('-0.95')
  await price.blur()
  await page.getByRole('button', { name: 'Save', exact: true }).last().click()
  const dialog = page.getByTestId('below-zero-dialog')
  await expect(dialog).toBeVisible()
  expect((await apiGet(s, `/invoices/${b.id}`)).invoice.lines[0].unitPrice).toBe(0.95)
  await dialog.getByTestId('below-zero-yes').click()
  await expect.poll(async () => (await apiGet(s, `/invoices/${b.id}`)).invoice.lines[0].unitPrice).toBe(-0.95)
  // It stands so now: saved again, nobody is asked.
  expect((await apiPut(s, `/invoices/${b.id}`, { notes: 'a note', ...b.body, lines: [{ ...b.body.lines[0], unitPrice: -0.95 }] })).status).toBe(200)
})
