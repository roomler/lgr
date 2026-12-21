import { refusesZeroLines, typedLineRefusal, typedLinesAllowedOf, zeroLineRefusal, type TypedLineRefusal, type ZeroLineDoc, type ZeroLineRefusal } from 'config/zero-lines'
import { Org } from 'db/models'

/**
 * #1485: what the lines of a document we issue are asked before it is saved, issued or converted (`config/zero-lines`):
 * a line without an article where the org allows none (`settings.invoicing.allowTypedLines: false`), then a line at
 * quantity 0 or unit price 0. Asked by createDocument, updateDocument (when lines are sent), sendDocument, convertQuote
 * and the conversion of a draft the Files app did not import (`doc-import/persist#convertDraftInvoice`).
 */

/** Whether the org lets its documents carry a line without an article. Read as stored: unset is yes. */
export async function orgAllowsTypedLines(orgId: unknown): Promise<boolean> {
  const org: any = await Org.findById(orgId, { 'settings.invoicing.allowTypedLines': 1 }).lean().exec()
  return typedLinesAllowedOf(org)
}

/** Why `lines` may not stand on `doc` in `orgId`, or null; `source` (a quote being converted) says whose lines. */
export async function lineRuleRefusal(
  orgId: unknown,
  doc: ZeroLineDoc,
  lines: ReadonlyArray<any> | undefined,
  source?: string,
): Promise<TypedLineRefusal | ZeroLineRefusal | null> {
  if (!refusesZeroLines(doc) || !Array.isArray(lines)) return null
  return typedLineRefusal(doc, lines, await orgAllowsTypedLines(orgId), source) ?? zeroLineRefusal(doc, lines, source)
}
