import { describe, it, expect } from 'bun:test'
import { lineHasArticle, refusesZeroLines, typedLineRefusal, typedLinesAllowedOf, zeroLineRefusal, zeroValueOf } from 'config/zero-lines'
// The form's own check, a PURE module reached by path as document-payload.test.ts does.
import { formLineProblems, isEntryRow, lineProblemKey } from '../../../web/src/modules/invoicing/composables/document-form/line-checks'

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
    expect(zeroValueOf({ quantity: 0, unitPrice: 0 })).toBe('zero_quantity')
    expect(zeroValueOf({ quantity: 2, unitPrice: 0 })).toBe('zero_price')
    expect(zeroValueOf({ quantity: 2, unitPrice: '' })).toBe('zero_price')
    expect(zeroValueOf({ quantity: 1, unitPrice: -40 })).toBeNull()
    expect(zeroValueOf({ quantity: -1, unitPrice: 5 })).toBeNull()
    expect(zeroValueOf({ quantity: 0.001, unitPrice: 0.0001 })).toBeNull()
  })

  it('names every line at 0 by its number, and whose lines they are', () => {
    const r = zeroLineRefusal(invoice, [{ quantity: 1, unitPrice: 5 }, { quantity: 0, unitPrice: 5 }, { quantity: 1, unitPrice: 0 }])
    expect(r?.lines).toEqual([{ line: 2, problem: 'zero_quantity' }, { line: 3, problem: 'zero_price' }])
    expect(r?.message).toBe('Line 2: quantity cannot be 0; Line 3: unit price cannot be 0. Correct the line or delete it.')
    expect(zeroLineRefusal(invoice, [{ quantity: 1, unitPrice: 0 }], 'OFR-2026-00001')?.message)
      .toBe('OFR-2026-00001: Line 1: unit price cannot be 0. Correct OFR-2026-00001 first, then try again.')
    expect(zeroLineRefusal(invoice, undefined)).toBeNull()
    expect(zeroLineRefusal({ type: 'invoice', direction: 'incoming' }, [{ quantity: 0, unitPrice: 0 }])).toBeNull()
  })
})

describe('the form\'s rows (#1485)', () => {
  it('the last row with nothing on it is the row for the next article, never a fault', () => {
    const lines = [row({ description: 'Bolt', unitPrice: 10 }), row({})]
    expect(isEntryRow(lines, 1)).toBe(true)
    expect(formLineProblems(invoice, lines).size).toBe(0)
  })

  it('a last row with a quantity typed and no name is a fault, not dropped', () => {
    for (const quantity of [3, 0, '']) {
      const lines = [row({ description: 'Bolt', unitPrice: 10 }), row({ quantity })]
      expect({ quantity, entry: isEntryRow(lines, 1) }).toEqual({ quantity, entry: false })
      expect([...formLineProblems(invoice, lines)]).toEqual([[1, 'empty']])
    }
    expect(isEntryRow([row({ quantity: '1' })], 0)).toBe(true)
    expect(isEntryRow([row({ quantity: undefined })], 0)).toBe(true)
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

  it('a line has its article by productId, or the older product', () => {
    expect(lineHasArticle({ productId: 'p1' })).toBe(true)
    expect(lineHasArticle({ product: 'p1' })).toBe(true)
    for (const productId of [undefined, null, '']) expect(lineHasArticle({ productId })).toBe(false)
  })

  it('names every typed line, only where the org allows none and on what we issue', () => {
    const lines = [{ productId: 'p1', quantity: 1, unitPrice: 5 }, { description: 'Delivery', quantity: 1, unitPrice: 5 }]
    const r = typedLineRefusal(invoice, lines, false)
    expect(r?.code).toBe('line_without_article')
    expect(r?.lines).toEqual([{ line: 2, problem: 'no_article' }])
    expect(r?.message).toContain('Line 2: no article chosen')
    expect(typedLineRefusal(invoice, lines, false, 'OFR-2026-00001')?.message).toContain('correct OFR-2026-00001 first')
    expect(typedLineRefusal(invoice, lines, true)).toBeNull()
    expect(typedLineRefusal({ type: 'invoice', direction: 'incoming' }, lines, false)).toBeNull()
    expect(typedLineRefusal({ type: 'invoice', direction: 'outgoing', cashSaleRef: { cashSaleId: 'x' } }, lines, false)).toBeNull()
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
