import { bareNumber } from './dedupe.js'
import { foldHomoglyphs } from './matching.js'

/**
 * #1763: whether a person wrote this document's number, in the reference or in words in the note of a movement they entered.
 *
 * ⚠ A question for a number that only looks alike is pressed away, and the next real one with it. So a date, an amount, a
 * quantity, a part of a longer number and another kind of number (an order's, a phone's) are never it, and a number of up
 * to three digits, or one that may be a year, is it in a note only after a word that says „document".
 */
const fold = (s: string): string => foldHomoglyphs(s.toLowerCase())
const words = (list: string): Set<string> => new Set(list.split(' ').map(fold))

const DOCUMENT = words('фактура фактури ф-ра ф-ри фра фактурата разписка разписки разписката стокова документ документи док док-т накладна протокол ппп стокразп stokrazp испратница фактурa сметка invoice invoices inv bill receipt delivery note doc document rechnung lieferschein beleg re ls')
const OTHER = words('поръчка поръчки пор заявка оферта договор order orders po bestellung auftrag angebot нарачка понуда тел телефон gsm джсм phone tel mob моб еик булстат егн ддс vat bg iban партида парт lot batch charge сериен сер serial sn артикул арт код code sku кат баркод ean мпс рег кола камион полица товарителница каса стая офис этаж')
const UNITS = 'бр|броя?|кг|гр?|т|тона|л|литра|м|м2|м3|мм|см|кв|куб|пак|пакета?|оп|опаковк[аи]|кашона?|кутии|палета?|чувала?|к-?т|компл|лв|лева|ден|евро|eur|euro|bgn|mkd|usd|pcs|kg|stk|stück|pieces?|boxes|дни|дена|часа?|h|€|\\$|%'
  .split('|').map(u => (u.startsWith('\\') ? u : fold(u))).join('|')

const DAY = '[0-3]?\\d', MONTH = '[01]?\\d'
/** 10.12.2026, 10/12/26, 2026-12-10, with „г." behind, and the sign that ties it to a number: 1001/10.12.2026. */
const DATES = new RegExp(`[/-]?(?<!\\d)(?:${DAY}([./-])${MONTH}\\1(?:20)?\\d\\d|20\\d\\d([./-])${MONTH}\\2${DAY})(?!\\d)(?:\\s?г(?!\\p{L}))?\\.?`, 'gu')
const COMPACT_DATE = /^(?:20\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|[12]\d|3[01])(?:0[1-9]|1[0-2])20\d\d)$/
/** An amount or a time: 1 001,50, 1001.5, 12:30. */
const AMOUNTS = /(?<![\d.,])\d+(?:[ .,]\d{3})*(?:[.,]\d{1,2}|:\d\d)(?![\d.,]*\d)/g
const LONG = 5

/** The last word before the number, past „№", „no", signs and the other numbers of a list. */
function wordBefore(left: string): string {
  const rest = left.replace(/(?:[\s\d,;:.&+()„"'№#/_-]|(?<!\p{L})(?:и|and|und|no|nr|n|но|номер|number|nummer|бр)(?!\p{L}))+$/u, '')
  return /(?:\p{L}+-)?\p{L}+$/u.exec(rest)?.[0] ?? ''
}

export function writesNumber(text: unknown, number: unknown, where: 'reference' | 'note'): boolean {
  const bare = fold(bareNumber(String(number ?? '').trim()))
  if (!/\d/.test(bare) || !text) return false
  const said = fold(String(text)).replace(/нo(?=[\s.:]*\d)/g, '№').replace(DATES, ' ').replace(AMOUNTS, ' ')
  const digits = bare.replace(/\D/g, '').length
  const its = new RegExp(`(?<![\\p{N}])0*${bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'gu')
  for (const m of said.matchAll(its)) {
    const left = said.slice(0, m.index), right = said.slice(m.index + m[0].length)
    /** Two whole numbers in a list: 3000615/3000616. Else what is tied to it makes it another number: 1001-1. */
    const listed = (other: string) => digits >= LONG && /^\d+$/.test(other) && other.length >= LONG
    const tied = /^[-/]([\p{L}\p{N}]+)/u.exec(right)?.[1]
    if (tied && !listed(tied) && !/^20\d\d$/.test(tied) && !/^\p{L}{3,}$/u.test(tied)) continue
    if (/^[.,]\d{1,3}(?!\d)/.test(right) || new RegExp(`^\\s*(?:${UNITS})(?!\\p{L})`, 'u').test(right) || /^\s*[xх*]\s*\d/u.test(right)) continue
    const before = /([\p{L}\p{N}]+)[-/]$/u.exec(left)?.[1]
    if (before && /\d/.test(before) && !listed(before)) continue
    if (/(?:^|\D)\d{1,3}[.,]$/.test(left) || /\+$/.test(left) || /\d\s*[xх*]\s*$/u.test(left)) continue
    const word = wordBefore(left)
    if (OTHER.has(word)) continue
    const stated = DOCUMENT.has(word)
    if (where === 'note' && !stated && (digits < 4 || /^(?:19|20)\d\d$/.test(bare) || COMPACT_DATE.test(m[0]))) continue
    return true
  }
  return false
}
