import { describe, it, expect } from 'bun:test'
import {
  EXPORT_COLUMNS,
  filterColumns,
  defaultSelection,
} from 'ui-shared/composables/useExportColumns'

// FR-02: compact (list) exports start with Status/Currency unticked and Payment Method
// ticked; the detailed (print) flow keeps its previous defaults.
describe('export column defaults (FR-02)', () => {
  it('compact defaults exclude status and currency', () => {
    const sel = defaultSelection('compact', 'invoice')
    expect(sel).not.toContain('status')
    expect(sel).not.toContain('currency')
  })

  it('compact defaults include paymentMethod for every doc type that offers it', () => {
    for (const doc of ['invoice', 'bill', 'cash_sale'] as const) {
      expect(defaultSelection('compact', doc)).toContain('paymentMethod')
    }
  })

  it('detailed defaults still include status and currency (print flow unchanged)', () => {
    const sel = defaultSelection('detailed', 'invoice')
    expect(sel).toContain('status')
    expect(sel).toContain('currency')
  })

  it('other compact defaults are unchanged', () => {
    const sel = defaultSelection('compact', 'invoice')
    for (const key of ['number', 'issueDate', 'dueDate', 'contactName', 'subtotal', 'taxTotal', 'total']) {
      expect(sel).toContain(key)
    }
    for (const key of ['contactTaxId', 'amountPaid', 'amountDue', 'reference']) {
      expect(sel).not.toContain(key)
    }
  })

  it('defaultSelection only ever returns columns valid for the mode/docType', () => {
    for (const mode of ['compact', 'detailed'] as const) {
      const valid = new Set(filterColumns(mode, 'bill').map(c => c.key))
      for (const key of defaultSelection(mode, 'bill')) expect(valid.has(key)).toBe(true)
    }
  })

  it('defaultOnByMode only overrides the modes it names', () => {
    for (const col of EXPORT_COLUMNS) {
      if (!col.defaultOnByMode) continue
      for (const mode of col.modes) {
        const expected = col.defaultOnByMode[mode] ?? col.defaultOn
        const sel = defaultSelection(mode, 'invoice')
        // dueDate-style doc restrictions don't apply to the overridden columns today,
        // but guard anyway: only assert when the column is offered for this docType.
        if (!col.docs || col.docs.includes('invoice')) {
          expect(sel.includes(col.key)).toBe(expected)
        }
      }
    }
  })
})

// #1348: a list's export offers the contact's fields as a group, the EIK and the VAT number in both modes; a document's
// Print dialog does not offer the EIK or the VAT number in detailed mode, nor the VAT number at all.
describe('the list\'s columns (#1348)', () => {
  const keys = (cols: { key: string }[]) => cols.map(c => c.key)

  it('a list offers the contact\'s name, EIK and VAT number in both modes, flagged as the contact\'s', () => {
    for (const mode of ['compact', 'detailed'] as const) {
      for (const doc of ['invoice', 'proforma', 'offer', 'bill'] as const) {
        const contact = filterColumns(mode, doc, { list: true }).filter(c => c.contact)
        expect(keys(contact)).toEqual(['contactName', 'contactTaxId', 'contactVatNumber'])
      }
    }
  })

  it('a document\'s Print dialog offers what it offered before', () => {
    expect(keys(filterColumns('detailed', 'invoice')).filter(k => k.startsWith('contact'))).toEqual(['contactName'])
    expect(keys(filterColumns('compact', 'invoice')).filter(k => k.startsWith('contact'))).toEqual(['contactName', 'contactTaxId'])
  })

  it('the EIK and the VAT number start unticked, and the list\'s defaults are otherwise the Print dialog\'s', () => {
    for (const mode of ['compact', 'detailed'] as const) {
      const list = defaultSelection(mode, 'invoice', { list: true })
      expect(list).not.toContain('contactTaxId')
      expect(list).not.toContain('contactVatNumber')
      expect(list).toEqual(defaultSelection(mode, 'invoice'))
    }
  })
})

// #1431 (owner, 2026-12-20): a list's detailed export offers every document field its compact export offers, Payment
// Method among them; they start unticked there, and a document's Print dialog offers what it did.
describe('a list\'s detailed export offers every compact column (#1431)', () => {
  const keys = (cols: { key: string }[]) => cols.map(c => c.key)
  const DOCS = ['invoice', 'proforma', 'offer', 'credit_note', 'debit_note', 'cash_sale', 'bill'] as const

  it('every document field of the compact list is a column of the detailed list, for every document type', () => {
    for (const doc of DOCS) {
      const detailed = new Set(keys(filterColumns('detailed', doc, { list: true })))
      const missing = filterColumns('compact', doc, { list: true }).filter(c => !c.line && !detailed.has(c.key)).map(c => c.key)
      expect({ doc, missing }).toEqual({ doc, missing: [] })
    }
  })

  it('payment method, due date, subtotal, tax, paid, due and reference are among them', () => {
    expect(keys(filterColumns('detailed', 'invoice', { list: true }))).toEqual(expect.arrayContaining([
      'paymentMethod', 'dueDate', 'subtotal', 'taxTotal', 'amountPaid', 'amountDue', 'reference',
    ]))
  })

  it('they start unticked, so the detailed export opens as it did, and the Print dialog does not offer them', () => {
    const added = ['paymentMethod', 'dueDate', 'subtotal', 'taxTotal', 'amountPaid', 'amountDue', 'reference']
    for (const doc of DOCS) {
      const defaults = defaultSelection('detailed', doc, { list: true })
      for (const k of added) expect(defaults).not.toContain(k)
      const print = keys(filterColumns('detailed', doc))
      for (const k of added) expect(print).not.toContain(k)
    }
  })
})
