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

/** The base totals an entry is stored with. */
export const baseTotals = (lines: readonly BalanceLine[]) => ({ totalDebit: sumOf(lines, 'baseDebit'), totalCredit: sumOf(lines, 'baseCredit') })
