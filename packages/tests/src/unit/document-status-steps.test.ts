import { describe, expect, test } from 'bun:test'
import { QUOTE_TYPES } from 'config/constants'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Invoice } from 'db/models'
import { DOCUMENT_CONFIGS, statusLine } from '../../../web/src/modules/invoicing/composables/document-form/configs'

/**
 * A document form's status stepper (`parts/status.ts`, `configs.ts#statusLine`) marks the step whose `match` holds the
 * document's status, and names a status on no step as itself (#1270). `overdue` is an issued document past its due date: the server reads it as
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

/** Every status a document can hold, as the model names them. */
const STATUSES: string[] = (Invoice.schema.path('status') as any).enumValues
const LOCALES = ['bg', 'en', 'de', 'mk'].map((lang) => [
  lang,
  JSON.parse(readFileSync(resolve(import.meta.dir, '..', '..', '..', 'ui-shared', 'src', 'locales', `${lang}.json`), 'utf8')),
] as const)
const wordOf = (dict: any, key: string): unknown => key.split('.').reduce((o, k) => o?.[k], dict)

describe('#1270: a status on no step is named as itself, never as the draft', () => {
  test('the model names the statuses walked here', () => {
    for (const s of ['draft', 'sent', 'paid', 'voided', 'cancelled', 'converted']) expect(STATUSES).toContain(s)
  })

  test('a voided invoice reads „Анулирана", and no step of its line is current', () => {
    const line = statusLine(DOCUMENT_CONFIGS.invoice, 'voided')
    expect(line.current).toBe('invoicing.status.voided')
    expect(line.steps.indexOf(line.current)).toBe(-1)
    expect(wordOf(LOCALES[0][1], line.current)).toBe('Анулирана')
  })

  test('a status on a step still stands at that step', () => {
    expect(statusLine(DOCUMENT_CONFIGS.invoice, 'draft').current).toBe('invoicing.status.draft')
    expect(statusLine(DOCUMENT_CONFIGS.invoice, 'partially_paid').current).toBe('invoicing.status.paid')
    expect(statusLine(DOCUMENT_CONFIGS.purchase_invoice, 'overdue').current).toBe('invoicing.status.received')
  })

  for (const config of Object.values(DOCUMENT_CONFIGS)) {
    test(`${config.docType}: only a draft reads as the draft, and what the line names has a word in all four languages`, () => {
      for (const status of STATUSES) {
        const { current } = statusLine(config, status)
        if (status !== 'draft') expect({ status, current }).not.toEqual({ status, current: 'invoicing.status.draft' })
        for (const [lang, dict] of LOCALES) {
          expect({ lang, status, word: typeof wordOf(dict, current) }).toEqual({ lang, status, word: 'string' })
        }
      }
    })
  }
})
