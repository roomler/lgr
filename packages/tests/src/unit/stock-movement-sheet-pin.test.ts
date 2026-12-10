import { describe, it, expect } from 'bun:test'
import { createHash } from 'node:crypto'
import { buildStockMovementHtml, type StockMovementData } from 'reporting/pdf/stock-movement.pdf'

/**
 * The stock movement sheet with NO price (owner, 2026-12-10): exactly the sheet it was before it took prices.
 *
 * „Print Stock Movement" may print price columns now, and a bill's receipts print as this sheet. Without a price, and
 * without what only a session print adds (the producing document's row, the receiver's name), it is the sheet the
 * movement e-mail attaches, and that sheet leaves the org: it must not change by one byte. The hashes below were taken
 * from the builder before it took prices, over every kind of movement it prints, in every language and two it does
 * not know. A deliberate change to that sheet updates them here.
 */

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

/** A PNG of one pixel: a letterhead of the org's own. */
const OWN_LOGO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const LINES: StockMovementData['lines'] = [
  { name: 'БОЛТ М8Х30 - DIN 933', unit: 'pcs', quantity: 100 },
  { name: 'ГАЙКА М8 - DIN 934', unit: 'kg', quantity: 2.5 },
  { name: 'Кутия <5 & 6>', unit: 'set', quantity: 1.125 },
  { name: 'Без мярка', quantity: -3 },
  { name: 'Непозната мярка', unit: 'barrel', quantity: 0 },
]

/** Every kind of movement the sheet prints, each with a different set of what a movement may name. */
const MOVEMENTS: Array<Omit<StockMovementData, 'locale'>> = [
  { number: 'SM-2026-00041', date: new Date('2026-10-30T10:00:00Z'), type: 'receipt', from: null, to: { name: 'Склад Център' }, partner: 'Доставчик АД', reference: 'stokrazp_0000012698', lines: LINES },
  { number: 'SM-2026-00042', date: '2026-11-16T12:00:00.000Z', type: 'transfer', from: { name: 'Main warehouse' }, to: { name: 'Other site', external: true }, note: 'first line\n\nsecond line', lines: LINES.slice(0, 2), footerText: 'тел.: 000 000 000' },
  { number: 'SM-2026-00043', date: '2026-11-17T08:00:00Z', type: 'dispatch', draft: true, from: { name: 'Склад  Север ' }, to: undefined, partner: 'Клиент <ООД>', lines: LINES.slice(1, 3), logo: OWN_LOGO },
  { number: 'SM-2026-00044', date: '2026-11-18T08:00:00Z', type: 'adjustment', from: { name: 'Other site', external: true }, to: null, note: 'a'.repeat(620), lines: [LINES[3]!] },
  { number: 'SM-2026-00045', date: '2026-11-19T08:00:00Z', type: 'return', to: { name: 'Склад Юг' }, reference: '  ', note: ' \n ', lines: LINES, logo: 'https://example.invalid/logo.png' },
  { number: 'SM-2026-00046', date: '2026-11-20T08:00:00Z', type: 'production_in', to: { name: 'Цех' }, lines: [LINES[0]!] },
  { number: 'SM-2026-00047', date: '2026-11-21T08:00:00Z', type: 'production_out', from: { name: 'Цех' }, lines: [LINES[4]!], footerText: 'Org <b>Ltd</b>' },
  { number: 'SM-2026-00048', date: '2026-11-22T08:00:00Z', type: 'mystery', lines: [] },
]

/** The page and its stylesheet, over every movement above, in one language. */
function pages(locale: string | undefined): string {
  return MOVEMENTS.map(m => {
    const { html, css } = buildStockMovementHtml({ ...m, ...(locale === undefined ? {} : { locale }) })
    return `${html}\n${css}`
  }).join('\n')
}

/** Taken from the builder before it took prices (2026-12-10). */
const TODAY: Record<string, string> = {
  bg: '4b7dc0ea5f4fa4e8cd77499fcca5419c90d6e4e3fd63e409ce60077d4d8f2a52',
  en: '398663e1faf94c7fd4e0a6d0e5001aa31cb2f3becc2d8076ab73519ceac99625',
  de: '3f98f3ba86e7e79a19782abc05ad54622cc395ce6b6a3e13f2f8902d69a8093d',
  mk: 'da10b511cfe0a044d255f0f06ba25568352178318ba09fb30007f46778814d30',
  // No language, and one it does not know: English.
  none: '398663e1faf94c7fd4e0a6d0e5001aa31cb2f3becc2d8076ab73519ceac99625',
  xx: '398663e1faf94c7fd4e0a6d0e5001aa31cb2f3becc2d8076ab73519ceac99625',
}

describe('the movement sheet with no price is the sheet it always was, byte for byte', () => {
  for (const key of Object.keys(TODAY)) {
    it(key, () => {
      expect(sha(pages(key === 'none' ? undefined : key))).toBe(TODAY[key]!)
    })
  }
})
