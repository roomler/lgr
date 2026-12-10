import { describe, expect, test } from 'bun:test'
import { QUOTE_TYPES } from 'config/constants'
import { DOCUMENT_CONFIGS } from '../../../web/src/modules/invoicing/composables/document-form/configs'

/**
 * A document form's status stepper (`parts/status.ts`) marks the step whose `match` holds the document's status, and
 * the FIRST step (Draft) when none does. `overdue` is an issued document past its due date: the server reads it as
 * issued everywhere, and `checkOverdueInvoices` (`services/biz/invoicing.service.ts`, no caller today) would set it on
 * a sent or partially paid document of any type but a quote. Until 2026-12-10 no step matched it, so an overdue
 * invoice, note or bill read as a draft on its own form.
 */
const quotes: readonly string[] = QUOTE_TYPES
/** The forms whose documents can be overdue: every one but a quote's, and the cash sale's (draft → completed only). */
const canBeOverdue = Object.values(DOCUMENT_CONFIGS).filter((c) => !quotes.includes(c.apiType) && c.docType !== 'cash_sale')

describe('an overdue document on its form', () => {
  test('the forms that can be overdue are the invoices, notes and bills of both directions', () => {
    expect(canBeOverdue.map((c) => c.docType).sort()).toEqual([
      'credit_note', 'debit_note', 'invoice', 'purchase_credit_note', 'purchase_debit_note', 'purchase_invoice',
    ])
  })

  for (const config of canBeOverdue) {
    test(`${config.docType}: its stepper stands at the issued step, never Draft`, () => {
      const at = config.status.findIndex((s) => s.match.includes('overdue'))
      expect(at).toBe(1)
      expect(config.status[at].match).toContain(config.direction === 'incoming' ? 'received' : 'sent')
    })
  }

  test('every status matches one step at most', () => {
    for (const config of Object.values(DOCUMENT_CONFIGS)) {
      const statuses = config.status.flatMap((s) => s.match)
      // `completed` and `paid` both name the cash sale's last step: one step, so no ambiguity.
      expect(new Set(statuses).size, config.docType).toBe(statuses.length)
    }
  })
})
