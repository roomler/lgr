import { describe, it, expect, beforeEach } from 'bun:test'
import { Vue } from '../helpers/vue-harness'
import {
  lineGridVisibleKeys, useInvoiceLineColumns, type InvoiceDocType,
} from 'ui-shared/composables/useInvoiceLineColumns'
import { formDocTypeOf } from '../../../web/src/modules/invoicing/composables/document-form/form-doc-type'
import { DOCUMENT_CONFIGS } from '../../../web/src/modules/invoicing/composables/document-form/configs'
import {
  documentLineColumns, journalRowDoc, mailedLineColumns, previewRowDoc, withoutProductColumns, type LineColumnsContext,
} from '../../../web/src/modules/invoicing/composables/print-line-columns'
import { orderTreeCodeKeys } from '../../../web/src/modules/invoicing/composables/order-form/tree-code-choice'

/**
 * A print made where there is no line grid — a list row's „Печат", a mail — sends the grid's own column choice for the
 * row's document type (owner, 2026-12-10: "the column selection/order between UI and PDF/Excel should match"). It is
 * read from what the grid stores, by a reader with the grid's defaults and the grid's first start from the old dialogs'
 * keys, and it writes nothing: only the grid keeps a choice.
 */

class MemoryStorage {
  private readonly map = new Map<string, string>()
  get length() {
    return this.map.size
  }
  key(i: number) {
    return [...this.map.keys()][i] ?? null
  }
  getItem(key: string) {
    return this.map.has(key) ? this.map.get(key)! : null
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value))
  }
  removeItem(key: string) {
    this.map.delete(key)
  }
  clear() {
    this.map.clear()
  }
}

const USER = 'user-1'
const ORG = 'org-1'
const IDS = { userId: () => USER, orgId: () => ORG }
const KEY = (grid: string) => `lgr:line-grid-cols:${USER}:${ORG}:${grid}`
const OLD_LINE = (docType: string, user = USER) => `lgr:invoice-line-cols:${user}:${ORG}:${docType}`
const OLD_PRODUCT = (user = USER) => `lgr:gr-columns:${user}:${ORG}`
const store = (grid: string, pref: { order?: string[]; hidden?: string[]; shown?: string[] }) =>
  localStorage.setItem(KEY(grid), JSON.stringify({ v: 2, order: [], hidden: [], shown: [], ...pref }))

const LINE_DEFAULTS = ['description', 'qty', 'unit', 'unitPrice', 'lineSubtotal']
const PRODUCT_DEFAULTS = ['gr:purchasePrice', 'gr:sellingPrice', 'gr:tier_1', 'gr:tier_2', 'gr:tier_3']

/** What the grid itself shows for the same storage: the composable the form builds. */
function gridShows(docType: InvoiceDocType, productUpdate?: boolean): string[] {
  const opts = productUpdate === undefined ? IDS : { ...IDS, productUpdate: Vue.ref(productUpdate) }
  return useInvoiceLineColumns(docType, opts).selected.value
}

beforeEach(() => {
  ;(globalThis as any).localStorage = new MemoryStorage()
})

describe('lineGridVisibleKeys: the grid\'s shown columns, read from storage', () => {
  it('nothing stored: the defaults, the description first, and nothing is written', () => {
    expect(lineGridVisibleKeys('invoice', USER, ORG)).toEqual(LINE_DEFAULTS)
    expect(lineGridVisibleKeys('cash_sale', USER, ORG)).toEqual(LINE_DEFAULTS)
    expect(localStorage.length).toBe(0)
  })

  it('the order the person put the columns in', () => {
    store('invoice', { order: ['description', 'unitPrice', 'qty', 'unit', 'lineSubtotal'] })
    expect(lineGridVisibleKeys('invoice', USER, ORG)).toEqual(['description', 'unitPrice', 'qty', 'unit', 'lineSubtotal'])
  })

  it('a default column hidden, columns off by default shown: the tariff code where it stands', () => {
    store('invoice', { hidden: ['unit'], shown: ['tariffCode', 'lineTotal'] })
    expect(lineGridVisibleKeys('invoice', USER, ORG)).toEqual(['description', 'tariffCode', 'qty', 'unitPrice', 'lineSubtotal', 'lineTotal'])
  })

  it('the tariff code moved to the end, and the description stays first whatever the order says', () => {
    store('invoice', {
      order: ['qty', 'description', 'unit', 'unitPrice', 'lineSubtotal', 'tariffCode'],
      shown: ['tariffCode'],
    })
    expect(lineGridVisibleKeys('invoice', USER, ORG)).toEqual(['description', 'qty', 'unit', 'unitPrice', 'lineSubtotal', 'tariffCode'])
  })

  it('each document type keeps its own choice', () => {
    store('credit_note', { shown: ['code'] })
    expect(lineGridVisibleKeys('credit_note', USER, ORG)).toEqual(['description', 'code', 'qty', 'unit', 'unitPrice', 'lineSubtotal'])
    expect(lineGridVisibleKeys('invoice', USER, ORG)).toEqual(LINE_DEFAULTS)
    expect(lineGridVisibleKeys('purchase_credit_note', USER, ORG)).toEqual(LINE_DEFAULTS)
  })

  // A bill: the one document whose lines carry no discount since a cash sale's do (owner, 2026-12-13).
  it('a column a document type does not carry is never sent for it (the discount on a bill)', () => {
    store('purchase_invoice', { shown: ['discount', 'tariffCode'] })
    expect(lineGridVisibleKeys('purchase_invoice', USER, ORG)).toEqual(['description', 'tariffCode', 'qty', 'unit', 'unitPrice', 'lineSubtotal'])
  })

  it('a cash sale carries the discount column since 2026-12-13, when the person shows it', () => {
    store('cash_sale', { shown: ['discount'] })
    expect(lineGridVisibleKeys('cash_sale', USER, ORG)).toContain('discount')
  })

  it('no user or org yet: the keys the grid falls back to', () => {
    localStorage.setItem('lgr:line-grid-cols:anon:no-org:invoice', JSON.stringify({ v: 2, order: [], hidden: [], shown: ['code'] }))
    expect(lineGridVisibleKeys('invoice', undefined, undefined)).toEqual(['description', 'code', 'qty', 'unit', 'unitPrice', 'lineSubtotal'])
  })

  it('a corrupt entry reads as nothing chosen', () => {
    localStorage.setItem(KEY('invoice'), '{not json')
    expect(lineGridVisibleKeys('invoice', USER, ORG)).toEqual(LINE_DEFAULTS)
  })
})

describe('lineGridVisibleKeys: the first start from the old dialogs\' keys, as the grid makes it', () => {
  it('the line columns\' {order, hidden}: read, and nothing is written (the grid stores it when it opens)', () => {
    localStorage.setItem(OLD_LINE('invoice'), JSON.stringify({
      order: ['description', 'unitPrice', 'qty', 'unit', 'discount', 'taxRate', 'warehouse', 'lineSubtotal', 'lineTotal'],
      hidden: ['unit', 'discount', 'warehouse', 'lineTotal'],
    }))
    expect(lineGridVisibleKeys('invoice', USER, ORG)).toEqual(['description', 'unitPrice', 'qty', 'taxRate', 'lineSubtotal'])
    expect(localStorage.getItem(KEY('invoice'))).toBeNull()
    expect(localStorage.length).toBe(1)
  })

  it('the older list of shown keys, and what was saved under `anon`', () => {
    localStorage.setItem(OLD_LINE('invoice'), JSON.stringify(['description', 'qty', 'unitPrice', 'lineTotal']))
    expect(lineGridVisibleKeys('invoice', USER, ORG)).toEqual(['description', 'qty', 'unitPrice', 'lineTotal'])
    localStorage.clear()
    localStorage.setItem(OLD_LINE('proforma', 'anon'), JSON.stringify(['description', 'qty']))
    expect(lineGridVisibleKeys('proforma', USER, ORG)).toEqual(['description', 'qty'])
  })

  it('a stored choice wins over the old keys', () => {
    store('invoice', { hidden: ['qty'] })
    localStorage.setItem(OLD_LINE('invoice'), JSON.stringify(['description', 'lineTotal']))
    expect(lineGridVisibleKeys('invoice', USER, ORG)).toEqual(['description', 'unit', 'unitPrice', 'lineSubtotal'])
  })

  it('a bill: its product columns only while it updates its products, the old dialog\'s pick included', () => {
    localStorage.setItem(OLD_PRODUCT('anon'), JSON.stringify(['type', 'purchasePrice', 'price3']))
    expect(lineGridVisibleKeys('purchase_invoice', USER, ORG, true)).toEqual([...LINE_DEFAULTS, 'gr:type', 'gr:purchasePrice', 'gr:tier_3'])
    expect(lineGridVisibleKeys('purchase_invoice', USER, ORG, false)).toEqual(LINE_DEFAULTS)
    localStorage.clear()
    expect(lineGridVisibleKeys('purchase_invoice', USER, ORG, true)).toEqual([...LINE_DEFAULTS, ...PRODUCT_DEFAULTS])
  })

  it('a product column the person moved among the line columns prints there', () => {
    store('purchase_invoice', {
      order: ['description', 'gr:sellingPrice', 'qty', 'unit', 'unitPrice', 'lineSubtotal'],
      hidden: ['gr:purchasePrice', 'gr:tier_1', 'gr:tier_2', 'gr:tier_3'],
    })
    expect(lineGridVisibleKeys('purchase_invoice', USER, ORG, true)).toEqual(['description', 'gr:sellingPrice', 'qty', 'unit', 'unitPrice', 'lineSubtotal'])
    expect(lineGridVisibleKeys('purchase_invoice', USER, ORG, false)).toEqual(LINE_DEFAULTS)
  })

  it('reads exactly what the grid shows, for every kind of stored state', () => {
    const states: Array<() => void> = [
      () => {},
      () => store('invoice', { order: ['description', 'lineTotal', 'qty'], hidden: ['unit'], shown: ['lineTotal', 'code'] }),
      () => localStorage.setItem(OLD_LINE('invoice'), JSON.stringify({ order: ['unitPrice', 'description', 'qty'], hidden: ['qty'] })),
      () => localStorage.setItem(OLD_LINE('invoice', 'anon'), JSON.stringify(['description', 'warehouse', 'qty'])),
    ]
    for (const set of states) {
      localStorage.clear()
      set()
      const read = lineGridVisibleKeys('invoice', USER, ORG)
      expect(read).toEqual(gridShows('invoice'))
    }
    const billStates: Array<() => void> = [
      () => {},
      () => localStorage.setItem(OLD_PRODUCT(), JSON.stringify(['categoryId', 'price2'])),
      () => store('purchase_invoice', { order: ['gr:tier_2', 'description', 'qty'], hidden: ['gr:sellingPrice'], shown: ['gr:unit'] }),
    ]
    for (const set of billStates) {
      for (const on of [true, false]) {
        localStorage.clear()
        set()
        const read = lineGridVisibleKeys('purchase_invoice', USER, ORG, on)
        expect(read).toEqual(gridShows('purchase_invoice', on))
      }
    }
  })
})

describe('formDocTypeOf: a stored document\'s form, by its type and direction', () => {
  it('every form\'s own document: the config that serves it', () => {
    for (const config of Object.values(DOCUMENT_CONFIGS)) {
      expect(formDocTypeOf(config.apiType, config.direction)).toBe(config.docType)
    }
  })

  it('the pairs a list row carries', () => {
    expect(formDocTypeOf('invoice', 'outgoing')).toBe('invoice')
    expect(formDocTypeOf('invoice', 'incoming')).toBe('purchase_invoice')
    expect(formDocTypeOf('credit_note', 'outgoing')).toBe('credit_note')
    expect(formDocTypeOf('credit_note', 'incoming')).toBe('purchase_credit_note')
    expect(formDocTypeOf('debit_note', 'incoming')).toBe('purchase_debit_note')
    expect(formDocTypeOf('proforma', 'outgoing')).toBe('proforma')
    expect(formDocTypeOf('offer', 'outgoing')).toBe('offer')
    expect(formDocTypeOf('cash_sale', 'outgoing')).toBe('cash_sale')
  })

  it('a document no form edits has none: a till\'s storno, a payment receipt, anything unknown', () => {
    expect(formDocTypeOf('cash_storno', 'outgoing')).toBeUndefined()
    expect(formDocTypeOf('payment_receipt', 'outgoing')).toBeUndefined()
    expect(formDocTypeOf('proforma', 'incoming')).toBeUndefined()
    expect(formDocTypeOf(undefined, undefined)).toBeUndefined()
  })
})

describe('documentLineColumns: what a stored document\'s print sends as `lineColumns`', () => {
  const ctx: LineColumnsContext = { userId: USER, orgId: ORG, baseCurrency: 'EUR', billWithUpdate: true }
  const bill = { type: 'invoice', direction: 'incoming', currency: 'EUR' }

  it('the choice of the row\'s own document type', () => {
    store('invoice', { shown: ['tariffCode'] })
    store('purchase_credit_note', { hidden: ['unit'] })
    expect(documentLineColumns({ type: 'invoice', direction: 'outgoing' }, ctx)).toEqual(['description', 'tariffCode', 'qty', 'unit', 'unitPrice', 'lineSubtotal'])
    expect(documentLineColumns({ type: 'credit_note', direction: 'incoming' }, ctx)).toEqual(['description', 'qty', 'unitPrice', 'lineSubtotal'])
    expect(documentLineColumns({ type: 'credit_note', direction: 'outgoing' }, ctx)).toEqual(LINE_DEFAULTS)
  })

  it('a bill carries its product columns exactly when its form shows them', () => {
    expect(documentLineColumns(bill, ctx)).toEqual([...LINE_DEFAULTS, ...PRODUCT_DEFAULTS])
    // „С актуализация на продукт" switched off.
    expect(documentLineColumns(bill, { ...ctx, billWithUpdate: false })).toEqual(LINE_DEFAULTS)
    // In another currency than the org's: the form offers no product update.
    expect(documentLineColumns({ ...bill, currency: 'USD' }, ctx)).toEqual(LINE_DEFAULTS)
    // Made from goods receipts: no product update either.
    expect(documentLineColumns({ ...bill, stockSource: { marker: 'movement:SM-2026-00001' } }, ctx)).toEqual(LINE_DEFAULTS)
  })

  it('a document no form edits prints as it always did: no `lineColumns`', () => {
    expect(documentLineColumns({ type: 'cash_storno', direction: 'outgoing' }, ctx)).toBeUndefined()
    expect(documentLineColumns({}, ctx)).toBeUndefined()
  })

  it('a mail sends the same choice without a bill\'s product columns', () => {
    store('invoice', { shown: ['code'] })
    expect(mailedLineColumns({ type: 'invoice', direction: 'outgoing' }, ctx)).toEqual(['description', 'code', 'qty', 'unit', 'unitPrice', 'lineSubtotal'])
    expect(mailedLineColumns(bill, ctx)).toEqual(LINE_DEFAULTS)
  })

  it('a form\'s own mail: its grid\'s shown keys, in order, without a bill\'s product columns', () => {
    expect(withoutProductColumns(['description', 'gr:sellingPrice', 'tariffCode', 'qty', 'gr:tier_1', 'lineTotal']))
      .toEqual(['description', 'tariffCode', 'qty', 'lineTotal'])
    // The same list a mail from the bill's row sends for the same stored choice.
    store('purchase_invoice', { order: ['description', 'gr:sellingPrice', 'tariffCode', 'qty'], shown: ['tariffCode'] })
    expect(withoutProductColumns(gridShows('purchase_invoice', true))).toEqual(mailedLineColumns(bill, ctx))
  })

  it('a mail\'s preview row: a `bill` is an incoming invoice, any other type takes the list\'s direction', () => {
    expect(previewRowDoc({ docType: 'bill' }, 'incoming')).toEqual({ type: 'invoice', direction: 'incoming' })
    expect(previewRowDoc({ docType: 'credit_note' }, 'incoming')).toEqual({ type: 'credit_note', direction: 'incoming' })
    expect(previewRowDoc({ docType: 'offer' }, 'outgoing')).toEqual({ type: 'offer', direction: 'outgoing' })
  })

  it('the cash register\'s journal: a sale is the cash sale\'s form, a storno has none', () => {
    store('cash_sale', { shown: ['tariffCode'] })
    expect(documentLineColumns(journalRowDoc({ kind: 'sale' }), ctx)).toEqual(['description', 'tariffCode', 'qty', 'unit', 'unitPrice', 'lineSubtotal'])
    expect(documentLineColumns(journalRowDoc({ kind: 'storno' }), ctx)).toBeUndefined()
    expect(documentLineColumns(journalRowDoc({ kind: 'payment' }), ctx)).toBeUndefined()
  })
})

describe('orderTreeCodeKeys: the code columns an order\'s tree shows, read from storage', () => {
  it('none by default', () => {
    expect(orderTreeCodeKeys('order', USER, ORG)).toEqual([])
    expect(orderTreeCodeKeys('internal_order', USER, ORG)).toEqual([])
    expect(localStorage.length).toBe(0)
  })

  it('the ones shown, in their order, each order kind its own', () => {
    store('internal_order', { order: ['item', 'tariffCode', 'code'], shown: ['code', 'tariffCode'] })
    store('order', { shown: ['tariffCode'] })
    expect(orderTreeCodeKeys('internal_order', USER, ORG)).toEqual(['tariffCode', 'code'])
    expect(orderTreeCodeKeys('order', USER, ORG)).toEqual(['tariffCode'])
  })
})
