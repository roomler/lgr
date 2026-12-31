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
  /** An invoice of the first customer over the first article at 5.5: a draft, and issued. */
  const draft = async (quantity = 1) => {
    const [net, vat] = [5.5 * quantity, 1.1 * quantity]
    const { id } = await made(admin, '/invoices', {
      type: 'invoice', direction: 'outgoing', contactId: customers[0].id, issueDate: today, dueDate: today, currency: 'EUR',
      lines: [{ productId: articles[0].id, warehouseId: warehouses[0], description: articles[0].name, quantity, unit: 'pcs', unitPrice: 5.5, discount: 0, taxRate: 20, taxAmount: vat, lineTotal: net + vat }],
      subtotal: net, discountTotal: 0, taxTotal: vat, total: net + vat,
    }, 'invoice')
    return { id }
  }
  const invoiced = async (quantity: number) => {
    const { id } = await draft(quantity)
    const issued = await apiPost(admin, `/invoices/${id}/send`, {})
    expect(issued.status, await issued.clone().text()).toBeLessThan(300)
    return { id, number: String((await apiGet(admin, `/invoices/${id}`)).invoice.invoiceNumber) }
  }
  return { customers, articles, invoice: await invoiced(1), invoiced, draft }
}

/** The page's questions about prices and scanned codes, and what a Save sends. */
async function wire(page: Page, questions = /\/(pricing\/(resolve|options|last-prices)|(catalog|product)\/lookup)\?/) {
  let how: 'free' | 'hold' | 'fail' = 'free'
  let failure = 500
  let waiting: { url: string; go: () => void }[] = []
  const sent: { quantity: number; unitPrice: number }[][] = []
  /** A save is stored once this resolves; null: it goes no further. */
  let stored: Promise<void> | null = null
  await page.route(questions, async (route) => {
    if (how === 'fail') return route.fulfill({ status: failure, json: { message: 'x' } })
    if (how === 'hold') await new Promise<void>((go) => waiting.push({ url: route.request().url(), go }))
    if (how === 'fail') return route.fulfill({ status: failure, json: { message: 'x' } })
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
    fail: (status = 500) => { how = 'fail'; failure = status },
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
    /** What waits gets no answer but a refusal. */
    failHeld: () => { how = 'fail'; for (const w of waiting.splice(0)) w.go() },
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

const go = (page: Page, to: string) => page.evaluate((path) => { (document.querySelector('#app') as any).__vue_app__.config.globalProperties.$router.push(path).catch(() => {}) }, to)

for (const name of ['cash sale', 'invoice'] as const) {
  test(`${name}: left for a page that does not load: the form stays, and its Save goes at the first press`, async ({ page }) => {
    const { form, net } = await open(page, name)
    await page.route(/\/ui\/.*\.(js|css)(\?|$)/, (route) => route.fulfill({ status: 404, body: 'gone' }))
    const refused = page.waitForResponse((r) => r.status() === 404 && /\/ui\//.test(r.url()))
    await go(page, '/payroll/employees')
    await question(page).getByRole('button', { name: 'Confirm' }).click()
    await refused
    await page.waitForTimeout(500)
    await form.save(page).click()
    await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 10 }]])
    await expect(toldNotSaved(page)).toBeHidden()
  })

  test(`${name}: left while Save waits, for a page that does not load: the next Save goes at the first press`, async ({ page }) => {
    const { form, net, customers } = await open(page, name)
    await page.route(/\/ui\/.*\.(js|css)(\?|$)/, (route) => route.fulfill({ status: 404, body: 'gone' }))
    net.hold()
    await choose(page, form, customers[1].name)
    await form.save(page).click()
    const refused = page.waitForResponse((r) => r.status() === 404 && /\/ui\//.test(r.url()))
    await go(page, '/payroll/employees')
    await question(page).getByRole('button', { name: 'Confirm' }).click()
    await refused
    net.letGo()
    await expect(price(page, form)).toHaveText('6.0000')
    await page.waitForTimeout(500)
    expect(net.sent).toEqual([])
    await form.save(page).click()
    await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 6 }]])
  })

  test(`${name}: a second question over the first, the price between them: staying lets Save go on`, async ({ page }) => {
    const { form, net, customers } = await open(page, name)
    net.hold()
    await choose(page, form, customers[1].name)
    await form.save(page).click()
    await go(page, '/invoicing/proforma')
    await expect(question(page)).toBeVisible()
    net.letGo()
    await expect(price(page, form)).toHaveText('6.0000')
    await go(page, '/invoicing/contacts')
    await page.waitForTimeout(400)
    expect(net.sent).toEqual([])
    await question(page).getByRole('button', { name: 'Cancel' }).click()
    await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 6 }]])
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
    if (query.includes('_note')) await expect(relatedField(page)).toContainText('required')
    else await expect(notRead(page)).toBeVisible()
    expect(net.sent).toEqual([])
  })
}

const relatedField = (page: Page) => page.locator('.v-autocomplete').filter({ hasText: 'Related Invoice' })
/** #1915: which invoice was not read, over the form, and the field with nothing in it. */
async function notNamed(page: Page, number: string) {
  await expect(page.getByTestId('form-refusal')).toContainText(`Invoice ${number} could not be read`)
  await expect(relatedField(page).locator('input').first()).toHaveValue('')
  await expect(relatedField(page)).not.toContainText(number)
}
async function savesNothing(page: Page, net: Awaited<ReturnType<typeof wire>>) {
  for (let n = 0; n < 3; n++) {
    await save(page)
    await page.waitForTimeout(400)
  }
  await expect(relatedField(page)).toContainText('required')
  expect(net.sent).toEqual([])
}
async function savedNote(page: Page) {
  const sent = page.waitForRequest((r) => r.method() === 'POST' && /\/invoices$/.test(r.url()))
  await save(page)
  const { relatedInvoiceId, lines } = (await sent).postDataJSON()
  return { relatedInvoiceId, lines: lines.map((l: any) => [l.quantity, l.unitPrice]) }
}

async function pickInvoice(page: Page, number: string) {
  const field = page.locator('.v-autocomplete').filter({ hasText: 'Related Invoice' }).locator('input').first()
  await field.click()
  await field.fill(number)
  await page.locator('.v-overlay--active .v-list-item').filter({ hasText: number }).first().click()
}

test('credit note: an invoice that was not read, another, then the first again and read: Save goes at the first press', async ({ page }) => {
  const { customers, invoice, invoiced } = await world()
  const other = await invoiced(2)
  await loginForApp(page)
  const net = await wire(page, /\/invoices\/[0-9a-f]{24}$/)
  await page.goto('/invoicing/invoices/new?type=credit_note')
  await choose(page, forms.invoice, customers[0].name)
  net.fail()
  await pickInvoice(page, invoice.number)
  await page.waitForLoadState('networkidle')
  net.free()
  await pickInvoice(page, other.number)
  await expect(forms.invoice.quantity(page)).toHaveValue('2')
  await pickInvoice(page, invoice.number)
  await expect(forms.invoice.quantity(page)).toHaveValue('1')
  await save(page)
  await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 5.5 }]])
  await expect(notRead(page)).toBeHidden()
})

test('credit note from an invoice that was not read, then picked by hand and read: Save goes at the first press', async ({ page }) => {
  const { customers, invoiced } = await world()
  const invoice = await invoiced(2)
  await loginForApp(page)
  const net = await wire(page, /\/invoices\/[0-9a-f]{24}$/)
  net.fail()
  await page.goto(`/invoicing/invoices/new?type=credit_note&relatedInvoiceId=${invoice.id}`)
  await page.waitForLoadState('networkidle')
  net.free()
  await choose(page, forms.invoice, customers[0].name)
  await pickInvoice(page, invoice.number)
  await expect(forms.invoice.quantity(page)).toHaveValue('2')
  await save(page)
  await expect.poll(() => net.sent).toEqual([[{ quantity: 2, unitPrice: 5.5 }]])
  await expect(notRead(page)).toBeHidden()
})

test('credit note: an invoice picked before the one on the page holds no Save', async ({ page }) => {
  const { customers, invoice, invoiced } = await world()
  const other = await invoiced(2)
  await loginForApp(page)
  const net = await wire(page, new RegExp(`/invoices/${invoice.id}$`))
  await page.goto('/invoicing/invoices/new?type=credit_note')
  await choose(page, forms.invoice, customers[0].name)
  net.hold()
  await pickInvoice(page, invoice.number)
  await expect.poll(() => net.asked()).toBeGreaterThan(0)
  await pickInvoice(page, other.number)
  await expect(forms.invoice.quantity(page)).toHaveValue('2')
  await save(page)
  await expect.poll(() => net.sent, { timeout: 5000 }).toEqual([[{ quantity: 2, unitPrice: 5.5 }]])
})

/** An article on the last row, which is the first one with a price. */
async function put(page: Page, sku: string) {
  const field = page.getByTestId('product-field').locator('input').last()
  await field.click()
  await field.fill(sku)
  await page.locator('.pld-item').filter({ hasText: sku }).first().click()
  await expect(price(page, forms.invoice)).toHaveText('10.0000')
}

for (const name of ['debit note, its invoice picked', 'credit note from the invoice', 'a copy of an invoice'] as const) {
  test(`${name}: left before it was read: what is kept opens with it, read again`, async ({ page }) => {
    const { customers, invoice, articles } = await world()
    await loginForApp(page)
    const net = await wire(page, new RegExp(`/invoices/${invoice.id}$`))
    const query = sources[name], picks = !query.endsWith('=')
    await page.goto('/invoicing/contacts')
    await page.waitForLoadState('networkidle')
    net.hold()
    await go(page, `/invoicing/invoices/new${query}${picks ? '' : invoice.id}`)
    if (picks) {
      await choose(page, forms.invoice, customers[0].name)
      await pickInvoice(page, invoice.number)
    }
    await expect.poll(() => net.asked()).toBeGreaterThan(0)
    // What was typed meanwhile is kept with it, and stays.
    if (picks) await put(page, articles[1].sku)
    await save(page)
    await go(page, '/invoicing/proforma')
    await question(page).getByRole('button', { name: 'Confirm' }).click()
    await expect(page).toHaveURL(/proforma/)
    await expect(toldNotSaved(page)).toBeVisible()
    net.letGo()
    const id = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('lgr_pending_changes_')).flatMap((k) => JSON.parse(localStorage.getItem(k)!))[0].id)
    await page.locator('.v-snackbar').getByRole('button').first().click().catch(() => {})
    net.hold()
    await go(page, `/invoicing/invoices/new${query}${picks ? '' : invoice.id}&restore=${id}`)
    await expect.poll(() => net.asked()).toBeGreaterThan(0)
    await page.waitForTimeout(300)
    await save(page) // it waits for it here too
    await page.waitForTimeout(400)
    expect(net.sent).toEqual([])
    const body = page.waitForRequest((r) => r.method() === 'POST' && /\/invoices$/.test(r.url()))
    net.letGo()
    const sent = (await body).postDataJSON()
    await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 5.5 }, ...(picks ? [{ quantity: 1, unitPrice: 10 }] : [])]])
    expect(String(sent.contactId)).toBe(customers[0].id)
    expect(sent.relatedInvoiceId).toBe(name === 'a copy of an invoice' ? undefined : invoice.id)
  })
}

const keptId = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('lgr_pending_changes_')).flatMap((k) => JSON.parse(localStorage.getItem(k)!))[0].id)
async function leaveAndKeep(page: Page) {
  await go(page, '/invoicing/proforma')
  await question(page).getByRole('button', { name: 'Confirm' }).click()
  await expect(page).toHaveURL(/proforma/)
  return keptId(page)
}

test('credit note: read, another by mistake, the first again, left before it was read: opened, its lines are there once', async ({ page }) => {
  const { customers, articles, invoice, invoiced } = await world()
  const other = await invoiced(2)
  await loginForApp(page)
  const net = await wire(page, /\/invoices\/[0-9a-f]{24}$/)
  await page.goto('/invoicing/invoices/new?type=credit_note')
  await choose(page, forms.invoice, customers[0].name)
  await pickInvoice(page, invoice.number)
  await expect(forms.invoice.row(page)).toContainText(articles[0].name)
  await page.waitForLoadState('networkidle')
  net.hold()
  await pickInvoice(page, other.number)
  await expect.poll(() => net.asked()).toBeGreaterThan(0)
  await pickInvoice(page, invoice.number)
  await page.waitForTimeout(300)
  const id = await leaveAndKeep(page)
  net.letGo()
  await go(page, `/invoicing/invoices/new?type=credit_note&restore=${id}`)
  await expect(forms.invoice.row(page)).toContainText(articles[0].name)
  await page.waitForLoadState('networkidle')
  await save(page)
  await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 5.5 }]])
})

test('credit note: its invoice replaced by another: its lines go with it, a changed one too', async ({ page }) => {
  const { customers, articles, invoice, invoiced } = await world()
  const other = await invoiced(2)
  await loginForApp(page)
  const net = await wire(page)
  await page.goto('/invoicing/invoices/new?type=credit_note')
  await choose(page, forms.invoice, customers[0].name)
  const stay = page.locator('.v-snackbar').filter({ hasText: 'Lines you entered or changed stay on the document: 1' })
  await pickInvoice(page, invoice.number)
  await expect(forms.invoice.row(page)).toContainText(articles[0].name)
  await pickInvoice(page, other.number)
  await expect(forms.invoice.quantity(page)).toHaveValue('2')
  await expect(page.locator('.line-table tbody tr')).toHaveCount(1)
  await expect(stay).toBeHidden()
  await type(page, forms.invoice, '3')
  await pickInvoice(page, invoice.number)
  await expect(forms.invoice.quantity(page)).toHaveValue('1')
  await expect(stay).toBeHidden()
  await save(page)
  await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 5.5 }]])
})

test('a copy left before its source was read, a line put on it meanwhile: opened, it is saved at the first press', async ({ page }) => {
  const { customers, invoice, articles } = await world()
  await loginForApp(page)
  const net = await wire(page, new RegExp(`/invoices/${invoice.id}$`))
  await page.goto('/invoicing/contacts')
  await page.waitForLoadState('networkidle')
  net.hold()
  await go(page, `/invoicing/invoices/new?copyOf=${invoice.id}`)
  await choose(page, forms.invoice, customers[0].name)
  await put(page, articles[1].sku)
  const id = await leaveAndKeep(page)
  net.letGo()
  await go(page, `/invoicing/invoices/new?copyOf=${invoice.id}&restore=${id}`)
  await expect(forms.invoice.row(page)).toContainText(articles[0].name)
  await page.waitForLoadState('networkidle')
  await save(page)
  await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 5.5 }, { quantity: 1, unitPrice: 10 }]])
})

test('credit note: opened from Pending changes and left again before its invoice was read: opened once more, it is read', async ({ page }) => {
  const { articles, invoice } = await world()
  await loginForApp(page)
  const net = await wire(page, new RegExp(`/invoices/${invoice.id}$`))
  await page.goto('/invoicing/contacts')
  await page.waitForLoadState('networkidle')
  const path = `/invoicing/invoices/new?type=credit_note&relatedInvoiceId=${invoice.id}`
  net.hold()
  await go(page, path)
  for (let n = 1; n <= 2; n++) {
    await expect.poll(() => net.asked()).toBe(n)
    await save(page)
    await page.waitForTimeout(300)
    await go(page, `${path}&restore=${await leaveAndKeep(page)}`)
  }
  await expect.poll(() => net.asked()).toBe(3)
  net.letGo()
  await expect(forms.invoice.row(page)).toContainText(articles[0].name)
  await save(page)
  await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 5.5 }]])
})

test('bill: an article that was not read, another, then the first again and read: Save goes at the first press', async ({ page }) => {
  const { articles } = await world()
  const supplier = (await made(await apiLogin(), '/invoicing/contact', { type: 'supplier', companyName: `Sup ${articles[0].sku}`, isActive: true }, 'contact')).companyName
  await loginForApp(page)
  const net = await wire(page, /\/warehouse\/product\/[0-9a-f]{24}/)
  await page.goto('/invoicing/bills/new')
  await choose(page, forms.invoice, supplier)
  await page.getByLabel(/supplier invoice/i).first().fill(articles[0].sku)
  const pick = async (sku: string) => {
    const field = page.getByTestId('product-field').locator('input').first()
    await field.click()
    await field.fill(sku)
    await page.locator('.pld-item').filter({ hasText: sku }).first().click()
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(300)
  }
  net.fail()
  await pick(articles[0].sku)
  net.free()
  await pick(articles[1].sku)
  await pick(articles[0].sku)
  await save(page)
  await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 5 }]])
  await expect(notRead(page)).toBeHidden()
})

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

for (const type of ['credit_note', 'debit_note']) {
  for (const status of [500, 403]) {
    test(`${type}: a second invoice that is not read (${status}) is not named, said by its number, and asked for by Save; read then, it is stored`, async ({ page }) => {
      const { customers, articles, invoice, invoiced } = await world()
      const other = await invoiced(2)
      await loginForApp(page)
      const net = await wire(page, new RegExp(`/invoices/${other.id}$`))
      await page.goto(`/invoicing/invoices/new?type=${type}`)
      await choose(page, forms.invoice, customers[0].name)
      await pickInvoice(page, invoice.number)
      await expect(forms.invoice.row(page)).toContainText(articles[0].name)
      await page.getByRole('button', { name: /add line/i }).click()
      const field = page.getByTestId('product-field').locator('input').last()
      await field.click()
      await field.fill(articles[1].sku)
      await page.locator('.pld-item').filter({ hasText: articles[1].sku }).first().click()
      await expect.poll(async () => (await shown(page)).map((l) => l.price)).toEqual([5.5, 10])
      net.fail(status)
      await pickInvoice(page, other.number)
      await notNamed(page, other.number)
      await savesNothing(page, net)
      expect((await shown(page)).map((l) => l.price)).toEqual([5.5, 10])
      net.free()
      await pickInvoice(page, other.number)
      await expect(forms.invoice.quantity(page)).toHaveValue('2')
      await expect(page.getByTestId('form-refusal')).toHaveCount(0)
      expect(await savedNote(page)).toEqual({ relatedInvoiceId: other.id, lines: [[2, 5.5], [1, 10]] })
    })
  }
}

for (const when of ['before it was read', 'after its reading failed']) {
  test(`credit note left ${when}, not read when it is opened: not named, nothing stored, still under Pending changes, and read the next time`, async ({ page }) => {
    const { customers, articles, invoice, invoiced } = await world()
    const other = await invoiced(2)
    await loginForApp(page)
    const net = await wire(page, new RegExp(`/invoices/${other.id}$`))
    await page.goto('/invoicing/invoices/new?type=credit_note')
    await choose(page, forms.invoice, customers[0].name)
    await pickInvoice(page, invoice.number)
    await expect(forms.invoice.row(page)).toContainText(articles[0].name)
    await page.waitForLoadState('networkidle')
    if (when.startsWith('before')) net.hold()
    else net.fail()
    await pickInvoice(page, other.number)
    if (when.startsWith('before')) await expect.poll(() => net.asked()).toBeGreaterThan(0)
    else await notNamed(page, other.number)
    let id = await leaveAndKeep(page)
    net.fail()
    for (let n = 0; n < 2; n++) { // opened, and left as it is, twice
      await go(page, `/invoicing/invoices/new?type=credit_note&restore=${id}`)
      await notNamed(page, other.number)
      await savesNothing(page, net)
      await go(page, '/invoicing/proforma')
      if (await question(page).isVisible({ timeout: 1000 }).catch(() => false)) await question(page).getByRole('button', { name: 'Confirm' }).click()
      await expect(page).toHaveURL(/proforma/)
      expect(await kept(page)).toHaveLength(1)
      id = await keptId(page)
    }
    net.letGo()
    await go(page, `/invoicing/invoices/new?type=credit_note&restore=${id}`)
    await expect(forms.invoice.quantity(page)).toHaveValue('2')
    expect(await savedNote(page)).toEqual({ relatedInvoiceId: other.id, lines: [[2, 5.5]] })
  })
}

test('credit note: its invoice read, then left: what is kept is not read again, a line taken off stays off', async ({ page }) => {
  const { customers, articles, invoice } = await world()
  await loginForApp(page)
  await page.goto('/invoicing/invoices/new?type=credit_note')
  await choose(page, forms.invoice, customers[0].name)
  await pickInvoice(page, invoice.number)
  await expect(forms.invoice.row(page)).toContainText(articles[0].name)
  await page.waitForLoadState('networkidle')
  await leaveAndKeep(page)
  const records = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('lgr_pending_changes_')).flatMap((k) => JSON.parse(localStorage.getItem(k)!)).map((e: any) => !!e.record?.sourceUnread))
  expect(records).toEqual([false])
})

/** The lines the page shows: whose article, at what price (a receipt: at what cost). */
const lineRows = (page: Page) => page.locator('tbody tr:has([data-testid="product-field"])')
const PRICE = '[data-testid="price-plain"] input, [data-testid="price-combobox"] input, td[data-col="unitCost"] input'
const allRows = (page: Page) => lineRows(page).evaluateAll((trs, sel) => trs.map((tr) => {
  const field = tr.querySelector('[data-testid="product-field"]')!
  const price = tr.querySelector('[data-testid="price-value"]')?.textContent?.trim() || (tr.querySelector(sel) as HTMLInputElement | null)?.value || ''
  return { name: `${field.textContent} ${field.querySelector('input')?.value ?? ''}`.trim(), price: Number(price.replace(',', '.')) }
}), PRICE)
const shown = async (page: Page) => (await allRows(page)).filter((l) => /Wait /.test(l.name))
async function typePrice(page: Page, name: string, text: string) {
  const at = (await allRows(page)).findIndex((l) => l.name.includes(name))
  await lineRows(page).nth(at).locator(PRICE).first().focus()
  await page.keyboard.press('Control+a')
  await page.keyboard.type(text, { delay: 40 })
  await page.keyboard.press('Tab')
}

/** #1914: each way a document opens with something on it. */
const opensWith: Record<string, (w: Awaited<ReturnType<typeof world>>) => Promise<{ path: string; reads: RegExp; price: number; pick?: string }>> = {
  'an article': async ({ articles }) => ({ path: `/invoicing/invoices/new?productId=${articles[0].id}`, reads: new RegExp(`/warehouse/product/${articles[0].id}`), price: 10 }),
  'a goods receipt from an article': async ({ articles }) => ({ path: `/inventory/movements/new?productId=${articles[0].id}`, reads: new RegExp(`/warehouse/product/${articles[0].id}`), price: 5 }),
  'a copy': async ({ invoice }) => ({ path: `/invoicing/invoices/new?copyOf=${invoice.id}`, reads: new RegExp(`/invoices/${invoice.id}$`), price: 5.5 }),
  'a credit note from its invoice': async ({ invoice }) => ({ path: `/invoicing/invoices/new?type=credit_note&relatedInvoiceId=${invoice.id}`, reads: new RegExp(`/invoices/${invoice.id}$`), price: 5.5 }),
  'a credit note, its invoice picked': async ({ invoice }) => ({ path: '/invoicing/invoices/new?type=credit_note', reads: new RegExp(`/invoices/${invoice.id}$`), price: 5.5, pick: invoice.number }),
  'its stored draft, as an order or a delivery makes one': async ({ draft }) => { const { id } = await draft(); return { path: `/invoicing/invoices/${id}/edit`, reads: /\/warehouse\/warehouse\?/, price: 5.5 } },
}
for (const [name, of] of Object.entries(opensWith)) {
  for (const how of ['scanned', 'picked'] as const) {
    if (how === 'picked' && name.startsWith('its stored draft')) continue // its fields take nothing until it is read
    test(`opened with ${name}: another article ${how} before it is read gets a line of its own, at its own price`, async ({ page }) => {
      const w = await world()
      const { path, reads, price, pick } = await of(w)
      await loginForApp(page)
      const net = await wire(page, reads)
      await page.goto('/invoicing/contacts')
      await page.waitForLoadState('networkidle')
      net.hold()
      await go(page, path)
      if (pick) {
        await choose(page, forms.invoice, w.customers[0].name)
        await pickInvoice(page, pick)
      }
      await expect.poll(() => net.asked()).toBeGreaterThan(0)
      const [first, second] = w.articles
      const search = page.getByTestId('product-field').locator('input').last()
      if (name.startsWith('its stored draft')) await page.evaluate(() => (document.activeElement as HTMLElement)?.blur())
      else await search.click()
      if (how === 'scanned') await page.keyboard.type(second.sku, { delay: 3 }).then(() => page.keyboard.press('Enter'))
      else {
        await search.fill(second.sku)
        await page.locator('.pld-item, .v-overlay--active .v-list-item').filter({ hasText: second.sku }).first().click()
        await expect.poll(async () => (await shown(page)).length).toBe(1)
        await page.waitForTimeout(400)
        await typePrice(page, second.name, '1.11')
      }
      if (how === 'scanned' && !name.startsWith('its stored draft')) {
        await expect.poll(async () => (await shown(page)).length).toBe(1) // at once: its price can be typed
        await page.waitForTimeout(400)
        await typePrice(page, second.name, '1.11')
      } else await page.waitForTimeout(600)
      net.letGo()
      await expect.poll(async () => (await shown(page)).length).toBe(2)
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(400)
      if (name.startsWith('its stored draft')) await typePrice(page, second.name, '1.11')
      const lines = await shown(page)
      expect(lines.find((l) => l.name.includes(first.name))?.price).toBe(price)
      expect(lines.find((l) => l.name.includes(second.name))?.price).toBe(1.11)
      expect(lines).toHaveLength(2)
      if (how === 'scanned') expect(lines[0].name).toContain(first.name)
    })
  }
}

test('opened with an article, another scanned meanwhile: Save waits and stores both; the first one not read, no empty row is left', async ({ page }) => {
  const { articles, customers } = await world()
  const [first, second] = articles
  await loginForApp(page)
  const net = await wire(page, new RegExp(`/warehouse/product/${first.id}`))
  const start = async () => {
    await page.goto(`/invoicing/invoices/new?productId=${first.id}`)
    await choose(page, forms.invoice, customers[0].name)
    await page.getByTestId('product-field').locator('input').last().click()
    await page.keyboard.type(second.sku, { delay: 3 })
    await page.keyboard.press('Enter')
    await expect.poll(async () => (await shown(page)).length).toBe(1)
  }
  net.hold()
  await start()
  await save(page)
  await page.waitForTimeout(400)
  expect(net.sent).toEqual([])
  net.letGo()
  await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 10 }, { quantity: 1, unitPrice: 10 }]])

  net.sent.length = 0
  net.hold()
  await page.goto('about:blank')
  await start()
  net.failHeld()
  await save(page)
  await expect(notRead(page)).toBeVisible()
  expect(net.sent).toEqual([])
  await save(page)
  await expect.poll(() => net.sent).toEqual([[{ quantity: 1, unitPrice: 10 }]])
})
