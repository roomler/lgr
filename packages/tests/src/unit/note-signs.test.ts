import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import { NEGATIVE_MONEY_TYPES, moneySign, shownAmount, signedAmount } from 'config/money-sign'
import * as servicesSign from 'services/biz/money-sign'
import { buildInvoiceHtml } from 'reporting/pdf/invoice.pdf'
import { printLineColumns } from 'reporting/print-line-columns'
import { generateInvoicingSingleXLSX } from 'reporting/excel/invoicing-single.excel'
import { buildPayload } from '../../../web/src/modules/invoicing/composables/document-form/document-payload'
import { DOCUMENT_CONFIGS } from '../../../web/src/modules/invoicing/composables/document-form/configs'
import { orderInvoiceRows } from '../../../web/src/modules/invoicing/composables/order-invoices'

/**
 * #1340 (owner, 2026-12-17): "financially looking, credit note on an inv is cash outflow, so it should have a sign minus.
 * Similarly debit note on an inv should have plus sign. Credit note on a bill should also be with minus and debit note
 * with plus sign." Everywhere a note is shown: the lists and their cards, its form, its PDF and its sheet.
 *
 * Storage does not change: a note is stored positive, and the sign is put on where an amount is SHOWN, by the one rule
 * every sum already reads (`config/money-sign`). A debit note is shown as an invoice is, with no sign.
 */

const WEB = join(import.meta.dir, '../../../web/src/modules')
const source = (rel: string) => readFileSync(join(WEB, rel), 'utf8')

describe('the rule (config/money-sign)', () => {
  it('a credit note is money out on both sides; a debit note, an invoice and a bill are not', () => {
    expect(moneySign('credit_note')).toBe(-1)
    expect(moneySign('debit_note')).toBe(1)
    expect(moneySign('invoice')).toBe(1)
    expect(moneySign('cash_sale')).toBe(1)
    // A till storno was negative in every sum before #1340, and stays so.
    expect(moneySign('cash_storno')).toBe(-1)
    // A refund's storno is money its own document counts.
    expect(moneySign('payment_storno')).toBe(1)
    expect(moneySign(undefined)).toBe(1)
    expect(moneySign(null)).toBe(1)
    expect([...NEGATIVE_MONEY_TYPES].sort()).toEqual(['cash_storno', 'credit_note'])
  })

  it('shownAmount: a credit note with a minus, every other as stored, never -0', () => {
    expect(shownAmount('credit_note', 120)).toBe(-120)
    expect(shownAmount('debit_note', 120)).toBe(120)
    expect(shownAmount('invoice', 120)).toBe(120)
    expect(Object.is(shownAmount('credit_note', 0), 0)).toBe(true)
  })

  it('the services read the same rule, not a copy of it', () => {
    expect(servicesSign.moneySign).toBe(moneySign)
    expect(servicesSign.signedAmount).toBe(signedAmount)
    expect(servicesSign.NEGATIVE_MONEY_TYPES).toBe(NEGATIVE_MONEY_TYPES)
  })
})

const note = (type: string, direction = 'outgoing'): any => ({
  type, direction, status: 'sent', invoiceNumber: '3000000007', issueDate: new Date('2026-12-17'), currency: 'EUR',
  subtotal: 100, taxTotal: 20, total: 120, amountPaid: 0, amountDue: 120,
  lines: [{ description: 'Винт М8Х60', quantity: 4, unit: 'pcs', unitPrice: 25, discount: 0, taxRate: 20, taxAmount: 20, lineTotal: 120 }],
})

const html = (doc: any, options: any = {}) =>
  buildInvoiceHtml(doc, { name: 'Org' } as any, { companyName: 'Acme' } as any, undefined, { locale: 'bg', ...options }).html

describe('the PDF (invoice.pdf.ts)', () => {
  for (const direction of ['outgoing', 'incoming']) {
    it(`a credit note (${direction}) prints its line amount and its totals with a minus; its quantity and price as typed`, () => {
      const h = html(note('credit_note', direction))
      expect(h).toContain('-100.00 €')
      expect(h).toContain('-20.00 €')
      expect(h).toContain('-120.00 €')
      // „Стойност" of the line: the net, signed.
      expect(h).toMatch(/>-100\.00<\/td>/)
      expect(h).toMatch(/>4<\/td>/)
      expect(h).toMatch(/>25\.0000<\/td>/)
      expect(h).not.toMatch(/>-4<\/td>|>-25\.0000<\/td>/)
    })

    it(`a debit note (${direction}) prints as an invoice does, with no sign`, () => {
      const debit = html(note('debit_note', direction))
      expect(debit).not.toMatch(/-\d+\.\d\d/)
      expect(debit).toContain('120.00 €')
      // Only the title tells the two apart.
      expect(debit.replace(/ДЕБИТНО ИЗВЕСТИЕ/g, 'X')).toBe(html(note('invoice', direction)).replace(/ФАКТУРА/g, 'X'))
    })
  }

  it('„Словом" stays the words the form wrote: the amount, under the note\'s own title', () => {
    const h = html({ ...note('credit_note'), reason: 'Върната стока\nСловом : сто и двадесет евро, Данъчна основа 100.00 €' })
    expect(h).toContain('Словом : сто и двадесет евро')
    expect(h).not.toContain('минус')
  })

  it("the grid's columns (lineColumns) print a credit note's net and gross with a minus", () => {
    const cols = printLineColumns({ keys: ['qty', 'unitPrice', 'lineSubtotal', 'lineTotal'], document: { type: 'credit_note', direction: 'incoming' } }, 'bg')
    const line = note('credit_note').lines[0]
    const by = Object.fromEntries(cols.map(c => [c.key, c]))
    expect(by.lineSubtotal.value(line, 0)).toBe(-100)
    expect(by.lineTotal.value(line, 0)).toBe(-120)
    expect(by.lineTotal.text(line, 0)).toBe('-120.00')
    expect(by.qty.value(line, 0)).toBe(4)
    expect(by.unitPrice.value(line, 0)).toBe(25)
    const debit = printLineColumns({ keys: ['lineTotal'], document: { type: 'debit_note' } }, 'bg')
    expect(debit.find(c => c.key === 'lineTotal')!.value(line, 0)).toBe(120)
  })
})

/** The sheet's numeric cells, row by row, as figures. */
async function sheetNumbers(row: any): Promise<number[][]> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(await generateInvoicingSingleXLSX(row, 'detailed', undefined, 'bg') as any)
  const rows: number[][] = []
  wb.worksheets[0].eachRow(r => {
    const nums = (r.values as any[]).filter(v => typeof v === 'number')
    if (nums.length) rows.push(nums)
  })
  return rows
}

describe('the sheet of one document (invoicing-single.excel.ts)', () => {
  it('a credit note: the line amount and every total with a minus, the quantity and price as typed, on both copies', async () => {
    const rows = await sheetNumbers(note('credit_note'))
    // Per copy: the line (№, qty, price, discount, rate, amount), then subtotal, VAT, total, paid, due.
    const line = rows.find(r => r.includes(4) && r.includes(25))!
    expect(line).toContain(-120)
    expect(line.filter(n => n < 0)).toEqual([-120])
    const totals = rows.filter(r => r.length === 1).map(r => r[0])
    expect(totals).toEqual([-100, -20, -120, 0, -120, -100, -20, -120, 0, -120])
  })

  it('a debit note: nothing negative', async () => {
    const rows = await sheetNumbers(note('debit_note', 'incoming'))
    expect(rows.flat().some(n => n < 0)).toBe(false)
  })
})

describe('the screens', () => {
  it('the form saves what the person typed: a credit note\'s payload is positive, as before', () => {
    const p = buildPayload({
      contactId: 'c1', relatedInvoiceId: 'i1', currency: 'EUR', exchangeRate: 1,
      lines: [{ description: 'Винт', quantity: 4, unitPrice: 25, taxRate: 20, discount: 0 } as any],
    }, DOCUMENT_CONFIGS.credit_note)
    expect(p.type).toBe('credit_note')
    expect(p.subtotal).toBe(100)
    expect(p.total).toBe(120)
    expect(p.lines[0].quantity).toBe(4)
    expect(p.lines[0].unitPrice).toBe(25)
    expect(p.lines[0].lineTotal).toBe(120)
  })

  it('the form signs by its config: a credit note on either side shows a minus, a debit note none', () => {
    expect(moneySign(DOCUMENT_CONFIGS.credit_note.apiType)).toBe(-1)
    expect(moneySign(DOCUMENT_CONFIGS.purchase_credit_note.apiType)).toBe(-1)
    expect(moneySign(DOCUMENT_CONFIGS.debit_note.apiType)).toBe(1)
    expect(moneySign(DOCUMENT_CONFIGS.purchase_debit_note.apiType)).toBe(1)
    expect(moneySign(DOCUMENT_CONFIGS.purchase_invoice.apiType)).toBe(1)
  })

  it("an order's documents card shows a credit note's total with a minus", () => {
    const rows = orderInvoiceRows({
      a: { type: 'invoice', direction: 'outgoing', total: 120, issueDate: '2026-12-01' },
      b: { type: 'credit_note', direction: 'outgoing', total: 120, issueDate: '2026-12-02' },
      c: { type: 'debit_note', direction: 'outgoing', total: 12, issueDate: '2026-12-03' },
    })
    expect(rows.map(r => r.total)).toEqual([120, -120, 12])
  })

  it('the lists, their cards, the Reports tab and the form show a row\'s amounts through the rule', () => {
    for (const view of ['invoicing/views/SalesInvoicesView.vue', 'invoicing/views/PurchaseInvoicesView.vue']) {
      const s = source(view)
      expect(s, view).toContain("import { shownAmount } from 'config/money-sign'")
      expect(s, view).toContain('{{ fmtAmount(item, item.total) }}')
      expect(s, view).toContain('{{ fmtAmount(item, item.taxTotal) }}')
      expect(s, view).toContain('{{ fmtAmount(inv, inv.total) }}')
      expect(s, view).not.toMatch(/fmtCurrency\((item|inv)\.(total|taxTotal)\b/)
    }
    expect(source('reports/components/ReportingTabGrid.vue')).toContain('shownAmount(item.type, item.total || 0)')
    const card = source('invoicing/components/document-form/DocumentTotalsCard.vue')
    for (const k of ['subtotal', 'taxBase', 'taxTotal', 'documentTotal', 'amountPaid', 'amountDue']) expect(card, k).toContain(`fmtAmount(${k})`)
    const grid = source('invoicing/components/document-form/DocumentLineTable.vue')
    expect(grid).toContain('fmtAmount(computeLineSubtotal(line))')
    expect(grid).toContain('fmtAmount(computeLineTotal(line))')
    expect(source('invoicing/composables/document-form/parts/totals.ts')).toContain('shownAmount(config.apiType, amount)')
  })
})
