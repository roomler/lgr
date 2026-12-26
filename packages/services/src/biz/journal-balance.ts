/**
 * #1535: a posted entry's debits equal its credits, in the document's currency and in the base one. The one rule, asked by
 * every path that makes a posted entry: the automatic postings (`auto-journal.service.ts#createPostingEntry`), a post by
 * hand (`accounting.service.ts#postJournalEntry`), the journal's own form, the books import and the shadow sales.
 *
 * A difference is one of two things. A ROUNDING one has a known source and a bound: figures rounded to the cent one by one
 * and then summed. It goes onto one line (`settleRounding`): the revenue or expense line of a document (LGR keeps no
 * rounding account), so the counterparty owes exactly the document's total. Anything past the bound is a figure that is
 * wrong, and is never spread away: the entry is not posted, and `balanceProblem` says what does not add up.
 */
import { roundMoney } from 'config/pos-totals'
import { documentLineAmounts, lineHasDiscount, type LineDocument, type LineTerms } from 'config/line-amounts'
import { documentRoundsLines } from 'config/line-rounding'

export interface BalanceLine {
  debit: number
  credit: number
  baseDebit: number
  baseCredit: number
  currency?: string
  exchangeRate?: number
}

/** Each figure rounded to the cent is off by at most half of one. */
export const HALF_CENT = 0.005
/** Binary noise over a bound that is itself a sum of cents. */
const NOISE = 1e-6

const sumOf = (lines: readonly BalanceLine[], field: 'debit' | 'credit' | 'baseDebit' | 'baseCredit') =>
  roundMoney(lines.reduce((sum, l) => sum + (Number(l[field]) || 0), 0))

/** The entry's currency, or null when its lines name several: their amounts then add up only in the base currency. */
function currencyOf(lines: readonly BalanceLine[]): string | null {
  const named = new Set(lines.map(l => l.currency || 'EUR'))
  return named.size === 1 ? [...named][0]! : null
}

/** Debits less credits, to the cent. `document` is 0 where the lines are in several currencies. */
export function differenceOf(lines: readonly BalanceLine[]): { document: number; base: number } {
  return {
    document: currencyOf(lines) === null ? 0 : roundMoney(sumOf(lines, 'debit') - sumOf(lines, 'credit')),
    base: roundMoney(sumOf(lines, 'baseDebit') - sumOf(lines, 'baseCredit')),
  }
}

/** The two sides of what does not add up: in the entry's currency, or in the base one where only that differs. */
export function sidesOf(lines: readonly BalanceLine[]): { debit: number; credit: number; currency: string; base: boolean } {
  const base = !differenceOf(lines).document
  return { debit: sumOf(lines, base ? 'baseDebit' : 'debit'), credit: sumOf(lines, base ? 'baseCredit' : 'credit'), currency: currencyOf(lines) ?? '', base }
}

/** What does not add up, in words, or null when the entry balances. */
export function balanceProblem(lines: readonly BalanceLine[]): string | null {
  const { document, base } = differenceOf(lines)
  const say = (debit: number, credit: number, unit: string) =>
    `The debits are ${debit.toFixed(2)} and the credits ${credit.toFixed(2)}${unit}: they differ by ${Math.abs(debit - credit).toFixed(2)}.`
  if (document) return say(sumOf(lines, 'debit'), sumOf(lines, 'credit'), ` ${currencyOf(lines)}`)
  if (base) return say(sumOf(lines, 'baseDebit'), sumOf(lines, 'baseCredit'), ' in the base currency')
  return null
}

/** Its base amount is rounded: converted at a rate, or from an amount with more than two decimals (a file's own). */
const isRounded = (l: BalanceLine) => (l.exchangeRate ?? 1) !== 1 || [l.debit, l.credit].some(v => Math.abs(v - roundMoney(v)) > 1e-9)

/** What rounding the base amounts line by line can leave between the two sides: half a cent for each line rounded. */
const conversionBound = (lines: readonly BalanceLine[]) => HALF_CENT * lines.filter(isRounded).length

/** The line with the largest amount: a cent distorts it least. */
function largestOf(lines: readonly BalanceLine[]): number {
  const size = (l: BalanceLine) => Math.max(Math.abs(l.baseDebit), Math.abs(l.baseCredit))
  return lines.reduce((best, l, i) => (size(l) > size(lines[best]!) ? i : best), 0)
}

/**
 * The lines with a rounding difference put onto one of them (`onto`, else the largest), or as they are when it is past
 * the bound. `bound` is the caller's, in the document's currency, for the figures it summed; what the conversion to the
 * base currency leaves has its own, and moves only the base amount.
 */
export function settleRounding<L extends BalanceLine>(lines: readonly L[], opts: { bound?: number; onto?: number } = {}): L[] {
  const out = lines.map(l => ({ ...l }))
  if (!out.length) return out
  const line = out[opts.onto !== undefined && opts.onto >= 0 ? opts.onto : largestOf(out)]!
  const onDebit = Math.abs(line.baseDebit) > Math.abs(line.baseCredit) || (!line.baseCredit && !!line.debit)
  // The side the line is on, moved by the difference; never to nothing, nor onto the other side.
  const moved = (amount: number, diff: number) => roundMoney(onDebit ? amount - diff : amount + diff)

  const { document } = differenceOf(out)
  if (document) {
    if (Math.abs(document) > (opts.bound ?? 0) + NOISE) return out
    const before = onDebit ? line.debit : line.credit
    const after = moved(before, document)
    if (after * before <= 0) return lines.map(l => ({ ...l }))
    const base = roundMoney(after * (line.exchangeRate ?? 1))
    if (onDebit) { line.debit = after; line.baseDebit = base } else { line.credit = after; line.baseCredit = base }
  }

  const { base } = differenceOf(out)
  if (base && Math.abs(base) <= conversionBound(out) + NOISE) {
    const before = onDebit ? line.baseDebit : line.baseCredit
    const after = moved(before, base)
    if (after * before > 0) { if (onDebit) line.baseDebit = after; else line.baseCredit = after }
  }
  return out
}

/** A line as an entry stores it, for the choice of the one that takes a cent. */
type NamedLine = BalanceLine & { accountId?: unknown; contactId?: unknown; description?: string }

/** The lines `auto-journal.service.ts` names for the counterparty, the money taken and the VAT. */
const OWED_OR_VAT = /^(Receivable|Payable|Clear receivable|Clear payable|POS Cash|POS Card|POS Other|Cash over\/short|Tax|POS Tax):/

/**
 * The line a cent goes onto: the largest that is neither the counterparty's (it owes exactly the document's total) nor
 * the VAT's (the VAT register reads it). Told by the line's contact, by its words, and by `notOnto`: the org's receivable,
 * payable and VAT accounts. An org that books its VAT on the revenue account itself has only the words to tell the two
 * apart, so where the accounts leave no line, a line named revenue or expense is it. Undefined: there is no such line.
 */
export function settlingLineOf(lines: readonly NamedLine[], notOnto: ReadonlySet<string>): number | undefined {
  const size = (i: number) => Math.max(Math.abs(lines[i]!.baseDebit), Math.abs(lines[i]!.baseCredit))
  const free = lines.flatMap((l, i) => (!l.contactId && !OWED_OR_VAT.test(l.description ?? '') ? [i] : []))
  const own = free.filter(i => !notOnto.has(String(lines[i]!.accountId)))
  const among = own.length ? own : free.filter(i => /^(Revenue|Expense|POS Revenue):/.test(lines[i]!.description ?? ''))
  return among.length ? among.reduce((best, i) => (size(i) > size(best) ? i : best)) : undefined
}

/** `diff` (debits less credits) taken off the line's own side, or false when that would leave nothing or cross over. */
function shift(line: BalanceLine, debit: 'debit' | 'baseDebit', credit: 'credit' | 'baseCredit', diff: number): boolean {
  const onDebit = Math.abs(line[debit]) > Math.abs(line[credit])
  const before = onDebit ? line[debit] : line[credit]
  const after = roundMoney(onDebit ? before - diff : before + diff)
  if (after * before <= 0) return false
  line[onDebit ? debit : credit] = after
  return true
}

/**
 * What rounding can have left in an automatic draft. In the base currency: the cent every post allowed, or what the
 * conversion leaves. In the document's: half a cent a line and that cent, at the rate, and half a cent a line for the
 * amounts themselves.
 */
export function draftBounds(lines: readonly BalanceLine[]): { base: number; document: number } {
  const rate = Math.min(...lines.map(l => Math.abs(l.exchangeRate ?? 1) || 1))
  const rounded = HALF_CENT * lines.length
  return { base: Math.max(0.01, conversionBound(lines)), document: (rounded + 0.01) / rate + rounded }
}

/**
 * An automatic draft as it is posted by hand. Until #1535 a draft kept its amounts unrounded and was balanced in the base
 * currency alone, a cent apart allowed. So: its amounts to the cent first; what the base is off by, a cent at most, onto
 * the line `onto`; then the document's amounts, onto the same line and without moving its base. A base that balances
 * says the document's own difference is rounding, however many units of a small currency a cent of the base is. Past
 * either bound (`draftBounds`), as it was.
 */
export function settleDraft<L extends BalanceLine>(lines: readonly L[], onto: number | undefined): L[] {
  const out = lines.map((l) => {
    const line = { ...l, debit: roundMoney(l.debit), credit: roundMoney(l.credit), baseDebit: roundMoney(l.baseDebit), baseCredit: roundMoney(l.baseCredit) }
    // At a rate of 1 the two are one figure, and the base one is what every report has read.
    if ((l.exchangeRate ?? 1) === 1) {
      if (Math.abs(line.debit - line.baseDebit) <= 0.01 + NOISE) line.debit = line.baseDebit
      if (Math.abs(line.credit - line.baseCredit) <= 0.01 + NOISE) line.credit = line.baseCredit
    }
    return line
  })
  const bounds = draftBounds(out)
  const asItWas = () => lines.map(l => ({ ...l }))
  const { base } = differenceOf(out)
  if (base) {
    if (onto === undefined || Math.abs(base) > bounds.base + NOISE || !shift(out[onto]!, 'baseDebit', 'baseCredit', base)) return asItWas()
    const line = out[onto]!
    if ((line.exchangeRate ?? 1) === 1) { line.debit = line.baseDebit; line.credit = line.baseCredit }
  }
  const { document } = differenceOf(out)
  if (document) {
    if (onto === undefined || Math.abs(document) > bounds.document + NOISE || !shift(out[onto]!, 'debit', 'credit', document)) return asItWas()
  }
  return out
}

/** What settling put onto a line, for the log: null when nothing was, or when the entry still does not balance. */
export function settledDifference(before: readonly BalanceLine[], after: readonly BalanceLine[]): { document: number; base: number } | null {
  const was = differenceOf(before)
  const is = differenceOf(after)
  return (was.document || was.base) && !is.document && !is.base ? was : null
}

/**
 * What rounding can leave between an invoice's lines and its total, in its currency.
 *
 * A document of full precision (#1368), or that rounds each line's net (#1537), says so: `roundsLines`, or a line with more
 * than two decimals. Its lines carry no rounding of their own; only the sums do, half a cent each: the entry's net and VAT,
 * and what the total is made of (the net, the discount and the VAT, or each rate's gross). A line of it whose stored figures
 * are not what its terms make was rounded on its own, and keeps its cent.
 * Any other (from before #1368, or read from a file) carries each line's net and VAT to the cent: a cent a line, and one more.
 */
export function documentBound(doc: LineDocument & { lines?: readonly (LineTerms & { lineTotal?: number; taxAmount?: number })[] }): number {
  const lines = doc.lines ?? []
  const wide = 2 * HALF_CENT * (lines.length + 1)
  const toTheCent = (v: number | undefined) => Math.abs((v || 0) - roundMoney(v || 0)) < 1e-9
  if (!documentRoundsLines(doc) && lines.every(l => toTheCent(l.lineTotal) && toTheCent(l.taxAmount))) return wide
  const known = lineHasDiscount(doc.type, doc.direction) !== null
  const roundedAlone = lines.filter((l) => {
    if (!toTheCent(l.lineTotal) || !toTheCent(l.taxAmount)) return false
    const own = documentLineAmounts(l, doc)
    return !known || Math.abs(own.gross - (l.lineTotal || 0)) > NOISE || Math.abs(own.tax - (l.taxAmount || 0)) > NOISE
  }).length
  const rates = new Set(lines.map(l => Number(l.taxRate) || 0)).size
  return Math.min(wide, HALF_CENT * (2 + Math.max(3, rates)) + 2 * HALF_CENT * roundedAlone)
}

/** The base totals an entry is stored with. */
export const baseTotals = (lines: readonly BalanceLine[]) => ({ totalDebit: sumOf(lines, 'baseDebit'), totalCredit: sumOf(lines, 'baseCredit') })
