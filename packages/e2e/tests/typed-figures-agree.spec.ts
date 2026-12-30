import { test, expect, type Locator, type Page, type Request } from '@playwright/test'
// Relative: Playwright runs specs under Node, which does not resolve the workspace's `config`.
import { readFigure, readPrice, roundTo } from '../../config/src/price-precision'
import { loginForApp } from './helpers/login'
import { activeContact, apiDelete, apiGet, apiLogin, apiPost } from './helpers/api'
import { closeTillSession, openTillSession, ownCashier } from './helpers/cash-register'
import { showEveryLineColumn } from './helpers/line-baseline'

/**
 * #1882: what a field SHOWS is what the document holds and what is stored, whatever was typed on the way there. Random
 * texts, key by key, with corrections: signs, spaces, Backspace, Delete, the arrows. The till showed 3.5 and sold 1 for
 * „3,5," and a Backspace: its quantity is read at the field's `change`, which no browser sends for a value a script put in.
 *
 * `FIGURES=300` types that many texts into each form (the default keeps the suite short), `FIGURES_SEED` another set.
 */
const TEXTS = Number(process.env.FIGURES) || 60
const SEED = Number(process.env.FIGURES_SEED) || 1882

function dice(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { next, of: <T>(list: readonly T[]) => list[Math.floor(next() * list.length)] }
}
type Dice = ReturnType<typeof dice>

/** Seven digits and dashes at most: eight at this speed are a scanned code. */
function keysOf(d: Dice): string[] {
  const keys: string[] = []
  let code = 0
  for (let n = 2 + Math.floor(d.next() * 9); n > 0; n--) {
    const r = d.next()
    if (r < 0.55 && code < 7) { keys.push(d.of('0123456789'.split(''))); code++ }
    else if (r < 0.76) keys.push(d.of([',', '.']))
    else if (r < 0.79) keys.push(d.of([' ', "'"]))
    else if (r < 0.81 && code < 7) { keys.push('-'); code++ }
    else if (r < 0.93) keys.push('Backspace')
    else keys.push(d.of(['ArrowLeft', 'ArrowLeft', 'ArrowRight', 'Delete']))
  }
  // Half of them end as the reviewer's did: one sign too many, taken back.
  if (d.next() < 0.5) keys.push(d.of([',', '.', ' ']), 'Backspace')
  return keys
}

/** What the field shows, a number field's „12." and „-" too, which it gives nobody as its value. */
const shown = (input: Locator) => input.evaluate((el: HTMLInputElement) => {
  if (el.type !== 'number' || !el.validity.badInput) return el.value
  el.select()
  return document.getSelection()!.toString()
})
const marked = (input: Locator) => input.evaluate((el) => !!el.closest('.v-input--error'))

interface Typed { keys: string; before: string; after: string; mark: boolean }

/** One random text over what the field holds, and the field left. A figure the form has a question about (`not`) is typed over with 4. */
async function scribble(page: Page, d: Dice, input: Locator, leave: 'Enter' | 'Tab', not: (figure: number | null) => boolean, rest?: Locator): Promise<Typed> {
  // In a list an arrow at the end of the text goes to the next cell; in a figure's field it stays.
  const keys = keysOf(d).filter((key) => !rest || !key.startsWith('Arrow'))
  await input.focus()
  await page.keyboard.press('ControlOrMeta+a')
  for (const key of keys) await page.keyboard.press(key === ' ' ? 'Space' : key)
  let before = await shown(input)
  if (not(readFigure(before))) {
    keys.push('all', '4')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('4')
    before = await shown(input)
  }
  await page.keyboard.press(leave)
  const mark = await marked(input)
  const after = rest ? (await rest.textContent())?.trim() ?? '' : await shown(input)
  return { keys: keys.join(' '), before, after, mark }
}

/** The field and the text agree: a figure is shown as that figure, a text that is none stays, marked. */
function wrongAt(at: string, t: Typed, meant: (figure: number | null) => number, reads: typeof readFigure = readFigure): string[] {
  const read = reads(t.before)
  const say = (what: string) => [`${at}: [${t.keys}] showed „${t.before}" and left „${t.after}"${t.mark ? ' marked' : ''}: ${what}`]
  if (Number.isNaN(read)) return t.mark && t.after.trim() === t.before.trim() ? [] : say('no figure, and not kept with its mark')
  if (t.mark) return say('a figure, and marked')
  return Number(t.after) === meant(read) ? [] : say(`${meant(read)} was typed`)
}

test('the till: the field, the cart, the sale sent and the sale stored are one figure', async ({ page }) => {
  test.setTimeout(60_000 + TEXTS * 1000)
  const LINES = 5
  const d = dice(SEED)
  const admin = await apiLogin()
  const cashier = await ownCashier('agree')
  const till = await openTillSession(cashier.session)
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const services: { id: string; sku: string }[] = []
  const wrong: string[] = []
  try {
    for (let i = 0; i < LINES; i++) {
      const sku = `E2E-AGREE-${stamp}-${i}`.toUpperCase()
      const res = await apiPost(admin, '/warehouse/product', { sku, name: `E2E Agree ${stamp} ${i}`, category: 'Test', type: 'service', unit: 'pcs', sellingPrice: 1.2, purchasePrice: 1, taxRate: 20 })
      expect(res.ok, `the service: ${res.status}`).toBe(true)
      services.push({ id: (await res.json()).product._id, sku })
    }
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/cash-sales/new')
    const search = page.locator('.register-catalog input').first()
    await expect(search).toBeFocused({ timeout: 15000 })
    await page.getByTestId('line-columns-button').click()
    await page.getByTestId('line-column-picker').getByTestId('line-column-discount').getByRole('checkbox').click()
    await page.getByTestId('line-column-picker').getByRole('button', { name: /^Close$/ }).click()
    const line = (i: number) => page.getByTestId(`cart-line-${i}`)
    const quantity = (i: number) => line(i).getByTestId('cart-qty').locator('input')
    const discount = (i: number) => line(i).getByTestId('cart-discount').locator('input')
    const sent: any[] = []
    page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/transaction')) sent.push(r.postDataJSON()) })

    for (let typed = 0, round = 0; typed < TEXTS; round++) {
      for (let i = 0; i < LINES; i++) {
        await search.fill(services[i].sku)
        await search.press('Enter')
        await expect(quantity(i)).toHaveValue('1', { timeout: 10000 })
      }
      const cart: { quantity: number; discount: number }[] = []
      const texts: string[] = []
      let marks = 0
      const again: Locator[] = []
      for (let i = 0; i < LINES; i++) {
        const at = `sale ${round}, line ${i}`
        // A quantity of nothing takes the line off the cart, and the server sells none under one.
        const q = await scribble(page, d, quantity(i), 'Enter', (n) => n !== null && n >= 0 && n < 1)
        wrong.push(...wrongAt(`${at}, quantity`, q, (n) => (n === null || n < 0 ? 1 : roundTo(n, 3))))
        const holds = Number((await line(i).innerText()).match(/([\d.]+) x /)?.[1])
        if (!q.mark && holds !== Number(q.after)) wrong.push(`${at}: [${q.keys}] left „${q.after}", and the cart holds ${holds}`)
        const p = await scribble(page, d, discount(i), 'Enter', () => false)
        typed += 2
        wrong.push(...wrongAt(`${at}, discount`, p, (n) => Math.min(100, Math.max(0, roundTo(n ?? 0, 2)))))
        texts.push(`quantity [${q.keys}], discount [${p.keys}]`)
        if (q.mark) { marks++; again.push(quantity(i)) }
        if (p.mark) { marks++; again.push(discount(i)) }
      }
      if (marks) {
        const before = sent.length
        await page.getByTestId('complete-sale').click()
        await expect(again[0]).toBeFocused()
        expect(sent.length, 'nothing is sold over a text that is no figure').toBe(before)
        for (const field of again) { await field.focus(); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.type('2,5'); await page.keyboard.press('Enter') }
      }
      for (let i = 0; i < LINES; i++) {
        cart.push({ quantity: Number(await quantity(i).inputValue()), discount: Number(await discount(i).inputValue()) })
        const says = Number((await line(i).innerText()).match(/([\d.]+) x /)?.[1])
        if (says !== cart[i].quantity) wrong.push(`sale ${round}, line ${i}: ${texts[i]}: the field shows ${cart[i].quantity}, the cart ${says}`)
      }
      const answer = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/transaction'))
      await page.getByTestId('complete-sale').click()
      const res = await answer
      const body = await res.json()
      expect(res.ok(), `the sale: ${res.status()} ${JSON.stringify(body)} ${texts.join('; ')}`).toBe(true)
      const made = body.transaction
      const stored = (await apiGet(cashier.session, `/trade/pos/session/${till.id}/transaction`)).transactions.find((x: any) => String(x._id || x.id) === String(made._id || made.id))
      for (const [where, lines] of [['sent', sent.at(-1).lines], ['stored', stored.lines]] as const) {
        lines.forEach((l: any, i: number) => {
          const has = { quantity: l.quantity, discount: l.discount || 0 }
          if (has.quantity !== cart[i].quantity || has.discount !== cart[i].discount) wrong.push(`sale ${round}, line ${i}: ${texts[i]}: shown ${JSON.stringify(cart[i])}, ${where} ${JSON.stringify(has)}`)
        })
      }
      await expect(page.locator('[data-testid^="cart-line-"]')).toHaveCount(0, { timeout: 10000 })
      if (wrong.length > 20) break
    }
    expect(wrong).toEqual([])
  } finally {
    await closeTillSession(till.id, cashier.session)
    await cashier.drop()
    for (const s of services) await apiDelete(admin, `/warehouse/product/${s.id}`)
  }
})

interface Field { name: string; decimals?: number; at: (row: Locator) => Locator; rest?: (row: Locator) => Locator; reads?: typeof readFigure; not: (n: number | null) => boolean; stored: (line: any) => number }
interface Form { name: string; path: (id: string) => string; make: (w: World) => Promise<string>; read: (w: World, id: string) => Promise<any[]>; rows: (page: Page) => Locator; fields: Field[]; fill?: (page: Page, w: World) => Promise<void> }
interface World { api: Awaited<ReturnType<typeof apiLogin>>; customer: string; supplier: string; warehouse: string; products: string[]; skus: string[] }

const LINES = 4
/** What a form asks about, or a list takes for „no change": nothing, a zero, a minus. */
const none = (n: number | null) => n === null || n <= 0
const today = () => new Date().toISOString().slice(0, 10)

const quantity: Field = { name: 'quantity', at: (row) => row.locator('.decimal-field input').first(), not: none, stored: (l) => l.quantity }
const discount: Field = { name: 'discount', decimals: 2, at: (row) => row.locator('.decimal-field').filter({ hasText: '%' }).last().locator('input'), not: (n) => n !== null && (n < 0 || n > 100), stored: (l) => l.discount || 0 }
const plain: Field = { name: 'price', at: (row) => row.getByTestId('price-plain').locator('input'), not: none, stored: (l) => l.unitPrice }
const list: Field = { name: 'price of the list', at: (row) => row.getByTestId('price-combobox').locator('input'), rest: (row) => row.getByTestId('price-value'), reads: readPrice, not: none, stored: (l) => l.unitPrice }

async function ok(res: Response): Promise<any> {
  const body = await res.json()
  expect(res.ok, `${res.status} ${JSON.stringify(body)}`).toBe(true)
  return body
}
const idOf = (doc: any) => String(doc._id || doc.id)

const invoice = (name: string, path: string, type: string, direction: 'outgoing' | 'incoming', fields: Field[]): Form => ({
  name, fields, rows: (page) => page.locator('.line-table tbody tr'), path: (id) => `/invoicing/${path}/${id}/edit`,
  make: async (w) => {
    const make = async (as: string, relatedInvoiceId?: string) => idOf((await ok(await apiPost(w.api, '/invoices', {
      type: as, direction, relatedInvoiceId, contactId: direction === 'outgoing' ? w.customer : w.supplier, issueDate: today(), currency: 'EUR',
      ...(direction === 'incoming' ? { reference: `E2E-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}` } : {}),
      lines: w.products.map((_, i) => ({ description: `E2E agree ${i}`, unit: 'pcs', quantity: 1, unitPrice: 10, discount: 5, taxRate: 20 })),
      subtotal: 38, discountTotal: 2, taxTotal: 7.6, total: 45.6,
    }))).invoice)
    if (!type.endsWith('_note')) return make(type)
    const noted = await make('invoice')
    await ok(await apiPost(w.api, `/invoices/${noted}/${direction === 'outgoing' ? 'send' : 'receive'}`, {}))
    return make(type, noted)
  },
  read: async (w, id) => (await apiGet(w.api, `/invoices/${id}`)).invoice.lines,
})

const FORMS: Form[] = [
  invoice('an invoice', 'invoices', 'invoice', 'outgoing', [quantity, list, discount]),
  invoice('a credit note', 'invoices', 'credit_note', 'outgoing', [quantity, plain, discount]),
  invoice('a debit note', 'invoices', 'debit_note', 'outgoing', [quantity, list, discount]),
  invoice('a proforma', 'proforma', 'proforma', 'outgoing', [quantity, list, discount]),
  invoice('an offer', 'offer', 'offer', 'outgoing', [quantity, list, discount]),
  invoice('a bill', 'bills', 'invoice', 'incoming', [quantity, plain]),
  invoice('a supplier\'s credit note', 'bills', 'credit_note', 'incoming', [quantity, plain, discount]),
  invoice('a supplier\'s debit note', 'bills', 'debit_note', 'incoming', [quantity, plain, discount]),
  {
    // Saved once and never changed again: a new one each time.
    name: 'a back-office cash sale', path: () => '/invoicing/cash-sales/draft', make: async () => '',
    rows: (page) => page.locator('.v-list-item[data-testid^="cart-line-"]'),
    fields: [{ ...quantity, decimals: 3, at: (row) => row.getByTestId('cart-qty').locator('input') }, list, { ...discount, at: (row) => row.getByTestId('cart-discount').locator('input') }],
    fill: async (page, w) => {
      const search = page.locator('.register-catalog input').first()
      for (const [i, sku] of w.skus.entries()) {
        await search.fill(sku)
        await search.press('Enter')
        await expect(page.getByTestId(`cart-line-${i}`)).toBeVisible({ timeout: 10000 })
      }
    },
    read: async (w, id) => (await apiGet(w.api, `/invoices/${id}`)).invoice.lines,
  },
  {
    name: 'a supplier order', path: (id) => `/orders/supplier-orders/${id}/edit`, rows: (page) => page.locator('tbody tr').filter({ has: page.locator('.decimal-field') }),
    fields: [{ name: 'price', at: (row) => row.locator('.decimal-field input'), not: none, stored: (l) => l.expectedUnitPrice }],
    make: async (w) => idOf((await ok(await apiPost(w.api, '/invoicing/orders', {
      issueDate: today(), currency: 'EUR', tags: [], supplierGroups: [{ supplierId: w.supplier, lines: w.products.map((productId, i) => ({
        productId, description: `E2E agree ${i}`, quantity: 2, unit: 'pcs', expectedUnitPrice: 3, allocations: [{ warehouseId: w.warehouse, quantity: 2 }] })) }],
    }))).order),
    read: async (w, id) => (await apiGet(w.api, `/invoicing/orders/${id}`)).order.supplierGroups[0].lines,
  },
  {
    name: 'a customer order', path: (id) => `/orders/customer-orders/${id}/edit`, rows: (page) => page.locator('tbody tr').filter({ has: page.getByTestId('order-line-price') }),
    fields: [{ name: 'price', at: (row) => row.getByTestId('order-line-price').locator('input'), not: none, stored: (l) => l.expectedUnitPrice }],
    make: async (w) => idOf((await ok(await apiPost(w.api, '/invoicing/internal-orders', {
      contactId: w.customer, issueDate: today(), requestedDeliveryDate: today(), lines: w.products.map((productId, i) => ({ productId, description: `E2E agree ${i}`, quantity: 2, unit: 'pcs', expectedUnitPrice: 3 })),
    }))).internalOrder),
    read: async (w, id) => (await apiGet(w.api, `/invoicing/internal-orders/${id}`)).internalOrder.lines,
  },
  {
    name: 'a stock movement', path: (id) => `/inventory/movements/${id}`, rows: (page) => page.locator('tbody tr').filter({ has: page.locator('td[data-col="qty"]') }),
    fields: [
      { ...quantity, at: (row) => row.locator('td[data-col="qty"] input') },
      { name: 'cost', at: (row) => row.locator('td[data-col="unitCost"] input'), not: none, stored: (l) => l.unitCost },
    ],
    make: async (w) => idOf((await ok(await apiPost(w.api, '/warehouse/movement', {
      type: 'receipt', date: today(), toWarehouseId: w.warehouse, contactId: w.supplier, lines: w.products.map((productId) => ({ productId, quantity: 1, unitCost: 1, totalCost: 1 })), totalAmount: 4,
    }))).stockMovement),
    read: async (w, id) => (await apiGet(w.api, `/warehouse/movement/${id}`)).stockMovement.lines,
  },
  {
    name: 'a stock count', path: (id) => `/inventory/inventory-counts/${id}/edit`, rows: (page) => page.getByTestId('count-line'),
    fields: [{ name: 'counted', at: (row) => row.getByTestId('count-qty').locator('input'), not: none, stored: (l) => l.countedQuantity }],
    make: async (w) => idOf((await ok(await apiPost(w.api, '/warehouse/inventory-count', {
      warehouseId: w.warehouse, date: today(), type: 'partial', notes: '', itemCount: LINES, varianceCount: 0, lines: w.products.map((productId) => ({ productId, systemQuantity: 0, countedQuantity: 0, variance: 0 })),
    }))).inventoryCount),
    read: async (w, id) => (await apiGet(w.api, `/warehouse/inventory-count/${id}`)).inventoryCount.lines,
  },
]

for (const form of FORMS) {
  test(`${form.name}: what its fields show is what is stored`, async ({ page }) => {
    test.setTimeout(60_000 + TEXTS * 1000)
    const d = dice(SEED + FORMS.indexOf(form))
    const api = await apiLogin()
    const w: World = { api, customer: idOf(await activeContact(api, 'customer')), supplier: idOf(await activeContact(api, 'supplier')), warehouse: '', products: [], skus: [] }
    const { warehouses } = await apiGet(api, '/warehouse/warehouse?size=50')
    w.warehouse = idOf(warehouses.find((x: any) => x.isDefault) || warehouses[0])
    const wrong: string[] = []
    try {
      const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
      for (let i = 0; i < LINES; i++) {
        const sku = `E2E-AGREE-${stamp}-${i}`.toUpperCase()
        w.skus.push(sku)
        w.products.push(idOf((await ok(await apiPost(api, '/warehouse/product', { sku, name: `E2E Agree ${stamp} ${i}`, category: 'Test', type: 'goods', unit: 'pcs', sellingPrice: 10, purchasePrice: 3, taxRate: 20 }))).product))
      }
      // A cash sale takes its goods as it is saved, from the warehouse it opens with.
      for (const x of form.fill ? warehouses.filter((x: any) => x.type !== 'external') : []) {
        const { stockMovement } = await ok(await apiPost(api, '/warehouse/movement', {
          type: 'adjustment', date: today(), toWarehouseId: idOf(x), lines: w.products.map((productId) => ({ productId, quantity: 1e9, unitCost: 0.01, totalCost: 1e7 })), totalAmount: 4e7,
        }))
        await ok(await apiPost(api, `/warehouse/movement/${idOf(stockMovement)}/confirm`, {}))
      }
      const id = await form.make(w)
      await showEveryLineColumn(page, ['invoice', 'credit_note', 'debit_note', 'proforma', 'offer', 'cash_sale', 'purchase_invoice', 'purchase_credit_note', 'purchase_debit_note'])
      await loginForApp(page)
      const save = page.getByRole('button', { name: /^save$/i }).first()
      const saves = (r: Request) => (form.fill ? r.method() === 'POST' && r.url().endsWith('/invoices') : ['PUT', 'PATCH'].includes(r.method()) && r.url().includes(id))
      const asking = new Set<Request>()
      page.on('request', (r) => { if (r.url().includes('/pricing')) asking.add(r) })
      for (const over of ['requestfinished', 'requestfailed'] as const) page.on(over as 'requestfinished', (r) => { asking.delete(r) })
      const puts: string[] = []
      page.on('request', (r) => { if (saves(r)) puts.push(r.url()) })
      for (let typed = 0, round = 0; typed < TEXTS; round++) {
        await page.goto(form.path(id))
        await form.fill?.(page, w)
        const rows = form.rows(page)
        // An order has an empty row under its lines.
        await expect(rows.nth(LINES - 1)).toBeVisible({ timeout: 15000 })
        await page.waitForLoadState('networkidle')
        const texts: string[] = []
        const again: Locator[] = []
        for (let i = 0; i < LINES; i++) {
          for (const f of form.fields) {
            const field = f.at(rows.nth(i))
            const t = await scribble(page, d, field, 'Tab', f.not, f.rest?.(rows.nth(i)))
            typed++
            texts.push(`line ${i}, ${f.name} [${t.keys}]`)
            wrong.push(...wrongAt(`round ${round}, line ${i}, ${f.name}`, t, (n) => roundTo(n ?? 0, f.decimals ?? 8), f.reads))
            if (t.mark) again.push(field)
            // The cash sale asks for the price of a new quantity, and its answer goes over a price typed meanwhile.
            if (form.fill) await expect.poll(() => asking.size).toBe(0)
          }
        }
        if (again.length) {
          const before = puts.length
          await save.click()
          await expect(again[0]).toBeFocused()
          expect(puts.length, 'nothing is saved over a text that is no figure').toBe(before)
          for (const field of again) {
            await field.focus()
            await page.keyboard.press('ControlOrMeta+a')
            await page.keyboard.type('2,5')
            await page.keyboard.press('Tab')
          }
        }
        await expect.poll(() => asking.size).toBe(0)
        const shows: number[][] = []
        for (let i = 0; i < LINES; i++) {
          shows.push([])
          for (const f of form.fields) shows[i].push(Number(f.rest ? await f.rest(rows.nth(i)).textContent() : await f.at(rows.nth(i)).inputValue()))
        }
        const answer = page.waitForResponse((r) => saves(r.request()))
        await save.click()
        const res = await answer
        expect(res.ok(), `the save: ${res.status()} ${await res.text().catch(() => '')} ${texts.join('; ')}`).toBe(true)
        const stored = await form.read(w, form.fill ? idOf((await res.json()).invoice) : id)
        for (let i = 0; i < LINES; i++) {
          const has = form.fields.map((f) => f.stored(stored[i]))
          if (String(has) !== String(shows[i])) wrong.push(`round ${round}: ${texts.filter((x) => x.startsWith(`line ${i},`)).join('; ')}: shown ${shows[i]}, stored ${has}`)
        }
        if (wrong.length > 20) break
      }
      expect(wrong).toEqual([])
    } finally {
      for (const p of w.products) await apiDelete(api, `/warehouse/product/${p}`)
    }
  })
}
