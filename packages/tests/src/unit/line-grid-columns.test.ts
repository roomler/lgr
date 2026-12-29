import { describe, it, expect, beforeEach } from 'bun:test'
import { Vue } from '../helpers/vue-harness'
import {
  INVOICE_LINE_COLUMNS, PRODUCT_UPDATE_COLUMNS, migrateLineGridPref, useInvoiceLineColumns,
} from 'ui-shared/composables/useInvoiceLineColumns'

/**
 * The line grid of a document: ONE column choice (which columns, in what order) per user, org and document type
 * (2026-12-07). A supplier bill's product columns (what „With product update" writes to the article) are in the same
 * choice, listed only while that mode is on. The two dialogs it replaces each saved their own choice; the first load
 * starts from what they saved.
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

const ORG = 'org-1'
const USER = { userId: () => 'user-1', orgId: () => ORG }
const KEY = (docType: string) => `lgr:line-grid-cols:user-1:${ORG}:${docType}`
const OLD_LINE = (docType: string, user = 'user-1') => `lgr:invoice-line-cols:${user}:${ORG}:${docType}`
const OLD_PRODUCT = (user = 'user-1') => `lgr:gr-columns:${user}:${ORG}`

/** A supplier bill's grid, with its product-update switch. */
function bill(on = true) {
  // The UI's own Vue (the one the composable reacts with), not a second copy.
  const productUpdate = Vue.ref(on)
  return { productUpdate, cols: useInvoiceLineColumns('purchase_invoice', { ...USER, productUpdate }) }
}

const isProduct = (k: string) => k.startsWith('gr:')
const LINE_DEFAULTS = ['description', 'qty', 'unit', 'unitPrice', 'lineSubtotal']
const PRODUCT_DEFAULTS = ['gr:purchasePrice', 'gr:sellingPrice', 'gr:tier_1', 'gr:tier_2', 'gr:tier_3']

beforeEach(() => {
  ;(globalThis as any).localStorage = new MemoryStorage()
})

describe('the defaults', () => {
  it('a sales invoice: the line columns, description first, nothing stored until something is chosen', () => {
    const cols = useInvoiceLineColumns('invoice', USER)
    expect(cols.selected.value).toEqual(LINE_DEFAULTS)
    expect(cols.availableColumns.value.map((c) => c.key)).toEqual(INVOICE_LINE_COLUMNS.map((c) => c.key))
    expect(cols.availableColumns.value.some((c) => isProduct(c.key))).toBe(false)
    expect(localStorage.length).toBe(0)
  })

  it('every document lists the discount, off until it is turned on', () => {
    expect(useInvoiceLineColumns('invoice', USER).availableColumns.value.map((c) => c.key)).toContain('discount')
    expect(useInvoiceLineColumns('purchase_invoice', USER).availableColumns.value.map((c) => c.key)).toContain('discount')
    expect(useInvoiceLineColumns('purchase_invoice', USER).selected.value).not.toContain('discount') // #1784
    // Owner, 2026-12-13: a cash sale takes a discount, its column off until turned on, as on an invoice.
    const cashSale = useInvoiceLineColumns('cash_sale', USER)
    expect(cashSale.availableColumns.value.map((c) => c.key)).toContain('discount')
    expect(cashSale.selected.value).not.toContain('discount')
  })

  it('a supplier bill lists its product columns only while it updates its products, after the line columns', () => {
    const { productUpdate, cols } = bill(false)
    expect(cols.availableColumns.value.some((c) => isProduct(c.key))).toBe(false)
    expect(cols.selected.value).toEqual(LINE_DEFAULTS)

    productUpdate.value = true
    const keys = cols.availableColumns.value.map((c) => c.key)
    expect(keys.filter(isProduct)).toEqual(PRODUCT_UPDATE_COLUMNS.map((c) => c.key))
    expect(keys.findIndex(isProduct)).toBe(keys.filter((k) => !isProduct(k)).length)
    expect(cols.selected.value).toEqual([...LINE_DEFAULTS, ...PRODUCT_DEFAULTS])
    // A product column is drawn as one: its cell writes to the article.
    expect(cols.activeColumns.value.find((c) => c.key === 'gr:purchasePrice')?.gr?.productField).toBe('purchasePrice')
    expect(cols.entries.value.find((e) => e.key === 'gr:tier_1')?.gr?.tierName).toBe('Цена 1')
  })
})

describe('the article\'s codes (2026-12-07)', () => {
  const DOC_TYPES = [
    'invoice', 'proforma', 'offer', 'credit_note', 'debit_note', 'purchase_invoice', 'purchase_credit_note', 'purchase_debit_note', 'cash_sale',
  ] as const

  it('every document type lists Code and TariffCode right after the description, off', () => {
    for (const docType of DOC_TYPES) {
      const cols = useInvoiceLineColumns(docType, USER)
      expect(cols.availableColumns.value.slice(0, 3).map((c) => c.key), docType).toEqual(['description', 'code', 'tariffCode'])
      expect(cols.selected.value, docType).not.toContain('code')
      expect(cols.selected.value, docType).not.toContain('tariffCode')
      expect(cols.entries.value.filter((e) => e.key === 'code' || e.key === 'tariffCode'), docType)
        .toEqual([
          { key: 'code', i18n: 'warehouse.code', gr: undefined, visible: false, locked: false },
          { key: 'tariffCode', i18n: 'warehouse.tariffCode', gr: undefined, visible: false, locked: false },
        ])
    }
  })

  it('shown, they are drawn where the person put them, and kept so', () => {
    const cols = useInvoiceLineColumns('invoice', USER)
    cols.toggle('tariffCode')
    cols.toggle('code')
    expect(cols.activeColumns.value.map((c) => c.key)).toEqual(['description', 'code', 'tariffCode', 'qty', 'unit', 'unitPrice', 'lineSubtotal'])
    cols.move('code', 1)
    expect(useInvoiceLineColumns('invoice', USER).selected.value)
      .toEqual(['description', 'tariffCode', 'code', 'qty', 'unit', 'unitPrice', 'lineSubtotal'])
  })

  it('a choice saved before them shows them unchecked, after the description, and keeps the rest as it was', () => {
    // As the grid stored it until now: the columns' order without the codes, one default hidden, one other shown.
    localStorage.setItem(KEY('invoice'), JSON.stringify({
      v: 2,
      order: ['description', 'unitPrice', 'qty', 'unit', 'discount', 'taxRate', 'warehouse', 'lineSubtotal', 'lineTotal'],
      hidden: ['unit'],
      shown: ['lineTotal'],
    }))
    const cols = useInvoiceLineColumns('invoice', USER)
    expect(cols.selected.value).toEqual(['description', 'unitPrice', 'qty', 'lineSubtotal', 'lineTotal'])
    expect(cols.entries.value.slice(0, 4).map((e) => [e.key, e.visible])).toEqual([
      ['description', true], ['code', false], ['tariffCode', false], ['unitPrice', true],
    ])
    cols.toggle('code')
    expect(cols.selected.value).toEqual(['description', 'code', 'unitPrice', 'qty', 'lineSubtotal', 'lineTotal'])
  })

  it('the old dialog\'s {order, hidden} turns them on in no case: it never listed them', () => {
    // Every column it listed, shown: what the e2e helper `showEveryLineColumn` writes, and a person who hid none.
    localStorage.setItem(OLD_LINE('invoice'), JSON.stringify({
      order: ['description', 'qty', 'unit', 'unitPrice', 'discount', 'taxRate', 'warehouse', 'lineSubtotal', 'lineTotal'],
      hidden: [],
    }))
    const cols = useInvoiceLineColumns('invoice', USER)
    expect(cols.selected.value).toEqual(['description', 'qty', 'unit', 'unitPrice', 'discount', 'taxRate', 'warehouse', 'lineSubtotal', 'lineTotal'])
    expect(cols.availableColumns.value.slice(0, 3).map((c) => c.key)).toEqual(['description', 'code', 'tariffCode'])
  })

  it('select all shows them with the rest; a reset hides them again', () => {
    const cols = useInvoiceLineColumns('cash_sale', USER)
    cols.selectAll()
    expect(cols.selected.value).toContain('code')
    expect(cols.selected.value).toContain('tariffCode')
    cols.resetDefaults()
    expect(cols.selected.value).toEqual(LINE_DEFAULTS)
  })
})

describe('the choice', () => {
  it('a column shown or hidden is kept under the user, the org and the document type, and nowhere else', () => {
    const cols = useInvoiceLineColumns('invoice', USER)
    cols.toggle('taxRate')
    cols.toggle('unit')
    expect(cols.selected.value).toEqual(['description', 'qty', 'unitPrice', 'taxRate', 'lineSubtotal'])
    expect(JSON.parse(localStorage.getItem(KEY('invoice'))!)).toEqual({ v: 2, order: [], hidden: ['unit'], shown: ['taxRate'] })
    // The old dialogs' keys are left alone: a rollback finds them as they were.
    expect(localStorage.getItem(OLD_LINE('invoice'))).toBeNull()
    expect(localStorage.getItem(OLD_PRODUCT())).toBeNull()

    expect(useInvoiceLineColumns('invoice', USER).selected.value).toEqual(['description', 'qty', 'unitPrice', 'taxRate', 'lineSubtotal'])
    expect(useInvoiceLineColumns('proforma', USER).selected.value).toEqual(LINE_DEFAULTS)
    expect(useInvoiceLineColumns('invoice', { userId: () => 'user-2', orgId: () => ORG }).selected.value).toEqual(LINE_DEFAULTS)
    expect(useInvoiceLineColumns('invoice', { userId: () => 'user-1', orgId: () => 'org-2' }).selected.value).toEqual(LINE_DEFAULTS)
  })

  it('a column moves one place up or down, not past either end, and the grid draws it there', () => {
    const cols = useInvoiceLineColumns('invoice', USER)
    cols.move('unitPrice', -1)
    expect(cols.selected.value).toEqual(['description', 'qty', 'unitPrice', 'unit', 'lineSubtotal'])
    expect(cols.activeColumns.value.map((c) => c.key)).toEqual(['description', 'qty', 'unitPrice', 'unit', 'lineSubtotal'])
    cols.move('code', -1) // already the first after the anchor
    cols.move('lineTotal', 1) // already the last
    const keys = cols.availableColumns.value.map((c) => c.key)
    expect(keys.slice(0, 6)).toEqual(['description', 'code', 'tariffCode', 'qty', 'unitPrice', 'unit'])
    expect(keys.at(-1)).toBe('lineTotal')
    expect(useInvoiceLineColumns('invoice', USER).selected.value).toEqual(['description', 'qty', 'unitPrice', 'unit', 'lineSubtotal'])
  })

  it('a drag sets the order; a column the drag left out keeps its turn after the ones it names', () => {
    const cols = useInvoiceLineColumns('invoice', USER)
    cols.reorder(['lineSubtotal', 'unitPrice', 'qty'])
    expect(cols.selected.value).toEqual(['description', 'lineSubtotal', 'unitPrice', 'qty', 'unit'])
    // Named twice, placed once: no column is lost.
    cols.reorder(['unit', 'unit', 'qty'])
    expect(cols.availableColumns.value.map((c) => c.key).sort()).toEqual(INVOICE_LINE_COLUMNS.map((c) => c.key).sort())
  })

  it('description is the anchor: always shown, always first, whatever is asked', () => {
    const cols = useInvoiceLineColumns('invoice', USER)
    cols.toggle('description')
    cols.move('description', 1)
    cols.reorder(['qty', 'description', 'unit'])
    cols.selectNone()
    expect(cols.selected.value).toEqual(['description'])
    expect(cols.availableColumns.value[0].key).toBe('description')
    expect(cols.entries.value[0]).toMatchObject({ key: 'description', visible: true, locked: true })
    expect(cols.entries.value.filter((e) => e.locked)).toHaveLength(1)
  })

  it('select all and clear reach the columns the dialog lists, and only those', () => {
    const { productUpdate, cols } = bill(false)
    cols.selectNone()
    expect(cols.selected.value).toEqual(['description'])
    productUpdate.value = true
    // The product columns were not listed, so they are as they were.
    expect(cols.selected.value).toEqual(['description', ...PRODUCT_DEFAULTS])
    cols.selectAll()
    expect(cols.selected.value).toEqual(cols.availableColumns.value.map((c) => c.key))
    expect(cols.selected.value).toContain('gr:type')
  })

  it('a product column keeps its place and its tick while the bill updates no products', () => {
    const { productUpdate, cols } = bill(true)
    const keys = cols.availableColumns.value.map((c) => c.key).filter((k) => k !== 'description' && k !== 'gr:purchasePrice')
    keys.splice(keys.indexOf('unitPrice') + 1, 0, 'gr:purchasePrice')
    cols.reorder(keys)
    cols.toggle('gr:sellingPrice')
    expect(cols.selected.value.slice(0, 5)).toEqual(['description', 'qty', 'unit', 'unitPrice', 'gr:purchasePrice'])

    productUpdate.value = false
    expect(cols.selected.value).toEqual(LINE_DEFAULTS)
    cols.move('qty', 1)
    expect(cols.selected.value).toEqual(['description', 'unit', 'qty', 'unitPrice', 'lineSubtotal'])

    productUpdate.value = true
    expect(cols.selected.value.slice(0, 5)).toEqual(['description', 'unit', 'qty', 'unitPrice', 'gr:purchasePrice'])
    expect(cols.selected.value).not.toContain('gr:sellingPrice')
    expect(cols.selected.value).toContain('gr:tier_1')
  })

  it('a reset brings back every default, the product columns too, and sticks over what the old dialogs saved', () => {
    localStorage.setItem(OLD_LINE('purchase_invoice'), JSON.stringify({ order: [], hidden: [] }))
    localStorage.setItem(OLD_PRODUCT(), JSON.stringify(['type']))
    const { cols } = bill(true)
    expect(cols.selected.value).toContain('taxRate')
    // #1784: that dialog listed no discount on a bill, so it said nothing of one.
    expect(cols.selected.value).not.toContain('discount')
    expect(cols.selected.value).toContain('gr:type')
    cols.move('unitPrice', -1)
    cols.resetDefaults()
    expect(cols.selected.value).toEqual([...LINE_DEFAULTS, ...PRODUCT_DEFAULTS])

    const nextLoad = bill(true).cols
    expect(nextLoad.selected.value).toEqual([...LINE_DEFAULTS, ...PRODUCT_DEFAULTS])
    expect(nextLoad.availableColumns.value.map((c) => c.key)).toEqual([
      ...INVOICE_LINE_COLUMNS.map((c) => c.key),
      ...PRODUCT_UPDATE_COLUMNS.map((c) => c.key),
    ])
  })
})

describe('the first load starts from what the two old dialogs saved', () => {
  it('the line columns\' {order, hidden}: every column it does not hide was shown, in its order', () => {
    localStorage.setItem(OLD_LINE('invoice'), JSON.stringify({
      order: ['description', 'unitPrice', 'qty', 'unit', 'discount', 'taxRate', 'warehouse', 'lineSubtotal', 'lineTotal'],
      hidden: ['unit', 'discount', 'warehouse', 'lineTotal'],
    }))
    const cols = useInvoiceLineColumns('invoice', USER)
    expect(cols.selected.value).toEqual(['description', 'unitPrice', 'qty', 'taxRate', 'lineSubtotal'])
    // Kept at once under the new key, so it is read once and a reset sticks; the old key stays as it was.
    expect(JSON.parse(localStorage.getItem(KEY('invoice'))!).v).toBe(2)
    expect(JSON.parse(localStorage.getItem(OLD_LINE('invoice'))!).hidden).toEqual(['unit', 'discount', 'warehouse', 'lineTotal'])
  })

  it('the older list of shown columns', () => {
    localStorage.setItem(OLD_LINE('invoice'), JSON.stringify(['description', 'qty', 'unitPrice', 'lineTotal']))
    expect(useInvoiceLineColumns('invoice', USER).selected.value).toEqual(['description', 'qty', 'unitPrice', 'lineTotal'])
  })

  it('what was saved under `anon`, before the user was known', () => {
    localStorage.setItem(OLD_LINE('invoice', 'anon'), JSON.stringify(['description', 'qty']))
    expect(useInvoiceLineColumns('invoice', USER).selected.value).toEqual(['description', 'qty'])
    // The user's own wins over `anon`.
    localStorage.clear()
    localStorage.setItem(OLD_LINE('invoice', 'anon'), JSON.stringify(['description', 'qty']))
    localStorage.setItem(OLD_LINE('invoice'), JSON.stringify(['description', 'unit']))
    expect(useInvoiceLineColumns('invoice', USER).selected.value).toEqual(['description', 'unit'])
  })

  it('the bill\'s product columns, a tier saved by its old heading included, after the line columns', () => {
    localStorage.setItem(OLD_LINE('purchase_invoice'), JSON.stringify({
      order: ['description', 'unitPrice', 'qty', 'unit', 'taxRate', 'warehouse', 'lineSubtotal', 'lineTotal'],
      hidden: ['taxRate', 'warehouse', 'lineTotal'],
    }))
    localStorage.setItem(OLD_PRODUCT('anon'), JSON.stringify(['type', 'purchasePrice', 'price3']))
    const { cols } = bill(true)
    expect(cols.selected.value).toEqual([
      'description', 'unitPrice', 'qty', 'unit', 'lineSubtotal', 'gr:type', 'gr:purchasePrice', 'gr:tier_3',
    ])
  })

  it('a document with no product columns does not read the bill\'s, and stores nothing when only they exist', () => {
    localStorage.setItem(OLD_PRODUCT(), JSON.stringify(['type']))
    const cols = useInvoiceLineColumns('invoice', USER)
    expect(cols.selected.value).toEqual(LINE_DEFAULTS)
    expect(localStorage.getItem(KEY('invoice'))).toBeNull()
  })

  it('a new-format choice is read as it is, never migrated again', () => {
    localStorage.setItem(KEY('invoice'), JSON.stringify({ v: 2, order: [], hidden: ['qty'], shown: [] }))
    localStorage.setItem(OLD_LINE('invoice'), JSON.stringify(['description', 'lineTotal']))
    expect(useInvoiceLineColumns('invoice', USER).selected.value).toEqual(['description', 'unit', 'unitPrice', 'lineSubtotal'])
  })

  it('migrateLineGridPref: nothing saved by either dialog is no choice at all', () => {
    expect(migrateLineGridPref(INVOICE_LINE_COLUMNS, PRODUCT_UPDATE_COLUMNS, null, null)).toBeNull()
    // A corrupt entry is read as nothing chosen, not a crash.
    localStorage.setItem(OLD_LINE('invoice'), '{not json')
    expect(useInvoiceLineColumns('invoice', USER).selected.value).toEqual(LINE_DEFAULTS)
  })
})
