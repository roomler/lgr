/**
 * #1530: what a document's own text says about a figure that does not follow from the others: a discount, a price
 * with VAT, a price per hundred or per pack, transport, an advance. Read only for a line or a sum that misses.
 *
 * ⚠ A number explains a line only by its PLACE (under the heading that names it, after the words that name it) or by
 * its own percent sign, and then by the arithmetic to the cent. „Any number left on the row" is not enough: the 10 of
 * М10 is not a 10 % discount, and accepting it hides a misread price.
 */
interface Token { n: number; at: number; decimals: number; percent: boolean; currency: boolean }

/** A currency right after a number: „15 лв." is money, a bare „15" may be anything. */
const CURRENCY = /^\s?(?:€|(?:лв|eur|евро|bgn|ден|mkd)(?!\p{L}))/iu

const near = (a: number, b: number) => Math.abs(a - b) < 0.0005

/** Half of the last digit a number is printed to. JSON drops trailing zeros, so never finer than two decimals imply. */
export function halfDigit(price: number): number {
  const [mantissa, exp] = String(price).split('e-')
  const decimals = (mantissa.split('.')[1]?.length ?? 0) + Number(exp ?? 0)
  return 0.5 * 10 ** -Math.max(2, decimals)
}

const NUMBER = /\d+(?:[.,]\d+)*/g
/** The same with the space that separates thousands: „1 234.50" is one number. */
const SPACED = /\d+(?:[ \u00a0]\d{3}(?!\d)|[.,]\d+)*/g

/** The numbers of a text, as printed and with thousands separated by a space joined. `at` is a place in the text itself. */
function readings(text: string): Token[][] {
  const read = (re: RegExp) => [...text.matchAll(re)].map((m): Token => {
    const digits = m[0].replace(/[ \u00a0]/g, ''), end = m.index + m[0].length
    const cut = Math.max(digits.lastIndexOf('.'), digits.lastIndexOf(','))
    const n = cut < 0 ? Number(digits) : Number(`${digits.slice(0, cut).replace(/[.,]/g, '')}.${digits.slice(cut + 1)}`)
    return { n, at: m.index, decimals: cut < 0 ? 0 : digits.length - cut - 1, percent: /^\s?%/.test(text.slice(end, end + 2)), currency: CURRENCY.test(text.slice(end, end + 6)) }
  })
  return /\d[ \u00a0]\d{3}(?!\d)/.test(text) ? [read(NUMBER), read(SPACED)] : [read(NUMBER)]
}

// „ТО" (търговска отстъпка, PlusMinus's own column head) only in capitals: „то" is a word. The Latin letters are what
// a scan's reader makes of them.
const TRADE = String.raw`(?<![\p{L}\d])[ТT]\.?\s?[ОO](?![\p{L}\d])\.?`
const DISCOUNT = String.raw`(?<!\p{L})(?:отстъпк\p{L}*|отст(?!\p{L})\.?|намал(?:ени\p{L}*|(?!\p{L}))\.?|рабат\p{L}*|попуст\p{L}*|discount|disc(?:\.|\s?(?=%))|rabatt?|nachlass)`
const CHARGE = /(?<!\p{L})(?:транспорт\p{L}*|превоз\p{L}*|доставка|достава|куриер\p{L}*|опаковк\p{L}*|пакување|ек[оo]\s?-?такс\p{L}*|freight|shipping|transport|delivery|versand\p{L}*|fracht|verpackung)/giu
const ADVANCE = /(?<!\p{L})(?:аванс\p{L}*|аконтаци\p{L}*|капаро|advance|prepaid|prepayment|deposit|anzahlung)/giu
const DISCOUNTS = [new RegExp(DISCOUNT, 'giu'), new RegExp(TRADE, 'gu')]

type Concept = 'netPrice' | 'vatPrice' | 'discount' | 'price' | 'value' | 'vat' | 'qty'
/** Column heads, the longer first: „Цена с отст." is a price, not a discount. */
const HEADS: Array<[Concept, RegExp]> = [
  ['netPrice', new RegExp(String.raw`цена\s+(?:с|със|след|со)\s+${DISCOUNT}|(?:крайна|нето)\s+(?:ед\.?\s*)?цена|(?:net|discounted)\s+price|nettopreis`, 'giu')],
  ['netPrice', new RegExp(String.raw`[Цц][Ее][Нн][Аа]\s+(?:с|със|след|С)\s+${TRADE}`, 'gu')],
  ['vatPrice', /цена\s*(?:с|със|вкл\.?|\()\s*ддс|цена\s+со\s+ддв|price\s+(?:incl\.?|including|with)\s+vat|preis\s+inkl\.?\s*(?:mwst|ust)/giu],
  ['discount', DISCOUNTS[0]],
  ['discount', DISCOUNTS[1]],
  ['value', /gesamt-?preis|(?<!\p{L})g[-.]\s?preis/giu],
  ['price', /(?:ед\.?\s*)?цена(?:\s+без\s+дд[св])?|price|preis/giu],
  ['value', /(?:стойност|(?<!\p{L})ст-ст|сума|(?<!\p{L})общо|износ|вредност|amount|total|betrag|gesamt)(?:\s+без\s+дд[св])?/giu],
  ['vat', /дд[св]|vat|mwst|ust/giu],
  ['qty', /(?<!\p{L})кол(?:ичество|ичина|-во|\.|(?!\p{L}))|qty|quantity|menge/giu],
]
interface Heading { concept: Concept; at: number }

function headsOf(row: string): Heading[] {
  let rest = row
  const out: Heading[] = []
  for (const [concept, re] of HEADS) {
    rest = rest.replace(re, (hit: string, ...args: any[]) => {
      out.push({ concept, at: args.find((a): a is number => typeof a === 'number') ?? 0 })
      return ' '.repeat(hit.length)
    })
  }
  return out
}

interface Word { text: string; start: number; end: number }

export interface DocumentText {
  /** A row longer than `LONGEST_ROW` is empty here. */
  rows: string[]
  /** Each row's words, lower case. */
  words: Word[][]
  /** The rows that print a number, by `keyOf`: a line looks only at the rows that hold its own figures. */
  rowsOf: Map<number, Set<number>>
  /** The rows for the lines of the same three figures, and how many of those lines have asked. */
  asked: Map<string, { rows: number[]; count: number }>
  /** The columns of each table head, left to right. Only a head that names more than quantity, price and value. */
  heads: Concept[][]
  /** „Цена за 100 бр": the count a printed price is for. */
  pricePer: number | null
}

const has = (hs: Heading[], ...cs: Concept[]) => hs.some(h => cs.includes(h.concept))

/**
 * A row longer than this is a text without line breaks, not a row of a table: nothing is looked for in it. No number in it
 * has a place, and 80 000 spaces after „оп." took 6 s.
 */
const LONGEST_ROW = 1000

/** A number by its last three digits before the point and three after it: „1 234.50" is found by its „234.50" too. */
const keyOf = (n: number) => Math.round((Math.abs(n) % 1000) * 1000)

const wordsOf = (row: string): Word[] => [...row.toLocaleLowerCase('bg').matchAll(/\S+/g)].map(m => ({ text: m[0], start: m.index, end: m.index + m[0].length }))

/** Read once per document; whatever is asked of it afterwards reads only the rows it needs (1000 lines took 107 s). */
export function readText(text: string): DocumentText {
  const rows = text.split('\n').map(r => (r.length > LONGEST_ROW ? '' : r))
  const words = rows.map(wordsOf)
  const rowsOf = new Map<number, Set<number>>()
  const tokens = rows.map(r => readings(r)[0])
  tokens.forEach((ts, i) => {
    for (const t of ts) {
      const key = keyOf(t.n)
      if (!rowsOf.has(key)) rowsOf.set(key, new Set())
      rowsOf.get(key)!.add(i)
    }
  })
  // A row of figures is not a head, whatever words it holds.
  const found = rows.map((r, i) => (tokens[i].length > 2 ? [] : headsOf(r)))
  const heads: Concept[][] = []
  found.forEach((own, i) => {
    if (!has(own, 'discount', 'netPrice', 'vatPrice')) return
    // A head may wrap over two rows; what stands beside it then takes its place by its column.
    const all = has(own, 'price', 'vatPrice') && has(own, 'value') ? own : [...own, ...(found[i - 1] ?? []), ...(found[i + 1] ?? [])]
    if (has(all, 'price', 'vatPrice') && has(all, 'value')) heads.push([...all].sort((a, b) => a.at - b.at).map(h => h.concept))
  })
  const per = /(?:цена|price|preis)[^\d\n]{0,12}(?:\/|(?<!\p{L})(?:за|на|per|pro|je))\s*(10{1,3})(?!\d)/iu.exec(text)
  // Every page repeats the head: one of each is enough.
  const distinct = [...new Map(heads.map(h => [h.join(), h])).values()]
  return { rows, words, rowsOf, asked: new Map(), heads: distinct, pricePer: per ? Number(per[1]) : null }
}

export interface PrintedLine { description: string; quantity: number; unitPrice: number; stated: number; vatRate: number }

/** Where the description's words stand on a row, or null. A run without a letter is no description: „10" is a figure. */
function descriptionOn(printed: Word[], words: string[]): { start: number; end: number } | null {
  let best = 0, at: { start: number; end: number } | null = null
  printed.forEach((_, i) => words.forEach((__, w) => {
    let k = 0
    while (i + k < printed.length && w + k < words.length && printed[i + k].text === words[w + k]) k++
    const run = words.slice(w, w + k).join(' ')
    if (k > 0 && run.length > best && /\p{L}/u.test(run)) { best = run.length; at = { start: printed[i].start, end: printed[i + k - 1].end } }
  }))
  return at
}

/** How many rows with the same three figures are read on each side of the line's own. */
const NEIGHBOURS = 5

/**
 * The rows a line may stand on: such a row, or the one under it, prints its quantity, its price and its value.
 * Where many lines share all three, the n-th of them stands on the n-th such row, so only the rows around it are read:
 * otherwise 3000 lines of „10 × 10.00" would each read 3000 rows.
 */
function rowsFor(doc: DocumentText, l: PrintedLine): number[] {
  const figures = [l.quantity, l.unitPrice, l.stated].map(Math.abs)
  const id = figures.join('|')
  let own = doc.asked.get(id)
  if (!own) {
    // Two readings of one number may round to neighbouring keys (`near`).
    const sets = figures.map((n) => {
      const key = keyOf(n)
      return [key - 1, key, key + 1].flatMap(k => doc.rowsOf.get(k) ?? [])
    })
    const holds = (i: number) => sets.every(ss => ss.some(s => s.has(i) || s.has(i + 1)))
    const size = (ss: Set<number>[]) => ss.reduce((n, s) => n + s.size, 0)
    const rarest = sets.reduce((a, b) => (size(b) < size(a) ? b : a))
    const rows = [...new Set(rarest.flatMap(s => [...s]))].filter(i => holds(i) || holds(i - 1)).sort((a, b) => a - b)
    doc.asked.set(id, own = { rows, count: 0 })
  }
  const nth = own.count++
  const around = own.rows.slice(Math.max(0, nth - NEIGHBOURS), nth + NEIGHBOURS + 1)
  return [...new Set(around.flatMap(i => [i - 1, i]))].filter(i => i >= 0)
}

/** The figures of a line: its row without its description, joined with the next row when the line wraps. */
function figuresOf(doc: DocumentText, l: PrintedLine): Array<{ tail: string; row: string; before: string; next: string }> {
  const out: Array<{ tail: string; row: string; before: string; next: string }> = []
  // Words the reader left out of the description („М10", „10х100") are not figures either.
  const cut = (s: string) => {
    const code = [...s.matchAll(/(?<![\p{L}\d])(?:\p{L}+[-.]?\d\S*|\d+(?:[.,]\d+)?[xх*]\d\S*)/giu)].at(-1)
    return code ? s.slice(code.index + code[0].length) : s
  }
  const words = l.description.toLocaleLowerCase('bg').split(/\s+/).filter(Boolean)
  for (const i of rowsFor(doc, l)) {
    const row = doc.rows[i], name = descriptionOn(doc.words[i], words)
    if (!name) continue
    const tail = cut(row.slice(name.end)), before = row.slice(0, name.start)
    const next = doc.rows[i + 1] ?? ''
    out.push({ tail, row, before, next })
    const goesOn = descriptionOn(doc.words[i + 1] ?? [], words)
    const rest = goesOn ? cut(next.slice(goesOn.end)) : next
    // The next row belongs to this line when it holds no words of its own beyond a unit or a currency.
    if (/\d/.test(rest) && !/\p{L}{4,}/u.test(rest)) out.push({ tail: `${tail} ${rest}`, row: `${row} ${next}`, before, next: doc.rows[i + 2] ?? '' })
  }
  return out
}

/** Which tokens are the line's price and value, by the order of the head and by how a price is printed. */
function placed(tokens: Token[], l: PrintedLine, head: Concept[] | null) {
  const order: Concept[] = head?.map((c): Concept => (c === 'vatPrice' && !head.includes('price') ? 'price' : c === 'netPrice' ? 'discount' : c)) ?? []
  /** As the head has them; a column it does not name is taken to stand where it usually does. */
  const before = (a: Concept, b: Concept) => !order.includes(a) || !order.includes(b) || order.indexOf(a) < order.lastIndexOf(b)
  const value = tokens.findLastIndex(t => near(t.n, Math.abs(l.stated)))
  if (value < 0) return null
  let prices = tokens.map((t, i) => ({ t, i })).filter(({ t, i }) => i !== value && near(t.n, Math.abs(l.unitPrice)))
  const most = Math.max(...prices.map(p => p.t.decimals))
  prices = prices.filter(p => p.t.decimals === most)
  if (!prices.length) return null
  // 10 × 10: the first of the two is the quantity, unless it stands before the description.
  const second = near(l.quantity, l.unitPrice) && prices.length > 1 && before('qty', 'price')
  const price = (second ? prices[1] : head && !before('price', 'discount') ? prices.at(-1)! : prices[0]).i
  const quantity = tokens.findIndex((t, i) => i !== price && i !== value && near(t.n, Math.abs(l.quantity))
    && (!before('qty', 'price') || i < price))
  return { price, value, quantity }
}

/** Does `x`, printed as a discount or as the price after it, turn quantity × price into the line's value? */
function gives(l: PrintedLine, { n: x, decimals, percent }: Token, tolerance: number): boolean {
  const q = Math.abs(l.quantity), p = Math.abs(l.unitPrice), stated = Math.abs(l.stated)
  const gross = q * p
  if (!(x > 0)) return false
  // „33.33" is a third, rounded; „20" is twenty.
  const rounded = decimals >= 2 ? (gross * halfDigit(x)) / 100 : 0
  if (x < 100 && Math.abs(gross * (1 - x / 100) - stated) <= tolerance + rounded) return true
  // An amount is printed as money; a bare „10" beside a price that is rounded could be either.
  return !percent && decimals >= 2 && (Math.abs(gross - x - stated) <= tolerance
    || (x < p && (Math.abs(q * x - stated) <= tolerance + q * halfDigit(x) || Math.abs(q * (p - x) - stated) <= tolerance + q * halfDigit(x))))
}

/** Is there a discount at the discount's own place on this row? */
function discountAt(tokens: Token[], l: PrintedLine, head: Concept[] | null, tolerance: number, quantityBefore: boolean): boolean {
  const at = placed(tokens, l, head)
  // The row must print what the reader read: a quantity it does not hold is a misread one, not a discount.
  if (!at || (at.quantity < 0 && !quantityBefore)) return false
  const columns = head ? head.map((c, i) => ({ c, i })).filter(({ c }) => c === 'discount' || c === 'netPrice') : []
  if (head && !columns.length) return false
  const taken = new Set([at.price, at.value, at.quantity])
  // The VAT rate stands on the row too. One token of it is not a discount; a second one may be.
  if (!head || head.includes('vat')) {
    const rates = tokens.map((t, i) => ({ t, i })).filter(({ t, i }) => !taken.has(i) && near(t.n, l.vatRate))
    const vatFirst = !!head && head.indexOf('vat') < columns[0].i
    if (rates.length) taken.add((vatFirst ? rates[0] : rates.at(-1)!).i)
  }
  const free = tokens.map((t, i) => ({ ...t, i })).filter(t => !taken.has(t.i))
  if (!head) return free.some(t => t.percent && gives(l, t, tolerance))
  const price = head.indexOf('price') >= 0 ? head.indexOf('price') : head.indexOf('vatPrice')
  const value = head.lastIndexOf('value')
  const inPlace = columns.map(({ i }) => free.filter(t => (t.i > at.price) === (i > price) && (t.i > at.value) === (i > value)))
  if (inPlace.some(ts => ts.some(t => gives(l, t, tolerance)))) return true
  // Two discounts, one on what the other left, or added up.
  const gross = Math.abs(l.quantity * l.unitPrice)
  return columns.length > 1 && inPlace[0].some(a => inPlace[1].some(b => b.i > a.i && a.n < 100 && b.n < 100 && a.n > 0 && b.n > 0
    && [(1 - a.n / 100) * (1 - b.n / 100), 1 - (a.n + b.n) / 100].some(f => Math.abs(gross * f - Math.abs(l.stated)) <= tolerance)))
}

const PACK = [
  /(?<!\p{L})(?:оп(?:\.|(?!\p{L}))|опак\p{L}*|пакет\p{L}*|кутия|pack|box|vpe)\s*(?:x|х|от|по|of|à|\/)?\s*(\d+)(?![.,]?\d)/giu,
  /(?<![\d.,])(\d+)\s*(?:бр\.?|pcs|st\.?)?\s*\/\s*(?:оп|пак|кут|pack|box)/giu,
]

/** The price is for a hundred, or for a pack, and the text says for how many. */
function pricedPer(doc: DocumentText, l: PrintedLine, row: string, tail: string, tolerance: number): boolean {
  const gross = Math.abs(l.quantity * l.unitPrice), stated = Math.abs(l.stated)
  const own = /(?:\/|(?<!\p{L})(?:за|per|pro|je))\s*(10{1,3})(?!\d)/iu.exec(tail)
  const packs = PACK.flatMap(re => [...row.matchAll(re)].map(m => Number(m[1])))
  return [doc.pricePer, own ? Number(own[1]) : null, ...packs].some(k => !!k && k > 1 && Math.abs(gross / k - stated) <= 0.01 + tolerance / k)
    || packs.some(k => k > 1 && Math.abs(gross * k - stated) <= 0.01 + tolerance * k)
}

/** Does the document's text say why quantity × price is not this line's value? */
export function lineExplained(doc: DocumentText, l: PrintedLine, tolerance: number): boolean {
  const withoutVat = (n: number) => Math.abs(n) / (1 + l.vatRate / 100)
  return figuresOf(doc, l).some(({ tail, row, before, next }) => {
    const quantityBefore = readings(before).some(ts => ts.some(t => near(t.n, Math.abs(l.quantity))))
    return readings(tail).some((tokens) => {
      if ([...doc.heads, null].some(h => discountAt(tokens, l, h, tolerance, quantityBefore))) return true
      const at = placed(tokens, l, null)
      if (!at || (at.quantity < 0 && !quantityBefore)) return false
      if (pricedPer(doc, l, row, tail, tolerance)) return true
      // A price with VAT beside a net value. Where the net price has a column too, it must be on the row as well.
      if (l.vatRate > 0 && Math.abs(withoutVat(l.quantity * l.unitPrice) - Math.abs(l.stated)) <= tolerance
        && doc.heads.some(h => h.includes('vatPrice') && (!h.includes('price') || tokens.some(t => Math.abs(t.n - withoutVat(l.unitPrice)) <= 0.0051)))) return true
      // The discount on a row of its own, under the line.
      return DISCOUNTS.some(re => named([next], re).some(t => gives(l, t, tolerance)))
    })
  })
}

/** The numbers printed after a word on its row. The first such word has all of them: a row is read once, however many it holds. */
function named(rows: string[], word: RegExp, most = Infinity): Token[] {
  return rows.flatMap((row) => {
    word.lastIndex = 0
    const m = word.exec(row)
    if (!m) return []
    const read = readings(row), from = m.index + m[0].length
    return Math.min(...read.map(ts => ts.length)) > most ? [] : read.flat().filter(t => t.at >= from)
  })
}

/** A row of a table holds more figures than this: a product called „Опаковка", with its quantity, price and value. */
const CHARGE_FIGURES = 2
/** The amounts tried of each kind, and the nothing: every pair of them with every third is one sum. */
const AMOUNTS = 20

/** What the text takes off the sum of the lines, or adds to it, before the net: each amount after its own word. Null: it does not explain the net. */
export function sumParts(doc: DocumentText, sum: number, net: number, tolerance: number): { discount: number; advance: number; charge: number } | null {
  const total = Math.abs(sum)
  const money = (word: RegExp, most?: number) => named(doc.rows, word, most).filter(t => !t.percent && (t.decimals === 2 || (t.currency && !t.decimals)) && t.n > 0).map(t => t.n)
  const discounts = DISCOUNTS.flatMap(re => named(doc.rows, re)).filter(t => t.n > 0 && (t.percent || t.decimals === 2)).map(t => (t.percent ? (total * t.n) / 100 : t.n))
  const some = (ns: number[]) => [0, ...new Set(ns)].slice(0, AMOUNTS + 1)
  const advances = some(money(ADVANCE)), charges = some(money(CHARGE, CHARGE_FIGURES))
  for (const discount of some(discounts)) for (const advance of advances) for (const charge of charges) {
    if ((discount || advance || charge) && Math.abs(total - discount - advance + charge - Math.abs(net)) <= tolerance) return { discount, advance, charge }
  }
  return null
}
export const sumExplained = (doc: DocumentText, sum: number, net: number, tolerance: number): boolean => !!sumParts(doc, sum, net, tolerance)

/** An advance taken off after the VAT: „Общо 120.00, приспаднат аванс 50.00, за плащане 70.00". */
export function advanceExplains(doc: DocumentText, off: number, tolerance: number): boolean {
  return named(doc.rows, ADVANCE).some(t => t.decimals === 2 && Math.abs(t.n - off) <= tolerance)
}
