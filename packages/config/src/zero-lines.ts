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
 * The same documents, on the same paths, refuse a line without an article where the org allows none (below).
 *
 * The routes answer one `422 { code, lines: [{ line, problem }], message }` with every faulty line and every fault on it
 * (`lineRefusal`), `line` counted from 1 as the form numbers its rows. The code is `line_without_article` when any line
 * has no article, else `line_zero_value`. The form asks the same before it sends, and marks each row on its line
 * (`web/.../document-form/line-checks.ts`), where a row left blank is a fault too, not dropped.
 *
 * A note, and a number clash's re-issue, may repeat the lines of the invoice they correct as they were
 * (`correctedInvoiceOf`, `isOriginalLine`), so a correction the law asks for is never blocked.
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

/** Everything at 0 on `line`, the quantity before the price. */
export function zeroValuesOf(line: { quantity?: unknown; unitPrice?: unknown } | null | undefined): ZeroValue[] {
  const out: ZeroValue[] = []
  if (figure(line?.quantity) === 0) out.push('zero_quantity')
  if (figure(line?.unitPrice) === 0) out.push('zero_price')
  return out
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

type LineArticle = { productId?: unknown } | null | undefined

/**
 * The id of the line's article, or ''. `productId` alone, the field a document stores: a request's older `product` is
 * put into it before the rule is asked (`document/line-rules#articlesAsStored`), and counts for nothing here.
 */
export function lineArticleId(line: LineArticle): string {
  const id = line?.productId
  return id ? String((id as { _id?: unknown })._id ?? id) : ''
}

/** Whether the line names an article. The server also asks that it is one of the org's (`document/line-rules`). */
export function lineHasArticle(line: LineArticle): boolean {
  return lineArticleId(line) !== ''
}

/** The marker a number clash's two drafts carry (`biz/number-clash.service`): the invoice they correct. */
const CLASH_MARKER = /^number_clash:([0-9a-f]{24})$/

/** What `correctedInvoiceOf` reads of a document. */
export interface CorrectingDoc extends ZeroLineDoc {
  relatedInvoiceId?: unknown
  stockSource?: { marker?: unknown; detectedBy?: unknown } | null
}

/**
 * The id of the issued invoice whose lines `doc` may repeat as they were, or null (owner, 2026-12-21: "A credit or debit
 * note for an issued invoice may carry that invoice's own lines as they were (a typed line, a 0-price line), so a
 * legally needed correction is never blocked. Lines added to the note that the invoice did not have still follow both
 * rules."): a note's `relatedInvoiceId`, and the invoice a number clash's re-issue was prepared from. That link is
 * `stockSource`, which no client writes: a create and a save drop it from the body.
 */
export function correctedInvoiceOf(doc: CorrectingDoc): string | null {
  if (doc.type === 'credit_note' || doc.type === 'debit_note') return doc.relatedInvoiceId ? String(doc.relatedInvoiceId) : null
  if (doc.type === 'invoice' && doc.stockSource?.detectedBy === 'number_clash') {
    return CLASH_MARKER.exec(String(doc.stockSource.marker ?? ''))?.[1] ?? null
  }
  return null
}

const words = (v: unknown): string => String(v ?? '').trim().replace(/\s+/g, ' ')

/**
 * Whether `line` is `original`, a line of the invoice being corrected: the same article (or both without one) and the
 * same description. Not the quantity, the price, the discount or the VAT: correcting those is what a note is for.
 */
export function isOriginalLine(line: any, original: any): boolean {
  return lineArticleId(line) === lineArticleId(original) && words(line?.description) === words(original?.description)
}

/** What is wrong with a line the rules refuse. */
export type LineProblem = ZeroValue | 'no_article'

export interface LineRules {
  /** `false` where the org allows no line without an article (`typedLinesAllowedOf`). */
  typedLines?: boolean
  /** Whether a line names an article. The server's asks the catalogue; the default, only that an id is there. */
  hasArticle?: (line: any) => boolean
  /** The lines of the invoice the document corrects (`correctedInvoiceOf`). */
  originals?: ReadonlyArray<any> | null
}

/**
 * Everything wrong with `line`, the missing article first. A line of the corrected invoice needs no article, and may be
 * at 0 where the invoice's was: its price of 0 comes along, a price or a quantity set to 0 on the note does not.
 */
export function lineProblemsOf(line: any, rules: LineRules = {}): LineProblem[] {
  const own = (rules.originals ?? []).filter(o => isOriginalLine(line, o))
  const out: LineProblem[] = []
  if (rules.typedLines === false && !(rules.hasArticle ?? lineHasArticle)(line) && !own.length) out.push('no_article')
  for (const zero of zeroValuesOf(line)) if (!own.some(o => zeroValuesOf(o).includes(zero))) out.push(zero)
  return out
}

/** The words of each fault, in the API's language (the web app says it in the reader's: `invoicing.lineRefusal.*`). */
const PROBLEM_WORDS: Record<LineProblem, string> = {
  no_article: 'no article chosen',
  zero_quantity: 'quantity cannot be 0',
  zero_price: 'unit price cannot be 0',
}

/** Whether an answer of the server is this rule's refusal of the lines, by its code. */
export function isLineRefusal(data: { code?: unknown } | null | undefined): boolean {
  return data?.code === TYPED_LINE_CODE || data?.code === ZERO_LINE_CODE
}

export interface LineRefusal {
  code: typeof TYPED_LINE_CODE | typeof ZERO_LINE_CODE
  /** One entry for each fault, in the order of the lines: a line with two faults is named twice. */
  lines: Array<{ line: number; problem: LineProblem }>
  message: string
}

/**
 * Why `lines` may not stand on `doc`, or null: every fault of every line, each line by its number. `source` (a quote
 * being converted) says whose lines they are and what to do.
 */
export function lineRefusal(doc: ZeroLineDoc, lines: ReadonlyArray<any> | undefined, rules: LineRules & { source?: string } = {}): LineRefusal | null {
  if (!refusesZeroLines(doc) || !Array.isArray(lines)) return null
  const bad = lines.flatMap((l, i) => lineProblemsOf(l, rules).map(problem => ({ line: i + 1, problem })))
  if (!bad.length) return null
  const said = bad.map(b => `Line ${b.line}: ${PROBLEM_WORDS[b.problem]}`).join('; ')
  const typed = bad.some(b => b.problem === 'no_article')
  const zero = bad.some(b => b.problem !== 'no_article')
  const { source } = rules
  const rule = 'This organization takes only articles of its catalogue on a sales document'
  const remedy = typed && zero ? 'choose the article, correct the line or delete it' : typed ? 'choose the article, or delete the line' : 'correct the line or delete it'
  const first = `correct ${source} first, then try again`
  const todo = source ? first : remedy
  const message = `${source ? `${source}: ` : ''}${said}. ${typed ? `${rule}: ${todo}` : todo.charAt(0).toUpperCase() + todo.slice(1)}.`
  return { code: typed ? TYPED_LINE_CODE : ZERO_LINE_CODE, lines: bad, message }
}
