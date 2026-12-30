import { test, expect, type Page } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { apiLogin, apiPost } from './helpers/api'

/**
 * FR-33.21 (#1833): a scanner on a form's lines. A pick leaves the cursor in its line's quantity, and the next code read
 * was typed there: the quantity became 3 800 123 456 789, and nothing was said. Two codes read with no pause ran together
 * in the search, and neither was taken. Each code gives its line now, a field it ran into has its figure back, and a code
 * that names no article is said until the message is closed.
 */

/** Keys as a scanner sends them, 8 ms apart, on time whatever the page does with them; 40 ms is a fast person. */
async function keys(page: Page, text: string, ms = 8, enter = true) {
  const cdp = await page.context().newCDPSession(page)
  const sent: Promise<unknown>[] = []
  let at = performance.now()
  for (const key of [...text, ...(enter ? ['\r'] : [])]) {
    const base = key === '\r'
      ? { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
      : { key, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) }
    sent.push(cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: key, unmodifiedText: key }))
    sent.push(cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }))
    at += ms
    await new Promise((r) => setTimeout(r, Math.max(0, at - performance.now())))
  }
  await Promise.all(sent)
  await cdp.detach()
}

let made: Promise<{ names: string[]; barcodes: string[]; skus: string[] }> | null = null
/** Four articles of this file's own. The barcodes are thirteen digits, an EAN's length. */
const articles = () => (made ??= (async () => {
  const session = await apiLogin()
  const stamp = `${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 900 + 100)}`
  const out = { names: [] as string[], barcodes: [] as string[], skus: [] as string[] }
  for (let i = 0; i < 4; i++) {
    const article = { sku: `E2E-GUN-${stamp}-${i}`, barcode: `28${stamp}${i}`, name: `Gun ${stamp} no${i}` }
    const res = await apiPost(session, '/warehouse/product', { ...article, category: 'Test', type: 'goods', unit: 'pcs', sellingPrice: 10 + i, purchasePrice: 5 + i, taxRate: 20 })
    expect(res.status, `the article: ${res.status}`).toBeLessThan(300)
    out.names.push(article.name)
    out.barcodes.push(article.barcode)
    out.skus.push(article.sku)
  }
  return out
})())

/** Each line with an article on it: its name and its quantity, top to bottom. */
const lines = (page: Page) => page.evaluate(() => {
  const quantity = (row: Element) => Number((row.querySelector('input[type="number"]') as HTMLInputElement).value)
  const counted = [...document.querySelectorAll('[data-testid="count-line"]')]
  if (document.querySelector('[data-testid="count-entry"]')) return counted.map((r) => `${r.textContent!.match(/Gun \d+ no\d/)?.[0]} × ${quantity(r)}`)
  return [...document.querySelectorAll('tbody tr')]
    .filter((r) => r.querySelector('[data-testid="product-field"] .v-chip'))
    .map((r) => `${r.querySelector('[data-testid="product-field"] .v-chip')!.textContent!.trim()} × ${quantity(r)}`)
})
const search = (page: Page) => page.locator('[data-testid="product-field"] input').first()

const FORMS: { name: string; path: string; quantity: number; count?: boolean }[] = [
  { name: 'invoice', path: '/invoicing/invoices/new', quantity: 1 },
  { name: 'credit note', path: '/invoicing/invoices/new?type=credit_note', quantity: 1 },
  { name: 'proforma', path: '/invoicing/proforma/new', quantity: 1 },
  { name: 'offer', path: '/invoicing/offer/new', quantity: 1 },
  { name: 'bill', path: '/invoicing/bills/new', quantity: 1 },
  { name: 'supplier order', path: '/invoicing/orders/new', quantity: 1 },
  { name: 'customer order', path: '/invoicing/internal-orders/new', quantity: 1 },
  { name: 'stock movement', path: '/inventory/movements/new', quantity: 0 },
  { name: 'stock count', path: '/inventory/inventory-counts/new', quantity: 0, count: true },
]

async function open(page: Page, form: { path: string; count?: boolean }) {
  await loginForApp(page)
  await page.goto(form.path)
  if (form.count) {
    await page.locator('form .v-select').first().click()
    await page.locator('.v-overlay--active .v-list-item').first().click()
  }
  await expect(search(page)).toBeEnabled({ timeout: 15000 })
  await search(page).click()
}

for (const form of FORMS) {
  test(`${form.name}: each code read gives its line, with no pause and into a quantity; one that names nothing is said`, async ({ page }) => {
    const { names, barcodes, skus } = await articles()
    await open(page, form)
    const line = (i: number) => `${names[i]} × ${form.quantity}`

    // Two with no pause between them, the second while the first is looked up.
    await keys(page, barcodes[0])
    await keys(page, skus[1])
    await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([line(0), line(1)])
    // The cursor follows to the last one's quantity, and the next code is read there: with Enter, then with none.
    const quantity = page.locator('tbody tr').filter({ hasText: names[1] }).locator('input[type="number"]').first()
    await expect(quantity).toBeFocused()
    await keys(page, barcodes[2])
    await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([line(0), line(1), line(2)])
    await expect(page.locator('tbody tr').filter({ hasText: names[2] }).locator('input[type="number"]').first()).toBeFocused()
    await keys(page, barcodes[3], 8, false)
    await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([line(0), line(1), line(2), line(3)])
    await expect(page.getByTestId('scan-missed')).toHaveCount(0)

    // No such article: the quantity has its figure back, and the message stays.
    await expect(page.locator('tbody tr').filter({ hasText: names[3] }).locator('input[type="number"]').first()).toBeFocused()
    await keys(page, '2999999999999')
    await expect(page.getByTestId('scan-missed')).toContainText('2999999999999')
    expect(await lines(page)).toEqual([line(0), line(1), line(2), line(3)])
    await page.getByTestId('scan-missed').locator('.v-alert__close button').click()
    await expect(page.getByTestId('scan-missed')).toHaveCount(0)
  })
}

test('a code read with the cursor in no field gives its line, and its Enter clicks no button', async ({ page }) => {
  const { names, barcodes } = await articles()
  await open(page, FORMS.find((f) => f.name === 'invoice')!)
  await page.getByRole('button', { name: /add line/i }).click()
  await expect(page.locator('.line-table tbody tr')).toHaveCount(2)
  await keys(page, barcodes[0])
  await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([`${names[0]} × 1`])
  await expect(page.locator('.line-table tbody tr').nth(1).locator('input[type="number"]').first()).toBeFocused()
  await page.evaluate(() => (document.activeElement as HTMLElement).blur())
  await keys(page, barcodes[1])
  await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([`${names[0]} × 1`, `${names[1]} × 1`])
  await expect(page.locator('.line-table tbody tr')).toHaveCount(4)
})

test('a person is left alone: a quantity and a price typed fast, a pasted code', async ({ page }) => {
  const { names, barcodes } = await articles()
  await open(page, FORMS.find((f) => f.name === 'bill')!)
  await keys(page, barcodes[0])
  const row = page.locator('.line-table tbody tr').first()
  await expect(row.locator('input[type="number"]').first()).toBeFocused()

  // „1200" and Enter at 40 ms a key: a quantity, and Enter goes to the next line as ever.
  await keys(page, '1200', 40)
  await expect(row.locator('input[type="number"]').first()).toHaveValue('1200')
  await expect(page.locator('.line-table tbody tr').nth(1).locator('input[type="number"]').first()).toBeFocused()
  // A price with a decimal comma, nine characters of it.
  const price = row.getByTestId('price-plain').locator('input')
  await price.click()
  await price.press('Control+a')
  await keys(page, '1234,5678', 40)
  await expect(price).toHaveValue('1234.5678')
  await expect(row.locator('input[type="number"]').first()).toHaveValue('1200')

  // Pasted, then Enter: the first hit of the search, as before.
  const second = page.locator('.line-table tbody tr').nth(1).locator('[data-testid="product-field"] input')
  await second.click()
  await page.evaluate((code) => document.execCommand('insertText', false, code), barcodes[1])
  await page.keyboard.press('Enter')
  await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([`${names[0]} × 1200`, `${names[1]} × 1`])
})

test('a code read into a typed quantity and into a price leaves both as they were, and the price not pinned', async ({ page }) => {
  const { names, barcodes } = await articles()
  await open(page, FORMS.find((f) => f.name === 'customer order')!)
  await keys(page, barcodes[0])
  const row = page.locator('tr[data-kind="line"]').first()
  const quantity = row.locator('[data-col="qty"] input')
  const price = row.getByTestId('order-line-price').locator('input')
  await expect(quantity).toBeFocused()
  await keys(page, '5', 40, false)
  await page.waitForTimeout(500)
  await keys(page, barcodes[1])
  await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([`${names[0]} × 5`, `${names[1]} × 1`])

  const button = row.locator('.order-tree__num-group .v-btn').first()
  expect(await button.getAttribute('data-pinned')).toBeNull()
  const shown = await price.inputValue()
  await price.click()
  await keys(page, barcodes[2])
  await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([`${names[0]} × 5`, `${names[1]} × 1`, `${names[2]} × 1`])
  expect(Number(await price.inputValue())).toBe(Number(shown))
  // A price that is typed is the order's own (#695): the code's figures were not.
  expect(await button.getAttribute('data-pinned')).toBeNull()
})
