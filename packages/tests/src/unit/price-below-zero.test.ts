import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { refusedText } from 'ui-shared/composables/docWarningText'
import { askedBelowZero, askingBelowZero, belowZero } from 'ui-shared/composables/price-below-zero'

/** #1841: what every page that takes goods in makes of the question: asked once, sent again only with a „yes". */
const PACKAGES = resolve(import.meta.dir, '..', '..', '..')
const words = ['en', 'bg', 'de', 'mk'].map(l => JSON.parse(readFileSync(join(PACKAGES, `ui-shared/src/locales/${l}.json`), 'utf8')))
const lines = [{ product: 'Болт', sku: 'B', quantity: 3200, price: -0.95 }]
const refusal = (code: string) => Object.assign(new Error(code), { response: { status: 409, data: { code, belowZero: lines } } })
/** Answers the question once it stands. */
const answers = async (right: boolean) => { while (!belowZero.value) await Bun.sleep(1); expect(belowZero.value.lines).toEqual(lines); belowZero.value.answer(right) }
afterEach(() => { belowZero.value = null })

describe('a request that brings goods in', () => {
  const door = (sent: unknown[], code = 'price_below_zero') => async (take: object) => { sent.push(take); if (!('takeBelowZero' in take)) throw refusal(code); return 'booked' }
  it('„yes" sends it again with the answer', async () => {
    const sent: unknown[] = []
    const [said] = await Promise.all([askingBelowZero(door(sent)), answers(true)])
    expect([said, sent, belowZero.value]).toEqual(['booked', [{}, { takeBelowZero: true }], null])
  })
  it('„no" sends nothing more, and throws the refusal on; another refusal is not asked about', async () => {
    const sent: unknown[] = []
    const [said] = await Promise.all([askingBelowZero(door(sent)).catch(e => e.message), answers(false)])
    expect([said, sent, belowZero.value]).toEqual(['price_below_zero', [{}], null])
    expect(await askingBelowZero(door([], 'receipt_overlap')).catch(e => e.message)).toBe('receipt_overlap')
  })
})

describe('an import of several documents', () => {
  const results = [{ id: 'a', ok: true }, { id: 'b', ok: false, code: 'price_below_zero', belowZero: lines }, { id: 'c', ok: false, code: 'other' }] as any[]
  it('⚠ sends again only those that ask, and keeps the order', async () => {
    let again: string[] = []
    const [said] = await Promise.all([askedBelowZero(results, r => r.id, async (asked) => { again = asked.map(r => r.id); return [{ id: 'b', ok: true }] }), answers(true)])
    expect([again, said.map((r: any) => [r.id, r.ok])]).toEqual([['b'], [['a', true], ['b', true], ['c', false]]])
  })
  it('„no" leaves them as they were, said in the reader\'s words; nothing to ask, nothing asked', async () => {
    const [said] = await Promise.all([askedBelowZero(results, r => r.id, async () => { throw new Error('sent') }), answers(false)])
    expect(said).toEqual(results)
    expect(await askedBelowZero(results.slice(0, 1), r => r.id, async () => { throw new Error('sent') })).toEqual(results.slice(0, 1))
    expect(refusedText({ code: 'price_below_zero', error: 'x' }, k => k)).toBe('warehouse.refusals.price_below_zero')
  })
})

it('is worded in every language, each its own', () => {
  for (const w of words) {
    expect(['{quantity}', '{price}'].every(k => w.warehouse.belowZero.line.includes(k))).toBe(true)
    expect(w.warehouse.belowZero.lineNoPrice).toContain('{quantity}')
  }
  for (const k of ['title', 'text', 'yes', 'no']) expect(new Set(words.map(w => w.warehouse.belowZero[k])).size).toBeGreaterThanOrEqual(k === 'title' ? 3 : 4)
})
