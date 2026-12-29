import { test, expect } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { apiDelete, apiGet, apiLogin, apiPost, apiPut, type ApiSession } from './helpers/api'
import { okJson } from './helpers/bills'

/**
 * #1801: unsaved work that was lost in silence. A second new invoice left for the Pending Changes panel took the place of
 * the first; „+ New" and the type buttons over a new document that was typed into dropped it without a question; and a
 * booked movement's kept edit was written over what a colleague had saved meanwhile.
 */

type Page = Parameters<typeof loginForApp>[0]

const tag = () => Math.random().toString(36).slice(2, 8)
async function product(s: ApiSession, name: string): Promise<{ id: string; name: string }> {
  const { product: p } = await okJson(await apiPost(s, '/warehouse/product', { sku: `KEPT-${name}`, name, category: 'E2E', type: 'goods', unit: 'pcs', purchasePrice: 4, sellingPrice: 12, taxRate: 20 }))
  return { id: p.id || p._id, name }
}

const quantity = (page: Page) => page.locator('table tbody tr').first().locator('input[type=number]').first()
const question = (page: Page) => page.locator('.v-overlay--active .v-card').filter({ hasText: 'You have unsaved changes' })
const kept = (page: Page) => page.locator('.v-navigation-drawer--right .v-list-item')
const openPanel = (page: Page) => page.locator('.v-app-bar button').filter({ has: page.locator('.mdi-content-save-alert-outline') }).click()

async function startInvoice(page: Page, article: { id: string; name: string }, pieces: string) {
  await page.goto(`/invoicing/invoices/new?productId=${article.id}`)
  // The blank line holds a 1 too: typed there, before the article arrived, it was kept without the article's name.
  await expect(page.locator('table tbody tr').first().locator('input').first()).toHaveValue(article.name, { timeout: 15000 })
  await expect(quantity(page)).toHaveValue('1', { timeout: 15000 })
  await quantity(page).fill(pieces)
  await quantity(page).press('Tab')
}
async function leave(page: Page) {
  await page.getByTestId('form-back').click()
  await question(page).getByRole('button', { name: 'Confirm' }).click()
  await expect(page).not.toHaveURL(/\/new/)
}

test('two new invoices stand side by side, and each comes back as itself', async ({ page }) => {
  const s = await apiLogin()
  const [bolt, nut] = [await product(s, `Bolt ${tag()}`), await product(s, `Nut ${tag()}`)]
  await loginForApp(page)
  await startInvoice(page, bolt, '3')
  await leave(page)
  await startInvoice(page, nut, '4')
  await leave(page)

  await openPanel(page)
  await expect(kept(page)).toHaveCount(2)
  await expect(kept(page).nth(0)).toContainText(nut.name)
  await expect(kept(page).nth(1)).toContainText(bolt.name)
  await expect(page.getByTestId('pending-count')).toHaveText('2 of 50')

  // The older one, changed and left again, takes its own place and not the other's.
  await kept(page).nth(1).click()
  await expect(quantity(page)).toHaveValue('3', { timeout: 15000 })
  await quantity(page).fill('9')
  await quantity(page).press('Tab')
  await leave(page)
  await openPanel(page)
  await expect(kept(page)).toHaveCount(2)
  await expect(kept(page).nth(0)).toContainText(bolt.name)
  await kept(page).nth(1).click()
  await expect(quantity(page)).toHaveValue('4', { timeout: 15000 })
  for (const p of [bolt, nut]) await apiDelete(s, `/warehouse/product/${p.id}`)
})

test('„+ New" and the type buttons ask before they take a typed new invoice off the page', async ({ page }) => {
  const s = await apiLogin()
  const bolt = await product(s, `Bolt ${tag()}`)
  await loginForApp(page)
  const type = (name: string) => page.locator('.v-btn-toggle .v-btn').filter({ hasText: new RegExp(`^\\s*${name}\\s*$`, 'i') })
  const plusNew = async () => {
    await page.getByTestId('new-document-menu').click()
    await page.getByTestId('new-document-list').locator('a[href$="/invoicing/invoices/new"]').click()
  }

  // Nobody typed: another type opens at once.
  await page.goto('/invoicing/invoices/new')
  await type('Credit note').click()
  await expect(page).toHaveURL(/type=credit_note/)
  await expect(question(page)).toHaveCount(0)

  await startInvoice(page, bolt, '3')
  await type('Credit note').click()
  await question(page).getByRole('button', { name: 'Cancel' }).click()
  await expect(quantity(page)).toHaveValue('3')
  await expect(page).not.toHaveURL(/type=credit_note/)
  await plusNew()
  await question(page).getByRole('button', { name: 'Cancel' }).click()
  await expect(quantity(page)).toHaveValue('3')

  await plusNew()
  await question(page).getByRole('button', { name: 'Confirm' }).click()
  await expect(page).toHaveURL(/\/new$/)
  await expect(quantity(page)).not.toHaveValue('3')
  await openPanel(page)
  await expect(kept(page)).toHaveCount(1)
  await expect(kept(page)).toContainText(bolt.name)
  await apiDelete(s, `/warehouse/product/${bolt.id}`)
})

test('a booked movement\'s kept edit does not write over a colleague\'s: both are shown, and the person says which', async ({ page }) => {
  const s = await apiLogin()
  const bolt = await product(s, `Bolt ${tag()}`)
  const [warehouse] = (await apiGet(s, '/warehouse/warehouse?size=100')).warehouses.filter((w: { isActive?: boolean }) => w.isActive !== false)
  const lines = (pieces: number) => [{ productId: bolt.id, quantity: pieces, unitCost: 4, totalCost: pieces * 4 }]
  const { stockMovement } = await okJson(await apiPost(s, '/warehouse/movement', { type: 'receipt', date: new Date().toISOString().slice(0, 10), toWarehouseId: warehouse.id || warehouse._id, lines: lines(10), totalAmount: 40 }))
  const id = stockMovement.id || stockMovement._id
  await okJson(await apiPost(s, `/warehouse/movement/${id}/confirm`, {}))
  const stored = async () => (await apiGet(s, `/warehouse/movement/${id}`)).stockMovement.lines[0].quantity
  const pieces = page.locator('td[data-col=qty] input').first()

  await loginForApp(page)
  await page.goto(`/inventory/movements/${id}`)
  await page.getByRole('button', { name: /^edit$/i }).first().click()
  await pieces.fill('7')
  await pieces.press('Tab')
  await leave(page)
  await okJson(await apiPut(s, `/warehouse/movement/${id}`, { lines: lines(12), revision: 0 }))

  await openPanel(page)
  await kept(page).first().click()
  await expect(page.getByTestId('movement-kept-differences')).toContainText('12', { timeout: 15000 })
  await expect(pieces).toHaveValue('7')
  await expect(pieces).toBeEnabled()
  const save = page.getByRole('button', { name: /save changes/i }).first()
  const refused = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith(id))
  await save.click()
  expect((await refused).status()).toBe(409)
  expect(await stored()).toBe(12)

  await page.getByTestId('movement-kept-mine').click()
  const saved = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith(id))
  await save.click()
  expect((await saved).status()).toBe(200)
  expect(await stored()).toBe(7)

  // Cancel shows what is stored: it left the typed figure on the page, read-only.
  await page.goto(`/inventory/movements/${id}`)
  await page.getByRole('button', { name: /^edit$/i }).first().click()
  await pieces.fill('5')
  await pieces.press('Tab')
  await page.getByRole('button', { name: /^cancel$/i }).first().click()
  await expect(pieces).toHaveValue('7')
  await expect(pieces).toBeDisabled()
})
