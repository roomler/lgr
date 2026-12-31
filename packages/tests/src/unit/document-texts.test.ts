import { describe, it, expect } from 'bun:test'
import ExcelJS from 'exceljs'
import { documentTexts, orderTexts, HEADER_NOTE_MAX } from 'reporting/document-texts'
import { buildInvoiceHtml } from 'reporting/pdf/invoice.pdf'
import { generateInvoicingSingleXLSX } from 'reporting/excel/invoicing-single.excel'
import { buildOrderSheetMarkdown } from 'reporting/pdf/order-sheet.pdf'
import { generateOrderSheetXLSX } from 'reporting/excel/order-sheet.excel'
import type { OrderSheetCtx } from 'reporting/order-sheet.i18n'

/**
 * #1253 (goran, 2026-12-15): "'Print note' and 'Terms' and 'Reason' are not being printed in pdf/excel … they should
 * get printed if they have a text in it. on all doc types that have export to pdf/excel."
 *
 * One reading (`reporting/document-texts.ts`) feeds the document's PDF and its sheet, and the supplier order's two
 * sheets. A text of whitespace only is no text: it prints nothing, not even its label. Fake data only.
 */

const WORDS = 'Словом : дванадесет евро, Данъчна основа 10.00 €'

describe('documentTexts: what a document says in words', () => {
  it('reads every text trimmed, and whitespace only, or no string at all, as no text', () => {
    expect(documentTexts({ notes: '  \n', reason: '\t', terms: '   ', printNote: ' \n ' })).toEqual({
      words: '', printNote: '', reason: '', notes: '', terms: '',
    })
    expect(documentTexts({ notes: null, reason: 7, terms: undefined, printNote: {} } as any)).toEqual({
      words: '', printNote: '', reason: '', notes: '', terms: '',
    })
    expect(documentTexts({ terms: '  Плащане до 7 дни\n' }).terms).toBe('Плащане до 7 дни')
  })

  it('takes „Словом" from the notes, or from a note\'s reason, without its tax-base tail, and leaves the rest', () => {
    const invoice = documentTexts({ notes: `${WORDS}\nДоставка до склада.` })
    expect(invoice.words).toBe('Словом : дванадесет евро')
    expect(invoice.notes).toBe('Доставка до склада.')

    // A credit note's form writes „Словом" into its Reason box, the field it binds in place of the notes.
    const note = documentTexts({ reason: `Върната стока\n${WORDS}` })
    expect(note.words).toBe('Словом : дванадесет евро')
    expect(note.reason).toBe('Върната стока')

    // The words alone leave no reason to print.
    expect(documentTexts({ reason: WORDS }).reason).toBe('')
  })

  it('prints this print\'s own note when the request brings one, even an empty one, else the stored one, capped', () => {
    expect(documentTexts({ printNote: 'обект Цветница' }).printNote).toBe('обект Цветница')
    expect(documentTexts({ printNote: 'обект Цветница' }, 'обект Лозенец').printNote).toBe('обект Лозенец')
    expect(documentTexts({ printNote: 'обект Цветница' }, '').printNote).toBe('')
    expect(documentTexts({}, 'x'.repeat(HEADER_NOTE_MAX + 50)).printNote).toHaveLength(HEADER_NOTE_MAX)
  })

  it('an order\'s notes and terms, trimmed', () => {
    expect(orderTexts({ notes: ' бележка ', terms: '\n' })).toEqual({ notes: 'бележка', terms: '' })
  })
})

const baseInvoice = {
  invoiceNumber: '3000000001',
  type: 'invoice',
  direction: 'outgoing',
  status: 'sent',
  issueDate: new Date('2026-12-15'),
  currency: 'EUR',
  subtotal: 10,
  taxTotal: 2,
  total: 12,
  lines: [{ description: 'Винт М8Х60', quantity: 2, unit: 'pcs', unitPrice: 5, taxRate: 20, lineTotal: 12 }],
}
const creditNote = {
  type: 'credit_note',
  relatedInvoiceRef: { number: '3000000001', issueDate: new Date('2026-12-01') },
}

describe('the PDF prints them when they hold text (#1253)', () => {
  const pdf = (invoice: Record<string, unknown> = {}, options: Record<string, unknown> = {}) =>
    buildInvoiceHtml({ ...baseInvoice, ...invoice } as any, { name: 'Проба ООД' } as any, { companyName: 'Клиент ООД' } as any, undefined, {
      locale: 'bg',
      ...options,
    })
  const count = (html: string, s: string) => html.split(s).length - 1

  it('the stored print note, when the print brings none, on the ОРИГИНАЛ and on the copy', () => {
    const { html } = pdf({ printNote: 'обект Цветница' })
    expect(count(html, '<div class="head-note">обект Цветница</div>')).toBe(2)
    // The print's own note, an empty one too, is the one that prints.
    expect(pdf({ printNote: 'обект Цветница' }, { headerNote: 'обект Лозенец' }).html).not.toContain('Цветница')
    expect(pdf({ printNote: 'обект Цветница' }, { headerNote: '' }).html).not.toContain('head-note')
  })

  it('the terms under the notes, labelled, escaped, their line breaks kept', () => {
    const { html, css } = pdf({ notes: `${WORDS}\nДоставка до склада.`, terms: 'Плащане до 7 дни\nпо сметка <IBAN>' })
    expect(count(html, '<p class="doc-terms">Условия: Плащане до 7 дни\nпо сметка &lt;IBAN&gt;</p>')).toBe(2)
    expect(html.indexOf('<p class="note-rest">Доставка до склада.</p>')).toBeLessThan(html.indexOf('doc-terms'))
    expect(css).toContain('p.doc-terms')
    expect(css).toContain('white-space: pre-wrap')
  })

  it('a credit or debit note\'s reason in its number block, after the invoice it corrects; its words beside the totals', () => {
    for (const type of ['credit_note', 'debit_note']) {
      const { html } = pdf({ ...creditNote, type, reason: `Върната стока\n${WORDS}` })
      const row = '<tr><td class="k">Основание:</td><td class="v doc-text">Върната стока</td></tr>'
      expect(count(html, row)).toBe(2)
      expect(html.indexOf('3000000001 / ')).toBeLessThan(html.indexOf(row))
      expect(html).toContain('<td class="words">Словом : дванадесет евро</td>')
      expect(html).not.toContain('Данъчна основа 10.00')
    }
  })

  it('nothing at all when they are empty or blank: the same HTML and CSS as a document without them', () => {
    for (const invoice of [baseInvoice, { ...baseInvoice, ...creditNote }]) {
      const without = pdf(invoice)
      const blank = pdf({ ...invoice, printNote: '  ', terms: '\n\t', reason: '   ', notes: ' ' })
      expect(blank).toEqual(without)
      expect(without.css).not.toContain('doc-text')
      expect(without.html).not.toContain('Основание')
      expect(without.html).not.toContain('Условия')
    }
  })
})

/** Each row of the sheet as the distinct texts of its cells, top to bottom (a merged cell reads once). */
async function sheetRows(row: Record<string, unknown>): Promise<string[]> {
  const file = await generateInvoicingSingleXLSX({ ...baseInvoice, contactName: 'Клиент ООД', amountPaid: 0, amountDue: 12, ...row } as any, 'detailed', undefined, 'bg')
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(file as any)
  const rows: string[] = []
  wb.worksheets[0].eachRow({ includeEmpty: true }, (r) => {
    const texts: string[] = []
    r.eachCell((c) => { if (typeof c.value === 'string' && c.value && !texts.includes(c.value)) texts.push(c.value) })
    rows.push(texts.join(' | '))
  })
  return rows
}

describe('the Excel prints them when they hold text (#1253)', () => {
  const find = (rows: string[], ...parts: string[]) => rows.flatMap((r, i) => (parts.every(p => r.includes(p)) ? [i] : []))

  it('a credit note: the print note under the title, the reason after the fields, „Словом", the notes and the terms under the totals, on both copies', async () => {
    const rows = await sheetRows({
      ...creditNote,
      printNote: 'обект Цветница',
      reason: `Върната стока\n${WORDS}`,
      notes: 'Доставка до склада.',
      terms: 'Плащане до 7 дни',
    })
    const at = {
      title: find(rows, 'КРЕДИТНО ИЗВЕСТИЕ 3000000001'),
      printNote: find(rows, 'обект Цветница'),
      contact: find(rows, 'Клиент ООД'),
      reason: find(rows, 'Основание', 'Върната стока'),
      words: find(rows, 'Словом : дванадесет евро'),
      notes: find(rows, 'Доставка до склада.'),
      terms: find(rows, 'Условия', 'Плащане до 7 дни'),
    }
    for (const [name, found] of Object.entries(at)) expect({ name, copies: found.length }).toEqual({ name, copies: 2 })
    for (const copy of [0, 1]) {
      const order = [at.title, at.printNote, at.contact, at.reason, at.words, at.notes, at.terms].map(f => f[copy])
      expect(order).toEqual([...order].sort((a, b) => a - b))
    }
    expect(rows.join('\n')).not.toContain('Данъчна основа 10.00')
    // The notes, like the print note and „Словом", print without a label, as on the PDF.
    expect(rows[at.notes[0]]).toBe('Доставка до склада.')
  })

  it('an invoice\'s terms, under its notes', async () => {
    const rows = await sheetRows({ notes: `${WORDS}\nДоставка до склада.`, terms: 'Плащане до 7 дни' })
    expect(find(rows, 'Условия', 'Плащане до 7 дни')).toHaveLength(2)
    expect(find(rows, 'Доставка до склада.')[0]).toBeLessThan(find(rows, 'Условия')[0])
  })

  it('nothing at all when they are empty or blank: the same sheet as a document without them', async () => {
    const without = await sheetRows({ ...creditNote })
    expect(await sheetRows({ ...creditNote, printNote: ' ', reason: '\n ', notes: '\t', terms: '  ' })).toEqual(without)
    expect(without.join('\n')).not.toMatch(/Основание|Условия|Словом/)
  })
})

function orderCtx(order: Record<string, unknown>): OrderSheetCtx {
  return {
    generated: '2026-12-15',
    order: { orderNumber: 'ORDO-2026-00001', issueDate: new Date('2026-07-26'), expectedDate: new Date('2026-08-10'), ...order },
    group: {
      _id: 'g1', supplierId: 'sup1',
      lines: [{ productId: 'p1', description: 'ВИНТ М4Х70 - DIN 963', sku: 'TST-00001', quantity: 10, unit: 'pcs', allocations: [] }],
    },
    org: { name: 'ПРОБА ООД', taxNumber: '123456786' },
    supplierName: 'Доставчик ООД',
    productInfo: { p1: { name: 'ВИНТ М4Х70 - DIN 963', sku: 'TST-00001', unit: 'pcs' } },
    warehouseNames: {},
    contactNames: { sup1: 'Доставчик ООД' },
    reservations: {},
    locale: 'bg',
  } as any
}

async function orderSheetText(ctx: OrderSheetCtx, variant: 'supplier' | 'internal'): Promise<string> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load((await generateOrderSheetXLSX(ctx, variant)) as any)
  let text = ''
  wb.eachSheet(ws => ws.eachRow(r => { text += (r.values as any[]).slice(1).join('|') + '\n' }))
  return text
}

describe('a supplier order\'s sheets print its notes and terms when they hold text (#1253)', () => {
  for (const variant of ['supplier', 'internal'] as const) {
    it(`the ${variant} sheet, PDF and Excel: the terms too (the internal one printed none until #1253)`, async () => {
      const ctx = orderCtx({ notes: 'бележка', terms: 'Плащане до 30 дни' })
      const md = buildOrderSheetMarkdown(ctx, variant)
      expect(md).toContain('**Бележки:** бележка')
      expect(md).toContain('**Условия:** Плащане до 30 дни')
      const xlsx = await orderSheetText(ctx, variant)
      expect(xlsx).toContain('Бележки: бележка')
      expect(xlsx).toContain('Условия: Плащане до 30 дни')
    })

    it(`the ${variant} sheet, PDF and Excel: blank notes and terms print nothing, not even their label`, async () => {
      const blank = orderCtx({ notes: '  ', terms: '\n\t' })
      expect(buildOrderSheetMarkdown(blank, variant)).not.toMatch(/Бележки|Условия/)
      expect(await orderSheetText(blank, variant)).not.toMatch(/Бележки|Условия/)
    })
  }
})
