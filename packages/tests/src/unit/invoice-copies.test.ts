import { describe, it, expect } from 'bun:test'
import { inflateRawSync } from 'node:zlib'
import ExcelJS from 'exceljs'
import { generateInvoicingSingleXLSX } from 'reporting/excel/invoicing-single.excel'
import { printsOriginalAndCopy } from 'reporting/invoice-doc.i18n'

/**
 * #1251 (goran, 2026-12-15): an outgoing invoice, credit note or debit note prints as the ОРИГИНАЛ and an unmarked copy,
 * each on a page of its own, in the PDF (`unit/invoice-pdf-form.test.ts`) and in Excel (here).
 */

const row = (o: Record<string, unknown> = {}): any => ({
  type: 'invoice', direction: 'outgoing', status: 'sent', invoiceNumber: '3000000001', issueDate: new Date('2026-12-15'),
  contactName: 'Клиент ООД', currency: 'EUR', subtotal: 10, taxTotal: 2, total: 12, amountPaid: 0, amountDue: 12,
  lines: [{ description: 'Винт М8Х60', quantity: 2, unit: 'pcs', unitPrice: 5, discount: 0, taxRate: 20, lineTotal: 12 }],
  ...o,
})

/** One file of a zip, read through its central directory (an `.xlsx` is a zip; ExcelJS drops page breaks on reading). */
function unzipOne(file: Uint8Array, name: string): string {
  const b = Buffer.from(file)
  let end = b.length - 22
  while (end >= 0 && b.readUInt32LE(end) !== 0x06054b50) end--
  let at = b.readUInt32LE(end + 16)
  for (let i = b.readUInt16LE(end + 10); i > 0; i--) {
    const nameLen = b.readUInt16LE(at + 28)
    if (b.toString('utf8', at + 46, at + 46 + nameLen) === name) {
      const local = b.readUInt32LE(at + 42)
      const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28)
      const data = b.subarray(start, start + b.readUInt32LE(at + 20))
      return (b.readUInt16LE(at + 10) === 8 ? inflateRawSync(data) : data).toString('utf8')
    }
    at += 46 + nameLen + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32)
  }
  throw new Error(`${name} is not in the file`)
}

/** The texts of the sheet's first column, top to bottom, and how many page breaks it holds. */
async function printed(r: any) {
  const file = await generateInvoicingSingleXLSX(r, 'detailed', undefined, 'bg')
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(file as any)
  const texts: string[] = []
  wb.worksheets[0].eachRow(x => { const v = x.getCell(1).value; if (typeof v === 'string' && v) texts.push(v) })
  const breaks = Number(unzipOne(file, 'xl/worksheets/sheet1.xml').match(/<rowBreaks[^>]*\bcount="(\d+)"/)?.[1] ?? 0)
  return { texts, titles: texts.filter(t => t.endsWith(' 3000000001')), breaks }
}

describe('ОРИГИНАЛ and a copy (#1251)', () => {
  it('the rule: an outgoing invoice, credit note or debit note; nothing received, nothing else', () => {
    for (const type of ['invoice', 'credit_note', 'debit_note']) {
      expect(printsOriginalAndCopy({ type, direction: 'outgoing' }), type).toBe(true)
      expect(printsOriginalAndCopy({ type, direction: 'incoming' }), type).toBe(false)
    }
    expect(printsOriginalAndCopy({})).toBe(true)
    for (const type of ['proforma', 'offer', 'cash_sale', 'purchase_order']) expect(printsOriginalAndCopy({ type, direction: 'outgoing' }), type).toBe(false)
  })

  it('Excel: an issued invoice, credit note and debit note print twice, ОРИГИНАЛ under the first title, a page break between', async () => {
    for (const type of ['invoice', 'credit_note', 'debit_note']) {
      const { texts, titles, breaks } = await printed(row({ type }))
      expect(titles, type).toHaveLength(2)
      expect(texts.filter(t => t === 'ОРИГИНАЛ'), type).toHaveLength(1)
      expect(texts[1], type).toBe('ОРИГИНАЛ')
      expect(breaks, type).toBe(1)
      // Each copy carries the whole document: its field block too.
      expect(texts.filter(t => t === 'Номер:' || t === 'Number:').length, type).toBe(2)
    }
  })

  it('Excel: a draft, a received note and a proforma print once, with no mark and no break', async () => {
    for (const r of [row({ status: 'draft' }), row({ type: 'credit_note', direction: 'incoming' }), row({ type: 'proforma' })]) {
      const { texts, titles, breaks } = await printed(r)
      expect(titles, `${r.type} ${r.direction} ${r.status}`).toHaveLength(1)
      expect(texts).not.toContain('ОРИГИНАЛ')
      expect(breaks).toBe(0)
    }
  })
})
