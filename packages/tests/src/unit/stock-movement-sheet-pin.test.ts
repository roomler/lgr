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

/**
 * Taken from the builder before it took prices (2026-12-10).
 *
 * Re-taken the same day, when every export's unit and quantity columns took the short words (owner: „Мяр." / „Кол.",
 * „UoM" / „Qty", „ME" / „Mge.", „Мер." / „Кол."). With the old words put back in `stockMovementI18n`'s headings, every
 * language hashed to its value before that again: 4b7dc0ea…, 398663e1… (en, none, xx), 3f98f3ba…, da10b511….
 */
const TODAY: Record<string, string> = {
  bg: '169f89125531ad9e3dd97e014dfb1b31f62d677cd0405daec58ae6b58271a35e',
  en: '6e46f03105a7346481a2b49c3fd546143f253bbe5b976388e6c69bd417020c6f',
  de: 'c1ea52a7164c8038f2fb6e9c85de3a95633732f466ceda80fe9ce181cb6b346d',
  mk: 'cd97ca418a296904e526d20ce2117885249e90d78b5ba40440abfcc4c12800d0',
  // No language, and one it does not know: English.
  none: '6e46f03105a7346481a2b49c3fd546143f253bbe5b976388e6c69bd417020c6f',
  xx: '6e46f03105a7346481a2b49c3fd546143f253bbe5b976388e6c69bd417020c6f',
}

describe('the movement sheet with no price is the sheet it always was, byte for byte', () => {
  for (const key of Object.keys(TODAY)) {
    it(key, () => {
      expect(sha(pages(key === 'none' ? undefined : key))).toBe(TODAY[key]!)
    })
  }
})
