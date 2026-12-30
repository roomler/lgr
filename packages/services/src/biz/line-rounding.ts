import { documentRoundsLines, lineRoundingOf, ruleOfTotal } from 'config/line-rounding'
import { computePosTotals, fullPrecision, roundMoney } from 'config/pos-totals'
import { Invoice, Org } from 'db/models'
import { invoiceTotalsOf, wholeOf, type AmountLine, type AmountsBody } from './document-amounts.js'

/**
 * #1537: whether a document being made rounds each line to the cent before it sums them (`config/line-rounding`). The
 * org's setting for a new one; the corrected invoice's own rule for a note, so a full credit equals its invoice.
 */

/** The org's rule, read as stored: unset is no. */
export async function orgRoundsLines(orgId: unknown): Promise<boolean> {
  return lineRoundingOf(await Org.findById(orgId, { 'settings.invoicing.roundLines': 1 }).lean().exec())
}

/** The rule a new document starts from: the invoice's it corrects, else the org's. */
async function ruleFor(orgId: string, relatedInvoiceId: unknown): Promise<boolean> {
  if (!relatedInvoiceId) return orgRoundsLines(orgId)
  return documentRoundsLines(await Invoice.findOne({ _id: relatedInvoiceId, orgId }, { roundsLines: 1 }).lean().exec())
}

interface NewDocument extends AmountsBody { relatedInvoiceId?: unknown }

/*
 * ⚠ Only where the rule is to round does the sent total decide anything: a total that happens to be the rounded one
 * must not round a document of an org that does not (17.8952 at 20 %: a screen's 21.48 is still stored as 21.47).
 */

/** An invoice, a quote, a note or a bill: a total of neither rule is the paper's an importer sends, and stands.
 * A discount of the whole document is in its total, and belongs to neither rule (#1784). */
export async function newDocumentRounds(orgId: string, body: NewDocument): Promise<boolean> {
  if (!(await ruleFor(orgId, body.relatedInvoiceId))) return false
  return ruleOfTotal(true, body.total, r => invoiceTotalsOf(body.lines ?? [], r, wholeOf(body, r)).total, false)
}

/** A cash sale, at the till or in the back office: its total is checked against the rule's right after. */
export async function newSaleRounds(orgId: string, body: { total?: number; lines?: AmountLine[] }): Promise<boolean> {
  if (!(await orgRoundsLines(orgId))) return false
  return ruleOfTotal(true, body.total, r => computePosTotals(posLines(body.lines ?? []), r).total, true)
}

/** The lines as `computePosTotals` reads them. */
export function posLines(lines: ReadonlyArray<AmountLine>) {
  return lines.map(l => ({ quantity: Number(l.quantity) || 0, unitPrice: Number(l.unitPrice) || 0, taxRate: Number(l.taxRate) || 0, discount: Number(l.discount) || 0 }))
}

/** A stock note's line value: quantity × price, to the cent where the org rounds its lines. */
export const movementLineValue = (quantity: number, unitCost: number, rounds: boolean): number =>
  rounds ? roundMoney(fullPrecision(quantity * unitCost)) : quantity * unitCost

/** A stock note's total: its lines' values, summed. */
export const movementTotal = (lines: ReadonlyArray<{ totalCost: number }>, rounds: boolean): number => {
  const sum = lines.reduce((s, l) => s + l.totalCost, 0)
  return rounds ? roundMoney(sum) : sum
}

/**
 * A stock note's body as it is stored: where the org rounds its lines, their values and the total are the server's. A
 * note keeps no mark of its rule: the total it is sent with tells it, so one from before the setting, saved again as
 * it stands, keeps its figures, and so does an importer's.
 */
export async function withMovementAmounts<B extends { lines?: Array<{ quantity: number; unitCost: number; totalCost: number }>; totalAmount?: number }>(orgId: string, body: B): Promise<B> {
  if (!body.lines || !(await orgRoundsLines(orgId))) return body
  const valued = (rounds: boolean) => body.lines!.map(l => ({ ...l, totalCost: movementLineValue(l.quantity, l.unitCost, rounds) }))
  if (!ruleOfTotal(true, body.totalAmount, r => movementTotal(valued(r), r), false)) return body
  const lines = valued(true)
  return { ...body, lines, totalAmount: movementTotal(lines, true) }
}
