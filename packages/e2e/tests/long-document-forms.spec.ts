import { test, expect, type Page } from '@playwright/test'
import { keys } from './helpers/scanner'
import { signInForUx, uxApi } from './helpers/ux-budget'

/**
 * #1833: what the sales forms promise of a line, in a document whose rows out of view are text (`rows-in-view.ts`) and
 * whose lines ask for their prices together (`asked-together.ts`): a text that is no figure stays and holds Save (#1882),
 * a figure typed is the line's (#1892), a save waits for each price (#1895), a scanned code gives its line (FR-33.21).
 */

type Api = Awaited<ReturnType<typeof uxApi>>
let api: Api
let products: any[]
let customer: any
let supplier: any
let stamp = ''
let batch = ''
const today = () => new Date().toISOString().split('T')[0]
const LONG = 80

test.beforeAll(async () => {
  // Here, not above: a worker that gets this file a second time runs this again, and the same codes were refused.
  stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.toUpperCase()
  batch = String(Math.floor(Math.random() * 8e8) + 1e8)
  api = await uxApi()
  ;[customer, supplier] = await Promise.all(['customer', 'supplier'].map(async type => (await api.post('/invoicing/contact', { type, companyName: `E2E дълга ${type} ${stamp}` })).contact))
  products = await Promise.all(Array.from({ length: 12 }, async (_, i) => (await api.post('/warehouse/product', {
    sku: `ELF-${stamp}-${i}`, barcode: batch + String(i).padStart(4, '0'), name: `E2E форма ${stamp} ${String(i).padStart(2, '0')}`,
    category: 'General', type: 'goods', unit: 'pcs', purchasePrice: 2, sellingPrice: 10 + i, taxRate: 20,
  })).product))
})

async function draft(over: Record<string, unknown> = {}): Promise<string> {
  const answer = await api.post('/invoices', {
    type: 'invoice', direction: 'outgoing', contactId: customer._id, issueDate: today(), dueDate: today(), currency: 'EUR', subtotal: 0, taxTotal: 0, total: 0,
    lines: Array.from({ length: LONG }, (_, i) => ({ productId: products[i % 7]._id, description: `ред ${i + 1}`, quantity: 1, unit: 'pcs', unitPrice: 1, discount: 0, taxRate: 20, taxAmount: 0, lineTotal: 0 })),
    ...over,
  })
  expect(answer.invoice?._id, JSON.stringify(answer)).toBeTruthy()
  return answer.invoice._id
}

const rows = (page: Page) => page.locator('.line-table tbody tr')
const row = (page: Page, line: number) => rows(page).nth(line - 1)
const qty = (page: Page, line: number) => row(page, line).locator('.decimal-field input').first()
const price = (page: Page, line: number) => row(page, line).locator('.price-combobox input')
/** Its figure lies over it, and a click on that opens the prices. */
const intoPrice = (page: Page, line: number) => price(page, line).focus()
async function goTo(page: Page, line: number) {
  await row(page, line).scrollIntoViewIfNeeded()
  await expect(qty(page, line)).toBeVisible()
}
/** To the first line, and a click into it: the line left behind has nothing that keeps it drawn but what stands in it. */
async function leaveTo(page: Page, line = 1) {
  await goTo(page, line)
  await qty(page, line).click()
}
async function open(page: Page, id: string, path = 'invoices') {
  await signInForUx(page)
  await page.goto(`/invoicing/${path}/${id}/edit`)
  await expect(qty(page, 1)).toBeEnabled()
}
/** What the Saves send. */
function sends(page: Page) {
  const bodies: any[] = []
  page.on('request', r => { if (r.method() === 'PUT' && /\/invoices\/[0-9a-f]{24}$/.test(r.url())) bodies.push(r.postDataJSON()) })
  return bodies
}
async function save(page: Page) {
  const saved = page.waitForResponse(r => r.request().method() === 'PUT' && /\/invoices\/[0-9a-f]{24}$/.test(r.url()), { timeout: 20000 })
  await page.keyboard.press('Control+s')
  expect((await saved).ok()).toBe(true)
}
/** An article on the blank line at the end, by its code. */
async function addArticle(page: Page, i: number): Promise<number> {
  if (await rows(page).count() === LONG) await page.getByRole('button', { name: /Добави ред/ }).click()
  const line = await rows(page).count()
  await row(page, line).scrollIntoViewIfNeeded()
  const field = row(page, line).getByTestId('product-field').locator('input')
  await field.click()
  await field.pressSequentially(products[i].sku)
  await page.keyboard.press('Enter')
  await expect(field).toHaveValue(products[i].name)
  return line
}

for (const [what, field, into] of [['quantity', qty, (page: Page, line: number) => qty(page, line).click()], ['price', price, intoPrice]] as const) {
  test(`a ${what} that is no figure stays on a line scrolled away: Save is held, names it and brings the person to it`, async ({ page }) => {
    await open(page, await draft())
    const sent = sends(page)
    await goTo(page, LONG)
    await into(page, LONG)
    await page.keyboard.press('Control+a')
    await page.keyboard.type('3,,50')
    await leaveTo(page)
    await page.waitForTimeout(300)
    await page.keyboard.press('Control+s')
    await expect(page.locator('.v-snackbar')).toContainText('3,,50')
    await expect(page.locator('.v-snackbar')).toContainText(String(LONG))
    expect(sent).toEqual([])
    await expect(field(page, LONG)).toBeFocused()
    await expect(row(page, LONG)).toBeInViewport()
    // Put right, it is saved.
    await page.keyboard.press('Control+a')
    await page.keyboard.type('3,5')
    await save(page)
    expect(sent[0].lines[LONG - 1]).toMatchObject(what === 'price' ? { unitPrice: 3.5, quantity: 1 } : { quantity: 3.5, unitPrice: 1 })
  })
}

test('a price typed and not entered is the line\'s, though the next click is on a line far away', async ({ page }) => {
  await open(page, await draft())
  const sent = sends(page)
  await goTo(page, LONG)
  await intoPrice(page, LONG)
  await page.keyboard.press('Control+a')
  await page.keyboard.type('12,5')
  await leaveTo(page)
  await expect(row(page, LONG)).toContainText('12.5000')
  await save(page)
  expect(sent[0].lines[LONG - 1]).toMatchObject({ unitPrice: 12.5 })
})

test('a bill\'s price typed on a line scrolled away is its article\'s new purchase price', async ({ page }) => {
  // One line of this article, so that nothing else says its price.
  const lines = Array.from({ length: LONG }, (_, i) => ({ productId: products[i === LONG - 1 ? 11 : i % 7]._id, description: `ред ${i + 1}`, quantity: 1, unit: 'pcs', unitPrice: 2, discount: 0, taxRate: 20, taxAmount: 0, lineTotal: 0 }))
  await open(page, await draft({ direction: 'incoming', contactId: supplier._id, reference: `ELF-${stamp}`, lines }), 'bills')
  // The switch starts on, and the articles are read with the bill.
  await expect(page.getByTestId('bill-product-update').locator('input')).toBeChecked()
  const sent = sends(page)
  await goTo(page, LONG)
  const typed = row(page, LONG).getByTestId('price-plain').locator('input')
  await typed.click()
  await page.keyboard.press('Control+a')
  await page.keyboard.type('7,25')
  await leaveTo(page)
  await page.waitForTimeout(300)
  await save(page)
  expect(sent[0].lines[LONG - 1]).toMatchObject({ unitPrice: 7.25 })
  expect((sent[0].productUpdates ?? []).find((u: any) => u.productId === products[11]._id)?.purchasePrice).toBe(7.25)
})

test('codes read on a full line go to the end of the document, out of view, and the cursor with them', async ({ page }) => {
  await open(page, await draft())
  await goTo(page, 3)
  await qty(page, 3).click()
  const first = await rows(page).count() === LONG ? LONG + 1 : await rows(page).count()
  await keys(page, products[8].barcode)
  await expect(row(page, first)).toContainText(products[8].name)
  await expect(qty(page, first)).toBeFocused()
  await keys(page, products[9].barcode)
  await expect(row(page, first + 1)).toContainText(products[9].name)
  await expect(qty(page, first + 1)).toBeFocused()
  await goTo(page, 3)
  await expect(qty(page, 3)).toHaveValue('1')
})

test('a price that did not come is said by Save, its line scrolled away meanwhile', async ({ page }) => {
  await open(page, await draft())
  const sent = sends(page)
  const line = await addArticle(page, 8)
  await expect(qty(page, line)).toBeFocused()
  await expect(row(page, line)).toContainText('18.0000')
  // Another quantity: its list of prices asks, and nothing else does.
  await page.route(/\/pricing\/options/, route => route.fulfill({ status: 500, json: { message: 'x' } }))
  const failed = page.waitForResponse(/\/pricing\/options/)
  await page.keyboard.type('6')
  await leaveTo(page)
  await failed
  await page.waitForTimeout(300)
  await page.keyboard.press('Control+s')
  await expect(page.locator('.v-snackbar').filter({ hasText: /цена/i })).toBeVisible()
  expect(sent).toEqual([])
})

test('a line drawn again keeps its price when its list is opened', async ({ page }) => {
  await open(page, await draft())
  const line = await addArticle(page, 8)
  await expect(qty(page, line)).toBeFocused()
  await expect(row(page, line)).toContainText('18.0000')
  await leaveTo(page)
  await expect(row(page, line).locator('input')).toHaveCount(0)
  // The article's price was changed since, by somebody else.
  await page.route(/\/pricing\/options/, route => route.fulfill({ json: { options: [{ key: 'base', name: 'Selling price', price: 99, type: 'base' }], resolvedKey: 'base' } }))
  await goTo(page, line)
  const answered = page.waitForResponse(/\/pricing\/options/)
  await intoPrice(page, line)
  await answered
  await page.waitForTimeout(300)
  await expect(row(page, line)).toContainText('18.0000')
})

for (const [what, cell, typed, field] of [['quantity', 2, '7', 'quantity'], ['price', 4, '7,5', 'unitPrice']] as const) {
  test(`a ${what} pressed in the moment of a jump, its row still a text, takes what is typed`, async ({ page }) => {
    await open(page, await draft())
    const sent = sends(page)
    await qty(page, 3).click()
    const at = await row(page, LONG - 10).evaluate((tr, nth) => {
      tr.scrollIntoView({ block: 'center' })
      const { x, y, width } = tr.children[nth].getBoundingClientRect()
      return { x: x + width / 2, y: y + 18, text: !tr.querySelector('input') }
    }, cell)
    await page.mouse.click(at.x, at.y)
    expect(at.text).toBe(true)
    await page.keyboard.press('Control+a')
    await page.keyboard.type(typed)
    await save(page)
    expect(sent[0].lines[LONG - 11]).toMatchObject({ [field]: Number(typed.replace(',', '.')) })
    expect(sent[0].lines[2]).toMatchObject({ quantity: 1, unitPrice: 1 })
  })
}
