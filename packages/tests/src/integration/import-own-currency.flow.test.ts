import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Invoice, Journal, Product } from 'db/models'
import { createInvoiceJournalEntry, createPaymentJournalEntry } from 'services/biz/auto-journal.service'
import { commitDocuments } from 'services/biz/doc-import/commit'
import { mapCashSaleExport } from 'services/biz/doc-import/map-cash-sale'
import { mapInvoiceExtraction } from 'services/biz/doc-import/map-invoice'
import { createMissingProducts } from 'services/biz/doc-import/persist-movement'
import { preselectedDocs } from 'ui-shared/composables/useDocImport'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestAccount, createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'

/**
 * #1587: a document that states no currency is in the org's, and its rate counts only where its currency is not the org's: the
 * import wrote „BGN" and the lev's 1.95583 beside documents in euro, and the ledger multiplied by it.
 */
beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() })
afterEach(async () => { await clearCollections() })

const EIK = '123456786', LEV = 1.95583
const US = { name: 'НИЕ ООД', company_id: EIK }, THEM = { name: 'ДРУГИ ООД', company_id: '999000214' }

async function shop(baseCurrency = 'EUR') {
  const org: any = await createTestOrg({ taxNumber: EIK } as any)
  await org.updateOne({ $set: { 'settings.baseCurrency': baseCurrency } })
  const orgId = String(org._id)
  await createTestProduct(org._id, { name: 'Болт', sku: 'Болт' } as any)
  const warehouseId = String((await createTestWarehouse(org._id, { isDefault: true } as any))._id)
  const userId = String((await createTestUser(org._id))._id)
  return { org, orgId, warehouseId, userId }
}

const draft = (sale: boolean, over: Record<string, unknown> = {}): any => ({
  extraction: {
    document_number: '3000711000', issue_date: '2026-12-10', currency: null, supplier: sale ? US : THEM, customer: sale ? THEM : US,
    line_items: [{ description: 'Болт', quantity: 10, unit: 'бр', unit_price: 2, prices: { 'Цена': 2 }, vat_rate: 20, total: 20 }],
    net_total: 20, vat_total: 4, gross_total: 24, ...over,
  },
  validation: { status: 'valid', checks: [] }, model: 't', engine: 't',
})

describe('the currency of an imported document (#1587)', () => {
  for (const [what, sale] of [['a sale', true], ['a bill', false]] as const) {
    it(`${what} that names no currency is in the org's, the review says so, and it stays selected`, async () => {
      for (const base of ['EUR', 'BGN']) {
        const s = await shop(base)
        const { mapped, warnings } = await mapInvoiceExtraction(s.orgId, draft(sale), 'ФАКТУРА Всичко 24.00', {})
        expect([mapped.direction, mapped.currency, mapped.exchangeRate]).toEqual([sale ? 'outgoing' : 'incoming', base, 1])
        expect(warnings.map(w => warningKey(w)).filter(w => w?.key === 'noCurrency')).toEqual([{ key: 'noCurrency', params: { base } }])
        expect(preselectedDocs([{ fileId: 'f', mapped, diagnostics: { warnings } } as any])).toEqual(['f'])
      }
    })

    it(`${what} in the org's own currency has no rate, whatever it prints; one in another keeps its own`, async () => {
      const s = await shop()
      const read = async (over: Record<string, unknown>, text: string) => {
        const { mapped, warnings } = await mapInvoiceExtraction(s.orgId, draft(sale, over), text, {})
        // Only a bill's prices become a cost: a sale in dollars is what it is, and nobody is asked.
        expect(warnings.some(w => warningKey(w)?.key === 'foreignPrices')).toBe(!sale && over.currency === 'USD')
        return [mapped.currency, mapped.exchangeRate, warnings.some(w => warningKey(w)?.key === 'noCurrency')]
      }
      expect(await read({ currency: 'EUR', exchange_rate: LEV }, 'Всичко 24.00 €')).toEqual(['EUR', 1, false])
      expect(await read({ currency: 'eur', exchange_rate: LEV }, 'Всичко 24.00 €')).toEqual(['eur', 1, false])
      expect(await read({ currency: 'USD', exchange_rate: 0.9 }, 'Total 24.00 USD')).toEqual(['USD', 0.9, false])
    })

    it(`${what} read as leva from the changeover on is never converted: rate 1, and one sentence that asks`, async () => {
      const s = await shop()
      for (const [currency, text] of [['BGN', '24.00 € / 46.94 лв.'], ['BGN', 'Капитал 5000 лв.'], [null, 'Капитал 5000 лв.']] as const) {
        const { mapped, warnings } = await mapInvoiceExtraction(s.orgId, draft(sale, { currency, exchange_rate: LEV }), text, {})
        expect([currency, text, mapped.exchangeRate]).toEqual([currency, text, 1])
        // Never both sentences: the one that asks says more than the one that tells (#1587).
        expect(warnings.map(w => warningKey(w)?.key).filter(k => k === 'noCurrency' || k === 'currencyUnsureAll')).toEqual(['currencyUnsureAll'])
        expect(preselectedDocs([{ fileId: 'f', mapped, diagnostics: { warnings } } as any])).toEqual([])
      }
    })

    it(`${what} from before the changeover that prints only leva is in leva, by the fixed rate`, async () => {
      const s = await shop()
      for (const over of [{}, { currency: 'BGN' }, { currency: 'BGN', exchange_rate: LEV }]) {
        const { mapped, warnings } = await mapInvoiceExtraction(s.orgId, draft(sale, { issue_date: '2025-12-10', ...over }), 'Всичко 24.00 лв.', {})
        expect(mapped.currency).toBe('BGN')
        expect(mapped.exchangeRate).toBeCloseTo(1 / LEV, 8)
        expect(warnings.map(w => warningKey(w)?.key).filter(k => k === 'noCurrency' || k === 'currencyUnsureAll')).toEqual([])
      }
    })
  }

  it('a till day is in euro: at 1 in an org in euro, at the fixed rate in one in leva', async () => {
    for (const [base, rate] of [['EUR', 1], ['BGN', LEV]] as const) {
      const s = await shop(base)
      const { mapped } = await mapCashSaleExport(s.orgId, { rows: [{ name: 'Болт', qty: 2, value: 10 }] }, { date: '2026-12-10', warehouseId: s.warehouseId })
      expect([base, mapped.currency, mapped.exchangeRate]).toEqual([base, 'EUR', rate])
    }
  })

  it('an article a stock note creates is priced in the org\'s currency; one that is there keeps its own', async () => {
    for (const base of ['EUR', 'BGN']) {
      const s = await shop(base), other = base === 'EUR' ? 'BGN' : 'EUR'
      await Product.updateOne({ orgId: s.orgId, name: 'Болт' }, { $set: { currency: other } })
      const made = await createMissingProducts(s.orgId, ['Гайка', 'Болт'].map(name => ({ name, unit: 'бр', cost: 2, selling: 3, tiers: {} })) as any)
      expect(made.map(m => m.created)).toEqual([true, false])
      const stored: any[] = await Product.find({ orgId: s.orgId }).sort({ name: -1 }).lean()
      expect(stored.map(p => [p.name, p.currency])).toEqual([['Гайка', base], ['Болт', other]])
    }
  })

  it('an analysis kept from before is stored at 1, a till day and an invoice', async () => {
    const s = await shop()
    const till = await mapCashSaleExport(s.orgId, { rows: [{ name: 'Болт', qty: 2, value: 10 }] }, { date: '2026-12-10', warehouseId: s.warehouseId })
    const sale = await mapInvoiceExtraction(s.orgId, draft(true, { currency: 'EUR' }), 'ФАКТУРА 24.00 €', {})
    for (const mapped of [till.mapped, sale.mapped]) {
      const results: any = await commitDocuments(s.orgId, s.userId, 'sales_invoice', [{ mapped: { ...mapped, exchangeRate: LEV }, options: { adjustStock: false } }] as any)
      const stored: any = await Invoice.findOne({ _id: results[0]!.id, orgId: s.orgId }).lean()
      expect([stored.type, stored.exchangeRate, stored.totalBase]).toEqual([mapped.type, 1, stored.total])
    }
  })
})

describe('the ledger posts a document at its rate only where its currency is not the org\'s (#1587)', () => {
  const table: Array<[string, string, string | undefined, number]> = [
    ['in euro at the lev\'s rate', 'EUR', 'EUR', 1], ['that names no currency', 'EUR', undefined, 1],
    ['in euro, written small', 'EUR', 'eur', 1], ['that names no currency, in an org in leva', 'BGN', undefined, 1],
    ['in dollars', 'EUR', 'USD', LEV], ['in euro, in an org in leva', 'BGN', 'EUR', LEV],
  ]
  for (const [what, base, currency, rate] of table) {
    it(`a sale, a bill and their payments ${what}: at ${rate}`, async () => {
      const s = await shop(base)
      const account = async (name: string, type: string) => String((await createTestAccount(s.org._id, { name, type } as any))._id)
      const cash = await account('Cash', 'asset')
      const accounts = {
        receivableAccountId: await account('Receivable', 'asset'), revenueAccountId: await account('Revenue', 'revenue'), outputVatAccountId: await account('Output VAT', 'liability'),
        payableAccountId: await account('Payable', 'liability'), expenseAccountId: await account('Expense', 'expense'), inputVatAccountId: await account('Input VAT', 'asset'),
      }
      const journal = { journalId: String((await Journal.create({ orgId: s.org._id, name: 'J', code: 'J1', type: 'sale', defaultDebitAccountId: cash } as any))._id) }
      const at = (net: number) => +(net * rate).toFixed(2)
      for (const direction of ['outgoing', 'incoming']) {
        const doc = {
          id: s.orgId, type: 'invoice', direction, invoiceNumber: 'N-1', issueDate: new Date('2026-12-10'), currency, exchangeRate: LEV, createdBy: s.userId,
          lines: [{ quantity: 10, unitPrice: 2, taxRate: 20, taxAmount: 4, lineTotal: 24 }], subtotal: 20, taxTotal: 4, total: 24,
        }
        const posted = [
          await createInvoiceJournalEntry(s.orgId, doc, accounts, journal, false),
          await createPaymentJournalEntry(s.orgId, doc, { amount: 24, method: 'cash', date: '2026-12-10' }, accounts, journal, false),
        ]
        expect(posted.map(e => [e.totalDebit, e.totalCredit])).toEqual([[at(24), at(24)], [at(24), at(24)]])
        const base20 = posted[0].lines.map((l: any) => l.baseDebit || l.baseCredit).sort((a: number, b: number) => a - b)
        expect(base20).toEqual([at(4), at(20), at(24)])
        expect(posted[0].lines.every((l: any) => l.currency === (currency ?? base) && l.exchangeRate === rate)).toBe(true)
      }
    })
  }
})
