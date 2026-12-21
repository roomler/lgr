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
 * A credit or debit note may carry the lines of the invoice it corrects as they were, and so may a number clash's
 * re-issue (`opts.originals`, `config/zero-lines#lineProblemsOf`): only the lines added to it are asked.
 *
 * The incoming documents are not asked: their lines are the supplier's, and a blank row there is still dropped.
 *
 * Pure (no Vue): `parts/line-checks.ts` puts it on the form, and `unit/zero-lines.test.ts` reads it.
 */
import { TYPED_LINE_CODE, ZERO_LINE_CODE, lineProblemsOf, refusesZeroLines, type LineProblem, type ZeroLineDoc } from 'config/zero-lines'

/** What is wrong with a row of the form. */
export type FormLineProblem = LineProblem | 'empty'

interface FormLineLike {
  productId?: unknown
  description?: unknown
  quantity?: unknown
  unitPrice?: unknown
}

/** A row that says what it is: an article, or a description typed in. */
const named = (l: FormLineLike): boolean => !!l.productId || !!String(l.description ?? '').trim()

/** The quantity a new row starts with (`parts/state#emptyLine`): 1, or none yet (a cleared field holds ''). */
const startingQuantity = (q: unknown): boolean => q === undefined || q === null || q === '' || Number(q) === 1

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
 * `originals`: the lines of the invoice the document corrects. A row with two faults is marked with the first.
 */
export function formLineProblems(
  doc: ZeroLineDoc,
  lines: ReadonlyArray<FormLineLike>,
  opts: { blankRows?: boolean; typedLines?: boolean; originals?: ReadonlyArray<any> | null } = {},
): Map<number, FormLineProblem> {
  const out = new Map<number, FormLineProblem>()
  if (!refusesZeroLines(doc)) return out
  lines.forEach((l, i) => {
    if (!named(l)) {
      if (opts.blankRows !== false && !isEntryRow(lines, i)) out.set(i, 'empty')
      return
    }
    const [problem] = lineProblemsOf(l, { typedLines: opts.typedLines, originals: opts.originals })
    if (problem) out.set(i, problem)
  })
  return out
}

/**
 * The rows of the form a refusal of the server names, each with its first fault, or null when the refusal is not about
 * the lines. The server counts the lines it was sent, so a row with nothing on it, which is not sent, is passed over.
 */
export function refusedRows(data: any, lines: ReadonlyArray<FormLineLike>): Map<number, FormLineProblem> | null {
  if ((data?.code !== TYPED_LINE_CODE && data?.code !== ZERO_LINE_CODE) || !Array.isArray(data.lines)) return null
  const sent = lines.flatMap((l, i) => (named(l) ? [i] : []))
  const out = new Map<number, FormLineProblem>()
  for (const { line, problem } of data.lines) {
    const i = sent[line - 1]
    if (i !== undefined && problem in LINE_PROBLEM_KEYS && !out.has(i)) out.set(i, problem)
  }
  return out.size ? out : null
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
