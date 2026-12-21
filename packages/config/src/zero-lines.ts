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
 * The same documents, on the same paths, refuse a line without an article where the org allows none
 * (`typedLineRefusal`, below: `422 line_without_article`).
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

/**
 * #1485 (owner, 2026-12-21): "Line item without article should be a per org config". A line with no article (a
 * description typed in, no `productId`) on the documents this rule holds for is the org's to allow:
 * `settings.invoicing.allowTypedLines`. UNSET reads as allowed, what every org did before; `false` refuses such a line
 * for every role, the Administrator's too (regal-pz and regal-sf, migration 0036). Where it is allowed, a typed line
 * still needs a role with `sales-docs.manual-price` for any price but one it already carries
 * (`services/biz/sales-lines#typedPriceRefusal`), and, like every line, a price that is not 0.
 */
export const TYPED_LINE_CODE = 'line_without_article'

/** Whether an org lets a document of ours carry a line without an article. Unset (most orgs) is yes. */
export function typedLinesAllowedOf(org: { settings?: { invoicing?: { allowTypedLines?: unknown } | null } | null } | null | undefined): boolean {
  return org?.settings?.invoicing?.allowTypedLines !== false
}

/** The line's article as a request, a stored document or the form holds it (`productId`, or the older `product`). */
export function lineHasArticle(line: { productId?: unknown; product?: unknown } | null | undefined): boolean {
  const id = line?.productId ?? line?.product
  return id !== undefined && id !== null && String(id) !== ''
}

export interface TypedLineRefusal {
  code: typeof TYPED_LINE_CODE
  lines: Array<{ line: number; problem: 'no_article' }>
  message: string
}

/**
 * Why `lines` may not stand on `doc` in an org that allows no typed line (`allowed: false`), or null: every line
 * without an article, each by its number. The same documents as the zero rule (`refusesZeroLines`).
 */
export function typedLineRefusal(doc: ZeroLineDoc, lines: ReadonlyArray<any> | undefined, allowed: boolean, source?: string): TypedLineRefusal | null {
  if (allowed || !refusesZeroLines(doc) || !Array.isArray(lines)) return null
  const bad: Array<{ line: number; problem: 'no_article' }> = []
  lines.forEach((l, i) => {
    if (!lineHasArticle(l)) bad.push({ line: i + 1, problem: 'no_article' })
  })
  if (!bad.length) return null
  const said = bad.map(b => `Line ${b.line}: no article chosen`).join('; ')
  const rule = 'This organization takes only articles of its catalogue on a sales document'
  const message = source
    ? `${source}: ${said}. ${rule}: correct ${source} first, then try again.`
    : `${said}. ${rule}: choose the article, or delete the line.`
  return { code: TYPED_LINE_CODE, lines: bad, message }
}
