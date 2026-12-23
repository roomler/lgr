import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'
import { KIND_KEYS, STATE_KEYS, WARNING_KEYS, kindText, warningKey, warningText } from 'ui-shared/composables/docWarningText'
import { withoutStockFigures } from 'services/biz/doc-import/cost-view'
import { tillOverlapWarning } from 'services/biz/doc-import/till-overlap'
import { unmatchedPartnerWarning } from 'services/biz/doc-import/supplier-name'

const PACKAGES = resolve(import.meta.dir, '..', '..', '..')
const source = (p: string) => readFileSync(join(PACKAGES, p), 'utf8')

/** The sentences `warnings.push('…')` can write in a file, each `${…}` as a 7, or as what a known one stands for. */
function sentences(file: string): string[] {
  const stands: Array<[RegExp, string]> = [[/direction|expected\}? doc|\bexpected$/, 'incoming'], [/oppSide/, 'into'], [/oppType/, 'receipt']]
  return [...source(`services/src/biz/doc-import/${file}`).matchAll(/(?:[wW]arnings\.push|onRefused\?\.)\(\s*(?:[\w.]+\s*\?\s*)?(['`])((?:(?!\1).)+)/g)]
    .map(m => m[2]).filter(s => !s.startsWith('partner: ${'))
    .map(s => s.replace(/\$\{((?:[^{}]|\{[^}]*\})*)\}/g, (_, e: string) => stands.find(([re]) => re.test(e))?.[1] ?? '7'))
}

describe('the mappers’ warnings in the reader’s language (#1530)', () => {
  it('every warning the mappers write has a row in the table', () => {
    const all = ['analyze.ts', 'map-invoice.ts', 'map-movement.ts', 'map-cash-sale.ts', 'matching.ts'].flatMap(sentences)
    expect(all.length).toBeGreaterThan(22)
    expect(all.filter(s => !warningKey(s))).toEqual([])
  })

  it('says the figures of a line, and none to a role without costs', () => {
    const w = '"Болт М10": quantity 5 × price 2 = 10.00 but the document prints 100 — VERIFY before committing'
    expect(warningKey(w)).toEqual({ key: 'value', params: { text: 'Болт М10', quantity: '5', price: '2', expected: '10.00', stated: '100' } })
    const [filtered] = withoutStockFigures({ target: 'movement', warnings: [w] }).warnings
    expect(warningKey(filtered)).toEqual({ key: 'valueWithheld', params: { text: 'Болт М10', quantity: '5' } })
    const wrapped = '"Болт": quantity -79 did not reconcile with the printed value 7943 — read as -7943 (wrapped-number truncation)'
    for (const s of [wrapped, withoutStockFigures({ target: 'movement', warnings: [wrapped] }).warnings[0]]) expect(warningKey(s)).toEqual({ key: 'wrapped', params: { text: 'Болт', read: '-79', quantity: '-7943' } })
  })

  it('the till’s overlap, a partner nobody knows, a direction; another text stays as it is', () => {
    expect(warningKey(tillOverlapWarning({ reference: 'r', lines: 3, quantity: 12 } as any))).toEqual({ key: 'tillOverlap', params: { n: '3', quantity: '12' } })
    expect(warningKey(unmatchedPartnerWarning('Обект 2'))).toEqual({ key: 'noPartner', params: { name: 'Обект 2' } })
    const t = (key: string) => key
    expect(warningText('document is outgoing, this page imports incoming documents', t)).toBe('docImport.warn.isSale')
    expect(warningText('document is incoming, this page imports outgoing documents', t)).toBe('docImport.warn.isPurchase')
    expect(warningText('something else', t)).toBe('something else')
    expect([kindText('goods_receipt', t), kindText('new_kind', t), kindText(null, t)]).toEqual(['docImport.kind.goods_receipt', 'new_kind', ''])
  })

  it('every language has every sentence, with the same figures', () => {
    const read = (l: string) => JSON.parse(source(`ui-shared/src/locales/${l}.json`)).docImport
    const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort()
    const en = read('en')
    for (const l of ['en', 'bg', 'de', 'mk']) {
      const own = read(l)
      expect(Object.keys(own.warn).sort()).toEqual([...WARNING_KEYS].sort())
      expect(Object.keys(own.kind).sort()).toEqual([...KIND_KEYS].sort())
      expect(Object.keys(own.state).sort()).toEqual([...STATE_KEYS].sort())
      for (const [k, s] of Object.entries<string>({ ...own.warn, ...own.arithmetic })) expect({ l, k, holes: holes(s) }).toEqual({ l, k, holes: holes({ ...en.warn, ...en.arithmetic }[k]) })
    }
  })
})
