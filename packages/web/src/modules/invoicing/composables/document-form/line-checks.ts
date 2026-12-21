/**
 * #1485 (owner, 2026-12-21): what the form asks of its lines before it saves, issues or converts a document we issue
 * (a sales invoice, an offer, a proforma, a cash sale, a credit or a debit note): no line at quantity 0 or unit price
 * 0 (`config/zero-lines`, the rule the server holds too), and no row left blank. A blank row was dropped from what the
 * form sent; now it is a fault on its row, to fill in or delete. The last row while nothing is on it is the row the
 * form keeps for the next article, and is no line of the document.
 *
 * Where the org allows no line without an article (`settings.invoicing.allowTypedLines: false`), a row with a
 * description typed in and no article chosen is a fault too (`no_article`), and a blank row asks for an article only.
 *
 * The incoming documents are not asked: their lines are the supplier's, and a blank row there is still dropped.
 *
 * Pure (no Vue): `parts/line-checks.ts` puts it on the form, and `unit/zero-lines.test.ts` reads it.
 */
import { lineHasArticle, refusesZeroLines, zeroValueOf, type ZeroLineDoc, type ZeroValue } from 'config/zero-lines'

/** What is wrong with a row of the form. */
export type FormLineProblem = ZeroValue | 'empty' | 'no_article'

interface FormLineLike {
  productId?: unknown
  description?: unknown
  quantity?: unknown
  unitPrice?: unknown
}

/** A row that says what it is: an article, or a description typed in. */
const named = (l: FormLineLike): boolean => !!l.productId || !!String(l.description ?? '').trim()

/** The quantity a new row starts with (`parts/state#emptyLine`): 1, or none yet. */
const startingQuantity = (q: unknown): boolean => q === undefined || q === null || Number(q) === 1

/**
 * Whether row `i` is the form's last row with nothing on it: the row for the next article, never sent. A quantity or a
 * price typed on it makes it a row somebody began, and a fault while it names nothing.
 */
export function isEntryRow(lines: ReadonlyArray<FormLineLike>, i: number): boolean {
  const l = lines[i]
  return !!l && i === lines.length - 1 && !named(l) && !Number(l.unitPrice) && startingQuantity(l.quantity)
}

/**
 * Each faulty row of `lines` by its index, or an empty map when the document is not asked or every row is fine.
 * `blankRows: false` where the form shows only its article rows (the cash sale's terminal): a row it does not show is
 * not one the person could fill in or delete. `typedLines: false` where the org allows no line without an article.
 */
export function formLineProblems(
  doc: ZeroLineDoc,
  lines: ReadonlyArray<FormLineLike>,
  opts: { blankRows?: boolean; typedLines?: boolean } = {},
): Map<number, FormLineProblem> {
  const out = new Map<number, FormLineProblem>()
  if (!refusesZeroLines(doc)) return out
  lines.forEach((l, i) => {
    if (!named(l)) {
      if (opts.blankRows !== false && !isEntryRow(lines, i)) out.set(i, 'empty')
      return
    }
    if (opts.typedLines === false && !lineHasArticle(l)) {
      out.set(i, 'no_article')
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
  no_article: 'invoicing.lineRefusal.noArticle',
  zero_quantity: 'invoicing.lineRefusal.zeroQuantity',
  zero_price: 'invoicing.lineRefusal.zeroPrice',
}

/** The words of `problem`: a blank row asks for an article only where the org allows no typed line. */
export function lineProblemKey(problem: FormLineProblem, opts: { typedLines?: boolean } = {}): string {
  return problem === 'empty' && opts.typedLines === false ? 'invoicing.lineRefusal.emptyArticle' : LINE_PROBLEM_KEYS[problem]
}
