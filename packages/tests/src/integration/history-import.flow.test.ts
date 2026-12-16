/**
 * #1321: a history import brings the documents of the months before an org came to LGR, and changes nothing of the
 * present: no stock, no live counter, no price. A sales line keeps its cost of the day, never sent back.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestWarehouse, createTestProduct, createTestStockLevel } from '../helpers/factories'
import { analyzeDocuments } from 'services/biz/doc-import/analyze'
import { commitDocuments } from 'services/biz/doc-import/commit'
import { withLineCostsOf, plusminusReceiptToBillExtraction, receiptNotAPurchase, OWN_STORES } from 'services/biz/doc-import/history'
import { getCurrentNumber, setContinuousSeries } from 'services/biz/sequence.service'
import { getNextInvoiceNumber } from 'services/biz/invoice-numbering.service'
import { getContactLedger } from 'services/biz/contact-ledger.service'
import { Invoice, StockLevel, StockMovement, Product } from 'db/models'
import type { DraftResult } from 'services/biz/doc-import/types'

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const ORG_EIK = '123456786'
const ME = { name: 'ПРОБА ООД', company_id: ORG_EIK, vat_id: 'BG' + ORG_EIK }

function draft(supplier: any, customer: any, number: string, day: string, lines: any[]): DraftResult {
  const net = lines.reduce((s, l) => s + l.total, 0)
  return {
    extraction: {
      document_number: number, issue_date: day, currency: 'EUR', exchange_rate: 1,
      supplier, customer, line_items: lines,
      net_total: net, vat_total: +(net * 0.2).toFixed(2), gross_total: +(net * 1.2).toFixed(2),
    },
    validation: { status: 'valid', checks: [] }, model: 'test', engine: 'test',
  }
}

async function world() {
  const org = await createTestOrg({ taxNumber: ORG_EIK } as any)
  const user = await createTestUser(org._id)
  const wh = await createTestWarehouse(org._id)
  const product = await createTestProduct(org._id, { name: 'Гайка М8', purchasePrice: 0.5, sellingPrice: 1 } as any)
  await createTestStockLevel(org._id, product._id, wh._id, { quantity: 10 } as any)
  return { orgId: String(org._id), userId: String(user._id), wh, product }
}

async function stockOf(orgId: string, productId: unknown, whId: unknown) {
  const sl: any = await StockLevel.findOne({ orgId, productId, warehouseId: whId }).lean()
  return sl?.quantity
}

describe('history import (#1321)', () => {
  it('a sales invoice of the past keeps its number, moves no stock and no counter, and keeps its line cost out of reads', async () => {
    const { orgId, userId, wh, product } = await world()
    await setContinuousSeries(orgId, 'SALES_DOC', true)
    // The series stands at a number above the past's: a live invoice of today.
    const live = await getNextInvoiceNumber(orgId, 'outgoing', 'invoice')
    const counterBefore = await getCurrentNumber(orgId, 'SALES_DOC', new Date().getFullYear())

    const [doc] = await analyzeDocuments(orgId, 'sales_invoice', [{
      fileId: 'h1', text: 'ФАКТУРА',
      draft: draft(ME, { name: 'Клиент ЕООД' }, '0000000042', '2026-02-03', [{ description: 'Гайка М8', quantity: 4, unit: 'бр', unit_price: 1, vat_rate: 20, total: 4 }]),
    }], { warehouseId: String(wh._id) }, { createMissingContact: true })
    const mapped: any = { ...doc.mapped, lines: doc.mapped!.lines.map((l: any) => ({ ...l, unitCost: 0.37 })) }
    const items = withLineCostsOf([{ mapped, options: { convert: true, history: true } }], true)
    const [res] = await commitDocuments(orgId, userId, 'sales_invoice', items)

    expect(res.ok).toBe(true)
    expect(res.issuedNumber).toBe('INV-0000000042')
    expect(await stockOf(orgId, product._id, wh._id)).toBe(10)
    expect(await StockMovement.countDocuments({ orgId })).toBe(0)
    expect(await getCurrentNumber(orgId, 'SALES_DOC', new Date().getFullYear())).toBe(counterBefore)
    expect(live).not.toBe('INV-0000000042')

    // Never read back, unless asked for by name.
    const plain: any = await Invoice.findById(res.id).lean()
    expect(plain.lines[0].unitCost).toBeUndefined()
    const costed: any = await Invoice.findById(res.id).select('+lines.unitCost').lean()
    expect(costed.lines[0].unitCost).toBe(0.37)

    // The contact ledger's profit takes the line's cost, not the product's purchase price.
    const ledger: any = await getContactLedger(orgId, String(plain.contactId))
    expect(ledger.summary.profitabilityNet).toBeCloseTo(4 - 4 * 0.37, 6)
  })

  it('a line cost comes in only with a document of the past and a role that sees costs', () => {
    const item = { mapped: { lines: [{ description: 'x', unitCost: 1 }] }, options: { history: true } }
    expect((withLineCostsOf([item], false)[0].mapped.lines[0] as any).unitCost).toBeUndefined()
    expect((withLineCostsOf([{ ...item, options: {} }], true)[0].mapped.lines[0] as any).unitCost).toBeUndefined()
    expect((withLineCostsOf([item], true)[0].mapped.lines[0] as any).unitCost).toBe(1)
    const bad = { mapped: { lines: [{ description: 'x', unitCost: -2 }] }, options: { history: true } }
    expect((withLineCostsOf([bad], true)[0].mapped.lines[0] as any).unitCost).toBeUndefined()
  })

  it('a till day of the past takes the history series, never the live one, and moves no stock', async () => {
    const { orgId, userId, wh, product } = await world()
    const mappedDay = (day: string) => ({
      type: 'cash_sale', direction: 'outgoing', issueDate: day, currency: 'EUR', exchangeRate: 1,
      reference: `salesAnalysis:${day}`, paymentMethod: 'cash',
      lines: [{ productId: String(product._id), description: 'Гайка М8', quantity: 3, unit: 'pcs', unitPrice: 1, discount: 0, taxRate: 20, taxAmount: 0.6, lineTotal: 3.6, warehouseId: String(wh._id) }],
      subtotal: 3, taxTotal: 0.6, total: 3.6,
    })
    const [a] = await commitDocuments(orgId, userId, 'sales_invoice', [{ mapped: mappedDay('2026-01-05'), options: { history: true } }])
    const [b] = await commitDocuments(orgId, userId, 'sales_invoice', [{ mapped: mappedDay('2026-01-06'), options: { history: true } }])
    expect(a.ok && b.ok).toBe(true)
    expect(a.number).toBe('CSH-2026-00001')
    expect(b.number).toBe('CSH-2026-00002')
    expect(await stockOf(orgId, product._id, wh._id)).toBe(10)
    // The live series starts where it stood.
    expect(await getNextInvoiceNumber(orgId, 'outgoing', 'cash_sale')).toMatch(/^CS-\d{4}-00001$/)
    // The same day again is the same day.
    const [again] = await commitDocuments(orgId, userId, 'sales_invoice', [{ mapped: mappedDay('2026-01-05'), options: { history: true } }])
    expect(again.duplicate).toBe(true)
  })

  it('a goods receipt of the past is a received bill: BILLH-<number>, no stock, no reprice, no counter', async () => {
    const { orgId, userId, wh, product } = await world()
    const receipt = {
      header: { docNumber: '3000015104', docDate: '20260106', doc: 'СТ', partner: 'ПАРТНЬОРИ:ДОСТАВЧИК ЕООД', sum: '9.6', vat: '0' },
      lines: [
        { name: 'Гайка М8', quantity: '12', price: '0.9', sum: '10.8', measure: 'БР' },
        { name: 'Гайка М8', quantity: '-2', price: '0.6', sum: '-1.2', measure: 'БР' },
      ],
    }
    expect(receiptNotAPurchase(receipt as any, OWN_STORES)).toBeNull()
    expect(receiptNotAPurchase({ ...receipt, header: { ...receipt.header, partner: 'ПАРТНЬОРИ:2000 КОРЕКЦИЯ' } } as any, OWN_STORES)).toBe('a correction')
    expect(receiptNotAPurchase({ ...receipt, header: { ...receipt.header, partner: 'ПАРТНЬОРИ:МАГАЗИН- РЕГАЛ - СОФИЯ' } } as any, OWN_STORES)).toBe('a move between own stores')

    // With the partner's directory entry, the supplier carries its numbers; a foreign VAT number is no ЕИК.
    const entry = { БУЛСТАТ: '030241231', ИНДДС: 'BG030241231', АДРЕС: 'УЛ.   ПЪРВА   1', ГРАД: 'ПЛОВДИВ' }
    expect(plusminusReceiptToBillExtraction(receipt as any, { name: ME.name, eik: ORG_EIK }, 20, entry).supplier)
      .toEqual({ name: 'ДОСТАВЧИК ЕООД', company_id: '030241231', vat_id: 'BG030241231', address: 'УЛ. ПЪРВА 1', city: 'ПЛОВДИВ' })
    expect(plusminusReceiptToBillExtraction(receipt as any, { name: ME.name, eik: ORG_EIK }, 20, { ИНДДС: 'DE811234567' }).supplier.company_id).toBeUndefined()

    const extraction = plusminusReceiptToBillExtraction(receipt as any, { name: ME.name, eik: ORG_EIK })
    expect(extraction.gross_total).toBe(11.52)
    const [doc] = await analyzeDocuments(orgId, 'bill', [{ fileId: 'r1', text: '', draft: { extraction, validation: { status: 'valid', checks: [] }, model: 'direct', engine: 'test' } }],
      { warehouseId: String(wh._id) }, { createMissingContact: true })
    expect(doc.direction).toBe('incoming')
    const counterBefore = await getCurrentNumber(orgId, 'BILL', new Date().getFullYear())
    const [res] = await commitDocuments(orgId, userId, 'bill', [{ mapped: doc.mapped!, options: { convert: true, history: true } }])

    expect(res.ok).toBe(true)
    expect(res.issuedNumber).toBe('BILLH-3000015104')
    const bill: any = await Invoice.findById(res.id).lean()
    expect(bill.status).toBe('received')
    expect(bill.subtotal).toBe(9.6)
    expect(await stockOf(orgId, product._id, wh._id)).toBe(10)
    expect(await StockMovement.countDocuments({ orgId })).toBe(0)
    const p: any = await Product.findById(product._id).lean()
    expect(p.purchasePrice).toBe(0.5)
    expect(await getCurrentNumber(orgId, 'BILL', new Date().getFullYear())).toBe(counterBefore)
  })
})
