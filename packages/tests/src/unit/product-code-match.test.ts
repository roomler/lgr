import { describe, it, expect } from 'bun:test'
import { PRODUCT_CODE_MAX } from 'config/constants'
import { matchProductCodes, snapshotCodeEntries, type SnapshotCodeEntry } from '../../../../scripts/lib/product-code-match'
import { looseName, snapshotName } from '../../../../scripts/lib/snapshot-match'

/**
 * `scripts/import-product-codes.ts`'s matcher: which article each code of a PlusMinus stock snapshot belongs to. By name,
 * as `compare-stock-api.ts` matches (the folded name, then the looser key for what is left), and never a guess: an
 * ambiguous name is written nowhere. Every article name here is invented.
 */

type P = { id: string; name: string; code?: string | null }
const product = (id: string, name: string, code?: string | null): P => ({ id, name, code })
const entry = (name: string, code = ''): SnapshotCodeEntry => ({ key: `СТОКИ:${name}`, name, code })
const plan = (entries: SnapshotCodeEntry[], products: P[], overwrite = false) => matchProductCodes(entries, products, { overwrite })
const written = (p: ReturnType<typeof plan>) => Object.fromEntries(p.writes.map((w) => [w.product.id, w.to]))
/** Every coded entry lands in exactly one bucket. */
const balanced = (p: ReturnType<typeof plan>) =>
  p.counts.withCode === p.counts.refused + p.counts.matched + p.counts.ambiguous + p.counts.unmatched
  && p.counts.matched === p.counts.alreadyEqual + p.counts.toSet + p.counts.toChange

describe('the snapshot helpers', () => {
  it('snapshotName drops only СТОКИ:, and looseName drops any label, the quote marks, the spacing and the case', () => {
    expect(snapshotName('СТОКИ:0001 ТЕСТОВ БОЛТ')).toBe('0001 ТЕСТОВ БОЛТ')
    expect(snapshotName('УСЛУГИ:ТЕСТОВА УСЛУГА')).toBe('УСЛУГИ:ТЕСТОВА УСЛУГА')
    expect(looseName('КОМПЛЕКТ:ТЕСТОВ  ВИНТ 1/2"')).toBe('тестов винт 1/2')
    // The leading article number is part of the name.
    expect(looseName('0005 ТЕСТОВА ГАЙКА')).toBe('0005 тестова гайка')
  })
})

describe('snapshotCodeEntries', () => {
  it('reads every object, one entry per key, the code trimmed and its leading zeros kept', () => {
    const entries = snapshotCodeEntries({
      'Склад 1': {
        'СТОКИ:0001 ТЕСТОВ БОЛТ': { code: ' 000123 ', measure: 'бр.' },
        'СТОКИ:0002 ТЕСТОВА ГАЙКА': { measure: 'бр.' },
        'УСЛУГИ:ТЕСТОВА УСЛУГА': { measure: 'бр.' },
      },
      'Склад 2': {
        'СТОКИ:0001 ТЕСТОВ БОЛТ': { code: '000123' },
        'СТОКИ:0003 ТЕСТОВА ШАЙБА': { code: '4006381333931' },
      },
    })
    expect(entries).toEqual([
      { key: 'СТОКИ:0001 ТЕСТОВ БОЛТ', name: '0001 ТЕСТОВ БОЛТ', code: '000123' },
      { key: 'СТОКИ:0002 ТЕСТОВА ГАЙКА', name: '0002 ТЕСТОВА ГАЙКА', code: '' },
      { key: 'УСЛУГИ:ТЕСТОВА УСЛУГА', name: 'УСЛУГИ:ТЕСТОВА УСЛУГА', code: '' },
      { key: 'СТОКИ:0003 ТЕСТОВА ШАЙБА', name: '0003 ТЕСТОВА ШАЙБА', code: '4006381333931' },
    ])
  })

  it('refuses a code that is not text, one longer than an article keeps, and two codes for one key', () => {
    const entries = snapshotCodeEntries({
      a: {
        'СТОКИ:ТЕСТ 1': { code: 123 },
        'СТОКИ:ТЕСТ 2': { code: '9'.repeat(PRODUCT_CODE_MAX + 1) },
        'СТОКИ:ТЕСТ 3': { code: '0011' },
        'СТОКИ:ТЕСТ 4': {},
      },
      b: { 'СТОКИ:ТЕСТ 3': { code: '0012' }, 'СТОКИ:ТЕСТ 4': { code: '0044' } },
    })
    const why = Object.fromEntries(entries.map((e) => [e.name, e.invalid ?? e.code]))
    // A code given in one object and absent in the other is the code.
    expect(why).toEqual({ 'ТЕСТ 1': 'not_text', 'ТЕСТ 2': 'too_long', 'ТЕСТ 3': 'conflict', 'ТЕСТ 4': '0044' })
  })

  it('reads nothing out of something that is not a snapshot', () => {
    expect(snapshotCodeEntries(null)).toEqual([])
    expect(snapshotCodeEntries({ a: 'x' })).toEqual([])
  })
})

describe('matchProductCodes', () => {
  it('pairs an entry with the article of its name, folding the spacing and the case, and plans the code', () => {
    const p = plan([entry('0001  тестов болт м8', '000123')], [product('A', '0001 ТЕСТОВ БОЛТ М8')])
    expect(written(p)).toEqual({ A: '000123' })
    expect(p.counts).toMatchObject({ entries: 1, withCode: 1, matched: 1, toSet: 1, ambiguous: 0, unmatched: 0 })
    expect(p.writes[0]!.from).toBeNull()
    expect(balanced(p)).toBe(true)
  })

  it('never strips the leading article number: an article named without it is not the entry\'s', () => {
    const p = plan([entry('0005 ТЕСТОВА ГАЙКА', '5005')], [product('A', 'ТЕСТОВА ГАЙКА')])
    expect(p.writes).toEqual([])
    expect(p.counts).toMatchObject({ withCode: 1, matched: 0, unmatched: 1 })
    expect(p.unmatched.map((e) => e.code)).toEqual(['5005'])
  })

  it('matches what is left by the looser key: a label before the colon and the inch marks dropped', () => {
    const p = plan(
      [{ key: 'СТОКИ:КОМПЛЕКТ:0007 ТЕСТОВ ВИНТ 1/2"', name: 'КОМПЛЕКТ:0007 ТЕСТОВ ВИНТ 1/2"', code: '0707' }],
      [product('A', '0007 ТЕСТОВ ВИНТ 1/2')],
    )
    expect(written(p)).toEqual({ A: '0707' })
    expect(balanced(p)).toBe(true)
  })

  it('counts a code the article holds already, and writes nothing for it', () => {
    const p = plan([entry('ТЕСТ 1', '0011')], [product('A', 'ТЕСТ 1', '0011')])
    expect(p.writes).toEqual([])
    expect(p.counts).toMatchObject({ matched: 1, alreadyEqual: 1, toSet: 0, toChange: 0 })
  })

  it('keeps a different code without overwrite, and replaces it with it; an empty code is no code', () => {
    const entries = [entry('ТЕСТ 1', '0011'), entry('ТЕСТ 2', '0022')]
    const products = [product('A', 'ТЕСТ 1', '9911'), product('B', 'ТЕСТ 2', '')]
    const keep = plan(entries, products)
    expect(written(keep)).toEqual({ B: '0022' })
    expect(keep.kept.map((w) => [w.product.id, w.from, w.to])).toEqual([['A', '9911', '0011']])
    expect(keep.counts).toMatchObject({ matched: 2, toSet: 1, toChange: 1 })
    const over = plan(entries, products, true)
    expect(written(over)).toEqual({ A: '0011', B: '0022' })
    expect(over.writes.find((w) => w.product.id === 'B')!.from).toBe('')
    expect(over.kept).toEqual([])
  })

  it('gives LGR twins the codes of the entries spelled exactly as they are', () => {
    const p = plan(
      [entry('ТЕСТОВА ШАЙБА М10', '1010'), entry('ТЕСТОВА  ШАЙБА М10', '2020')],
      [product('A', 'ТЕСТОВА ШАЙБА М10'), product('B', 'ТЕСТОВА  ШАЙБА М10')],
    )
    expect(written(p)).toEqual({ A: '1010', B: '2020' })
    expect(p.counts.ambiguous).toBe(0)
  })

  it('writes nothing where one name has several articles its spelling does not tell apart', () => {
    // Spelled as neither twin, and two articles spelled the same.
    const p = plan(
      [entry('тестова шайба м10', '1010'), entry('ТЕСТОВ ДЮБЕЛ', '3030')],
      [product('A', 'ТЕСТОВА ШАЙБА М10'), product('B', 'ТЕСТОВА  ШАЙБА М10'), product('C', 'ТЕСТОВ ДЮБЕЛ'), product('D', 'ТЕСТОВ ДЮБЕЛ')],
    )
    expect(p.writes).toEqual([])
    expect(p.counts).toMatchObject({ withCode: 2, matched: 0, ambiguous: 2 })
    expect(p.ambiguous.map((a) => [a.reason, a.pass, a.products.map((x) => x.id)])).toEqual([
      ['several_products', 'name', ['A', 'B']],
      ['several_products', 'name', ['C', 'D']],
    ])
    expect(balanced(p)).toBe(true)
  })

  it('writes nothing where several entries name one article, even when only one of them has a code', () => {
    const p = plan([entry('ТЕСТОВ БОЛТ М6', '0606'), entry('ТЕСТОВ  БОЛТ М6')], [product('A', 'ТЕСТОВ БОЛТ М6')])
    expect(p.writes).toEqual([])
    expect(p.counts).toMatchObject({ withCode: 1, matched: 0, ambiguous: 1 })
    expect(p.ambiguous[0]).toMatchObject({ reason: 'several_entries', pass: 'name' })
  })

  it('writes nothing where the looser key meets several articles or several entries', () => {
    const p = plan(
      [
        { key: 'СТОКИ:К1:ТЕСТ "А"', name: 'К1:ТЕСТ "А"', code: '0001' },
        { key: 'СТОКИ:К2:ТЕСТ Б', name: 'К2:ТЕСТ Б', code: '0002' },
        { key: 'СТОКИ:К3:ТЕСТ Б', name: 'К3:ТЕСТ Б', code: '0003' },
      ],
      [product('A', 'ТЕСТ А'), product('B', 'ТЕСТ "А"'), product('C', 'ТЕСТ Б')],
    )
    expect(p.writes).toEqual([])
    expect(p.ambiguous.map((a) => [a.reason, a.pass])).toEqual([['several_products', 'loose'], ['several_entries', 'loose']])
    expect(p.counts).toMatchObject({ withCode: 3, ambiguous: 3 })
  })

  it('an article the folded name matched is not offered to the looser key again', () => {
    // 'ТЕСТ В' is taken by its own entry; the labelled one is left with nothing.
    const p = plan(
      [entry('ТЕСТ В', '0001'), { key: 'СТОКИ:К1:ТЕСТ В', name: 'К1:ТЕСТ В', code: '0002' }],
      [product('A', 'ТЕСТ В')],
    )
    expect(written(p)).toEqual({ A: '0001' })
    expect(p.counts).toMatchObject({ matched: 1, unmatched: 1 })
  })

  it('counts a refused code apart, and still lets its entry make an article ambiguous', () => {
    const refused: SnapshotCodeEntry = { key: 'СТОКИ:ТЕСТ  Г', name: 'ТЕСТ  Г', code: '123', invalid: 'not_text' }
    const p = plan([refused, entry('ТЕСТ Г', '0444'), { key: 'СТОКИ:ТЕСТ Д', name: 'ТЕСТ Д', code: '0555', invalid: 'conflict' }], [product('A', 'ТЕСТ Г'), product('B', 'ТЕСТ Д')])
    expect(p.writes).toEqual([])
    expect(p.counts).toMatchObject({ withCode: 3, refused: 2, ambiguous: 1, matched: 0 })
    expect(p.refused.map((e) => e.invalid)).toEqual(['not_text', 'conflict'])
    expect(balanced(p)).toBe(true)
  })

  it('a name of nothing matches nothing', () => {
    const p = plan([{ key: 'СТОКИ:', name: '', code: '0001' }, { key: 'СТОКИ:К1:', name: 'К1:', code: '0002' }], [product('A', 'К1:')])
    expect(p.counts).toMatchObject({ withCode: 2, matched: 1, unmatched: 1 })
    expect(written(p)).toEqual({ A: '0002' })
  })
})
