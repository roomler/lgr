import { test, expect, type Page } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { apiGet, apiLogin, apiPost } from './helpers/api'

/**
 * #1895. Save pressed before a price that was asked for has come waits for it: it stored the price from before. No answer:
 * it says so and stores nothing, and a second press goes on with what the page shows.
 *
 * The server's answers are held until the test lets them go. What a Save sends is caught, and goes no further.
 */
type Admin = Awaited<ReturnType<typeof apiLogin>>
const today = new Date().toISOString().slice(0, 10)
async function made(admin: Admin, path: string, body: unknown, key: string) {
  const res = await apiPost(admin, path, body)
  expect(res.status, await res.clone().text()).toBeLessThan(300)
  const it = (await res.json())[key]
  return { ...it, id: String(it._id ?? it.id) }
}

/** Two customers, two articles at 10: 7 from six pieces on, 6 to the second customer; the first was last sold it at 5.5. */
async function world() {
  const admin = await apiLogin()
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const customers = [] as { id: string; name: string }[]
  for (const n of ['One', 'Two']) {
    const name = `Wait ${stamp} ${n}`
    customers.push({ name, id: (await made(admin, '/invoicing/contact', { type: 'customer', companyName: name, isActive: true }, 'contact')).id })
  }
  const warehouses = (await apiGet(admin, '/warehouse/warehouse?size=50')).warehouses.filter((w: any) => w.type !== 'external').map((w: any) => String(w._id ?? w.id))
  const articles = [] as { id: string; sku: string; name: string }[]
  for (const n of ['A', 'B']) {
    const [sku, name] = [`E2E-WAIT-${stamp}-${n}`.toUpperCase(), `Wait ${stamp} ${n}`]
    const { id } = await made(admin, '/warehouse/product', {
      sku, name, category: 'Test', type: 'goods', unit: 'pcs', sellingPrice: 10, purchasePrice: 5, taxRate: 20,
      priceTiers: [
        { name: 'E2E from six', percent: 0, finalPrice: 7, manualOverride: true, minQuantity: 6 },
        { name: 'E2E second', percent: 0, finalPrice: 6, manualOverride: true, contactIds: [customers[1].id] },
      ],
    }, 'product')
    for (const toWarehouseId of warehouses) {
      const receipt = await made(admin, '/warehouse/movement', { type: 'receipt', date: today, toWarehouseId, lines: [{ productId: id, quantity: 100, unitCost: 1, totalCost: 100 }], totalAmount: 100 }, 'stockMovement')
      expect((await apiPost(admin, `/warehouse/movement/${receipt.id}/confirm`, {})).status).toBeLessThan(300)
    }
    articles.push({ id, sku, name })
  }
  const sold = await made(admin, '/invoices', {
    type: 'invoice', direction: 'outgoing', contactId: customers[0].id, issueDate: today, dueDate: today, currency: 'EUR',
    lines: [{ productId: articles[0].id, warehouseId: warehouses[0], description: articles[0].name, quantity: 1, unit: 'pcs', unitPrice: 5.5, discount: 0, taxRate: 20, taxAmount: 1.1, lineTotal: 6.6 }],
    subtotal: 5.5, discountTotal: 0, taxTotal: 1.1, total: 6.6,
  }, 'invoice')
  const issued = await apiPost(admin, `/invoices/${sold.id}/send`, {})
  expect(issued.status, await issued.clone().text()).toBeLessThan(300)
  return { customers, articles }
}

/** The page's questions about prices and scanned codes, and what a Save sends. */
async function wire(page: Page) {
  let how: 'free' | 'hold' | 'fail' = 'free'
  const waiting: (() => void)[] = []
  const sent: { quantity: number; unitPrice: number }[][] = []
  await page.route(/\/(pricing\/(resolve|options|last-prices)|catalog\/lookup)\?/, async (route) => {
    if (how === 'fail') return route.fulfill({ status: 500, json: { message: 'x' } })
    if (how === 'hold') await new Promise<void>((go) => waiting.push(go))
    await route.continue().catch(() => {})
  })
  await page.route(/\/invoices$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    sent.push(route.request().postDataJSON().lines.filter((l: any) => l.productId).map((l: any) => ({ quantity: l.quantity, unitPrice: l.unitPrice })))
    await route.abort()
  })
  return {
    sent, asked: () => waiting.length,
    hold: () => { how = 'hold' },
    fail: () => { how = 'fail' },
    letGo: () => { how = 'free'; for (const go of waiting.splice(0)) go() },
  }
}

const forms = {
  'cash sale': {
    path: '/invoicing/cash-sales/draft',
    row: (page: Page) => page.getByTestId('cart-line-0'),
    quantity: (page: Page) => page.getByTestId('cart-line-0').getByTestId('cart-qty').locator('input'),
    party: (page: Page) => page.getByTestId('cash-sale-party').locator('input').first(),
    save: (page: Page) => page.locator('.v-btn--block').filter({ hasText: 'Save' }),
  },
  invoice: {
    path: '/invoicing/invoices/new',
    row: (page: Page) => page.locator('.line-table tbody tr').first(),
    quantity: (page: Page) => page.locator('.line-table tbody tr').first().locator('.decimal-field input').first(),
    party: (page: Page) => page.locator('.v-autocomplete input').first(),
    save: (page: Page) => page.locator('[data-action="save"]').first().getByRole('button').first(),
  },
}
type Form = (typeof forms)[keyof typeof forms]

async function choose(page: Page, form: Form, name: string) {
  await form.party(page).click()
  await form.party(page).fill(name)
  await page.locator('.v-overlay--active .v-list-item').filter({ hasText: name }).first().click()
}
async function card(page: Page, sku: string) {
  await page.locator('.register-catalog input').first().fill(sku)
  await page.getByTestId('register-card').filter({ hasText: sku }).first().click()
}
const price = (page: Page, form: Form) => form.row(page).getByTestId('price-value')

/** The form with the first customer and one piece of the first article, all answered. */
async function open(page: Page, name: keyof typeof forms) {
  const w = await world()
  const form: Form = forms[name]
  await loginForApp(page)
  const net = await wire(page)
  await page.goto(form.path + (name === 'invoice' ? `?productId=${w.articles[0].id}` : ''))
  if (name === 'cash sale') await card(page, w.articles[0].sku)
  await expect(price(page, form)).toHaveText('10.0000', { timeout: 15000 })
  await choose(page, form, w.customers[0].name)
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(400)
  return { ...w, form, net }
}
async function type(page: Page, form: Form, pieces: string) {
  await form.quantity(page).focus()
  await page.keyboard.press('Control+a')
  await page.keyboard.type(pieces, { delay: 40 })
}
/** Save is pressed with the answers held: nothing goes until they come, then this. */
async function savesOnly(page: Page, form: Form, net: Awaited<ReturnType<typeof wire>>, lines: { quantity: number; unitPrice: number }[]) {
  await form.save(page).click()
  await page.waitForTimeout(700)
  expect(net.sent).toEqual([])
  expect(net.asked()).toBeGreaterThan(0)
  net.letGo()
  await expect.poll(() => net.sent).toEqual([lines])
}

for (const name of ['cash sale', 'invoice'] as const) {
  test(`${name}: Save waits for the price of another customer`, async ({ page }) => {
    const { form, net, customers } = await open(page, name)
    net.hold()
    await choose(page, form, customers[1].name)
    await savesOnly(page, form, net, [{ quantity: 1, unitPrice: 6 }])
  })

  test(`${name}: Save waits for the price of a quantity`, async ({ page }) => {
    const { form, net } = await open(page, name)
    net.hold()
    await type(page, form, '6')
    await savesOnly(page, form, net, [{ quantity: 6, unitPrice: 7 }])
  })

  test(`${name}: no price comes: said, nothing stored, and the second press goes on; a typed price is not waited over`, async ({ page }) => {
    // The page's own clock is moved on: its ten seconds are not sat out.
    await page.clock.install()
    const { form, net, customers } = await open(page, name)
    const said = page.locator('.v-snackbar').filter({ hasText: 'the server gave no price for a line' })
    net.fail()
    await choose(page, form, customers[1].name)
    await form.save(page).click()
    await expect(said).toBeVisible()
    expect(net.sent).toEqual([])
    await form.save(page).click()
    await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 10 }]])

    // Held for good: ten seconds, then the same.
    net.sent.length = 0
    await page.clock.fastForward(8500)
    await expect(said).toBeHidden()
    net.hold()
    await choose(page, form, customers[0].name)
    await form.save(page).click()
    await page.waitForTimeout(300)
    await page.clock.fastForward(8500)
    await page.waitForTimeout(300)
    await expect(said).toBeHidden()
    await page.clock.fastForward(1500)
    await expect(said).toBeVisible()
    expect(net.sent).toEqual([])
    await form.save(page).click()
    await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 10 }]])

    net.sent.length = 0
    await choose(page, form, customers[1].name)
    await form.row(page).getByTestId('price-combobox').locator('input').focus()
    await page.keyboard.type('9.5', { delay: 40 })
    await form.save(page).click()
    await expect.poll(() => net.sent, { timeout: 2000 }).toEqual([[{ quantity: 1, unitPrice: 9.5 }]])
  })
}

test('invoice: Save waits for the last price', async ({ page }) => {
  const { form, net } = await open(page, 'invoice')
  net.hold()
  await page.getByTestId('last-price-checkbox').locator('input').click()
  await savesOnly(page, form, net, [{ quantity: 1, unitPrice: 5.5 }])
})

test('cash sale: an article scanned or clicked right before Save is in what is stored', async ({ page }) => {
  const { form, net, articles } = await open(page, 'cash sale')
  const search = page.locator('.register-catalog input').first()
  net.hold()
  await search.fill(articles[1].sku)
  await page.keyboard.press('Enter')
  await savesOnly(page, form, net, [{ quantity: 1, unitPrice: 10 }, { quantity: 1, unitPrice: 10 }])
  // One more of the first, by its card.
  net.sent.length = 0
  await search.fill(articles[0].sku)
  await expect(page.getByTestId('register-card')).toHaveCount(1)
  net.hold()
  await page.getByTestId('register-card').first().click()
  await savesOnly(page, form, net, [{ quantity: 2, unitPrice: 10 }, { quantity: 1, unitPrice: 10 }])
  // A code of nothing: said, and the second press goes on.
  net.sent.length = 0
  net.hold()
  await search.fill('no such article')
  await page.keyboard.press('Enter')
  await form.save(page).click()
  net.letGo()
  await expect(page.locator('.v-snackbar').filter({ hasText: 'a scanned code gave no line' })).toBeVisible()
  expect(net.sent).toEqual([])
  await form.save(page).click()
  await expect.poll(() => net.sent.length).toBe(1)
})
