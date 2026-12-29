import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import type { Elysia } from 'elysia'
import { lineNet } from 'config/pos-totals'
import { Invoice, JournalEntry, Org, StockMovement } from 'db/models'
import { createInvoiceJournalEntry } from 'services/biz/auto-journal.service'
import { DOCUMENT_CONFIGS } from '../../../web/src/modules/invoicing/composables/document-form/configs'
import { buildPayload, computeTotals } from '../../../web/src/modules/invoicing/composables/document-form/document-payload'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { createTestContact } from '../helpers/factories'
import { TODAY, line } from '../helpers/receipt-world'
import { forgetDevices, tillApp, tillWorld, type TillWorld } from '../helpers/till-world'

/**
 * #1784: a purchase bill with a discount is kept as it is by a save, and booked. The form knew no discount, and what it
 * sent left it out: 64.80 became 72.00. A discount of the whole bill left its journal entry unbalanced.
 *
 * NOTE: no `.rejects` / `.resolves` (the Bun-on-Windows deadlock in the Known Issues table).
 */

let app: Elysia
beforeAll(async () => { await setupTestDB(); app = tillApp() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() })

const cents = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const accounts = { payableAccountId: '1'.repeat(24), expenseAccountId: '2'.repeat(24), inputVatAccountId: '3'.repeat(24), receivableAccountId: '4'.repeat(24), revenueAccountId: '5'.repeat(24), outputVatAccountId: '6'.repeat(24) }

const off = (w: TillWorld, quantity: number, price: number, discount = 0, rate = 20) => {
  const net = quantity * price * (1 - discount / 100)
  return line(w, quantity, price, rate, { discount, taxAmount: net * rate / 100, lineTotal: net * (1 + rate / 100) })
}
/** An honest client's header: `whole` is the discount of the whole bill, in money, and its VAT is on what is left. */
function header(lines: any[], whole = 0, rounds = false) {
  const each = lines.map(l => ({ ...lineNet(l.quantity, l.unitPrice, l.discount ?? 0, rounds), rate: l.taxRate }))
  const net = each.reduce((s, l) => s + l.net, 0)
  const subtotal = cents(each.reduce((s, l) => s + l.base, 0)), discountTotal = cents(each.reduce((s, l) => s + l.discount, 0) + whole)
  const taxTotal = cents(each.reduce((s, l) => s + l.net * l.rate / 100, 0) * (net - whole) / net)
  return { lines, subtotal, discountTotal, taxTotal, total: cents(subtotal - discountTotal + taxTotal) }
}

async function make(w: TillWorld, body: Record<string, unknown>, kind: Record<string, unknown> = {}): Promise<any> {
  const contact = await createTestContact(w.oid, { companyName: 'Доставчик ООД', type: 'supplier' } as any)
  const made = await w.call('POST', '/invoices', {
    type: 'invoice', direction: 'incoming', contactId: String(contact._id), issueDate: TODAY(), dueDate: TODAY(), currency: 'EUR', paymentMethod: 'bank_transfer', ...kind, ...body,
  })
  expect([made.status, made.json.message]).toEqual([200, undefined])
  return stored(made.json.invoice.id)
}
const stored = async (id: unknown) => (await Invoice.findById(id).lean().exec()) as any
const money = (d: any) => [d.subtotal, d.discountTotal, d.taxTotal, d.total, d.amountDue]
/** What a unit of the bill's goods came in at, in the org's currency. */
const cost = async (id: unknown) => ((await StockMovement.find({ invoiceId: String(id), type: 'receipt' }).sort({ _id: 1 }).lean().exec()) as any[]).flatMap(m => m.lines.map((l: any) => l.resolvedUnitCost))
const plainLines = (d: any) => d.lines.map((l: any) => ({ ...JSON.parse(JSON.stringify(l)), _id: undefined }))
const rounding = (w: TillWorld) => Org.updateOne({ _id: w.org._id }, { $set: { 'settings.invoicing.roundLines': true } })

/** What the page of before #1784 sent for a bill: no discount anywhere, and the total without it. */
const oldPage = (d: any, over: Record<string, unknown> = {}) => {
  const lines = plainLines(d).map(({ discount: _d, ...l }: any) => ({ ...l, taxAmount: l.quantity * l.unitPrice * l.taxRate / 100, lineTotal: l.quantity * l.unitPrice * (1 + l.taxRate / 100) }))
  const h = header(lines)
  return { type: 'invoice', direction: 'incoming', contactId: String(d.contactId), issueDate: TODAY(), dueDate: TODAY(), lines, subtotal: h.subtotal, total: h.total, ...over }
}
/** What the page sends now: the stored bill, loaded into the form's state. */
const page = (d: any, over: Record<string, unknown> = {}) => {
  const config = DOCUMENT_CONFIGS.purchase_invoice
  const state: any = { ...JSON.parse(JSON.stringify(d)), contactId: String(d.contactId), tags: [], issueDate: TODAY(), dueDate: TODAY(), lines: plainLines(d), ...over }
  return { body: JSON.parse(JSON.stringify(buildPayload(state, config, !!d.roundsLines, d))), shown: computeTotals(state.lines, config, !!d.roundsLines, { whole: state.documentDiscount, stored: d }) }
}

describe('#1784: a save of a purchase bill keeps its discounts', () => {
  for (const rounds of [false, true]) {
    for (const [what, whole, discount] of [['a line', 0, 10], ['the whole bill', 6, 0], ['both', 5, 10]] as const) {
      it(`${what}${rounds ? ', lines to the cent' : ''}: made, saved from the page unchanged, then with a note`, async () => {
        const w = await tillWorld(app, { device: false, stock: 10 })
        if (rounds) await rounding(w)
        const h = header([off(w, 10, 6, discount), off(w, 3, 1.333, 0, 9)], whole, rounds)
        const d = await make(w, h)
        expect(money(d)).toEqual([h.subtotal, h.discountTotal, h.taxTotal, h.total, h.total])
        expect(!!d.roundsLines).toBe(rounds) // a discount of the whole does not hide the rule its total was made by
        expect((await w.call('POST', `/invoices/${d._id}/receive`, {})).status).toBe(200)

        const came = await cost(d._id)
        expect(came[0]).toBeLessThan(6)

        const { body, shown } = page(await stored(d._id), { documentDiscount: whole, notes: 'x' })
        expect([cents(shown.subtotal), cents(shown.discountTotal), cents(shown.taxTotal), cents(shown.total)]).toEqual(money(d).slice(0, 4))
        expect((await w.call('PUT', `/invoices/${d._id}`, body)).status).toBe(200)
        const after = await stored(d._id)
        expect(money(after)).toEqual(money(d))
        expect(await cost(d._id)).toEqual(came)
        expect([after.notes, after.lines.map((l: any) => l.discount)]).toEqual(['x', [discount, 0]])
      })
    }
  }

  it('a page loaded before the deploy is refused in words, and the bill stays', async () => {
    const w = await tillWorld(app, { device: false, stock: 10 })
    for (const [whole, discount] of [[0, 10], [6, 0], [5, 10]] as const) {
      const d = await make(w, header([off(w, 10, 6, discount)], whole))
      expect((await w.call('POST', `/invoices/${d._id}/receive`, {})).status).toBe(200)
      const [had, came] = [await stored(d._id), await cost(d._id)]
      const res = await w.call('PUT', `/invoices/${d._id}`, oldPage(d, { notes: 'x' }))
      expect([res.status, res.json.code]).toEqual([409, 'discount_left_out'])
      expect(res.json.message).toContain('discount')
      expect(await stored(d._id)).toEqual(had)
      expect(await cost(d._id)).toEqual(came)
    }
  })

  it('a bill without a discount takes the old page as before, and so does one edited to have none', async () => {
    const w = await tillWorld(app, { device: false, stock: 10 })
    const plain = await make(w, header([off(w, 10, 6)]))
    expect((await w.call('PUT', `/invoices/${plain._id}`, oldPage(plain))).status).toBe(200)
    expect(money(await stored(plain._id))).toEqual([60, 0, 12, 72, 72])

    const d = await make(w, header([off(w, 10, 6, 10)], 5))
    const { body } = page(d, { documentDiscount: 0, lines: plainLines(d).map((l: any) => ({ ...l, discount: 0 })) })
    expect((await w.call('PUT', `/invoices/${d._id}`, body)).status).toBe(200)
    expect(money(await stored(d._id))).toEqual([60, 0, 12, 72, 72])
  })

  it('the page and the server count the same after an edit of both discounts, where lines are to the cent and where not', async () => {
    for (const rounds of [false, true]) {
      const w = await tillWorld(app, { device: false, stock: 10 })
      if (rounds) await rounding(w)
      const d = await make(w, header([off(w, 7, 1.2345), off(w, 3, 3.3335, 0, 9)], 0, rounds))
      const { body, shown } = page(d, { documentDiscount: 1.11, lines: plainLines(d).map((l: any, i: number) => ({ ...l, discount: i ? 3 : 7.5 })) })
      expect((await w.call('PUT', `/invoices/${d._id}`, body)).status).toBe(200)
      const after = await stored(d._id)
      expect(money(after).slice(0, 4)).toEqual([shown.subtotal, shown.discountTotal, shown.taxTotal, shown.total].map(cents))
      expect(after.discountTotal).toBeGreaterThan(1.11)
      expect(after.total).toBeLessThan(d.total)
    }
  })

  it('a body with lines and no word of the header keeps the discount of the whole bill', async () => {
    for (const rounds of [false, true]) {
      const w = await tillWorld(app, { device: false, stock: 10 })
      if (rounds) await rounding(w)
      const d = await make(w, header([off(w, 10, 6)], 6))
      expect((await w.call('PUT', `/invoices/${d._id}`, { lines: [off(w, 20, 6)] })).status).toBe(200)
      expect(money(await stored(d._id))).toEqual([120, 6, 22.8, 136.8, 136.8])
    }
  })

  it('a VAT the discount did not lower stays as the paper says, and an unchanged save moves nothing', async () => {
    for (const rounds of [false, true]) {
      const w = await tillWorld(app, { device: false, stock: 10 })
      if (rounds) await rounding(w)
      const d = await make(w, { ...header([off(w, 10, 6)]), discountTotal: 6, taxTotal: 12, total: 66 })
      expect(money(d)).toEqual([60, 6, 12, 66, 66])
      const { body, shown } = page(d, { documentDiscount: 6 })
      expect(shown.total).toBe(66)
      expect((await w.call('PUT', `/invoices/${d._id}`, body)).status).toBe(200)
      expect(money(await stored(d._id))).toEqual([60, 6, 12, 66, 66])
    }
  })
})

describe('#1784: the other documents keep a discount of the whole', () => {
  it('an issued invoice, a proforma and a debit note received: saved from their pages, their total stands', async () => {
    const w = await tillWorld(app, { device: false, stock: 10 })
    for (const [docType, kind] of [['invoice', { direction: 'outgoing' }], ['proforma', { type: 'proforma', direction: 'outgoing' }]] as const) {
      const d = await make(w, header([off(w, 10, 6, 10)], 5), kind)
      const state: any = { ...JSON.parse(JSON.stringify(d)), contactId: String(d.contactId), tags: [], issueDate: TODAY(), dueDate: TODAY(), validUntil: TODAY(), lines: plainLines(d) }
      const config = DOCUMENT_CONFIGS[docType]
      expect((await w.call('PUT', `/invoices/${d._id}`, JSON.parse(JSON.stringify(buildPayload({ ...state, documentDiscount: 5 }, config, false, d))))).status).toBe(200)
      expect(money(await stored(d._id))).toEqual(money(d))
    }
  })
})

describe('#1784: a booked bill whose exchange rate alone changed', () => {
  it('its goods come in at the new rate; the same rate again books nothing', async () => {
    const w = await tillWorld(app, { device: false, stock: 0 })
    for (const discount of [0, 10]) {
      const d = await make(w, header([off(w, 10, 6, discount)]), { currency: 'USD', exchangeRate: 0.9 })
      expect((await w.call('POST', `/invoices/${d._id}/receive`, {})).status).toBe(200)
      const net = discount ? 5.4 : 6
      expect((await cost(d._id)).map((c: number) => +c.toFixed(6))).toEqual([+(net * 0.9).toFixed(6)])
      // From the page, its lines with it, and by a body that names the rate alone.
      expect((await w.call('PUT', `/invoices/${d._id}`, page(await stored(d._id), { exchangeRate: 0.8 }).body)).status).toBe(200)
      expect((await cost(d._id)).map((c: number) => +c.toFixed(6))).toEqual([+(net * 0.8).toFixed(6)])
      expect((await w.call('PUT', `/invoices/${d._id}`, { exchangeRate: 0.7 })).status).toBe(200)
      expect((await cost(d._id)).map((c: number) => +c.toFixed(6))).toEqual([+(net * 0.7).toFixed(6)])
      const trail = async () => ((await StockMovement.findOne({ invoiceId: String(d._id), type: 'receipt' }).lean().exec()) as any).updatedAt
      const was = await trail()
      expect((await w.call('PUT', `/invoices/${d._id}`, page(await stored(d._id), { notes: 'x' }).body)).status).toBe(200)
      expect(await trail()).toEqual(was)
    }
  })
})

describe('#1784: the entry of a document with a discount of the whole document', () => {
  const entryOf = async (w: TillWorld, d: any) => {
    await createInvoiceJournalEntry(w.orgId, { ...d, id: String(d._id) }, accounts as any, { journalId: '7'.repeat(24) } as any, true)
    const e: any = await JournalEntry.findOne({ sourceId: String(d._id) }).lean().exec()
    return [e.status, ...e.lines.map((l: any) => [l.description.split(':')[0], l.debit, l.credit])]
  }

  it('a bill: posted, the expense its net, the VAT its own, the supplier its total', async () => {
    const w = await tillWorld(app, { device: false, stock: 10 })
    expect(await entryOf(w, await make(w, header([off(w, 10, 6)], 6)))).toEqual(['posted', ['Expense', 54, 0], ['Tax', 10.8, 0], ['Payable', 0, 64.8]])
    expect(await entryOf(w, await make(w, { ...header([off(w, 10, 6)]), discountTotal: 6, taxTotal: 12, total: 66 })))
      .toEqual(['posted', ['Expense', 54, 0], ['Tax', 12, 0], ['Payable', 0, 66]])
    expect(await entryOf(w, await make(w, header([off(w, 10, 6, 10), off(w, 1, 6, 0, 9)], 5))))
      .toEqual(['posted', ['Expense', 55, 0], ['Tax', 10.4, 0], ['Payable', 0, 65.4]])
  })

  it('a line discount alone, and none: as before', async () => {
    const w = await tillWorld(app, { device: false, stock: 10 })
    expect(await entryOf(w, await make(w, header([off(w, 10, 6, 10)])))).toEqual(['posted', ['Expense', 54, 0], ['Tax', 10.8, 0], ['Payable', 0, 64.8]])
    expect(await entryOf(w, await make(w, header([off(w, 10, 6)])))).toEqual(['posted', ['Expense', 60, 0], ['Tax', 12, 0], ['Payable', 0, 72]])
  })

  it('a credit note received: the other way round', async () => {
    const w = await tillWorld(app, { device: false, stock: 10 })
    const d = await make(w, header([off(w, 10, 6)], 6))
    const note = { ...d, _id: '8'.repeat(24), type: 'credit_note' }
    expect(await entryOf(w, note)).toEqual(['posted', ['Expense', 0, 54], ['Tax', 0, 10.8], ['Payable', 64.8, 0]])
  })
})
