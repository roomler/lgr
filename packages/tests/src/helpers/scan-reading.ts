/**
 * What the reading of a scanned invoice says, held to what the paper says (FR-20 B33). The owner's rule of
 * 2026-12-22: a scan is held to its meaning, not to every character: on each platform the same supplier,
 * document number, dates, lines (name, quantity, unit price, total) and totals.
 *
 * The facts are found by fixed patterns, because the product drafts a scan with a model and CI has none.
 * ⚠ Every number is compared as it is written, so a digit, a decimal point or a sign that differs is always
 * a difference. Only the letters of a name have a tolerance ({@link sameName}). Never widen a pattern so
 * that it steps over a character it does not know: that is how a wrong amount would pass.
 *
 * Imports nothing: the release workflow runs it inside the cloud reader's image too.
 */

export interface ScanLine { code: string; name: string; unit: string; quantity: string; unitPrice: string; total: string }
export interface ScanFacts {
  number: string
  date: string
  due: string
  supplier: { name: string; eik: string }
  customer: { name: string; eik: string }
  lines: ScanLine[]
  net: string
  vat: string
  gross: string
  /** Every number of the page, in order: what no pattern above names (an address, a rate) is held too. */
  numbers: string[]
}

const NUM = String.raw`[-−–—+]?\d+(?:[.,]\d+)*`
/** Between two cells: spaces and the table's rule. Not a dash, which would be a sign. */
const GAP = String.raw`[\s|]+`

/** Every number in a text, with its sign and its separators. A dash inside a word is no sign. */
export function numbersOf(text: string): string[] {
  return text.match(new RegExp(String.raw`(?:(?<![\p{L}\d])[-−–—+]\s?)?\d+(?:[.,]\d+)*`, 'gu')) ?? []
}

/** The document in `fixtures/pdf-reading/`, as `scripts/make-scan-fixture.ts` prints it. */
export const PRINTED: ScanFacts = {
  number: '2000615345',
  date: '15.12.2026',
  due: '29.12.2026',
  supplier: { name: 'Примерен Търговец ООД', eik: '999999999' },
  customer: { name: 'Тестов Клиент ЕООД', eik: '888888888' },
  lines: [
    { code: '10455', name: 'Болт шестостенен DIN 933 M8x40 ЦЗ', unit: 'бр.', quantity: '200', unitPrice: '0.1250', total: '25.00' },
    { code: '20871', name: 'Гайка DIN 934 M8, неръждаема A2', unit: 'бр.', quantity: '200', unitPrice: '0.0750', total: '15.00' },
    { code: '31002', name: 'Шпилка с резба 1 м M10, клас 8.8', unit: 'м', quantity: '24', unitPrice: '2.5000', total: '60.00' },
  ],
  net: '100.00',
  vat: '20.00',
  gross: '120.00',
  numbers: [
    '2000615345', '15.12.2026', '29.12.2026', '999999999', '888888888', '12', '7',
    '1', '10455', '933', '8', '40', '200', '0.1250', '25.00',
    '2', '20871', '934', '8', '2', '200', '0.0750', '15.00',
    '3', '31002', '1', '10', '8.8', '24', '2.5000', '60.00',
    '100.00', '20', '20.00', '120.00', '0',
  ],
}

/** The facts a text states, an empty one where the text states none. */
export function readScanFacts(text: string): ScanFacts {
  const one = (pattern: string): string[] => (text.match(new RegExp(pattern, 'mu')) ?? []).slice(1)
  const [number = ''] = one(String.raw`^ФАКТУРА\s+\S{1,2}\s+(${NUM})\s*$`)
  const [date = '', due = ''] = one(String.raw`^Дата:\s*(${NUM})\s+г\.\s+Падеж:\s*(${NUM})\s+г\.`)
  const [supplier = '', customer = ''] = one(String.raw`^(.*\sООД)\s+(.*\sЕООД)\s*$`)
  const [supplierEik = '', customerEik = ''] = one(String.raw`^ЕИК\s+(${NUM})\s+ЕИК\s+(${NUM})\s*$`)
  const row = new RegExp(String.raw`^[\s|]*${NUM}${GAP}(${NUM})${GAP}(.+?)${GAP}(бр\.?|м\.?)${GAP}(${NUM})${GAP}(${NUM})${GAP}(${NUM})[\s|]*$`, 'gmu')
  return {
    number, date, due,
    supplier: { name: supplier, eik: supplierEik },
    customer: { name: customer, eik: customerEik },
    lines: [...text.matchAll(row)].map(([, code, name, unit, quantity, unitPrice, total]) => ({ code, name, unit, quantity, unitPrice, total })),
    net: one(String.raw`^Данъчна\s+основа:\s*(${NUM})\s`)[0] ?? '',
    // What stands between the rate and the colon is a sign the Bulgarian data does not know well.
    vat: one(String.raw`^ДДС\s[^:\n]*:\s*(${NUM})\s`)[0] ?? '',
    gross: one(String.raw`^Сума\s+за\s+плащане:\s*(${NUM})\s`)[0] ?? '',
    numbers: numbersOf(text),
  }
}

/** The share of a name's letters that may be read as others: a Bulgarian reader meets Latin letters (DIN). */
export const NAME_TOLERANCE = 0.15

const LATIN = 'ABCEHKMOPTXaceopxy'
const CYRILLIC = 'АВСЕНКМОРТХасеорху'
const fold = (s: string) => [...s.replace(/\s+/g, ' ').trim()].map(c => (LATIN.includes(c) ? CYRILLIC[LATIN.indexOf(c)] : c)).join('')

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row[b.length]
}

/** Two readings of one name: every number in it the same, and at most {@link NAME_TOLERANCE} of its characters others. */
export function sameName(printed: string, read: string): boolean {
  if (numbersOf(printed).join(' ') !== numbersOf(read).join(' ')) return false
  return distance(fold(printed), fold(read)) <= Math.floor(printed.length * NAME_TOLERANCE)
}

const unit = (u: string) => u.replace(/\.$/, '')

/** Each fact the text states otherwise than the paper, in words. Empty: the scan is read right. */
export function scanDifferences(printed: ScanFacts, text: string, opts: { withoutTable?: boolean } = {}): string[] {
  const read = readScanFacts(text)
  const out: string[] = []
  const exact = (what: string, a: string, b: string) => { if (a !== b) out.push(`${what}: ${a} is read as ${b || 'nothing'}`) }
  const name = (what: string, a: string, b: string) => { if (!sameName(a, b)) out.push(`${what}: ${a} is read as ${b || 'nothing'}`) }
  exact('number', printed.number, read.number)
  exact('date', printed.date, read.date)
  exact('due date', printed.due, read.due)
  for (const side of ['supplier', 'customer'] as const) {
    name(side, printed[side].name, read[side].name)
    exact(`${side} ЕИК`, printed[side].eik, read[side].eik)
  }
  for (const total of ['net', 'vat', 'gross'] as const) exact(total, printed[total], read[total])
  if (opts.withoutTable) return out
  exact('lines', String(printed.lines.length), String(read.lines.length))
  printed.lines.forEach((l, i) => {
    const r = read.lines[i]
    if (!r) return
    for (const k of ['code', 'quantity', 'unitPrice', 'total'] as const) exact(`line ${i + 1} ${k}`, l[k], r[k])
    exact(`line ${i + 1} unit`, unit(l.unit), unit(r.unit))
    name(`line ${i + 1} name`, l.name, r.name)
  })
  exact('every number', printed.numbers.join(' '), read.numbers.join(' '))
  return out
}
