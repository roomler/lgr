/**
 * Whether a document rounds each line to the cent before it sums them (owner, 2026-12-22, #1537): "price * qty =
 * rounded on 2 decimals... and then sum of all line items should be sum of already rounded on 2 decimal line items...
 * sum with vat should also be rounded on 2 decimals after multiplying by the vat percentage".
 *
 * The org says so (`Org.settings.invoicing.roundLines`, unset is NO), and a document keeps the rule it was made with
 * (`Invoice.roundsLines`), so the setting moves no stored figure. A document that corrects or continues another (a
 * note, a converted quote, a cash sale's invoice) takes that one's rule: a full credit equals its invoice.
 *
 * ⚠ Only the line's NET is rounded (`pos-totals#lineNet`). Its VAT and gross are stored at full precision over that
 * net (1.21 at 20 %: 0.242 and 1.452), as every line's are (#1368), so they still add up to the document's VAT, to its
 * money per rate, and to what a receipt and a storno take of it.
 *
 * Import-pure: the forms, the till and the server read it.
 */

type OrgLike = { settings?: { invoicing?: { roundLines?: unknown } | null } | null } | null | undefined

/** The org's rule for a new document. Read as stored or through the model: unset is no. */
export const lineRoundingOf = (org: OrgLike): boolean => org?.settings?.invoicing?.roundLines === true

/** The rule a stored document was made with. A document from before #1537, or imported, has none: its lines are not rounded. */
export const documentRoundsLines = (doc: { roundsLines?: unknown } | null | undefined): boolean => doc?.roundsLines === true

/**
 * The rule the sender of a new document totalled it by, told by its total: `expected` (the org's, or the corrected
 * document's) where the total is that rule's, or none was sent; the other one where the total is only the other's, a
 * screen opened before the setting changed, so what a person read, and a customer paid, is what is stored. A total of
 * neither is `otherwise`'s: an importer sends the paper's.
 */
export function ruleOfTotal(expected: boolean, sent: unknown, totalBy: (rounds: boolean) => number, otherwise: boolean): boolean {
  if (sent === undefined || sent === null) return expected
  const matches = (rounds: boolean) => Math.abs(totalBy(rounds) - Number(sent)) < 0.005
  if (matches(expected)) return expected
  return matches(!expected) ? !expected : otherwise
}
