/**
 * складова разписка → фактура conversions.
 *
 * PlusMinus can turn a разписка into an invoice keeping the same lines and prices. The goods left
 * on the разписка, so the invoice must not dispatch them again — but the PDF export drops the
 * comment that records the conversion, so it has to be recognised from the shipment itself.
 *
 * The live failure this encodes: INV-3000703974 (Тест Фирма ЕАД, 2026-09-08) re-dispatched all 50 lines
 * of складова разписка 0000615713 and put 47 products out by exactly the note's quantity.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestWarehouse, createTestProduct, createTestStockLevel } from '../helpers/factories'
import { analyzeDocuments } from 'services/biz/doc-import/analyze'
import { commitDocuments } from 'services/biz/doc-import/commit'
import { findStockNoteConversion } from 'services/biz/doc-import/conversion'
import { reverseInvoiceStockMovement } from 'services/biz/invoicing.service'
import { dispatchInvoicingFor, dispatchesOverlapping, invoiceableDispatchesOf } from 'services/biz/dispatch-invoice.service'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { dispatchInvoiceController } from 'api/src/invoicing/controllers/dispatch-invoice.controller'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import type { DraftResult, MappedInvoice, MappedMovement } from 'services/biz/doc-import/types'
import { Contact, Invoice, StockLevel, StockMovement } from 'db/models'

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const ORG_EIK = '123456786'
const ORG_PARTY = { name: 'ПРОБА ООД', company_id: ORG_EIK, vat_id: 'BG' + ORG_EIK }
const PARTNER = { name: 'Тест Фирма ЕАД', company_id: '999000113', vat_id: 'BG999000113', address: 'бул. Тестов връх 51' }
const OTHER = { name: 'ЕТ ПРИМЕРОВ П', company_id: '999000214', vat_id: 'BG999000214', address: 'ул. Примерна 25' }

/** A складова разписка naming a partner — what `parseStockNoteParty` yields off a real note. */
function noteDraft(number: string, lines: any[], customer: any = PARTNER): DraftResult {
  return {
    extraction: {
      document_number: number, issue_date: '2026-09-01',
      supplier: {}, customer,
      warehouse_from: 'СКЛАД - 1',
      line_items: lines,
    },
    validation: { status: 'valid', checks: [] }, model: 'test', engine: 'test',
  }
}

function invoiceDraft(number: string, lines: any[], customer: any = PARTNER): DraftResult {
  const net = lines.reduce((s: number, l: any) => s + l.total, 0)
  return {
    extraction: {
      document_number: number, issue_date: '2026-09-08', currency: 'EUR', exchange_rate: 1.95583,
      supplier: ORG_PARTY, customer,
      line_items: lines,
      net_total: net, vat_total: +(net * 0.2).toFixed(2), gross_total: +(net * 1.2).toFixed(2),
    },
    validation: { status: 'valid', checks: [] }, model: 'test', engine: 'test',
  }
}

/** Two products, stocked, plus the partner as a customer contact. */
async function scenario() {
  const org = await createTestOrg({ taxNumber: ORG_EIK } as any)
  const user = await createTestUser(org._id)
  const wh = await createTestWarehouse(org._id)
  const bolt = await createTestProduct(org._id, { name: 'Болт М16Х75' } as any)
  const nut = await createTestProduct(org._id, { name: 'Гайка М12' } as any)
  await createTestStockLevel(org._id, bolt._id, wh._id, { quantity: 1000, avgCost: 0.5 } as any)
  await createTestStockLevel(org._id, nut._id, wh._id, { quantity: 1000, avgCost: 0.05 } as any)
  await Contact.create({ orgId: org._id, type: 'customer', companyName: PARTNER.name, taxNumber: PARTNER.company_id, isActive: true } as any)
  return { org, user, wh, bolt, nut }
}

const NOTE_LINES = [
  { description: 'Болт М16Х75', quantity: 300, unit: 'бр' },
  { description: 'Гайка М12', quantity: 300, unit: 'бр' },
]
const INVOICE_LINES = [
  { description: 'Болт М16Х75', quantity: 300, unit: 'бр', unit_price: 0.5, vat_rate: 20, total: 150 },
  { description: 'Гайка М12', quantity: 300, unit: 'бр', unit_price: 0.05, vat_rate: 20, total: 15 },
]

/** Book the разписка and return the stock left after it. */
async function bookNote(ctx: any, number = '0000615713', lines = NOTE_LINES, customer = PARTNER) {
  const [doc] = await analyzeDocuments(
    String(ctx.org._id), 'movement',
    [{ fileId: 'n1', filename: `sklrazp_${number}.pdf`, text: 'СКЛАДОВА РАЗПИСКА за приемане/предаване на МЦ', draft: noteDraft(number, lines, customer) }],
    { warehouseId: String(ctx.wh._id) },
  )
  const mapped = doc.mapped as MappedMovement
  const [res] = await commitDocuments(String(ctx.org._id), String(ctx.user._id), 'movement', [{ mapped }])
  expect(res.ok).toBe(true)
  return { mapped, res }
}

async function analyzeInvoice(ctx: any, number = '3000703974', lines = INVOICE_LINES, customer = PARTNER) {
  const [doc] = await analyzeDocuments(
    String(ctx.org._id), 'sales_invoice',
    [{ fileId: 'i1', filename: `invoicem_${number}.pdf`, text: 'ФАКТУРА', draft: invoiceDraft(number, lines, customer) }],
    { warehouseId: String(ctx.wh._id) },
  )
  return doc.mapped as MappedInvoice
}

describe('складова разписка → фактура conversion', () => {
  it('carries the note\'s partner onto the movement instead of dropping it', async () => {
    const ctx = await scenario()
    const { mapped } = await bookNote(ctx)
    const contact: any = await Contact.findOne({ orgId: ctx.org._id, taxNumber: PARTNER.company_id }).lean()
    expect(mapped.contactId).toBe(String(contact._id))
    const mv: any = await StockMovement.findOne({ orgId: ctx.org._id, type: 'transfer' }).lean()
    expect(String(mv.contactId)).toBe(String(contact._id))
  })

  it('recognises the invoice, links both sides and moves no stock a second time', async () => {
    const ctx = await scenario()
    await bookNote(ctx)
    const afterNote: any = await StockLevel.findOne({ orgId: ctx.org._id, productId: ctx.bolt._id }).lean()
    expect(afterNote.quantity).toBe(700)

    const mapped = await analyzeInvoice(ctx)
    const hit = await findStockNoteConversion(String(ctx.org._id), mapped)
    expect(hit?.marker).toBe('sklrazp:0000615713')

    const [res] = await commitDocuments(String(ctx.org._id), String(ctx.user._id), 'sales_invoice', [
      { fileId: 'i1', mapped, options: { convert: true, adjustStock: true } },
    ])
    expect(res.ok).toBe(true)
    expect(res.issuedNumber).toBe('INV-3000703974')
    expect(res.stockSource).toBe('sklrazp:0000615713')
    expect(res.error).toContain('0000615713')

    // The whole point: the note's 300 left, the invoice's 300 did not.
    const after: any = await StockLevel.findOne({ orgId: ctx.org._id, productId: ctx.bolt._id }).lean()
    expect(after.quantity).toBe(700)
    expect(await StockMovement.countDocuments({ orgId: ctx.org._id, type: 'dispatch' })).toBe(0)

    const inv: any = await Invoice.findById(res.id).lean()
    expect(inv.stockSource.marker).toBe('sklrazp:0000615713')
    expect(inv.stockSource.detectedBy).toBe('lines')
    const mv: any = await StockMovement.findOne({ orgId: ctx.org._id, type: 'transfer' }).lean()
    expect(String(mv.invoiceId)).toBe(String(res.id))
  })

  it('books normally when the quantities differ — a subset is not a conversion', async () => {
    const ctx = await scenario()
    await bookNote(ctx)
    const mapped = await analyzeInvoice(ctx, '3000703975', [
      { ...INVOICE_LINES[0], quantity: 200, total: 114 },
      INVOICE_LINES[1],
    ])
    expect(await findStockNoteConversion(String(ctx.org._id), mapped)).toBeNull()

    const [res] = await commitDocuments(String(ctx.org._id), String(ctx.user._id), 'sales_invoice', [
      { mapped, options: { convert: true, adjustStock: true } },
    ])
    expect(res.stockSource).toBeUndefined()
    const after: any = await StockLevel.findOne({ orgId: ctx.org._id, productId: ctx.bolt._id }).lean()
    expect(after.quantity).toBe(500) // 1000 − 300 (note) − 200 (invoice)
  })

  it('books normally when the note went to a different partner', async () => {
    const ctx = await scenario()
    await Contact.create({ orgId: ctx.org._id, type: 'customer', companyName: OTHER.name, taxNumber: OTHER.company_id, isActive: true } as any)
    await bookNote(ctx, '0000615713', NOTE_LINES, OTHER)

    const mapped = await analyzeInvoice(ctx)
    expect(await findStockNoteConversion(String(ctx.org._id), mapped)).toBeNull()
  })

  it('will not attribute one note to a second invoice', async () => {
    const ctx = await scenario()
    await bookNote(ctx)
    const first = await analyzeInvoice(ctx)
    await commitDocuments(String(ctx.org._id), String(ctx.user._id), 'sales_invoice', [
      { mapped: first, options: { convert: true, adjustStock: true } },
    ])

    // Same shipment, same partner, a different document number — the note is already claimed.
    const second = await analyzeInvoice(ctx, '3000703999')
    expect(await findStockNoteConversion(String(ctx.org._id), second)).toBeNull()
    const [res] = await commitDocuments(String(ctx.org._id), String(ctx.user._id), 'sales_invoice', [
      { mapped: second, options: { convert: true, adjustStock: true } },
    ])
    expect(res.stockSource).toBeUndefined()
    const after: any = await StockLevel.findOne({ orgId: ctx.org._id, productId: ctx.bolt._id }).lean()
    expect(after.quantity).toBe(400) // 1000 − 300 (note) − 300 (the second, real dispatch)
  })

  it('counts the lines a reconcile added to the note, not just its first booking', async () => {
    // The live shape: разписка 0000615713 was re-uploaded with two more lines, which
    // `reconcileDocFile` booked under `reconcile:<doc>-v<n>` rather than the note's own marker.
    // Grouping on the note marker alone left the shipment short by exactly those lines.
    const ctx = await scenario()
    await bookNote(ctx, '0000615713', [NOTE_LINES[0]])   // only the bolts went out at first
    const note: any = await StockMovement.findOne({ orgId: ctx.org._id, type: 'transfer' }).lean()
    await StockMovement.create({
      orgId: ctx.org._id, movementNumber: 'SM-TEST-REC', type: 'transfer', status: 'completed',
      date: new Date('2026-09-01'), fromWarehouseId: ctx.wh._id, contactId: note.contactId,
      notes: 'Reconcile sklrazp_0000615713.pdf v2 (reconcile:0000615713-v2)',
      lines: [{ productId: ctx.nut._id, quantity: 300, unitCost: 0.05, totalCost: 15 }],
      totalAmount: 15, createdBy: ctx.user._id,
    } as any)

    const mapped = await analyzeInvoice(ctx)
    const hit = await findStockNoteConversion(String(ctx.org._id), mapped)
    expect(hit?.marker).toBe('sklrazp:0000615713')
    expect(hit?.movementNumbers).toContain('SM-TEST-REC')
  })

  it('refuses to guess when a line has no product', async () => {
    const ctx = await scenario()
    await bookNote(ctx)
    const mapped = await analyzeInvoice(ctx)
    mapped.lines[1].productId = undefined
    expect(await findStockNoteConversion(String(ctx.org._id), mapped)).toBeNull()
  })

  it('does not restock a converted invoice on void — it never dispatched', async () => {
    const ctx = await scenario()
    await bookNote(ctx)
    const mapped = await analyzeInvoice(ctx)
    const [res] = await commitDocuments(String(ctx.org._id), String(ctx.user._id), 'sales_invoice', [
      { mapped, options: { convert: true, adjustStock: true } },
    ])
    const inv: any = await Invoice.findById(res.id).lean()

    await reverseInvoiceStockMovement({ ...inv, id: String(inv._id) } as any, String(ctx.user._id))

    const after: any = await StockLevel.findOne({ orgId: ctx.org._id, productId: ctx.bolt._id }).lean()
    expect(after.quantity).toBe(700) // unchanged — a void must not put back what never left here
    expect(await StockMovement.countDocuments({ orgId: ctx.org._id, type: 'receipt' })).toBe(0)
  })

  it('books one movement per warehouse, not one per line', async () => {
    // Regression: `byWarehouse` keyed on the raw warehouseId, so a caller passing a lean invoice
    // (ObjectId ids, compared by reference) turned one 50-line invoice into 50 movements.
    const ctx = await scenario()
    const mapped = await analyzeInvoice(ctx, '3000703977')
    const [res] = await commitDocuments(String(ctx.org._id), String(ctx.user._id), 'sales_invoice', [
      { mapped, options: { convert: true, adjustStock: true } },
    ])
    const inv: any = await Invoice.findById(res.id).lean()
    expect(inv.lines.length).toBe(2)
    const dispatches: any[] = await StockMovement.find({ orgId: ctx.org._id, type: 'dispatch' }).lean()
    expect(dispatches.length).toBe(1)
    expect(dispatches[0].lines.length).toBe(2)
  })
})

// #1621: the conversion wrote the invoice's id on the note (`linkStockSource`), and the void of the invoice left it
// there: `releaseDispatchLinks` knew an invoice made from notes in LGR (`dispatch:`) and not one converted by its import.
describe('a converted invoice is voided (#1621)', () => {
  const app = new Elysia().use(invoiceController).use(dispatchInvoiceController).use(movementController)
  const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

  async function call(ctx: any, method: string, path: string, body?: any) {
    const orgId = String(ctx.org._id)
    const token = await (signer as any).decorator.jwt.sign({
      id: String(ctx.user._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
      firstName: 'Мария', lastName: 'Иванова', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
    })
    const res = await app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }
  const bolts = async (ctx: any) => (await StockLevel.findOne({ orgId: ctx.org._id, productId: ctx.bolt._id }).lean() as any).quantity
  const notesOf = (ctx: any) => StockMovement.find({ orgId: ctx.org._id, notes: /sklrazp:/ }).lean().exec() as Promise<any[]>
  const movements = (ctx: any) => StockMovement.countDocuments({ orgId: ctx.org._id })
  async function convert(ctx: any, number: string) {
    const [res] = await commitDocuments(String(ctx.org._id), String(ctx.user._id), 'sales_invoice', [
      { mapped: await analyzeInvoice(ctx, number), options: { convert: true, adjustStock: true } },
    ])
    expect(res.issuedNumber).toBe(`INV-${number}`)
    return res
  }
  /** The note as a dispatch, the type a stock note booked in LGR has: the importer books a transfer out. */
  const asDispatch = (ctx: any) => StockMovement.updateMany({ orgId: ctx.org._id }, { $set: { type: 'dispatch' } }).exec()

  it('gives the note back, and the invoice imported in its place takes it: no goods move', async () => {
    const ctx = await scenario()
    await bookNote(ctx)
    const first = await convert(ctx, '3000703974')
    expect((await notesOf(ctx)).map(m => String(m.invoiceId))).toEqual([String(first.id)])

    expect((await call(ctx, 'POST', `/invoices/${first.id}/void`)).status).toBe(200)
    expect((await notesOf(ctx)).map(m => m.invoiceId ?? null)).toEqual([null])
    expect(await bolts(ctx)).toBe(700)

    const next = await convert(ctx, '3000703999')
    expect(next.stockSource).toBe('sklrazp:0000615713')
    expect((await notesOf(ctx)).map(m => String(m.invoiceId))).toEqual([String(next.id)])
    expect([await bolts(ctx), await movements(ctx)]).toEqual([700, 1])
    // A second void of the first takes nothing from the invoice that holds the note now.
    expect((await call(ctx, 'POST', `/invoices/${first.id}/void`)).status).toBe(400)
    expect((await notesOf(ctx)).map(m => String(m.invoiceId))).toEqual([String(next.id)])
  })

  it('and an invoice made from the note in LGR takes it, and moves no goods either', async () => {
    const ctx = await scenario()
    await bookNote(ctx)
    await asDispatch(ctx)
    const first = await convert(ctx, '3000703974')
    const [note] = await notesOf(ctx)
    const held = await call(ctx, 'POST', '/invoicing/sales/from-dispatch', { movementIds: [String(note._id)] })
    expect([held.status, held.json.code]).toEqual([409, 'dispatch_already_invoiced'])
    expect((await call(ctx, 'POST', `/invoices/${first.id}/void`)).status).toBe(200)

    const made = await call(ctx, 'POST', '/invoicing/sales/from-dispatch', { movementIds: [String(note._id)], locale: 'bg' })
    expect([made.status, made.json?.message]).toEqual([200, undefined])
    const sent = await call(ctx, 'POST', `/invoices/${made.json.invoice.id}/send`)
    expect([sent.status, sent.json?.message]).toEqual([200, undefined])
    expect([await bolts(ctx), await movements(ctx)]).toEqual([700, 1])
  })

  it('a note reverted after the void is no shipment any more: the next invoice sends its own goods', async () => {
    const ctx = await scenario()
    await bookNote(ctx)
    const first = await convert(ctx, '3000703974')
    expect((await call(ctx, 'POST', `/invoices/${first.id}/void`)).status).toBe(200)
    const [note] = await notesOf(ctx)
    expect((await call(ctx, 'POST', `/warehouse/movement/${note._id}/revert`)).status).toBe(200)
    expect(await bolts(ctx)).toBe(1000)

    const next = await convert(ctx, '3000703999')
    expect(next.stockSource).toBeUndefined()
    expect(await bolts(ctx)).toBe(700)
  })

  it('a note left behind by an earlier void is free wherever it is asked for', async () => {
    const ctx = await scenario()
    await bookNote(ctx)
    await asDispatch(ctx)
    const first = await convert(ctx, '3000703974')
    // As the void left it until now: the invoice voided, the note still naming it.
    await Invoice.updateOne({ _id: first.id }, { $set: { status: 'voided', voidedAt: new Date() } }).exec()
    const [note] = await notesOf(ctx)
    const orgId = String(ctx.org._id)

    expect((await invoiceableDispatchesOf(orgId, String(note.contactId))).map(n => n.id)).toEqual([String(note._id)])
    const typed: any = { type: 'invoice', direction: 'outgoing', status: 'draft', contactId: note.contactId, issueDate: new Date('2026-09-08'),
      lines: [{ productId: ctx.bolt._id, warehouseId: ctx.wh._id, quantity: 300, description: 'Болт М16Х75' }] }
    expect((await dispatchesOverlapping(orgId, typed))?.notes.map(n => n.id)).toEqual([String(note._id)])
    expect((await findStockNoteConversion(orgId, await analyzeInvoice(ctx, '3000703999')))?.movementIds).toEqual([String(note._id)])
    // Its page finishes the release.
    expect((await dispatchInvoicingFor(orgId, note, String(ctx.user._id))).invoiceable).toBe(true)
    expect((await notesOf(ctx)).map(m => m.invoiceId ?? null)).toEqual([null])
  })
})
