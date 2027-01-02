import { test, expect, type Page } from '@playwright/test'
import { signInForUx, uxApi } from './helpers/ux-budget'

/**
 * #1833: what a person does in a long document whose rows out of view are text (`rows-in-view.ts`): a scanner's fast
 * keys, copying, a refused line, a kept sale, and another customer on an unsaved sale of 75 articles, whose prices are
 * asked for in one request.
 */

type Api = Awaited<ReturnType<typeof uxApi>>
let api: Api
let products: any[]
let customer: any
let other: any
const ARTICLES = 75
let stamp = ''
const today = () => new Date().toISOString().split('T')[0]
/** A code of thirty characters. */
const code = (i: number) => `SCAN${stamp}${String(i).padStart(26 - stamp.length, '0')}`

test.beforeAll(async () => {
  // Here, not above: a worker that gets this file a second time runs this again, and the same codes were refused.
  stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.toUpperCase()
  api = await uxApi()
  ;[customer, other] = await Promise.all(['А', 'Б'].map(async n => (await api.post('/invoicing/contact', { type: 'customer', companyName: `E2E клиент ${n} ${stamp}` })).contact))
  products = await Promise.all(Array.from({ length: ARTICLES }, async (_, i) => (await api.post('/warehouse/product', {
    sku: code(i), name: `E2E проверка ${stamp} ${String(i).padStart(2, '0')}`, category: 'General', type: 'goods', unit: 'pcs', purchasePrice: 2, sellingPrice: 10 + i, taxRate: 20,
    customPrices: [{ name: 'E2E', contactId: other._id, price: 200 + i }],
  })).product))
})

async function draft(count: number): Promise<string> {
  const answer = await api.post('/invoices', {
    type: 'invoice', direction: 'outgoing', contactId: customer._id, issueDate: today(), dueDate: today(), currency: 'EUR', subtotal: 0, taxTotal: 0, total: 0,
    lines: Array.from({ length: count }, (_, i) => ({ productId: products[i % 7]._id, description: `ред ${i + 1} ${products[i % 7].name}`, quantity: i % 5 + 1, unit: 'pcs', unitPrice: 1, discount: 0, taxRate: 20, taxAmount: 0, lineTotal: 0 })),
  })
  expect(answer.invoice?._id, JSON.stringify(answer)).toBeTruthy()
  return answer.invoice._id
}

const rows = (page: Page) => page.locator('.line-table tbody tr')
const qty = (page: Page, line: number) => rows(page).nth(line - 1).locator('input[type="number"]').first()
async function goTo(page: Page, line: number) {
  await rows(page).nth(line - 1).scrollIntoViewIfNeeded()
  await expect(qty(page, line)).toBeVisible()
}
async function open(page: Page, id: string) {
  await signInForUx(page)
  await page.goto(`/invoicing/invoices/${id}/edit`)
  await expect(qty(page, 1)).toBeEnabled()
}

test('a scanned code of thirty characters lands on the line it was scanned into: the first, the middle, the end', async ({ page }) => {
  test.setTimeout(90_000)
  await open(page, await draft(300))
  if (await rows(page).count() === 300) await page.getByRole('button', { name: /Добави ред/ }).click()
  for (const [line, i] of [[1, 20], [150, 21], [301, 22]]) {
    await goTo(page, line)
    const field = rows(page).nth(line - 1).getByTestId('product-field').locator('input')
    await field.click()
    await page.keyboard.press('Control+a')
    await page.keyboard.type(code(i))
    await page.keyboard.press('Enter')
    await expect(field).toHaveValue(products[i].name)
    await expect(qty(page, line)).toBeFocused()
  }
  await expect(rows(page).nth(1)).toContainText(products[1].name)
})

test('lines out of view are copied with their words, and a refused one is marked and has its fields when reached', async ({ page }) => {
  await open(page, await draft(120))
  const copied = await page.evaluate(() => {
    const all = document.querySelectorAll('.line-table tbody tr')
    const range = document.createRange()
    range.setStartBefore(all[79])
    range.setEndAfter(all[99])
    getSelection()!.removeAllRanges()
    getSelection()!.addRange(range)
    return getSelection()!.toString()
  })
  for (let line = 80; line <= 100; line++) expect(copied).toContain(`ред ${line} `)

  await goTo(page, 100)
  await rows(page).nth(99).locator('.price-combobox input').focus()
  await page.keyboard.type('0')
  await page.keyboard.press('Shift+Tab')
  await goTo(page, 1)
  await qty(page, 1).click()
  await expect(rows(page).nth(99).locator('input')).toHaveCount(0)
  await page.keyboard.press('Control+s')
  await expect(rows(page).nth(99)).toHaveClass(/line-refused/)
  await expect(rows(page).nth(99).getByTestId('line-refusal')).toBeAttached()
  await goTo(page, 100)
  await expect(rows(page).nth(99).getByTestId('line-refusal')).toBeVisible()
})

test('a long sale kept over a reload comes back with the figures of lines in and out of view', async ({ page }) => {
  await open(page, await draft(120))
  await goTo(page, 110)
  await qty(page, 110).fill('44')
  await goTo(page, 1)
  await qty(page, 1).fill('33')
  page.on('dialog', d => void d.accept())
  await page.reload()
  await expect(qty(page, 1)).toHaveValue('1')
  await page.locator('.v-app-bar button').filter({ has: page.locator('.mdi-content-save-alert-outline') }).click()
  await page.locator('.v-navigation-drawer--right .v-list-item').first().click()
  await expect(qty(page, 1)).toHaveValue('33')
  await goTo(page, 110)
  await expect(qty(page, 110)).toHaveValue('44')
})

/** All the articles, ticked in the dialog and put on the document together. */
async function tickAll(page: Page) {
  await page.getByTestId('product-details').first().click()
  const dialog = page.getByTestId('product-picker')
  await dialog.locator('[data-testid="filter-search"] input').fill(`E2E проверка ${stamp}`)
  const found = dialog.locator('tbody tr').filter({ hasText: `E2E проверка ${stamp}` })
  await expect(found).toHaveCount(25)
  await dialog.locator('.v-data-table-footer__items-per-page .v-select').click()
  await page.locator('.v-overlay--active .v-list-item').filter({ hasText: /^100$/ }).click()
  await expect(found).toHaveCount(ARTICLES)
  await dialog.locator('thead input[type="checkbox"]').first().click()
  await expect(page.getByTestId('product-picker-selected')).toContainText(String(ARTICLES))
  await page.getByTestId('product-picker-add').click()
  await expect(rows(page)).toHaveCount(ARTICLES + 1)
  await expect(qty(page, 1)).toBeFocused()
}
/** Each line's article and its price, read from the row's text. */
const priced = (page: Page) => () => rows(page).evaluateAll(all => all.slice(0, -1).map((r) => {
  const text = `${(r.querySelector('input') as HTMLInputElement | null)?.value ?? ''} ${r.textContent}`
  return Number(text.match(/(\d+\.\d{4})/)?.[1]) - Number(text.match(/E2E проверка \S+ (\d\d)/)?.[1])
}))
async function choose(page: Page, who: any) {
  await page.getByRole('combobox', { name: /Контрагент|Клиент/ }).first().click()
  await page.keyboard.press('Control+a')
  await page.keyboard.type(who.companyName)
  await page.locator('.v-overlay--active .v-list-item').filter({ hasText: who.companyName }).first().click()
}

test('seventy-five articles ticked, then another customer: one request for all prices each time, and every line has its own', async ({ page }) => {
  test.setTimeout(90_000)
  await signInForUx(page)
  await page.goto('/invoicing/invoices/new')
  await expect(qty(page, 1)).toBeEnabled()
  const asked: string[] = []
  page.on('request', r => { const { pathname } = new URL(r.url()); if (/\/pricing\/|\/warehouse\/product\/[0-9a-f]{24}/.test(pathname)) asked.push(pathname.replace(/^.*\/org\/[^/]+/, '')) })
  await tickAll(page)
  expect(asked.sort()).toEqual(['/pricing/options/for-lines', '/pricing/resolve/for-lines'])

  await expect.poll(priced(page)).toEqual(Array(ARTICLES).fill(10))

  asked.length = 0
  await choose(page, other)
  await expect.poll(priced(page)).toEqual(Array(ARTICLES).fill(200))
  expect(asked.sort()).toEqual(['/pricing/options/for-lines', '/pricing/resolve/for-lines'])
})

test('two answers lost, another customer and back: every line has the price of the customer on the document', async ({ page }) => {
  test.setTimeout(90_000)
  await signInForUx(page)
  await page.goto('/invoicing/invoices/new')
  await expect(qty(page, 1)).toBeEnabled()
  await choose(page, customer)
  await tickAll(page)
  await expect.poll(priced(page)).toEqual(Array(ARTICLES).fill(10))
  const lose = (what: RegExp) => page.route(what, route => route.fulfill({ status: 503, json: { message: 'x' } }))

  // The other customer's prices come, their lists do not.
  await lose(/\/pricing\/options/)
  const lists = page.waitForResponse(/\/pricing\/options/)
  await choose(page, other)
  await lists
  await expect.poll(priced(page)).toEqual(Array(ARTICLES).fill(200))
  await page.unroute(/\/pricing\/options/)

  // Back again, and now only the lists come: a line far down has to ask for its own.
  await lose(/\/pricing\/resolve/)
  await choose(page, customer)
  await expect.poll(priced(page)).toEqual(Array(ARTICLES).fill(10))
})
