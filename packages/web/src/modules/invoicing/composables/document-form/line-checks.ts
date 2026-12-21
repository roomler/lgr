/**
 * #1485 (owner, 2026-12-21): what the form asks of its lines before it saves, issues or converts a document we issue
 * (a sales invoice, an offer, a proforma, a cash sale, a credit or a debit note): no line at quantity 0 or unit price
 * 0 (`config/zero-lines`, the rule the server holds too), and no row left blank. A blank row was dropped from what the
 * form sent; now it is a fault on its row, to fill in or delete. The last row while nothing is on it is the row the
 * form keeps for the next article, and is no line of the document.
 *
 * The incoming documents are not asked: their lines are the supplier's, and a blank row there is still dropped.
 *
 * Pure (no Vue): `parts/line-checks.ts` puts it on the form, and `unit/zero-lines.test.ts` reads it.
 */
import { refusesZeroLines, zeroValueOf, type ZeroLineDoc, type ZeroValue } from 'config/zero-lines'

/** What is wrong with a row of the form. */
export type FormLineProblem = ZeroValue | 'empty'

interface FormLineLike {
  productId?: unknown
  description?: unknown
  quantity?: unknown
  unitPrice?: unknown
}

/** A row that says what it is: an article, or a description typed in. */
const named = (l: FormLineLike): boolean => !!l.productId || !!String(l.description ?? '').trim()

/** Whether row `i` is the form's last row with nothing on it: the row for the next article, never sent. */
export function isEntryRow(lines: ReadonlyArray<FormLineLike>, i: number): boolean {
  const l = lines[i]
  return !!l && i === lines.length - 1 && !named(l) && !Number(l.unitPrice)
}

/**
 * Each faulty row of `lines` by its index, or an empty map when the document is not asked or every row is fine.
 * `blankRows: false` where the form shows only its article rows (the cash sale's terminal): a row it does not show is
 * not one the person could fill in or delete.
 */
export function formLineProblems(
  doc: ZeroLineDoc,
  lines: ReadonlyArray<FormLineLike>,
  opts: { blankRows?: boolean } = {},
): Map<number, FormLineProblem> {
  const out = new Map<number, FormLineProblem>()
  if (!refusesZeroLines(doc)) return out
  lines.forEach((l, i) => {
    if (!named(l)) {
      if (opts.blankRows !== false && !isEntryRow(lines, i)) out.set(i, 'empty')
      return
    }
    const zero = zeroValueOf(l)
    if (zero) out.set(i, zero)
  })
  return out
}

/** The words of each fault, said on its row (`invoicing.lineRefusal.*`). */
export const LINE_PROBLEM_KEYS: Record<FormLineProblem, string> = {
  empty: 'invoicing.lineRefusal.empty',
  zero_quantity: 'invoicing.lineRefusal.zeroQuantity',
  zero_price: 'invoicing.lineRefusal.zeroPrice',
}
