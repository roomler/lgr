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
 *
 * Re-taken on 2026-12-14, when a dotted rule began to fall between two lines on every document (owner, #1226:
 * `LINE_SEPARATOR` in `LINE_GRID_CSS`, `reporting/pdf/line-grid.ts`). With the one rule taken out of `LINE_GRID_CSS`,
 * every language hashed to its value before again: 169f8912…, 6e46f031… (en, none, xx), c1ea52a7…, cd97ca41….
 */
const TODAY: Record<string, string> = {
  bg: '3132ed54192882288a587b361d7c2fbb97f6194b0c4c13c82ab276e4bc1b841c',
  en: '20a84d1fa536c6bfe873a4d07ece70d34ab6326ec2643476df167010a58a490a',
  de: 'e469f28a11c08522806c9d2a36e9fec34111d567e78bff2d55daf7d1fa0022d6',
  mk: '37dd5563a68afff9780972ceb973c1dca0e82ac48bc9bf8cb9382f79c2b392cb',
  // No language, and one it does not know: English.
  none: '20a84d1fa536c6bfe873a4d07ece70d34ab6326ec2643476df167010a58a490a',
  xx: '20a84d1fa536c6bfe873a4d07ece70d34ab6326ec2643476df167010a58a490a',
}

describe('the movement sheet with no price is the sheet it always was, byte for byte', () => {
  for (const key of Object.keys(TODAY)) {
    it(key, () => {
      expect(sha(pages(key === 'none' ? undefined : key))).toBe(TODAY[key]!)
    })
  }
})
