import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'
import { Vue } from '../helpers/vue-harness'
import { rowKey } from 'ui-shared/composables/row-key'

/**
 * FR-31.12 (#796): the line grids key their rows by the line, not by its position, and the key is in no payload.
 */

const PACKAGES = resolve(import.meta.dir, '../../..')

describe('a line’s key (FR-31.12)', () => {
  it('is the line’s own: the same through a removal above it, and through its reactive proxy', () => {
    const form = Vue.reactive({ lines: [{ description: 'a' }, { description: 'b' }, { description: 'c' }] })
    const [a, , c] = form.lines.map(rowKey)
    expect(new Set(form.lines.map(rowKey)).size).toBe(3)
    form.lines.splice(1, 1)
    expect(form.lines.map(rowKey)).toEqual([a, c])
    // An edit of the line keeps it.
    form.lines[1].description = 'changed'
    expect(rowKey(form.lines[1])).toBe(c)
  })

  it('is written nowhere on the line: a payload or the unsaved-edits copy cannot carry it', () => {
    const line = { description: 'a', quantity: 1 }
    rowKey(line)
    expect(Object.keys(line)).toEqual(['description', 'quantity'])
    expect(JSON.stringify(line)).toBe('{"description":"a","quantity":1}')
  })

  it('a line made anew (a load, a restore) is a new row', () => {
    const line = { description: 'a' }
    expect(rowKey({ ...line })).not.toBe(rowKey(line))
  })

  // §1.6 named eight; the price list's went with its page (#1223).
  it('the grids of §1.6 key their rows by it', () => {
    const grids: [string, RegExp][] = [
      ['web/src/modules/invoicing/components/document-form/DocumentLineTable.vue', /v-for="\(line, idx\) in form\.lines" :key="rowKey\(line\)"/],
      ['web/src/modules/inventory/views/MovementFormView.vue', /v-for="\(line, idx\) in form\.lines" :key="rowKey\(line\)"/],
      // FR-30.17 / FR-33.1: the count's lines are a data table keyed by their article (a count holds each article once),
      // so a typed quantity stays with its article through a filter, a toggle or a scroll.
      ['web/src/modules/inventory/views/InventoryCountFormView.vue', /item-value="productId"/],
      // The product form's tiers: the Products page and the New Product dialog of a document line draw the one table.
      ['ui-shared/src/components/product-form/ProductFormTabs.vue', /v-for="\(tier, i\) in priceTiers" :key="rowKey\(tier\)"/],
      ['web/src/modules/accounting/views/accounting/JournalEntryFormView.vue', /v-for="\(line, idx\) in form\.lines" :key="rowKey\(line\)"/],
      ['web/src/modules/accounting/views/accounting/JournalEntriesView.vue', /v-for="\(line, idx\) in form\.lines" :key="rowKey\(line\)"/],
      // #1882: a removed row left its „3,,50" to the row under it, and 3 was saved.
      ['web/src/modules/payroll/views/payroll/EmployeeFormView.vue', /v-for="\(ded, i\) in form\.deductions" :key="rowKey\(ded\)"/],
      ['web/src/modules/payroll/views/payroll/EmployeeFormView.vue', /v-for="\(ben, i\) in form\.benefits" :key="rowKey\(ben\)"/],
      ['web/src/modules/payroll/views/payroll/EmployeesView.vue', /v-for="\(ded, i\) in form\.deductions" :key="rowKey\(ded\)"/],
      ['web/src/modules/payroll/views/payroll/EmployeesView.vue', /v-for="\(ben, i\) in form\.benefits" :key="rowKey\(ben\)"/],
      ['web/src/modules/portal/views/settings/OrganizationView.vue', /v-for="\(rate, i\) in form\.vatRates" :key="rowKey\(rate\)"/],
      ['ui-shared/src/components/cash-register/RegisterTerminal.vue', /v-for="\(line, idx\) in lines" :key="rowKey\(line\)"/],
    ]
    for (const [file, keyed] of grids) {
      const text = readFileSync(join(PACKAGES, file), 'utf8')
      expect(keyed.test(text), file).toBe(true)
    }
  })
})
