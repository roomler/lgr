import { test, expect, type Page } from '@playwright/test'
import { signInForUx, uxApi } from './helpers/ux-budget'

/**
 * #1833: Tab off the last line's price makes a new line, as Enter does. Once the price's list had opened, the list kept
 * the key and the cursor went to the notes. Off a last line with nothing in it, Tab leaves the grid.
 */

const stamp = Date.now().toString(36)
const today = () => new Date().toISOString().split('T')[0]
const rows = (page: Page) => page.locator('.line-table tbody tr')
const cursor = (page: Page) => page.evaluate(() => {
  const at = document.activeElement
  const row = at?.closest('.line-table tbody tr')
  return row ? { line: Array.from(row.parentElement!.children).indexOf(row) + 1, price: !!at!.closest('.price-combobox') } : { line: 0, price: false }
})

test('Tab off the last price makes a new line with its list open, and leaves the grid from a blank one', async ({ page }) => {
  const api = await uxApi()
  const { product } = await api.post('/warehouse/product', {
    sku: `E2E-TAB-${stamp}`, name: `E2E табулация ${stamp}`, category: 'General', type: 'goods', unit: 'pcs', purchasePrice: 2, sellingPrice: 10, taxRate: 20,
  })
  const { contact } = await api.post('/invoicing/contact', { type: 'customer', companyName: `E2E табулация ${stamp}` })
  const { invoice } = await api.post('/invoices', {
    type: 'invoice', direction: 'outgoing', contactId: contact._id, issueDate: today(), dueDate: today(), currency: 'EUR', subtotal: 0, taxTotal: 0, total: 0,
    lines: [{ productId: product._id, description: product.name, quantity: 2, unit: 'pcs', unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 0, lineTotal: 0 }],
  })
  await signInForUx(page)
  await page.goto(`/invoicing/invoices/${invoice._id}/edit`)
  const last = rows(page).last()
  await expect(last.locator('input[type="number"]').first()).toBeEnabled()
  const lines = await rows(page).count()

  /** Tab from the line's quantity to its price. */
  const toPrice = async (line: number) => {
    await rows(page).nth(line - 1).locator('input[type="number"]').first().click()
    for (let i = 0; i < 4 && !(await cursor(page)).price; i++) await page.keyboard.press('Tab')
    expect(await cursor(page)).toEqual({ line, price: true })
  }
  await toPrice(lines)
  await page.keyboard.type('1')
  await expect(rows(page).nth(lines - 1).locator('.price-combobox input')).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Tab')
  await expect(rows(page)).toHaveCount(lines + 1)
  expect(await cursor(page)).toEqual({ line: lines + 1, price: false })
  // What was typed is on the line that was left.
  await expect(rows(page).nth(lines - 1).getByTestId('price-value')).toHaveText('1.0000')
  // The list that was open is closed.
  await expect(page.locator('.v-overlay--active')).toHaveCount(0)

  await toPrice(lines + 1)
  await page.keyboard.press('Tab')
  await expect.poll(() => cursor(page)).toEqual({ line: 0, price: false })
  await expect(rows(page)).toHaveCount(lines + 1)
})
