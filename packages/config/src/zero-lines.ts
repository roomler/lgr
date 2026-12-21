/**
 * #1485 (owner, 2026-12-21): a line of a sales document with quantity 0 or unit price 0 is refused. A sales invoice, an
 * offer, a proforma, a cash sale, and a credit or a debit note we issue: none of them is saved, issued or converted with
 * such a line. A line below zero (an advance or a discount taken off) stays: only exactly 0 is refused.
 *
 * Out of the rule:
 *   - the incoming documents (a supplier bill, a purchase credit or debit note): their lines are the supplier's;
 *   - an invoice for a cash sale (`cashSaleRef`): its lines are the sale's, as its receipt printed them (#171);
 *   - the till's own sale, the importers and the copies of a whole org, which never reach the routes that ask.
 *
 * The routes answer `422 { code: 'line_zero_value', lines: [{ line, problem }], message }`, `line` counted from 1 as
 * the form numbers its rows. The form asks the same before it sends, and marks each row on its line
 * (`web/.../document-form/line-checks.ts`), where a row left blank is a fault too, not dropped.
 *
 * Import-pure: the API's services and the web app read the same rule.
 */

/** The refusal's code. */
export const ZERO_LINE_CODE = 'line_zero_value'

/** What is wrong with a line: its quantity is 0, or its unit price is. */
export type ZeroValue = 'zero_quantity' | 'zero_price'

/** The document types the rule holds for, when we issue them. */
const RULED_TYPES: ReadonlySet<string> = new Set(['invoice', 'proforma', 'offer', 'credit_note', 'debit_note', 'cash_sale'])

/** What the rule reads of a document: a stored one, a request's body, or the form's config. */
export interface ZeroLineDoc {
  type?: string
  direction?: string
  cashSaleRef?: { cashSaleId?: unknown } | null
}

/** Whether a document of this kind refuses a line at 0. */
export function refusesZeroLines(doc: ZeroLineDoc): boolean {
  if (!doc.type || !RULED_TYPES.has(doc.type)) return false
  if (doc.cashSaleRef?.cashSaleId) return false
  return doc.type === 'cash_sale' || doc.direction === 'outgoing'
}

/** A figure as a request or the form holds it: missing, null and '' are 0; anything not a number is not. */
function figure(v: unknown): number {
  if (v === undefined || v === null || v === '') return 0
  return Number(v)
}

/** What is at 0 on `line`, the quantity before the price, or null. */
export function zeroValueOf(line: { quantity?: unknown; unitPrice?: unknown } | null | undefined): ZeroValue | null {
  if (figure(line?.quantity) === 0) return 'zero_quantity'
  if (figure(line?.unitPrice) === 0) return 'zero_price'
  return null
}

/** The words for one line, in the API's language (the web app says it in the reader's: `invoicing.lineRefusal.*`). */
export function zeroLineWords(line: number, problem: ZeroValue): string {
  return problem === 'zero_quantity' ? `Line ${line}: quantity cannot be 0` : `Line ${line}: unit price cannot be 0`
}

export interface ZeroLineRefusal {
  code: typeof ZERO_LINE_CODE
  lines: Array<{ line: number; problem: ZeroValue }>
  message: string
}

/**
 * Why `lines` may not stand on `doc`, or null. Every line at 0 is named, each by its number; `source` (a quote being
 * converted) says whose lines they are and what to do.
 */
export function zeroLineRefusal(doc: ZeroLineDoc, lines: ReadonlyArray<any> | undefined, source?: string): ZeroLineRefusal | null {
  if (!refusesZeroLines(doc) || !Array.isArray(lines)) return null
  const bad: Array<{ line: number; problem: ZeroValue }> = []
  lines.forEach((l, i) => {
    const problem = zeroValueOf(l)
    if (problem) bad.push({ line: i + 1, problem })
  })
  if (!bad.length) return null
  const said = bad.map(b => zeroLineWords(b.line, b.problem)).join('; ')
  const message = source ? `${source}: ${said}. Correct ${source} first, then try again.` : `${said}. Correct the line or delete it.`
  return { code: ZERO_LINE_CODE, lines: bad, message }
}
