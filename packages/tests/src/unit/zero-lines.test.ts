import { describe, it, expect } from 'bun:test'
import { correctedInvoiceOf, isLineRefusal, isOriginalLine, lineHasArticle, lineProblemsOf, lineRefusal, refusesZeroLines, typedLinesAllowedOf, zeroValuesOf } from 'config/zero-lines'
// The form's own check, a PURE module reached by path as document-payload.test.ts does.
import { formLineProblems, isEntryRow, lineProblemKey, refusedRows } from '../../../web/src/modules/invoicing/composables/document-form/line-checks'

/** #1485: a line at quantity 0 or unit price 0, and a blank row, on a document we issue. */

const row = (o: Record<string, unknown>) => ({ productId: undefined, description: '', quantity: 1, unitPrice: 0, ...o })
const invoice = { type: 'invoice', direction: 'outgoing' }

describe('config/zero-lines', () => {
  it('holds for what we issue, never for a supplier\'s document or an invoice for a cash sale', () => {
    for (const type of ['invoice', 'proforma', 'offer', 'credit_note', 'debit_note', 'cash_sale']) {
      expect(refusesZeroLines({ type, direction: 'outgoing' })).toBe(true)
    }
    for (const type of ['invoice', 'credit_note', 'debit_note']) expect(refusesZeroLines({ type, direction: 'incoming' })).toBe(false)
    expect(refusesZeroLines({ type: 'invoice', direction: 'outgoing', cashSaleRef: { cashSaleId: 'x' } })).toBe(false)
    expect(refusesZeroLines({ type: 'cash_storno', direction: 'outgoing' })).toBe(false)
  })

  it('refuses exactly 0, the quantity before the price; a line below zero stays', () => {
    expect(zeroValuesOf({ quantity: 0, unitPrice: 0 })).toEqual(['zero_quantity', 'zero_price'])
    expect(zeroValuesOf({ quantity: 2, unitPrice: 0 })).toEqual(['zero_price'])
    expect(zeroValuesOf({ quantity: 2, unitPrice: '' })).toEqual(['zero_price'])
    expect(zeroValuesOf({ quantity: 1, unitPrice: -40 })).toEqual([])
    expect(zeroValuesOf({ quantity: -1, unitPrice: 5 })).toEqual([])
    expect(zeroValuesOf({ quantity: 0.001, unitPrice: 0.0001 })).toEqual([])
  })

  it('names every line at 0 by its number, and whose lines they are', () => {
    const r = lineRefusal(invoice, [{ quantity: 1, unitPrice: 5 }, { quantity: 0, unitPrice: 5 }, { quantity: 1, unitPrice: 0 }])
    expect(r?.lines).toEqual([{ line: 2, problem: 'zero_quantity' }, { line: 3, problem: 'zero_price' }])
    expect(r?.message).toBe('Line 2: quantity cannot be 0; Line 3: unit price cannot be 0. Correct the line or delete it.')
    expect(lineRefusal(invoice, [{ quantity: 1, unitPrice: 0 }], { source: 'OFR-2026-00001' })?.message)
      .toBe('OFR-2026-00001: Line 1: unit price cannot be 0. Correct OFR-2026-00001 first, then try again.')
    expect(lineRefusal(invoice, undefined)).toBeNull()
    expect(lineRefusal({ type: 'invoice', direction: 'incoming' }, [{ quantity: 0, unitPrice: 0 }])).toBeNull()
  })
})

describe('the form\'s rows (#1485)', () => {
  it('the last row with nothing on it is the row for the next article, never a fault', () => {
    const lines = [row({ description: 'Bolt', unitPrice: 10 }), row({})]
    expect(isEntryRow(lines, 1)).toBe(true)
    expect(formLineProblems(invoice, lines).size).toBe(0)
  })

  it('a last row with a quantity typed and no name is a fault, not dropped', () => {
    for (const quantity of [3, 0]) {
      const lines = [row({ description: 'Bolt', unitPrice: 10 }), row({ quantity })]
      expect({ quantity, entry: isEntryRow(lines, 1) }).toEqual({ quantity, entry: false })
      expect([...formLineProblems(invoice, lines)]).toEqual([[1, 'empty']])
    }
    expect(isEntryRow([row({ quantity: '1' })], 0)).toBe(true)
    expect(isEntryRow([row({ quantity: undefined })], 0)).toBe(true)
    // A cleared quantity is none yet.
    expect(isEntryRow([row({ quantity: '' })], 0)).toBe(true)
  })

  it('a blank row anywhere else is a fault, as is a last row with a price and no name', () => {
    const lines = [row({}), row({ description: 'Bolt', unitPrice: 10 }), row({ unitPrice: 4 })]
    expect([...formLineProblems(invoice, lines)]).toEqual([[0, 'empty'], [2, 'empty']])
  })

  it('a row at 0 is marked by what is at 0', () => {
    const lines = [row({ productId: 'p1', description: 'Bolt', quantity: 0, unitPrice: 10 }), row({ description: 'Gift' }), row({})]
    expect([...formLineProblems(invoice, lines)]).toEqual([[0, 'zero_quantity'], [1, 'zero_price']])
  })

  it('a bill keeps its rows as before, and the cash sale\'s terminal is asked only of the rows it shows', () => {
    const lines = [row({}), row({ description: 'Sample' }), row({})]
    expect(formLineProblems({ type: 'invoice', direction: 'incoming' }, lines).size).toBe(0)
    expect([...formLineProblems({ type: 'cash_sale', direction: 'outgoing' }, lines, { blankRows: false })]).toEqual([[1, 'zero_price']])
  })
})

describe('a line without an article, where the org allows none (#1485)', () => {
  it('unset and on are allowed; only false is not', () => {
    expect(typedLinesAllowedOf(null)).toBe(true)
    expect(typedLinesAllowedOf({ settings: {} })).toBe(true)
    expect(typedLinesAllowedOf({ settings: { invoicing: { allowTypedLines: true } } })).toBe(true)
    expect(typedLinesAllowedOf({ settings: { invoicing: { allowTypedLines: false } } })).toBe(false)
  })

  it('a line has its article by productId alone, the field a document stores', () => {
    expect(lineHasArticle({ productId: 'p1' })).toBe(true)
    expect(lineHasArticle({ productId: { _id: 'p1' } })).toBe(true)
    // The routes' older `product` is put into `productId` before the rule is asked; left alone it is not stored.
    for (const line of [{ product: 'p1' }, { productId: '', product: 'p1' }]) {
      expect(lineHasArticle(line)).toBe(false)
      expect(lineProblemsOf({ ...line, quantity: 1, unitPrice: 5 }, { typedLines: false })).toEqual(['no_article'])
    }
    for (const productId of [undefined, null, '']) expect(lineHasArticle({ productId })).toBe(false)
  })

  it('names every typed line, only where the org allows none and on what we issue', () => {
    const lines = [{ productId: 'p1', quantity: 1, unitPrice: 5 }, { description: 'Delivery', quantity: 1, unitPrice: 5 }]
    const r = lineRefusal(invoice, lines, { typedLines: false })
    expect(r?.code).toBe('line_without_article')
    expect(r?.lines).toEqual([{ line: 2, problem: 'no_article' }])
    expect(r?.message).toContain('Line 2: no article chosen')
    expect(lineRefusal(invoice, lines, { typedLines: false, source: 'OFR-2026-00001' })?.message).toContain('correct OFR-2026-00001 first')
    expect(lineRefusal(invoice, lines, { typedLines: true })).toBeNull()
    expect(lineRefusal({ type: 'invoice', direction: 'incoming' }, lines, { typedLines: false })).toBeNull()
    expect(lineRefusal({ type: 'invoice', direction: 'outgoing', cashSaleRef: { cashSaleId: 'x' } }, lines, { typedLines: false })).toBeNull()
  })

  it('the form marks a typed row, and asks a blank one for an article only', () => {
    const lines = [row({ productId: 'p1', description: 'Bolt', unitPrice: 10 }), row({ description: 'Delivery', unitPrice: 5 }), row({}), row({})]
    expect([...formLineProblems(invoice, lines, { typedLines: false })]).toEqual([[1, 'no_article'], [2, 'empty']])
    expect([...formLineProblems(invoice, lines, { typedLines: true })]).toEqual([[2, 'empty']])
    expect([...formLineProblems(invoice, lines)]).toEqual([[2, 'empty']])
    expect(formLineProblems({ type: 'invoice', direction: 'incoming' }, lines, { typedLines: false }).size).toBe(0)
    expect(lineProblemKey('empty', { typedLines: false })).toBe('invoicing.lineRefusal.emptyArticle')
    expect(lineProblemKey('empty')).toBe('invoicing.lineRefusal.empty')
    expect(lineProblemKey('no_article')).toBe('invoicing.lineRefusal.noArticle')
  })
})

describe('every fault in one answer (#1485)', () => {
  it('lists each fault of each line; the code says a missing article before a 0', () => {
    const lines = [{ productId: 'p1', quantity: 0, unitPrice: 5 }, { description: 'Delivery', quantity: 1, unitPrice: 0 }, { productId: 'p1', quantity: 1, unitPrice: 5 }]
    const r = lineRefusal(invoice, lines, { typedLines: false })
    expect(r?.code).toBe('line_without_article')
    expect(r?.lines).toEqual([{ line: 1, problem: 'zero_quantity' }, { line: 2, problem: 'no_article' }, { line: 2, problem: 'zero_price' }])
    expect(r?.message).toBe('Line 1: quantity cannot be 0; Line 2: no article chosen; Line 2: unit price cannot be 0. '
      + 'This organization takes only articles of its catalogue on a sales document: choose the article, correct the line or delete it.')
    expect(lineRefusal(invoice, lines)?.code).toBe('line_zero_value')
  })

  it('the form marks the rows the server names, passing over a row it was not sent', () => {
    const lines = [row({}), row({ productId: 'gone', description: 'Bolt', unitPrice: 10 }), row({ description: 'Gift' }), row({})]
    const data = { code: 'line_without_article', lines: [{ line: 1, problem: 'no_article' }, { line: 2, problem: 'no_article' }, { line: 2, problem: 'zero_price' }] }
    expect([...refusedRows(data, lines)!]).toEqual([[1, 'no_article'], [2, 'no_article']])
    expect([...refusedRows({ code: 'line_zero_value', lines: [{ line: 2, problem: 'zero_price' }] }, lines)!]).toEqual([[2, 'zero_price']])
    // Another refusal, or one that names no row the form has, is said in its own words.
    for (const other of [undefined, { code: 'contact_required' }, { code: 'price_not_offered', lines: [{ line: 1 }] }, { code: 'line_zero_value', lines: [{ line: 9, problem: 'zero_price' }] }]) {
      expect(refusedRows(other, lines)).toBeNull()
    }
    expect([{ code: 'line_zero_value' }, { code: 'line_without_article' }, { code: 'contact_required' }, {}, null].map(isLineRefusal)).toEqual([true, true, false, false, false])
  })
})

describe('the lines of the invoice a note corrects (#1485)', () => {
  const ID = 'a'.repeat(24)
  const originals = [
    { productId: 'p1', description: 'Bolt', quantity: 5, unitPrice: 10 },
    { description: 'Delivery to  site ', quantity: 1, unitPrice: 15 },
    { productId: 'p2', description: 'Sample', quantity: 2, unitPrice: 0 },
  ]
  const note = { type: 'credit_note', direction: 'outgoing' }

  it('is a note\'s related invoice, or the invoice a number clash\'s re-issue was prepared from', () => {
    expect(correctedInvoiceOf({ ...note, relatedInvoiceId: ID })).toBe(ID)
    expect(correctedInvoiceOf({ type: 'debit_note', relatedInvoiceId: ID })).toBe(ID)
    expect(correctedInvoiceOf({ ...note, relatedInvoiceId: '' })).toBeNull()
    expect(correctedInvoiceOf({ ...invoice, relatedInvoiceId: ID })).toBeNull()
    expect(correctedInvoiceOf({ ...invoice, stockSource: { marker: `number_clash:${ID}`, detectedBy: 'number_clash' } })).toBe(ID)
    expect(correctedInvoiceOf({ ...invoice, stockSource: { marker: `number_clash:${ID}` } })).toBeNull()
    expect(correctedInvoiceOf({ ...invoice, stockSource: { marker: `movement:${ID}`, detectedBy: 'manual' } })).toBeNull()
  })

  it('a line is the invoice\'s own by its article and description, whatever its quantity and price', () => {
    expect(isOriginalLine({ description: 'Delivery to site', quantity: 0.5, unitPrice: 7 }, originals[1])).toBe(true)
    expect(isOriginalLine({ productId: 'p1', description: 'Delivery to site' }, originals[1])).toBe(false)
    expect(isOriginalLine({ description: 'Bolt' }, originals[0])).toBe(false)
    expect(isOriginalLine({ productId: 'p1', description: 'Bolt M10' }, originals[0])).toBe(false)
  })

  it('its typed line and its line at 0 stand; a 0 the invoice did not have, and an added line, do not', () => {
    const rules = { typedLines: false, originals }
    expect(lineProblemsOf({ description: 'Delivery to site', quantity: 0.5, unitPrice: 15 }, rules)).toEqual([])
    expect(lineProblemsOf({ productId: 'p2', description: 'Sample', quantity: 1, unitPrice: 0 }, rules)).toEqual([])
    expect(lineProblemsOf({ productId: 'p2', description: 'Sample', quantity: 0, unitPrice: 0 }, rules)).toEqual(['zero_quantity'])
    expect(lineProblemsOf({ productId: 'p1', description: 'Bolt', quantity: 5, unitPrice: 0 }, rules)).toEqual(['zero_price'])
    expect(lineProblemsOf({ description: 'Packing', quantity: 1, unitPrice: 0 }, rules)).toEqual(['no_article', 'zero_price'])
  })

  it('the form marks only the rows added to the note', () => {
    const lines = [row({ description: 'Delivery to site', unitPrice: 15 }), row({ productId: 'p2', description: 'Sample' }), row({ description: 'Packing', unitPrice: 3 }), row({})]
    expect([...formLineProblems(note, lines, { typedLines: false, originals })]).toEqual([[2, 'no_article']])
    expect([...formLineProblems(note, lines, { typedLines: false })]).toEqual([[0, 'no_article'], [1, 'zero_price'], [2, 'no_article']])
  })
})
