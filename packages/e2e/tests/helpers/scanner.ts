import { expect, type Page } from '@playwright/test'
import { loginForApp } from './login'
import { apiLogin, apiPost } from './api'

/** FR-33.21 (#1833): a barcode scanner on a form's lines, for `scan-into-lines` and `scan-beside-typing`. */

/**
 * Keys as a scanner sends them, 8 ms apart, on time whatever the page does with them; 40 ms is a fast person. `gaps`: one
 * pause for every key, or the pause before each. `queued`: all sent now, each stamped with the time it was struck, as
 * the browser hands them to a page that was busy while they came. `between`: done before that key, in no time of theirs.
 */
export async function keys(page: Page, text: string, gaps: number | number[] = 8, enter = true, opts: { queued?: boolean; between?: [key: number, run: () => Promise<unknown>] } = {}) {
  const cdp = await page.context().newCDPSession(page)
  const sent: Promise<unknown>[] = []
  const start = performance.now()
  const struck = Date.now()
  let at = 0
  for (const [i, key] of [...text, ...(enter ? ['\r'] : [])].entries()) {
    if (i) at += typeof gaps === 'number' ? gaps : (gaps[i] ?? 8)
    if (opts.between?.[0] === i) await opts.between[1]()
    if (!opts.queued) await new Promise((r) => setTimeout(r, Math.max(0, start + at - performance.now())))
    const base = {
      ...(key === '\r'
        ? { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
        : { key, windowsVirtualKeyCode: /[a-z0-9]/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0 }),
      timestamp: (struck + at) / 1000,
    }
    sent.push(cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: key, unmodifiedText: key }))
    sent.push(cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }))
  }
  await Promise.all(sent)
  await cdp.detach()
}

/** Four articles made now. The barcodes are thirteen digits, an EAN's length. */
export async function makeArticles() {
  const session = await apiLogin()
  const stamp = `${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 900 + 100)}`
  const out = { ids: [] as string[], names: [] as string[], barcodes: [] as string[], skus: [] as string[] }
  for (let i = 0; i < 4; i++) {
    const article = { sku: `E2E-GUN-${stamp}-${i}`, barcode: `28${stamp}${i}`, name: `Gun ${stamp} no${i}` }
    const res = await apiPost(session, '/warehouse/product', { ...article, category: 'Test', type: 'goods', unit: 'pcs', sellingPrice: 10 + i, purchasePrice: 5 + i, taxRate: 20 })
    expect(res.status, `the article: ${res.status}`).toBeLessThan(300)
    out.ids.push((await res.json()).product._id)
    out.names.push(article.name)
    out.barcodes.push(article.barcode)
    out.skus.push(article.sku)
  }
  return out
}
let made: ReturnType<typeof makeArticles> | null = null
/** Four articles of this file's own. ⚠ Not for a test that books them: a count's line starts at what is in stock. */
export const articles = () => (made ??= makeArticles())

/** Each line with an article on it: its name and its quantity, top to bottom. */
export const lines = (page: Page) => page.evaluate(() => {
  const quantity = (row: Element) => Number((row.querySelector('input[type="number"]') as HTMLInputElement).value)
  const counted = [...document.querySelectorAll('[data-testid="count-line"]')]
  if (document.querySelector('[data-testid="count-entry"]')) return counted.map((r) => `${r.textContent!.match(/Gun \d+ no\d/)?.[0]} × ${quantity(r)}`)
  return [...document.querySelectorAll('tbody tr')]
    .filter((r) => r.querySelector('[data-testid="product-field"] .v-chip'))
    .map((r) => `${r.querySelector('[data-testid="product-field"] .v-chip')!.textContent!.trim()} × ${quantity(r)}`)
})
export const search = (page: Page) => page.locator('[data-testid="product-field"] input').first()

export const FORMS: { name: string; path: string; quantity: number; count?: boolean }[] = [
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

export async function open(page: Page, form: { path: string; count?: boolean }) {
  await loginForApp(page)
  await page.goto(form.path)
  if (form.count) {
    await page.locator('form .v-select').first().click()
    await page.locator('.v-overlay--active .v-list-item').first().click()
  }
  // A form still reading its settings draws its first line again, and the cursor in it is lost.
  await page.waitForLoadState('networkidle')
  await expect(search(page)).toBeEnabled({ timeout: 15000 })
  await search(page).click()
}
