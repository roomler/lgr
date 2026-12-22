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
/** Between two cells: spaces, and what the reader makes of specks. Never a letter, a figure, a separator or a sign. */
const GAP = String.raw`[^\p{L}\d.,\-−–—+\n]+`

/** Every number in a text, with its separators and any dash before it: one that the paper does not have is a sign. */
export function numbersOf(text: string): string[] {
  return text.match(new RegExp(String.raw`(?:[-−–—+]\s?)?\d+(?:[.,]\d+)*`, 'g')) ?? []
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

/** Every number of a page as the generator prints it: the header with its two addresses, the rows, the totals. */
const printed = (f: Omit<ScanFacts, 'numbers'>, addresses: string[]): ScanFacts => ({
  ...f,
  numbers: [
    f.number, f.date, f.due, f.supplier.eik, f.customer.eik, ...addresses,
    ...f.lines.flatMap((l, i) => [String(i + 1), ...numbersOf(l.code), ...numbersOf(l.name), l.quantity, l.unitPrice, l.total]),
    f.net, '20', f.vat, f.gross, '0',
  ],
})

/**
 * `invoice-scan-grid.pdf` (#1529): small print, every cell boxed, the totals too, a shaded header, a page that
 * lies askew. Decimal commas, codes with a dash, a returned item with a minus.
 */
export const PRINTED_GRID = printed({
  number: '0000048127',
  date: '03.11.2026',
  due: '17.11.2026',
  supplier: { name: 'Железария Образец ООД', eik: '777777770' },
  customer: { name: 'Пробен Магазин ЕООД', eik: '666666660' },
  lines: [
    { code: '10-455', name: 'Винт за дърво 4,5х60 жълт', unit: 'бр.', quantity: '1000', unitPrice: '0,0480', total: '48,00' },
    { code: '10-461', name: 'Дюбел универсален 8х50', unit: 'бр.', quantity: '500', unitPrice: '0,0360', total: '18,00' },
    { code: '20-118', name: 'Метър сгъваем 2 м, дървен', unit: 'бр.', quantity: '12', unitPrice: '4,2500', total: '51,00' },
    { code: '20-307', name: 'Въже полипропилен 6 мм', unit: 'м', quantity: '150', unitPrice: '0,3200', total: '48,00' },
    { code: '31-002', name: 'Катинар месингов 40 мм', unit: 'бр.', quantity: '6', unitPrice: '7,9000', total: '47,40' },
    { code: '31-044', name: 'Панта за врата 100 мм, лява', unit: 'бр.', quantity: '24', unitPrice: '1,1500', total: '27,60' },
    { code: '45-910', name: 'Върната опаковка, палет', unit: 'бр.', quantity: '-4', unitPrice: '10,0000', total: '-40,00' },
  ],
  net: '200,00',
  vat: '40,00',
  gross: '240,00',
}, ['5', '31'])

/** `invoice-scan-lines.pdf` (#1529): lines across only, every other row shaded, a discount with a minus, the total underlined. */
export const PRINTED_LINES = printed({
  number: '1000203964',
  date: '22.10.2026',
  due: '05.11.2026',
  supplier: { name: 'Склад Макет ООД', eik: '555555550' },
  customer: { name: 'Измислена Къща ЕООД', eik: '444444440' },
  lines: [
    { code: '70433', name: 'Боя за стени бяла 15 л', unit: 'бр.', quantity: '3', unitPrice: '41.5000', total: '124.50' },
    { code: '70518', name: 'Грунд дълбокопроникващ 5 л', unit: 'бр.', quantity: '6', unitPrice: '12.2500', total: '73.50' },
    { code: '81290', name: 'Четка плоска 70 мм', unit: 'бр.', quantity: '20', unitPrice: '2.1000', total: '42.00' },
    { code: '81377', name: 'Тиксо хартиено 48 мм', unit: 'бр.', quantity: '36', unitPrice: '1.2500', total: '45.00' },
    { code: '93006', name: 'Отстъпка по договор', unit: 'бр.', quantity: '-1', unitPrice: '35.0000', total: '-35.00' },
  ],
  net: '250.00',
  vat: '50.00',
  gross: '300.00',
}, ['18', '44'])

/** The scans of `fixtures/pdf-reading/` and what is printed on each. */
export const SCANS: Record<string, ScanFacts> = {
  'invoice-scan-no-rules': PRINTED,
  'invoice-scan-clean': PRINTED,
  'invoice-scan': PRINTED,
  'invoice-scan-grid': PRINTED_GRID,
  'invoice-scan-lines': PRINTED_LINES,
}

/** The facts a text states, an empty one where the text states none. */
export function readScanFacts(text: string): ScanFacts {
  const one = (pattern: string): string[] => (text.match(new RegExp(pattern, 'mu')) ?? []).slice(1)
  const [number = ''] = one(String.raw`^ФАКТУРА\s+\S{1,2}\s+(${NUM})\s*$`)
  const [date = '', due = ''] = one(String.raw`^Дата:\s*(${NUM})\s*г\.\s+Падеж:\s*(${NUM})\s*г\.`)
  const [supplier = '', customer = ''] = one(String.raw`^(.*\sООД)\s+(.*\sЕООД)\s*$`)
  const [supplierEik = '', customerEik = ''] = one(String.raw`^ЕИК\s+(${NUM})\s+ЕИК\s+(${NUM})\s*$`)
  const row = new RegExp(String.raw`^\S{1,2}${GAP}(${NUM}(?:[-−–—]\d+)*)${GAP}(.+?)${GAP}(бр\.?|м\.?)${GAP}(${NUM})${GAP}(${NUM})${GAP}(${NUM})\s*$`, 'gmu')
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

/** What a name's reading states otherwise: a number in it, or more than {@link NAME_TOLERANCE} of its characters. */
export function nameDifferences(printed: string, read: string): string[] {
  const [a, b] = [numbersOf(printed).join(' '), numbersOf(read).join(' ')]
  return [
    ...(a === b ? [] : [`numbers in the name: ${a} is read as ${b || 'nothing'}`]),
    ...(distance(fold(printed), fold(read)) <= Math.floor(printed.length * NAME_TOLERANCE) ? [] : [`name: ${printed} is read as ${read || 'nothing'}`]),
  ]
}

/** Each number of the page that is lost, and each that is not on the paper, by the longest run both share. */
function numberDifferences(a: string[], b: string[]): string[] {
  const common = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) common[i][j] = a[i] === b[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1])
  const out: string[] = []
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    if (i < a.length && j < b.length && a[i] === b[j]) { i++; j++ }
    else if (j >= b.length || (i < a.length && common[i + 1][j] >= common[i][j + 1])) out.push(`number ${i + 1} of the page, ${a[i++]}, is not read`)
    else out.push(`${b[j++]} is read after number ${i} of the page, and is not on it`)
  }
  return out
}

const unit = (u: string) => u.replace(/\.$/, '')

/** Each fact the text states otherwise than the paper, in words. Empty: the scan is read right. */
export function scanDifferences(printed: ScanFacts, text: string): string[] {
  const read = readScanFacts(text)
  const out: string[] = []
  const exact = (what: string, a: string, b: string) => { if (a !== b) out.push(`${what}: ${a} is read as ${b || 'nothing'}`) }
  const name = (what: string, a: string, b: string) => { out.push(...nameDifferences(a, b).map(d => `${what} ${d}`)) }
  exact('number', printed.number, read.number)
  exact('date', printed.date, read.date)
  exact('due date', printed.due, read.due)
  for (const side of ['supplier', 'customer'] as const) {
    name(side, printed[side].name, read[side].name)
    exact(`${side} ЕИК`, printed[side].eik, read[side].eik)
  }
  for (const total of ['net', 'vat', 'gross'] as const) exact(total, printed[total], read[total])
  exact('lines', String(printed.lines.length), String(read.lines.length))
  printed.lines.forEach((l, i) => {
    const r = read.lines[i]
    if (!r) return
    for (const k of ['code', 'quantity', 'unitPrice', 'total'] as const) exact(`line ${i + 1} ${k}`, l[k], r[k])
    exact(`line ${i + 1} unit`, unit(l.unit), unit(r.unit))
    name(`line ${i + 1}`, l.name, r.name)
  })
  return [...out, ...numberDifferences(printed.numbers, read.numbers)]
}

/**
 * What another build of tesseract misreads where the cloud's does not, seen in CI on 2026-12-22 (#1529) and
 * written down one by one. ⚠ Never a code, a quantity, a price, a total, a document's number or an ЕИК:
 * `unit/scan-reading.test.ts` refuses one. That is a wrong amount in somebody's books, and stops the change.
 */
export const MISREAD_ELSEWHERE: Record<string, string[]> = {
  'invoice-scan-clean': [
    // Windows: both dates are right to the digit, but the "г." after the second is read as "гг", which the pattern does not take.
    'date: 15.12.2026 is read as nothing',
    'due date: 29.12.2026 is read as nothing',
    // Ubuntu 22.04: the space after "Гайка" is lost, one character past the tolerance.
    'line 2 name: Гайка DIN 934 M8, неръждаема A2 is read as ГайкаО!М 934 МВ, неръждаема А2',
  ],
  // Ubuntu 22.04: the per cent sign of "20 %".
  'invoice-scan': ['90 is read after number 33 of the page, and is not on it'],
  // Windows: the row's own number, 3, is read as "К)".
  'invoice-scan-grid': ['number 24 of the page, 3, is not read'],
}

/**
 * What a platform reads from a scan as neither the paper nor the cloud has it. Where the cloud itself
 * misreads a fact, a platform may state the paper's or the cloud's, and no third.
 */
export function differencesFromTheCloud(printed: ScanFacts, cloud: string, text: string): string[] {
  const known = new Set(scanDifferences(printed, cloud))
  return scanDifferences(printed, text).filter(d => !known.has(d))
}
