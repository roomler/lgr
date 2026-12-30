import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import type { Elysia } from 'elysia'
import { Invoice, JournalEntry, Org, Product, StockLevel, StockMovement } from 'db/models'
import { getRepos } from 'services/context'
import { createInvoiceJournalEntry } from 'services/biz/auto-journal.service'
import { getContactLedger } from 'services/biz/contact-ledger.service'
import { followDocumentStock } from 'services/biz/document/document-stock'
import { DOCUMENT_CONFIGS } from '../../../web/src/modules/invoicing/composables/document-form/configs'
import { buildPayload } from '../../../web/src/modules/invoicing/composables/document-form/document-payload'
import { invoiceDiscountOf, noteShareOf } from '../../../web/src/modules/invoicing/composables/document-form/note-discount'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { createTestContact, createTestProduct, createTestWarehouse } from '../helpers/factories'
import { TODAY } from '../helpers/receipt-world'
import { forgetDevices, tillApp, tillWorld, type TillWorld } from '../helpers/till-world'

/**
 * #1789: a note for a part of a document with a discount of the whole, through the API; and goods whose re-booking failed
 * once after a discount or a rate changed, which the next save books.
 *
 * NOTE: no `.rejects` / `.resolves` (the Bun-on-Windows deadlock in the Known Issues table).
 */

let app: Elysia
beforeAll(async () => { await setupTestDB(); app = tillApp() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() })

const wire = (v: unknown) => JSON.parse(JSON.stringify(v))
const accounts = { payableAccountId: '1'.repeat(24), expenseAccountId: '2'.repeat(24), inputVatAccountId: '3'.repeat(24), receivableAccountId: '4'.repeat(24), revenueAccountId: '5'.repeat(24), outputVatAccountId: '6'.repeat(24) }
const stored = async (id: unknown) => (await Invoice.findById(id).select('+recostDue').lean().exec()) as any
const row = (w: TillWorld, productId: unknown, quantity: number, unitPrice: number, discount = 0, taxRate = 20) =>
  ({ productId: String(productId), description: 'Болт', quantity, unit: 'pcs', unitPrice, discount, taxRate, warehouseId: String(w.warehouse._id) })
type Kind = keyof typeof DOCUMENT_CONFIGS

/** What the page sends for a document with these lines and this discount of the whole. */
const page = (docType: Kind, lines: any[], documentDiscount: number, over: Record<string, unknown> = {}, was?: any) => wire({
  paymentMethod: 'bank_transfer',
  ...buildPayload({ lines, documentDiscount, currency: 'EUR', exchangeRate: 1, issueDate: TODAY(), dueDate: TODAY(), ...over } as any, DOCUMENT_CONFIGS[docType], !!was?.roundsLines, was),
})
async function make(w: TillWorld, docType: Kind, lines: any[], whole: number, over: Record<string, unknown> = {}, book = true) {
  const made = await w.call('POST', '/invoices', page(docType, lines, whole, over))
  expect([made.status, made.json.message]).toEqual([200, undefined])
  const id = String(made.json.invoice.id)
  if (book) expect((await w.call('POST', `/invoices/${id}/${DOCUMENT_CONFIGS[docType].direction === 'incoming' ? 'receive' : 'send'}`, {})).status).toBe(200)
  return stored(id)
}
const level = async (w: TillWorld, productId: unknown = w.product._id) => {
  const l: any = await StockLevel.findOne({ orgId: w.org._id, productId, warehouseId: w.warehouse._id }).lean().exec()
  return [l.quantity, +Number(l.avgCost).toFixed(6)]
}
const moved = async (id: unknown) => ((await StockMovement.find({ invoiceId: String(id) }).lean().exec()) as any[]).flatMap(m => m.lines.map((l: any) => [m.type, l.quantity, +Number(l.resolvedUnitCost).toFixed(6)]))

describe('#1789: a note for a part of a discounted document', () => {
  for (const [bill, credit, debit] of [['purchase_invoice', 'purchase_credit_note', 'purchase_debit_note'], ['invoice', 'credit_note', 'debit_note']] as const) {
    for (const rounds of [false, true]) {
      it(`${credit} and ${debit}${rounds ? ', lines to the cent' : ''}: the notes of a document share its discount, and are booked`, async () => {
        const w = await tillWorld(app, { device: false, stock: 0 })
        await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.invoicing.roundLines': rounds, 'settings.inventory.allowNegativeStock': true } })
        const two: any = await createTestProduct(w.org._id, { name: 'Гайка' } as any)
        const contact: any = await createTestContact(w.oid, { companyName: 'Партньор ООД', type: 'both' } as any)
        const over = { contactId: String(contact._id) }
        const a = (n: number) => row(w, w.product._id, n, 6, 10), b = (n: number) => row(w, two._id, n, 5, 0, 9)
        const doc = await make(w, bill, [a(10), b(10)], 4, over)
        // 54.00 at 20 % and 50.00 at 9 %, 4.00 off by worth.
        expect([doc.discountTotal, doc.taxTotal, doc.total]).toEqual([10, 14.71, 114.71])

        const notesOf = async (docType: Kind) => {
          const { json } = await w.call('GET', `/invoices?relatedInvoiceId=${doc._id}&type=${DOCUMENT_CONFIGS[docType].apiType}&direction=${DOCUMENT_CONFIGS[docType].direction}&size=0`)
          return json.invoices as any[]
        }
        const note = async (docType: Kind, lines: any[]) => {
          const share = noteShareOf(invoiceDiscountOf(wire(doc), { same: await notesOf(docType), other: await notesOf(docType === credit ? debit : credit) }, 'EUR')!, lines, rounds, doc, 'EUR')
          return make(w, docType, lines, share, { ...over, relatedInvoiceId: String(doc._id), reason: 'върнато' })
        }
        const before = await level(w)
        const one = await note(credit, [a(1)])
        expect([one.discountTotal, one.taxTotal, one.total]).toEqual([0.81, 1.04, 6.23])
        // What leaves to the supplier leaves at the average the bill made (its goods came in at the net), what a customer
        // returns comes back at what it left at: never at the note's own price.
        if (bill === 'purchase_invoice') {
          expect(before).toEqual([10, +(5.4 * 100 / 104).toFixed(6)])
          expect(await level(w)).toEqual([9, before[1]!])
        }
        await createInvoiceJournalEntry(w.orgId, { ...one, id: String(one._id) }, accounts as any, { journalId: '7'.repeat(24) } as any, true)
        const entry: any = await JournalEntry.findOne({ sourceId: String(one._id), 'lines.accountId': '2'.repeat(24) }).lean().exec() ?? await JournalEntry.findOne({ sourceId: String(one._id) }).lean().exec()
        expect([entry.status, +entry.totalDebit.toFixed(2)]).toEqual(['posted', 6.23])

        const rest = await note(credit, [a(9), b(10)])
        expect([one, rest].reduce((s, n) => s + Math.round(n.total * 100), 0)).toBe(11471)
        expect((await notesOf(credit)).map(n => String(n._id)).sort()).toEqual([one, rest].map(n => String(n._id)).sort())

        // Debit notes share it among themselves; their goods come in at the net their note charges.
        const more = await note(debit, [a(1)])
        expect(more.total).toBe(6.23)
        if (bill === 'purchase_invoice') expect(await moved(more._id)).toEqual([['receipt', 1, 5.19]])

        // N3: the ledger's rows come to the documents.
        const rows = (await getContactLedger(w.orgId, String(contact._id))).entries.filter(e => e.documentId === String(doc._id))
        expect(+rows.reduce((s, e) => s + e.lineTotal, 0).toFixed(2)).toBe(114.71)
      })
    }
  }

  it('the list by the corrected document: what is no id finds nothing, and another organisation\'s document neither', async () => {
    const w = await tillWorld(app, { device: false, stock: 0 })
    const contact: any = await createTestContact(w.oid, { companyName: 'Партньор ООД', type: 'both' } as any)
    const doc = await make(w, 'purchase_invoice', [row(w, w.product._id, 10, 6)], 4, { contactId: String(contact._id) })
    await make(w, 'purchase_credit_note', [row(w, w.product._id, 1, 6)], 0.4, { contactId: String(contact._id), relatedInvoiceId: String(doc._id) })
    const count = async (id: string) => (await w.call('GET', `/invoices?relatedInvoiceId=${id}`)).json.invoices.length
    expect([await count(String(doc._id)), await count('x'), await count('f'.repeat(24))]).toEqual([1, 0, 0])
    await Invoice.collection.updateMany({}, { $set: { orgId: new (Invoice.base as any).Types.ObjectId() } })
    expect(await count(String(doc._id))).toBe(0)
  })
})

describe('#1789: goods whose re-booking failed after a discount or a rate changed', () => {
  /** An article costed in layers is one whose movement is not edited: the document is saved, and its goods are not booked again. */
  const breaks = (w: TillWorld, on: boolean) => Product.updateOne({ _id: w.product._id }, on ? { $set: { costingMethod: 'fifo' } } : { $unset: { costingMethod: 1 } })
  const cost = async (id: unknown) => (await moved(id)).map(m => m[2])
  const revision = async (id: unknown) => ((await StockMovement.findOne({ invoiceId: String(id) }).lean().exec()) as any).revision ?? 0

  async function received(over: Record<string, unknown> = {}, whole = 0) {
    const w = await tillWorld(app, { device: false, stock: 10 })
    await StockLevel.updateOne({ orgId: w.org._id, productId: w.product._id }, { $set: { avgCost: 4 } })
    const contact: any = await createTestContact(w.oid, { companyName: 'Доставчик ООД', type: 'supplier' } as any)
    const lines = (discount = 0) => [row(w, w.product._id, 10, 6, discount)]
    const d = await make(w, 'purchase_invoice', lines(), whole, { contactId: String(contact._id), ...over })
    const save = async (l: any[], discount: number, more: Record<string, unknown> = {}) => {
      const was = await stored(d._id)
      const res = await w.call('PUT', `/invoices/${d._id}`, page('purchase_invoice', l, discount, { contactId: String(contact._id), currency: was.currency, exchangeRate: was.exchangeRate, ...more }, was))
      expect([res.status, res.json.message]).toEqual([200, undefined])
      return res.json
    }
    return { w, id: String(d._id), lines, save }
  }

  it("a line's discount, one of the whole and a rate: the next save books them, and only once", async () => {
    for (const [what, over, edit, now] of [
      ['line', {}, [10, 0, {}], 5.4], ['whole', {}, [0, 6, {}], 5.4], ['rate', { currency: 'USD', exchangeRate: 0.9 }, [0, 0, { exchangeRate: 0.8 }], 4.8],
    ] as const) {
      const { w, id, lines, save } = await received(over)
      const came = await cost(id)
      await breaks(w, true)
      const answer = await save(lines(edit[0]), edit[1], edit[2])
      expect([what, await cost(id)]).toEqual([what, came])
      expect((await stored(id)).recostDue).toBeString()

      // In no answer.
      const answers = [answer, (await w.call('GET', `/invoices/${id}`)).json, (await w.call('GET', '/invoices')).json, (await w.call('GET', '/invoices?sortBy=contactName')).json]
      for (const a of answers) expect(JSON.stringify(a)).toContain(id)
      expect(JSON.stringify(answers)).not.toContain('recostDue')

      // Failing again it stays; then a save that changes nothing repairs it.
      await save(lines(edit[0]), edit[1], { notes: 'x' })
      expect([(await cost(id)), !!(await stored(id)).recostDue]).toEqual([came, true])
      await breaks(w, false)
      await save(lines(edit[0]), edit[1], { notes: 'y' })
      expect([what, await cost(id), await level(w), (await stored(id)).recostDue]).toEqual([what, [now], [20, (4 + now) / 2], undefined])
      const booked = await revision(id)
      await save(lines(edit[0]), edit[1], { notes: 'z' })
      expect(await revision(id)).toBe(booked)
      forgetDevices(); await clearCollections()
    }
  })

  it('an edit that went through leaves no mark; one of the price or the note alone never makes one', async () => {
    const { w, id, lines, save } = await received()
    const marks: unknown[] = []
    await save(lines(10), 0)
    marks.push((await stored(id)).recostDue)
    await save(lines(0), 0)
    await breaks(w, true)
    await save([row(w, w.product._id, 10, 7)], 0, { notes: 'x' })
    marks.push((await stored(id)).recostDue)
    expect(marks).toEqual([undefined, undefined])
  })

  it("a request cannot set it, and goods booked before a discount counted keep their cost", async () => {
    const { w, id, lines, save } = await received({}, 6)
    await StockMovement.updateOne({ invoiceId: id }, { $set: { 'lines.0.resolvedUnitCost': 6 } })
    const body = page('purchase_invoice', lines(), 6, {}, await stored(id))
    await w.call('PUT', `/invoices/${id}`, { ...body, recostDue: 'x' })
    await save(lines(), 6, { notes: 'x' })
    expect([(await stored(id)).recostDue, await cost(id)]).toEqual([undefined, [6]])
  })

  // The review of #1791: with more of the article sold since than was there beside the bill's goods, booking them again
  // at the cost they had moved the average (6.11 to 5.40).
  it('a mark on goods that were booked right moves nothing, though more were sold since; and is taken off', async () => {
    const { w, id, lines, save } = await received({}, 6)
    expect([await cost(id), await level(w)]).toEqual([[5.4], [20, 4.7]])
    const customer: any = await createTestContact(w.oid, { companyName: 'Клиент ООД', type: 'customer' } as any)
    await make(w, 'invoice', [row(w, w.product._id, 15, 12)], 0, { contactId: String(customer._id) })
    await Invoice.updateOne({ _id: id }, { $set: { recostDue: 'left' } })
    await save(lines(), 6, { notes: 'x' })
    expect([await cost(id), await level(w), await revision(id), (await stored(id)).recostDue]).toEqual([[5.4], [5, 4.7], 0, undefined])
  })

  it('a bill of two warehouses of which one failed: its next save books that one, and the other not again', async () => {
    const { w, id } = await received()
    const two: any = await createTestProduct(w.org._id, { name: 'Гайка' } as any)
    const second: any = await createTestWarehouse(w.org._id, { name: 'Втори' } as any)
    const lines = [row(w, w.product._id, 10, 6), { ...row(w, two._id, 10, 6), warehouseId: String(second._id) }]
    const contactId = String((await stored(id)).contactId)
    const d = await make(w, 'purchase_invoice', lines, 0, { contactId })
    const put = async (whole: number, notes: string) => (await w.call('PUT', `/invoices/${d._id}`, page('purchase_invoice', lines, whole, { contactId, notes }, await stored(d._id)))).status
    const costs = async () => (await StockMovement.find({ invoiceId: String(d._id) }).sort({ _id: 1 }).lean().exec() as any[]).map(m => [String(m.lines[0].productId) === String(two._id) ? 'second' : 'first', m.revision ?? 0, +m.lines[0].resolvedUnitCost.toFixed(4)]).sort()
    await Product.updateOne({ _id: two._id }, { $set: { costingMethod: 'fifo' } })
    for (const n of ['a', 'b', 'c']) expect(await put(12, n)).toBe(200)
    expect([await costs(), !!(await stored(d._id)).recostDue]).toEqual([[['first', 1, 5.4], ['second', 0, 6]], true])
    await Product.updateOne({ _id: two._id }, { $unset: { costingMethod: 1 } })
    expect(await put(12, 'd')).toBe(200)
    expect([await costs(), (await stored(d._id)).recostDue]).toEqual([[['first', 1, 5.4], ['second', 1, 5.4]], undefined])
  })

  it("a re-booking takes off its own edit's mark, never one made meanwhile", async () => {
    const { w, id } = await received()
    await Invoice.updateOne({ _id: id }, { $set: { recostDue: 'newer' } })
    const doc = (await getRepos().invoices.findOne({ id, orgId: w.orgId }))!
    await followDocumentStock(w.orgId, doc, doc, 'c'.repeat(24), { mark: 'older' })
    expect((await stored(id)).recostDue).toBe('newer')
    await followDocumentStock(w.orgId, doc, doc, 'c'.repeat(24), { mark: 'newer' })
    expect((await stored(id)).recostDue).toBeUndefined()
  })
})
