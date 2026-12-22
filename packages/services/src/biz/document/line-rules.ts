import { correctedInvoiceOf, lineArticleId, lineRefusal, refusesZeroLines, typedLinesAllowedOf, type CorrectingDoc, type LineRefusal } from 'config/zero-lines'
import { Org, Product } from 'db/models'
import { getRepos } from '../../context.js'
import { isCorrectable } from './document-checks.js'

/**
 * #1485: what the lines of a document we issue are asked before it is saved, issued or converted (`config/zero-lines`):
 * an article on each where the org allows no line without one (`settings.invoicing.allowTypedLines: false`), and neither
 * a quantity nor a unit price of 0. Asked by createDocument, updateDocument (when lines are sent), sendDocument,
 * convertQuote and the conversion of a draft the Files app did not import (`doc-import/persist#convertDraftInvoice`).
 */

/** Whether the org lets its documents carry a line without an article. Read as stored: unset is yes. */
export async function orgAllowsTypedLines(orgId: unknown): Promise<boolean> {
  const org: any = await Org.findById(orgId, { 'settings.invoicing.allowTypedLines': 1 }).lean().exec()
  return typedLinesAllowedOf(org)
}

const ARTICLE_ID = /^[0-9a-f]{24}$/i

/**
 * The lines of a create or a save, each naming its article where a document stores it: the routes also take an older
 * `product`, which the model has no field for, so a line that named its article there alone passed for one with an
 * article and was stored without. A `productId` that is given stands; a `product` that is no id names no article.
 */
export function articlesAsStored(lines: any[] | undefined): void {
  if (!Array.isArray(lines)) return
  for (const l of lines) {
    if (!l.productId && ARTICLE_ID.test(String(l.product ?? ''))) l.productId = l.product
    delete l.product
  }
}

/**
 * Which of `lines` name an article of the org, a deactivated one too. An id of another org's article, of none, or no id
 * at all is no article: a made-up `productId` passed for one. One query for the request.
 */
async function articlesOf(orgId: unknown, lines: ReadonlyArray<any>): Promise<(line: any) => boolean> {
  // Not `isValidObjectId`: it takes any 12 characters.
  const ids = [...new Set(lines.map(lineArticleId).filter(id => ARTICLE_ID.test(id)))]
  const found = ids.length ? await Product.find({ orgId: String(orgId), _id: { $in: ids } }, { _id: 1 }).lean().exec() : []
  const known = new Set(found.map(p => String(p._id)))
  return line => known.has(lineArticleId(line).toLowerCase())
}

/**
 * The lines of the issued invoice `doc` corrects (a note's, or a number clash's re-issue), or none. A draft, a voided or
 * a cancelled invoice lends none: no note may correct it (`isCorrectable`).
 */
async function originalLinesOf(orgId: unknown, doc: CorrectingDoc): Promise<any[]> {
  const id = correctedInvoiceOf(doc)
  if (!id) return []
  const invoice: any = await getRepos().invoices.findByIdInOrg(id, String(orgId))
  return invoice?.type === 'invoice' && isCorrectable(invoice) ? invoice.lines ?? [] : []
}

/**
 * Why `lines` may not stand on `doc` in `orgId`, or null: every fault of every line in one answer. A line of the invoice
 * `doc` corrects may stand as it was there. `source` (a quote being converted) says whose lines they are.
 */
export async function lineRuleRefusal(
  orgId: unknown,
  doc: CorrectingDoc,
  lines: ReadonlyArray<any> | undefined,
  source?: string,
): Promise<LineRefusal | null> {
  if (!refusesZeroLines(doc) || !Array.isArray(lines)) return null
  const typedLines = await orgAllowsTypedLines(orgId)
  const rules = { typedLines, source, ...(typedLines ? {} : { hasArticle: await articlesOf(orgId, lines) }) }
  const refusal = lineRefusal(doc, lines, rules)
  // The corrected invoice is read only for a note that has something to excuse.
  return refusal && lineRefusal(doc, lines, { ...rules, originals: await originalLinesOf(orgId, doc) })
}
