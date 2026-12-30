import { test, expect, type Locator, type Page } from '@playwright/test'
import { loginAs, loginForApp } from './helpers/login'
import { activeContact, apiDelete, apiGet, apiLogin, apiPost } from './helpers/api'
import { closeTillSession, openTillSession, ownCashier } from './helpers/cash-register'

/**
 * #1892. A price a person typed stays, whichever answer of a slow server comes after it: a cashier typed a price on a new
 * line of a cash sale before the answer for its quantity, and sold at the answer's. And the till sells half a metre.
 *
 * The answers about prices are held until the test lets them go, and what is typed is typed key by key, in two parts:
 * one before the answers and one after.
 */

const forms = [
  { name: 'invoice', path: '/invoicing/invoices/new?' },
  { name: 'proforma', path: '/invoicing/proforma/new?' },
  { name: 'offer', path: '/invoicing/offer/new?' },
  { name: 'debit note', path: '/invoicing/invoices/new?type=debit_note&' },
  { name: 'credit note', path: '/invoicing/invoices/new?type=credit_note&', plain: true },
]

interface Article { id: string; name: string; sku: string }
/** Sells at 10; at 7 from six pieces on; „E2E special" is 8. */
async function article(n = ''): Promise<Article> {
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}${n}`
  const body = {
    sku: `E2E-LATE-${stamp}`.toUpperCase(), name: `Late ${stamp}`, category: 'Test', type: 'goods', unit: 'pcs', sellingPrice: 10, purchasePrice: 5, taxRate: 20,
    priceTiers: [
      { name: 'E2E from six', percent: 0, finalPrice: 7, manualOverride: true, minQuantity: 6 },
      { name: 'E2E special', percent: 0, finalPrice: n === 'B' ? 3 : 8, manualOverride: true },
    ],
  }
  const res = await apiPost(await apiLogin(), '/warehouse/product', body)
  expect(res.status).toBeLessThan(300)
  return { id: (await res.json()).product._id, name: body.name, sku: body.sku }
}

/**
 * From now the server's answers about prices wait. `asked`: how many do. A quantity has a price of its own only for a
 * customer, so a question that names none is asked for one.
 */
async function holdPrices(page: Page) {
  let free = false
  const waiting: (() => void)[] = []
  const customer = await activeContact(await apiLogin(), 'customer')
  await page.route(/\/pricing\/(resolve|options|last-prices)\?/, async (route) => {
    if (!free) await new Promise<void>((go) => waiting.push(go))
    const url = new URL(route.request().url())
    if (!url.searchParams.has('contactId')) url.searchParams.set('contactId', customer._id ?? customer.id)
    await route.continue({ url: url.href }).catch(() => {})
  })
  return {
    asked: () => waiting.length,
    async letGo() {
      free = true
      for (const go of waiting.splice(0)) go()
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(400) // the cursor a pick moves goes 200 ms after the answer
    },
    hold: () => { free = false },
  }
}

const line = (page: Page, i = 0) => page.locator('.line-table tbody tr').nth(i)
const quantity = (row: Locator) => row.locator('input[type="number"]').first()
const shown = (row: Locator, plain?: boolean) => async () => Number(plain ? await row.getByTestId('price-plain').locator('input').inputValue() : await row.getByTestId('price-value').textContent())
async function intoPrice(row: Locator, plain?: boolean) {
  const input = row.getByTestId(plain ? 'price-plain' : 'price-combobox').locator('input')
  await input.focus()
  if (plain) await input.press('Control+a')
}

for (const { name, path, plain } of forms) {
  test(`${name}: a price typed on a new line stays when the article's own comes after it`, async ({ page }) => {
    const { id } = await article()
    await loginForApp(page)
    const prices = await holdPrices(page)
    await page.goto(`${path}productId=${id}`)
    await expect(line(page).locator('.v-chip').first()).toBeVisible({ timeout: 15000 })
    await expect.poll(prices.asked).toBeGreaterThan(0)
    await intoPrice(line(page), plain)
    await page.keyboard.type('9', { delay: 40 })
    await prices.letGo()
    await page.keyboard.type('.5', { delay: 40 })
    await page.keyboard.press('Tab')
    await expect.poll(shown(line(page), plain)).toBe(9.5)
    await page.waitForTimeout(500)
    expect(await shown(line(page), plain)()).toBe(9.5)
    await expect(quantity(line(page))).toHaveValue('1')
  })

  test(`${name}: a price typed and left stays when the article's own comes after it`, async ({ page }) => {
    const { id } = await article()
    await loginForApp(page)
    const prices = await holdPrices(page)
    await page.goto(`${path}productId=${id}`)
    await expect(line(page).locator('.v-chip').first()).toBeVisible({ timeout: 15000 })
    await intoPrice(line(page), plain)
    // The one the line shows already is typed too: the server's answer (7 from six pieces) is not what the person said.
    await page.keyboard.type(plain ? '9.5' : '10', { delay: 40 })
    await page.keyboard.press('Tab')
    await quantity(line(page)).focus()
    await page.keyboard.press('Control+a')
    await page.keyboard.type('6', { delay: 40 })
    await page.keyboard.press('Tab')
    await prices.letGo()
    expect(await shown(line(page), plain)()).toBe(plain ? 9.5 : 10)
  })
}

for (const { name, path, plain } of [forms[0], forms[4]]) {
  test(`${name}: a text that is no price stays, marked, whatever answer comes after it, and the cursor too`, async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const { id } = await article()
    await loginForApp(page)
    const prices = await holdPrices(page)
    // A credit note asks once, for one piece: answered as for six, 7 and not the 10 the line shows already.
    if (plain) await page.route(/\/pricing\/resolve\?/, (route) => route.fallback({ url: route.request().url().replace('quantity=1', 'quantity=6') }))
    await page.goto(`${path}productId=${id}`)
    await expect(line(page).locator('.v-chip').first()).toBeVisible({ timeout: 15000 })
    await expect.poll(prices.asked).toBeGreaterThan(0)
    // From six pieces the price is 7, not the article's 10: every answer below changes the line's own price.
    await quantity(line(page)).focus()
    await page.keyboard.press('Control+a')
    await page.keyboard.type('6', { delay: 40 })
    const price = line(page).getByTestId(plain ? 'price-plain' : 'price-combobox')
    const text = () => (plain ? price.locator('input').inputValue() : line(page).getByTestId('price-value').textContent())
    await intoPrice(line(page), plain)
    await page.evaluate(() => navigator.clipboard.writeText('9,50 €'))
    await page.keyboard.press('Control+v')
    await prices.letGo()
    await expect(price.locator('input')).toBeFocused()
    await expect(price.locator('input')).toHaveValue('9,50 €')
    await page.keyboard.press('Tab')
    await expect(price).toHaveClass(/v-input--error/)
    // A quantity asked about with the text standing there.
    await quantity(line(page)).focus()
    await page.keyboard.press('Control+a')
    await page.keyboard.type('2', { delay: 40 })
    await page.keyboard.press('Tab')
    await page.waitForTimeout(900)
    expect(await text()).toBe('9,50 €')
    await expect(price).toHaveClass(/v-input--error/)
    if (plain) return
    // Taken away, the line shows the price it has by now: two pieces, 10.
    await quantity(line(page)).focus()
    await page.keyboard.press('Control+a')
    await page.keyboard.type('6', { delay: 40 })
    await page.waitForTimeout(900)
    await price.locator('input').focus()
    await page.keyboard.press('Backspace')
    await expect(line(page).getByTestId('price-value')).toHaveText('7.0000')
    await expect(price).not.toHaveClass(/v-input--error/)
    // One picked with the line's own button goes over such a text.
    await price.locator('input').focus()
    await page.keyboard.type('3,,5', { delay: 40 })
    await page.keyboard.press('Tab')
    await expect(price).toHaveClass(/v-input--error/)
    await line(page).getByRole('button', { name: /select price/i }).click()
    await page.locator('.v-overlay--active .v-list-item').filter({ hasText: 'E2E special' }).first().click()
    await expect(line(page).getByTestId('price-value')).toHaveText('8.0000')
    await expect(price).not.toHaveClass(/v-input--error/)
  })
}

test('invoice: the price of a changed quantity does not come over the one typed after it, nor does a later quantity\'s', async ({ page }) => {
  const { id } = await article()
  await loginForApp(page)
  const prices = await holdPrices(page)
  await page.goto(`/invoicing/invoices/new?productId=${id}`)
  await expect(line(page).locator('.v-chip').first()).toBeVisible({ timeout: 15000 })
  await prices.letGo()
  const type = async (pieces: string) => {
    await quantity(line(page)).focus()
    await page.keyboard.press('Control+a')
    await page.keyboard.type(pieces, { delay: 40 })
  }
  // Nothing typed: the quantity's price is taken, as before.
  await type('6')
  await expect.poll(shown(line(page))).toBe(7)
  await type('2')
  await expect.poll(shown(line(page))).toBe(10)

  prices.hold()
  await type('6')
  await intoPrice(line(page))
  await expect.poll(prices.asked).toBeGreaterThan(0)
  await page.keyboard.type('9.5', { delay: 40 })
  await page.keyboard.press('Tab')
  await prices.letGo()
  expect(await shown(line(page))()).toBe(9.5)
  await type('8')
  await page.waitForTimeout(700)
  expect(await shown(line(page))()).toBe(9.5)
})

test('cash sale: a price typed on a new line stays, the quantity changed before it', async ({ page }) => {
  const { sku } = await article()
  await loginForApp(page)
  const prices = await holdPrices(page)
  await page.goto('/invoicing/cash-sales/draft')
  await page.locator('.register-catalog input').first().fill(sku)
  await page.getByTestId('register-card').first().filter({ hasText: sku }).click()
  const row = page.getByTestId('cart-line-0')
  await expect(row.getByTestId('cart-qty').locator('input')).toBeFocused()
  await page.keyboard.type('6', { delay: 40 })
  await intoPrice(row)
  await expect.poll(prices.asked).toBeGreaterThan(1)
  await page.keyboard.type('9', { delay: 40 })
  await page.waitForTimeout(400) // the quantity's own question goes
  await page.keyboard.type('.5', { delay: 40 })
  await page.keyboard.press('Tab')
  await prices.letGo()
  expect(await shown(row)()).toBe(9.5)
  await expect(page.getByTestId('register-total')).toContainText('68.40')
  await row.getByRole('button', { name: 'Increase' }).or(row.locator('.mdi-plus')).first().click()
  await page.waitForTimeout(700)
  expect(await shown(row)()).toBe(9.5)
})

test('cash sale: the Save under the cart stores nothing over a text that is no figure, and then the figure', async ({ page }) => {
  const { sku } = await article()
  await loginForApp(page)
  let sent = 0
  await page.route(/\/invoices$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    sent++
    await route.abort()
  })
  await page.goto('/invoicing/cash-sales/draft')
  await page.locator('.register-catalog input').first().fill(sku)
  await page.getByTestId('register-card').first().filter({ hasText: sku }).click()
  const field = page.getByTestId('cart-line-0').getByTestId('cart-qty').locator('input')
  const save = page.locator('.v-btn--block').filter({ hasText: 'Save' })
  await expect(field).toBeFocused()
  for (const text of ['3,,5', '1 23']) {
    await field.press('Control+a')
    await page.keyboard.type(text, { delay: 40 })
    await save.click()
    await expect(page.locator('.v-snackbar').filter({ hasText: text })).toBeVisible()
    await expect(field).toHaveValue(text)
  }
  expect(sent).toBe(0)
  await field.press('Control+a')
  await page.keyboard.type('3,5', { delay: 40 })
  await save.click()
  // The article has no stock: the Save goes on to its question, with the figure of the field.
  await expect(page.getByText('Short by 3.5')).toBeVisible()
})

test('credit note: what was typed while its invoice loads is kept under the invoice\'s lines', async ({ page }) => {
  const admin = await apiLogin()
  const [sold, own] = [`Sold ${Date.now()}`, await article('B')]
  const customer = await activeContact(admin, 'customer')
  const today = new Date().toISOString().slice(0, 10)
  const made = await apiPost(admin, '/invoices', {
    type: 'invoice', direction: 'outgoing', status: 'draft', contactId: customer._id ?? customer.id, issueDate: today, dueDate: today, currency: 'EUR',
    lines: [{ description: sold, quantity: 2, unit: 'pcs', unitPrice: 4, discount: 0, taxRate: 20, taxAmount: 1.6, lineTotal: 9.6 }],
    subtotal: 8, discountTotal: 0, taxTotal: 1.6, total: 9.6,
  })
  expect(made.status).toBeLessThan(300)
  const invoice = (await made.json()).invoice
  const issued = await apiPost(admin, `/invoices/${invoice._id ?? invoice.id}/send`, {})
  expect(issued.status, await issued.clone().text()).toBeLessThan(300)
  const { invoiceNumber } = (await apiGet(admin, `/invoices/${invoice._id ?? invoice.id}`)).invoice

  await loginForApp(page)
  await page.goto(`/invoicing/invoices/new?type=credit_note&productId=${own.id}`)
  await expect(line(page).locator('.v-chip').first()).toBeVisible({ timeout: 15000 })
  await page.waitForLoadState('networkidle')
  let go = () => {}
  const wait = new Promise<void>((r) => { go = r })
  await page.route(new RegExp(`/invoices/${invoice._id ?? invoice.id}$`), async (route) => { await wait; await route.continue().catch(() => {}) })
  const related = page.getByLabel('Related Invoice').first()
  await related.click()
  await related.fill(invoiceNumber)
  await page.locator('.v-overlay--active .v-list-item').filter({ hasText: invoiceNumber }).first().click()
  await intoPrice(line(page), true)
  await page.keyboard.type('2.5', { delay: 40 })
  await page.keyboard.press('Tab')
  go()
  await expect(line(page, 1).getByTestId('price-plain').locator('input')).toHaveValue('2.5000', { timeout: 10000 })
  expect([await shown(line(page), true)(), await shown(line(page, 1), true)()]).toEqual([4, 2.5])
  await expect(line(page, 1).locator('.v-chip').first()).toContainText(own.name)
})

test.describe('the till', () => {
  test.use({ viewport: { width: 1366, height: 768 } })
  test('half a metre is sold; 0 pieces and less are refused in words; a line removed gives its price to no other', async ({ page }) => {
    const [a, b, c] = [await article('A'), await article('B'), await article('C')]
    const cashier = await ownCashier('till-half')
    const session = await openTillSession(cashier.session)
    try {
      await loginAs(page, 'acme-corp', cashier.username, cashier.password)
      const prices = await holdPrices(page)
      await prices.letGo()
      await page.goto('/invoicing/cash-sales/new')
      const search = page.locator('.register-catalog input').first()
      const add = async (x: Article) => {
        await search.fill(x.sku)
        await page.getByTestId('register-card').first().filter({ hasText: x.sku }).click()
      }
      const qty = (i: number) => page.getByTestId(`cart-line-${i}`).getByTestId('cart-qty').locator('input')
      await add(a)
      await expect(qty(0)).toBeFocused()

      for (const typed of ['-3', '0.0001']) {
        await qty(0).focus()
        await page.keyboard.press('Control+a')
        await page.keyboard.type(typed, { delay: 40 })
        await page.keyboard.press('Tab')
        await expect(page.locator('.v-snackbar')).toContainText('The quantity must be above 0. It stays 1.')
        await expect(qty(0)).toHaveValue('1')
      }

      // One price for the whole document: 8 for a and c, 3 for b.
      await page.getByTestId('doc-price').click()
      await page.locator('.v-overlay--active .v-list-item').filter({ hasText: 'E2E special' }).click()
      await expect(page.getByTestId('cart-line-0')).toContainText('8.0000')
      prices.hold()
      await add(b)
      await add(c)
      await page.getByTestId('cart-line-0').locator('.mdi-close').click()
      await prices.letGo()
      await expect(page.getByTestId('cart-line-0')).toContainText(b.name)
      await expect(page.getByTestId('cart-line-0')).toContainText('3.0000')
      await expect(page.getByTestId('cart-line-1')).toContainText('8.0000')
      await page.getByTestId('cart-line-1').locator('.mdi-close').click()

      await qty(0).focus()
      await page.keyboard.press('Control+a')
      await page.keyboard.type('0.5', { delay: 40 })
      await page.keyboard.press('Tab')
      // 0.5 × 3 = 1.50 net, 1.80 with VAT.
      await expect(page.getByTestId('register-total')).toContainText('1.80')
      await page.getByTestId('complete-sale').click()
      await expect(page.getByTestId('last-sale-total')).toContainText('1.80')

      // A server's refusal, as an older page could still get it, is said by its code.
      await add(a)
      await page.route('**/transaction', (route) => route.fulfill({ status: 422, json: { code: 'sale_quantity_invalid', lines: [{ line: 1 }], message: 'x' } }))
      await page.getByTestId('complete-sale').click()
      await expect(page.locator('.v-snackbar')).toContainText('The quantity on line 1 must be above 0')
    } finally {
      await closeTillSession(session.id, cashier.session)
      await cashier.drop()
      const admin = await apiLogin()
      for (const x of [a, b, c]) await apiDelete(admin, `/warehouse/product/${x.id}`)
    }
  })
})
