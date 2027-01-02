import { describe, expect, it } from 'bun:test'
import { rowKey } from 'ui-shared/composables/row-key'
import { DRAWN_WHOLE_UP_TO, useRowsInView } from 'ui-shared/composables/rows-in-view'
import { useGridNavigation } from 'ui-shared/composables/useGridNavigation'
import { priceQuestion } from 'ui-shared/composables/price-lookups'
import { lineText, type LineTextContext } from '../../../web/src/modules/invoicing/components/document-form/line-text'

/** #1833: a long document draws the fields of the rows in view; every other row is its text. No DOM here. */

/** An observer the test reports with: what the browser's IntersectionObserver would say. */
function watcher() {
  let report: (seen: { target: any; isIntersecting: boolean }[]) => void = () => {}
  const watched = new Set<any>()
  return {
    watched,
    report: (...seen: [any, boolean][]) => report(seen.map(([target, isIntersecting]) => ({ target, isIntersecting }))),
    make: (cb: any) => { report = cb; return { observe: (el: any) => watched.add(el), unobserve: (el: any) => watched.delete(el), disconnect: () => watched.clear() } },
  }
}
const linesOf = (n: number) => Array.from({ length: n }, (_, i) => ({ productId: `p${i}` }))
/** `cursor`: the focus is in the row (`:focus-within`). */
const elOf = (line: object) => { const el: any = { closest: () => null, key: rowKey(line), cursor: false, matches: () => el.cursor }; return el }
const soon = () => new Promise((r) => setTimeout(r, 1))

function rows(lines: object[], unfinished?: (l: any, row: any) => boolean) {
  const w = watcher()
  const r = useRowsInView({ lines: () => lines, unfinished, observer: w.make })
  const els = lines.map(elOf)
  els.forEach((el) => r.vRowInView.mounted(el, { value: el.key }))
  return { ...r, w, els }
}

describe('which rows of a document are drawn with their fields', () => {
  it('a document of up to sixty lines is drawn whole, whatever is in view', () => {
    const lines = linesOf(DRAWN_WHOLE_UP_TO)
    const { drawn } = rows(lines)
    expect(DRAWN_WHOLE_UP_TO).toBe(60)
    expect(lines.every(drawn)).toBe(true)
  })

  it('a longer one draws the rows in view, and gives one up when it leaves', () => {
    const lines = linesOf(61)
    const { drawn, w, els } = rows(lines)
    expect(lines.filter(drawn)).toHaveLength(0)
    w.report([els[3], true], [els[4], true])
    expect(lines.map(drawn).flatMap((d, i) => (d ? [i] : []))).toEqual([3, 4])
    w.report([els[3], false])
    expect(lines.map(drawn).flatMap((d, i) => (d ? [i] : []))).toEqual([4])
  })

  it('the row a person is in stays drawn out of view, until they are in another and its fields have told what they hold', async () => {
    const lines = linesOf(100)
    const { drawn, touched, w, els } = rows(lines)
    const inRow = (i: number) => ({ target: { closest: () => els[i] } }) as any
    w.report([els[0], true])
    touched(inRow(0))
    w.report([els[0], false])
    expect(drawn(lines[0])).toBe(true)
    touched(inRow(50))
    // The press on the other row comes first, and only then is the field left.
    expect([drawn(lines[0]), drawn(lines[50])]).toEqual([true, true])
    await soon()
    expect([drawn(lines[0]), drawn(lines[50])]).toEqual([false, true])
  })

  it('a row that keeps the cursor stays though another is pressed, as by a finger that scrolls; left later, it goes', async () => {
    const lines = linesOf(100)
    const { drawn, touched, els } = rows(lines)
    const inRow = (i: number) => ({ target: { closest: () => els[i] } }) as any
    touched(inRow(0))
    els[0].cursor = true
    touched(inRow(50))
    await soon()
    expect(drawn(lines[0])).toBe(true)
    els[0].cursor = false
    touched(inRow(51))
    await soon()
    expect([0, 50, 51].map((i) => drawn(lines[i]))).toEqual([false, false, true])
  })

  it('what holds a row is asked of the row itself: a text that is no figure stands in it (#1882)', () => {
    const lines = linesOf(100)
    const { drawn, els } = rows(lines, (_, row) => row === els90())
    function els90() { return els[90] }
    expect(lines.map(drawn).flatMap((d, i) => (d ? [i] : []))).toEqual([90])
  })

  it('a row asked for by the keyboard is drawn beside the one the person is still in', async () => {
    const lines = linesOf(100)
    const { drawn, touched, drawRow, els } = rows(lines)
    touched({ target: { closest: () => els[10] } } as any)
    await drawRow(els[11])
    expect([drawn(lines[10]), drawn(lines[11])]).toEqual([true, true])
  })

  it('a row still waiting for its price is drawn wherever it is: its price field is what asks', () => {
    const lines = linesOf(100)
    const waiting = new Set([lines[90]])
    const { drawn } = rows(lines, (l) => waiting.has(l))
    expect(lines.map(drawn).flatMap((d, i) => (d ? [i] : []))).toEqual([90])
  })

  it('a removed row is watched no more', () => {
    const { vRowInView, w, els } = rows(linesOf(61))
    vRowInView.beforeUnmount(els[0])
    expect(w.watched.has(els[0])).toBe(false)
    expect(w.watched.size).toBe(60)
  })
})

describe('the keyboard walks onto a row that is only text', () => {
  /** Two rows of one cell; the second has no field until it is drawn. */
  function twoRows() {
    const at: number[] = []
    const tbody: any = {}
    const make = (i: number, drawn: boolean) => {
      const tr: any = {}
      const td: any = {}
      const input: any = { tagName: 'INPUT', type: 'text', value: '', disabled: false, readOnly: false, selectionStart: 0, selectionEnd: 0, getAttribute: () => null, focus: () => at.push(i), select: () => {} }
      input.closest = (what: string) => (what === 'td' ? td : null)
      td.closest = () => tr
      tr.closest = () => tbody
      tr.drawn = drawn
      td.querySelector = () => (tr.drawn ? input : null)
      tr.querySelectorAll = () => (tr.drawn ? [input] : [])
      tr.children = [td]
      tr.input = input
      return tr
    }
    const rows = [make(0, true), make(1, false)]
    tbody.querySelectorAll = () => rows
    return { rows, at }
  }
  for (const k of ['Tab', 'Enter', 'ArrowDown']) {
    it(`${k} draws the next row first, then puts the cursor in it`, async () => {
      const { rows, at } = twoRows()
      const { onGridKeydown } = useGridNavigation({ addLine: () => { throw new Error('no line is added') }, getLines: () => [{}, {}], drawRow: async (tr: any) => { tr.drawn = true } })
      await onGridKeydown({ key: k, shiftKey: false, target: rows[0].input, preventDefault: () => {} } as any)
      expect(at).toEqual([1])
    })
  }
})

describe('the text of a row says what its fields say', () => {
  const ctx: LineTextContext = {
    codeOf: () => 'C-1', fmtAmount: (n) => `€${n.toFixed(2)}`, subtotalOf: () => 12, totalOf: () => 14.4,
    units: [{ value: 'pcs', short: 'бр.' }], warehouses: [{ _id: 'w1', name: 'Склад 1' }], categories: [{ _id: 'c1', name: 'Помпи' }],
    productTypes: [{ value: 'goods', title: 'Стока' }], editsCodes: true,
  }
  const line = { productId: 'p', quantity: 2.5, unit: 'pcs', unitPrice: 12.5, discount: 5, taxRate: 20, warehouseId: 'w1', productUpdate: { code: 'NEW', sellingPrice: 3, categoryId: 'c1', type: 'goods' }, priceTiers: [] }
  const col = (key: string, gr?: any) => ({ key, gr }) as any
  it('figures, names and codes', () => {
    expect(['qty', 'unit', 'unitPrice', 'discount', 'taxRate', 'warehouse', 'lineSubtotal', 'lineTotal'].map((k) => lineText(line, col(k), ctx)))
      .toEqual(['2.5', 'бр.', '12.5000', '5%', '20%', 'Склад 1', '€12.00', '€14.40'])
    expect(lineText(line, col('code'), ctx)).toBe('NEW')
    expect(lineText(line, col('code'), { ...ctx, editsCodes: false })).toBe('C-1')
    expect(lineText(line, col('gr', { key: 'sellingPrice', productField: 'sellingPrice', inputType: 'number' }), ctx)).toBe('3.0000')
    expect(lineText(line, col('gr', { key: 'categoryId', productField: 'categoryId' }), ctx)).toBe('Помпи')
    expect(lineText(line, col('gr', { key: 'type', productField: 'type' }), ctx)).toBe('Стока')
  })
  it('a unit, a warehouse nobody lists and a figure of none leave no word like "undefined"', () => {
    expect(['unit', 'warehouse', 'taxRate'].map((k) => lineText({ unit: 'x9', taxRate: null }, col(k), ctx))).toEqual(['x9', '', ''])
  })
})

it('a price is asked for the article, the customer and the quantity together', () => {
  expect(priceQuestion('p', 'c', 1)).not.toBe(priceQuestion('p', 'c', 2))
  expect(priceQuestion('p', undefined, 1)).toBe(priceQuestion('p', '', 1))
})
