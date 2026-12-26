import { describe, it, expect } from 'bun:test'
import {
  allRemaining, chosenLines, overRemaining, planPrintDelivery, printDeliverable,
} from '../../../web/src/modules/invoicing/composables/delivery-lines'

/**
 * FR-35: what the Print dialog's new delivery hands over, and when it is offered at all. The review of #1446 found a
 * draft printed as it stands, and a voided document, offered a delivery the server then refused after the invoice had
 * printed; a choice of all zeros printed and made nothing, yet said it had; a quantity above what remains was sent.
 */

const line = (lineId: string, remaining: number) => ({
  lineId, index: 0, name: lineId, unit: 'pcs', quantity: 10, delivered: 10 - remaining, remaining,
}) as any

describe('a print offers a delivery only where one can be made', () => {
  it('a print that issues the document offers it, whatever is stored', () => {
    expect(printDeliverable({ issuing: true, stored: false, status: null })).toBe(true)
    expect(printDeliverable({ issuing: true, stored: true, status: 'draft' })).toBe(true)
  })

  it('a stored document issued and not reversed offers it; a draft, a voided or a cancelled one does not', () => {
    for (const status of ['sent', 'paid', 'partially_paid', 'overdue']) {
      expect(printDeliverable({ issuing: false, stored: true, status })).toBe(true)
    }
    for (const status of ['draft', 'voided', 'cancelled', '', null, undefined]) {
      expect(printDeliverable({ issuing: false, stored: true, status })).toBe(false)
    }
    expect(printDeliverable({ issuing: false, stored: false, status: 'sent' })).toBe(false)
  })
})

describe('what a print\'s delivery hands over', () => {
  const lines = [line('a', 5), line('b', 0), line('c', 2)]

  it('no choice: all that remains, the lines with nothing left out', () => {
    expect(allRemaining(lines)).toEqual({ a: 5, c: 2 })
    expect(planPrintDelivery(lines, null)).toEqual({ lines: [{ lineId: 'a', quantity: 5 }, { lineId: 'c', quantity: 2 }] })
  })

  it('a choice: only the lines with a quantity above zero', () => {
    expect(chosenLines(lines, { a: 0, c: 1 })).toEqual([{ lineId: 'c', quantity: 1 }])
    expect(planPrintDelivery(lines, { a: 0, c: 1 })).toEqual({ lines: [{ lineId: 'c', quantity: 1 }] })
  })

  it('every line at zero, or nothing left to deliver, is refused before anything prints', () => {
    expect(planPrintDelivery(lines, { a: 0, c: 0 })).toEqual({ refused: 'nothing' })
    expect(planPrintDelivery(lines, {})).toEqual({ refused: 'nothing' })
    expect(planPrintDelivery([line('a', 0)], null)).toEqual({ refused: 'nothing' })
  })

  it('more than a line has left (now, not when the dialog opened) is refused before anything prints', () => {
    expect(overRemaining(lines, { a: 6 })).toBe(true)
    expect(planPrintDelivery(lines, { a: 6, c: 1 })).toEqual({ refused: 'over' })
    expect(planPrintDelivery(lines, { b: 1 })).toEqual({ refused: 'over' })
    expect(planPrintDelivery(lines, { a: 5 })).toEqual({ lines: [{ lineId: 'a', quantity: 5 }] })
  })
})
