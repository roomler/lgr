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
  const { invoice } = await apiGet(admin, `/invoices/${sold.id}`)
  return { customers, articles, invoice: { id: sold.id, number: String(invoice.invoiceNumber) } }
}

/** The page's questions about prices and scanned codes, and what a Save sends. */
async function wire(page: Page, questions = /\/(pricing\/(resolve|options|last-prices)|(catalog|product)\/lookup)\?/) {
  let how: 'free' | 'hold' | 'fail' = 'free'
  let waiting: { url: string; go: () => void }[] = []
  const sent: { quantity: number; unitPrice: number }[][] = []
  /** A save is stored once this resolves; null: it goes no further. */
  let stored: Promise<void> | null = null
  await page.route(questions, async (route) => {
    if (how === 'fail') return route.fulfill({ status: 500, json: { message: 'x' } })
    if (how === 'hold') await new Promise<void>((go) => waiting.push({ url: route.request().url(), go }))
    await route.continue().catch(() => {})
  })
  await page.route(/\/invoices$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    sent.push(route.request().postDataJSON().lines.filter((l: any) => l.productId).map((l: any) => ({ quantity: l.quantity, unitPrice: l.unitPrice })))
    if (!stored) return route.abort()
    await stored
    await route.continue()
  })
  return {
    sent, asked: () => waiting.length,
    hold: () => { how = 'hold' },
    fail: () => { how = 'fail' },
    /** The next save is stored, once the returned function is called. */
    storeOnce: () => { let go = () => {}; stored = new Promise((r) => { go = r }); return () => go() },
    /** What waits is answered: all of it, or what `only` names, and the rest waits on. */
    letGo: (only?: string) => {
      if (!only) how = 'free'
      const now = waiting.filter((w) => !only || w.url.includes(only))
      waiting = waiting.filter((w) => !now.includes(w))
      for (const w of now) w.go()
    },
    free: () => { how = 'free' },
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

// ── #1898: the page left while Save waits ──
const question = (page: Page) => page.locator('.v-dialog').filter({ hasText: 'You have unsaved changes' })
const toldNotSaved = (page: Page) => page.locator('.v-snackbar').filter({ hasText: 'was not saved: you left the page' })
async function leaveByTheMenu(page: Page) {
  await page.locator('.top-menu-inline').getByRole('button', { name: /Outgoing/ }).click()
  await page.locator('.v-overlay--active .v-list-item').filter({ hasText: 'Proforma' }).first().click()
}
/** The articles of each entry under Pending changes. */
const kept = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('lgr_pending_changes_'))
  .flatMap((k) => JSON.parse(localStorage.getItem(k)!)).map((e: any) => e.formData.lines.filter((l: any) => l.productId).length))

for (const name of ['cash sale', 'invoice'] as const) {
  test(`${name}: nothing is sent while the question about leaving stands; staying lets Save go on`, async ({ page }) => {
    const { form, net, customers } = await open(page, name)
    net.hold()
    await choose(page, form, customers[1].name)
    await form.save(page).click()
    await leaveByTheMenu(page)
    await expect(question(page)).toBeVisible()
    net.letGo()
    await expect(price(page, form)).toHaveText('6.0000')
    await page.waitForTimeout(500)
    expect(net.sent).toEqual([])
    // Staying: the Save that was pressed goes on.
    await question(page).getByRole('button', { name: 'Cancel' }).click()
    await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 6 }]])
  })

  test(`${name}: left while Save waits: said, kept once and never stored`, async ({ page }) => {
    const { form, net, customers } = await open(page, name)
    net.hold()
    await choose(page, form, customers[1].name)
    await form.save(page).click()
    await leaveByTheMenu(page)
    await question(page).getByLabel("Don't show this again").check()
    await question(page).getByRole('button', { name: 'Confirm' }).click()
    await expect(page).toHaveURL(/proforma/)
    await expect(toldNotSaved(page)).toBeVisible()
    net.letGo()
    await page.waitForTimeout(700)
    expect(net.sent).toEqual([])
    expect(await kept(page)).toEqual([1])
    await expect(page).toHaveURL(/proforma/)
  })

  test(`${name}: "do not show again" ticked before: left while Save waits is said, and it is kept once`, async ({ page }) => {
    const { form, net, customers } = await open(page, name)
    await page.evaluate(() => {
      const { id } = JSON.parse(atob(localStorage.getItem('lgr_token')!.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')))
      localStorage.setItem(`lgr:pending-changes:dialog-ack:${id}`, 'true')
    })
    net.hold()
    await choose(page, form, customers[1].name)
    await form.save(page).click()
    await leaveByTheMenu(page)
    await expect(toldNotSaved(page)).toBeVisible()
    net.letGo()
    await page.waitForTimeout(700)
    expect(net.sent).toEqual([])
    expect(await kept(page)).toEqual([1])
  })

  test(`${name}: stored while the question about leaving stands: the question goes, and nothing is kept as new`, async ({ page }) => {
    const { form, net } = await open(page, name)
    const answer = net.storeOnce()
    await form.save(page).click()
    await expect.poll(() => net.sent.length).toBe(1)
    await leaveByTheMenu(page)
    await expect(question(page)).toBeVisible()
    answer()
    await expect(question(page)).toBeHidden()
    await expect(page.locator('.v-snackbar').filter({ hasText: /success/i })).toBeVisible()
    expect((await kept(page))).toEqual([])
  })
}

test('invoice: left once Save was sent: stored, and not kept as well', async ({ page }) => {
  const { form, net } = await open(page, 'invoice')
  const answer = net.storeOnce()
  await form.save(page).click()
  await expect.poll(() => net.sent.length).toBe(1)
  await leaveByTheMenu(page)
  await question(page).getByRole('button', { name: 'Confirm' }).click()
  await expect(page).toHaveURL(/proforma/)
  expect(await kept(page)).toEqual([1])
  answer()
  await expect.poll(() => kept(page)).toEqual([])
  await expect(toldNotSaved(page)).toBeHidden()
})

test('cash sale: left while the server is asked whether there is enough: not stored, and said', async ({ page }) => {
  const { form, net } = await open(page, 'cash sale')
  let go = () => {}
  await page.route(/stock-availability\/check/, async (route) => { await new Promise<void>((r) => { go = r }); await route.continue().catch(() => {}) })
  const asked = page.waitForRequest(/stock-availability\/check/)
  await form.save(page).click()
  await asked
  await leaveByTheMenu(page)
  await question(page).getByRole('button', { name: 'Confirm' }).click()
  await expect(page).toHaveURL(/proforma/)
  go()
  await expect(toldNotSaved(page)).toBeVisible()
  expect(net.sent).toEqual([])
  expect(await kept(page)).toEqual([1])
})

for (const name of ['cash sale', 'invoice'] as const) {
  test(`${name}: a code scanned while Save waits for a price is in what is stored`, async ({ page }) => {
    const { form, net, customers, articles } = await open(page, name)
    const search = name === 'invoice' ? page.getByTestId('product-field').locator('input').last() : page.locator('.register-catalog input').first()
    net.hold()
    await choose(page, form, customers[1].name)
    await form.save(page).click()
    await search.click()
    if (name === 'invoice') await page.keyboard.type(articles[1].sku, { delay: 3 }) // by the scanner's pace
    else await search.fill(articles[1].sku)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(300)
    net.letGo('/pricing/')
    await page.waitForTimeout(600)
    expect(net.sent).toEqual([])
    net.letGo()
    await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 6 }, { quantity: 1, unitPrice: 6 }]])
  })

  test(`${name}: no price came: one that comes another way is no refusal any more, and a look at the prices is none`, async ({ page }) => {
    const { form, net, customers } = await open(page, name)
    const said = page.locator('.v-snackbar').filter({ hasText: 'the server gave no price for a line' })
    net.fail()
    await choose(page, form, customers[1].name)
    await page.waitForLoadState('networkidle')
    net.free()
    await type(page, form, '2')
    // An invoice's Tab goes into the price, which is to be opened later.
    if (name === 'cash sale') await page.keyboard.press('Tab')
    await expect(price(page, form)).toHaveText('6.0000')
    await form.save(page).click()
    await expect.poll(() => net.sent).toEqual([[{ quantity: 2, unitPrice: 6 }]])

    net.sent.length = 0
    net.fail()
    await choose(page, form, customers[0].name)
    await form.save(page).click()
    await expect(said).toBeVisible()
    expect(net.sent).toEqual([])
    const asked = page.waitForResponse(/\/pricing\/options\?/)
    await price(page, form).click()
    await asked
    await page.keyboard.press('Escape')
    await form.save(page).click()
    await expect.poll(() => net.sent, { timeout: 2000 }).toEqual([[{ quantity: 2, unitPrice: 6 }]])
  })
}

test('invoice: the last price failed, then came: Save goes at the first press', async ({ page }) => {
  const { form, net } = await open(page, 'invoice')
  const last = page.getByTestId('last-price-checkbox').locator('input')
  net.fail()
  await last.click()
  await page.waitForLoadState('networkidle')
  net.free()
  await last.click()
  await expect(price(page, form)).toHaveText('10.0000')
  await last.click()
  await expect(price(page, form)).toHaveText('5.5000')
  await form.save(page).click()
  await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 5.5 }]])
})

const save = (page: Page) => forms.invoice.save(page).click()
const notRead = (page: Page) => page.locator('.v-snackbar').filter({ hasText: 'did not give the document or the article' })
const sources = {
  'debit note, its invoice picked': '?type=debit_note',
  'credit note, its invoice picked': '?type=credit_note',
  'debit note from the invoice': '?type=debit_note&relatedInvoiceId=',
  'credit note from the invoice': '?type=credit_note&relatedInvoiceId=',
  'a copy of an invoice': '?copyOf=',
}
for (const [name, query] of Object.entries(sources)) {
  test(`${name}: Save waits until it was read; not read, it says so and stores nothing`, async ({ page }) => {
    const { customers, invoice } = await world()
    await loginForApp(page)
    const net = await wire(page, /\/invoices\/[0-9a-f]{24}$/)
    const picks = !query.endsWith('=')
    const start = async () => {
      await page.goto(`/invoicing/invoices/new${query}${picks ? '' : invoice.id}`)
      if (picks) {
        await choose(page, forms.invoice, customers[0].name)
        const field = page.locator('.v-autocomplete').filter({ hasText: 'Related Invoice' }).locator('input').first()
        await field.click()
        await page.locator('.v-overlay--active .v-list-item').filter({ hasText: invoice.number }).first().click()
      }
    }
    net.hold()
    await start()
    await expect.poll(() => net.asked()).toBeGreaterThan(0)
    await save(page)
    await page.waitForTimeout(500)
    expect(net.sent).toEqual([])
    net.letGo()
    await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 5.5 }]])

    net.sent.length = 0
    net.fail()
    await page.goto('about:blank')
    await start()
    await page.waitForLoadState('networkidle')
    await save(page)
    await expect(notRead(page)).toBeVisible()
    expect(net.sent).toEqual([])
  })
}

test('bill: the prices that follow the purchase price move with one typed right before Save', async ({ page }) => {
  const admin = await apiLogin()
  const sku = `E2E-BILL-${Date.now().toString(36)}`.toUpperCase()
  await made(admin, '/warehouse/product', {
    sku, name: sku, category: 'Test', type: 'goods', unit: 'pcs', sellingPrice: 10, purchasePrice: 4, taxRate: 20,
    priceTiers: [{ name: 'E2E margin', percent: 50, finalPrice: 6, manualOverride: false }],
  }, 'product')
  const supplier = (await made(admin, '/invoicing/contact', { type: 'supplier', companyName: `Sup ${sku}`, isActive: true }, 'contact')).companyName
  await loginForApp(page)
  const net = await wire(page, /\/warehouse\/product\/[0-9a-f]{24}/)
  await page.goto('/invoicing/bills/new')
  await choose(page, forms.invoice, supplier)
  await page.getByLabel(/supplier invoice/i).first().fill(sku)
  net.hold()
  const field = page.getByTestId('product-field').locator('input').last()
  await field.click()
  await field.fill(sku)
  await page.locator('.pld-item').filter({ hasText: sku }).first().click()
  await page.getByTestId('price-plain').locator('input').first().focus()
  await page.keyboard.press('Control+a')
  await page.keyboard.type('5', { delay: 40 })
  await page.keyboard.press('Tab')
  const sent = page.waitForRequest((r) => r.method() === 'POST' && /\/invoices/.test(r.url()))
  await save(page)
  await page.waitForTimeout(500)
  net.letGo()
  expect((await sent).postDataJSON().productUpdates).toMatchObject([{ purchasePrice: 5, priceTiers: [{ name: 'E2E margin', finalPrice: 7.5 }] }])
})
