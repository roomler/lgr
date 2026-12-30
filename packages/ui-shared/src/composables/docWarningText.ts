/**
 * #1530: the mappers write their warnings in English and the analysis keeps them so. This table says each in the reader's
 * language, also those of a document analysed long ago. `unit/doc-warning-text.test.ts` reads the mappers' own source:
 * a warning without a row here fails it. A text no row knows is shown as it is.
 */
type Row = [key: string, re: RegExp]

const N = String.raw`-?[\d.,]+`
const ROWS: Row[] = [
  ['direction', /^document is (?<is>outgoing|incoming), this page imports (?:outgoing|incoming) documents$/],
  ['directionGuess', /^could not confirm the org identity in the text — direction is a guess$/],
  ['numberNotInName', /^document number (?<number>.+) does not appear in the filename$/],
  ['numberNotInText', /^document number (?<number>.+) not found in the extracted text$/],
  ['numberTwice', /^document number (?<number>.+) appears on more than one file in this batch$/],
  ['orderGroup', /^supplier is not a group on this order$/],
  ['noRelated', /^the note does not name the document it corrects$/],
  ['noNumber', /^no document number found$/],
  ['noNumberStock', /^no document number — the idempotency marker/],
  ['noLines', /^no line items extracted$/],
  ['manyContacts', /^(?:partner: )?(?<n>\d+) contacts match „(?<name>.+)" by name and none of them exactly/],
  ['noPartner', /^the document names „(?<name>.+)" as partner and no contact matches/],
  ['warehouse', /^warehouse "(?<name>.+)" did not match any of yours — using the selected one$/],
  ['noWarehouse', /^no warehouse resolved — pick one before importing$/],
  ['freeText', /^(?<n>\d+) of (?<total>\d+) item\(s\) have no catalog match/],
  ['notInCatalog', /^(?<n>\d+) item\(s\) are not in the catalog/],
  ['negativeOut', /^(?<n>\d+) line\(s\) had a negative quantity — booked as a separate \S+ out of the warehouse$/],
  ['negativeIn', /^(?<n>\d+) line\(s\) had a negative quantity — booked as a separate \S+ into the warehouse$/],
  ['pricesApplied', /^this document delivers nothing — .*its prices are applied to (?<n>\d+) product\(s\)$/],
  ['pricesOnly', /^this document delivers nothing — /],
  ['noQuantity', /^(?<n>\d+) line\(s\) carry no quantity and were left out of the movement$/],
  ['wrapped', new RegExp(String.raw`^"(?<text>.+)": quantity (?<read>${N}) did not reconcile with the printed value(?: ${N})? — read as (?<quantity>${N}) `)],
  ['value', new RegExp(String.raw`^"(?<text>.+)": quantity (?<quantity>${N}) × price (?<price>${N}) = (?<expected>${N}) but the document prints (?<stated>${N}) — VERIFY`)],
  ['valueWithheld', new RegExp(String.raw`^"(?<text>.+)": quantity (?<quantity>${N}) does not give the value the document prints — VERIFY`)],
  // #1571: goods that come in and nobody states a price of, or the document says are free; the second is for a role that sees no costs.
  // What the import's answer says of goods it has booked already (`bill-costs.ts`).
  ['noCostBooked', /^"(?<text>.+)": neither the document nor the article states a price — it was booked at a cost of 0/],
  ['freeLineBooked', /^"(?<text>.+)": the document prints a value of 0 — it was booked at a cost of 0/],
  ['noCost', /^"(?<text>.+)": neither the document nor the article states a price — it will be booked at a cost of 0/],
  ['noCostWithheld', /^"(?<text>.+)": neither the document nor the article states a price — only a role that sees costs/],
  ['freeLine', /^"(?<text>.+)": the document prints a value of 0 — it will be booked at a cost of 0/],
  ['freeLineWithheld', /^"(?<text>.+)": its cost is a person's to confirm — only a role that sees costs/],
  // #1602: the average cost of an article that has one: moved far, or kept; each also as a role without costs is told it.
  ['costJump', new RegExp(String.raw`^"(?<text>.+)": the document's cost of (?<cost>${N}) is far from the average cost of (?<average>${N}) — it will move`)],
  ['costJumpWithheld', /^"(?<text>.+)": the document's cost is far from the article's average cost$/],
  ['costJumpBooked', new RegExp(String.raw`^"(?<text>.+)": booked at (?<cost>${N}), far from the average cost of (?<average>${N}) it had$`)],
  ['costJumpBookedWithheld', /^"(?<text>.+)": booked at a cost far from the article's average cost$/],
  ['keptFree', new RegExp(String.raw`^"(?<text>.+)": the document prints a value of 0 — the average cost of (?<average>${N}) is kept$`)],
  ['keptForeign', new RegExp(String.raw`^"(?<text>.+)": the document's price is in (?<currency>[^\s,]+), not in (?<base>\S+) — the average cost of (?<average>${N}) is kept$`)],
  ['keptCurrency', new RegExp(String.raw`^"(?<text>.+)": it is not certain that the document's cost of (?<cost>${N}) is in (?<currency>\S+) — the average cost of (?<average>${N}) is kept$`)],
  ['keptVat', new RegExp(String.raw`^"(?<text>.+)": it is not certain that the document's cost of (?<cost>${N}) is without VAT — the average cost of (?<average>${N}) is kept$`)],
  ['keptFigures', new RegExp(String.raw`^"(?<text>.+)": the document's cost of (?<cost>${N}) does not follow from its price — the average cost of (?<average>${N}) is kept$`)],
  ['keptExport', new RegExp(String.raw`^"(?<text>.+)": the cost of (?<cost>${N}) is an export's, not a delivery document's — the average cost of (?<average>${N}) is kept$`)],
  ['costKeptWithheld', /^"(?<text>.+)": the article's average cost is kept$/],
  // `files/doc-reconcile.service.ts`: a new version of a booked document states another cost.
  ['costTakenBack', new RegExp(String.raw`^"(?<text>.+)": (?<quantity>${N}) booked at (?<was>${N}) go back, and (?<comes>${N}) come in at (?<is>${N}), as this version states$`)],
  ['costTakenBackWithheld', new RegExp(String.raw`^"(?<text>.+)": (?<quantity>${N}) go back, and (?<comes>${N}) come in at the cost this version states$`)],
  ['costGivenUp', new RegExp(String.raw`^"(?<text>.+)": (?<quantity>${N}) booked at (?<was>${N}) go back, and what comes in is booked at the average cost of (?<average>${N})$`)],
  ['costGivenUpWithheld', new RegExp(String.raw`^"(?<text>.+)": (?<quantity>${N}) go back, and what comes in is booked at the average cost$`)],
  ['costNotTaken', new RegExp(String.raw`^"(?<text>.+)": (?<quantity>${N}) are booked at the average cost of (?<average>${N}), not at the (?<cost>${N}) this version states$`)],
  ['costNotTakenWithheld', new RegExp(String.raw`^"(?<text>.+)": (?<quantity>${N}) are booked at the average cost, not at the one this version states$`)],
  ['costNotBooked', new RegExp(String.raw`^"(?<text>.+)": this version states a cost of (?<cost>${N}), and an article costed this way keeps what it was booked at$`)],
  ['costNotBookedWithheld', /^"(?<text>.+)": this version states another cost, and an article costed this way keeps what it was booked at$/],
  ['averageOff', /^"(?<text>.+)": goods were sold since at the old cost — the average cost cannot be put right by this, check it$/],
  ['costStays', new RegExp(String.raw`^"(?<text>.+)": this version states no cost for certain, and the article has no average cost — (?<quantity>${N}) stay booked at (?<cost>${N})$`)],
  ['costStaysWithheld', new RegExp(String.raw`^"(?<text>.+)": this version states no cost for certain, and the article has no average cost — (?<quantity>${N}) stay booked at the cost they came in at$`)],
  // `files/doc-delete.service.ts`: a removal that could not put an average back.
  ['averageUnknown', /^(?<number>.+): the average cost of these articles could not be put back, check it: (?<names>[^]+)$/],
  // `files/doc-claim.ts`: two people at one document of Files at once.
  ['documentBusy', /^(?<number>.+) is being booked, reconciled or removed right now — it is free again when that is done, by (?<until>.+) at the latest$/],
  // `files/doc-delete.service.ts#newerStays`
  ['documentNewer', /^(?<number>.+): a newer version of it was uploaded meanwhile, and stays as a document that is not booked$/],
  // `files/doc-delete.service.ts`, #1818: what a removal left standing, what became of its file, and a sale that cannot come again.
  ['documentNewerBooked', /^(?<number>.+): a newer version of it was uploaded meanwhile, and stays; what was booked before was not taken back$/],
  ['fileDamaged', /^(?<number>.+): its file was damaged, and is in the trash folder as it was$/],
  ['fileNotTrashed', /^(?<number>.+): file bytes could not be moved to the trash folder$/],
  ['numberStaysTaken', /^(?<number>.+): it is voided and keeps its number, so this document cannot be imported again$/],
  // `doc-import/persist.ts#numberTaken`
  ['numberTaken', /^a voided document has the number (?<number>.+), and a voided number is not given again$/],
  ['documentLate', /^(?<number>.+): this took longer than a document is held for one person — nothing was booked$/],
  // `transaction.ts#TransactionContendedError`, and as a removal says it, under the document's number.
  ['stockBusy', /^The same records were changed by others all the while\. Nothing was saved: try again$/],
  ['stockBusyOf', /^(?<number>.+): The same records were changed by others all the while\. Nothing was saved: try again$/],
  ['documentGone', /^(?:.+: )?DocFile not found$/],
  // `line-cost.ts#currencyWarning`
  ['foreignPrice', /^"(?<text>.+)": the document's price is in (?<currency>[^\s,]+), not in (?<base>\S+) — VERIFY/],
  ['currencyUnsure', /^"(?<text>.+)": it is not certain that the document's price is in (?<currency>[^\s,]+), as it was read — VERIFY/],
  // `line-cost.ts#billCurrencyWarning`: the same of a bill, once of the whole of it
  ['foreignPrices', /^the document's prices are in (?<currency>[^\s,]+), not in (?<base>\S+) — VERIFY/],
  ['currencyUnsureAll', /^it is not certain that the document's prices are in (?<currency>[^\s,]+), as they were read — VERIFY/],
  // #1587: `map-invoice.ts`
  ['noCurrency', /^the document names no currency — taken as (?<base>\S+)$/],
  ['vatUnsure', /^it is not certain that the document's prices are without VAT — VERIFY/],
  // Goods that come back over a note of goods that leave, of an article without an average and a purchase price.
  ['saleCost', /^"(?<text>.+)": only the price it was sold at is known — it will be booked at that cost/],
  ['period', /^the export covers (?<covers>.+) but you are importing (?<date>.+)$/],
  // #1535, PR #1539: a discount the document states.
  ['documentDiscount', /^the document's discount of (?<percent>[\d.]+) % is spread over its lines$/],
  // #1535: one it does not state, read from the figures. The analysis keeps the sentence as it is: the pre-selection reads its VERIFY.
  ['guessedDiscount', /^The lines come to (?<gap>[\d.]+) more than the total; read as a discount of (?<percent>[\d.]+) %, which the document does not state: VERIFY/],
  // `conversion.ts#HIDDEN_CONVERSION`: a sale of goods a stock note took out, told to a role that may not see the note (#1556).
  ['stockNoteHidden', /^the goods already left with a stock note your role may not see/],
  // `files/doc-audit-view.ts#HIDDEN`: what stands for a document's number in the trail of Files.
  ['documentHidden', /^a document your role may not see$/],
  // `dedupe.ts`, with the number the review puts behind it, or the import's answer.
  ['duplicateHere', /^already in the system$/],
  ['duplicateDraft', /^already imported as a draft (?:\(|— )(?<number>[^)]+)\)?$/],
  ['duplicateIssued', /^already issued (?:\(|— )(?<number>[^)]+)\)?$/],
  ['duplicateDay', /^already imported \([^)]*\) (?:\(|— )(?<number>[^)]+)\)?$/],
  ['duplicateBooked', /^already booked \([^)]*\) (?:\(|— )(?<number>[^)]+)\)?$/],
  // #1700: one of its number is here, and nobody can tell whose, or whether it is this one; the last where its number is not said.
  ['supplierUnsure', /^a document with this number is here, and it could not be told whether its supplier is the same(?:: (?<differs>[a-z ,]+?))? (?:\(|— )(?<number>[^)]+)\)?$/],
  ['paperUnsure', /^a document with this number is here, and it may be this same paper(?:: (?<differs>[a-z ,]+?))? (?:\(|— )(?<number>[^)]+)\)?$/],
  // #1714: the booking of the file's own row, moved to another supplier or given another number by a person since.
  ['ownUnsure', /^an earlier version of this file is booked, and what it booked says something else now(?:: (?<differs>[a-z ,]+?))? (?:\(|— )(?<number>[^)]+)\)?$/],
  // #1763: a person entered such a delivery in Movements; the first where nothing differs from the paper.
  ['handAlike', /^a delivery entered by hand has this number, and it may be this same one (?:\(|— )(?<number>[^)]+)\)?$/],
  ['handUnsure', /^a delivery entered by hand has this number, and it may be this same one: (?<differs>[a-z ,]+?) (?:\(|— )(?<number>[^)]+)\)?$/],
  // #1818: its booking was taken back in Movements; or taken back, and its goods are in stock by another way; or a file lost to one that a person voided since.
  // Where the number is not said: `…Here`.
  ['takenBack', /^booked before, and taken back by hand (?:\(|— )(?<number>[^)]+)\)?$/],
  ['goodsByOther', /^its booking was taken back, and there are the same goods by another movement (?:\(|— )(?<number>[^)]+)\)?$/],
  ['takenBackHere', /^(?:booked before, and taken back by hand|its booking was taken back, and there are the same goods by another movement)$/],
  ['replacedSince', /^replaced by another booking, which was voided or changed since (?:\(|— )(?<number>[^)]+)\)?$/],
  ['replacedSinceHere', /^replaced by another booking, which was voided or changed since$/],
  // `files/doc-keep.ts`: why a paper is not kept with a delivery entered by hand, or not let go of; and what a removal leaves.
  ['handGone', /^the delivery entered by hand was changed or taken back since/],
  ['handDraft', /^the delivery entered by hand is not confirmed/],
  ['handBooked', /^this document has booked something already$/],
  ['handReconciled', /^a difference was booked for this document since/],
  ['handNone', /^this document is not kept with a delivery entered by hand$/],
  // #1770: `doc-keep.ts#partDraftWarning`, in the plan of a difference: the rest of the paper may be a draft.
  ['handPartDraft', /^(?<number>.+): entered by hand with this number, and not confirmed$/],
  ['handStays', /^(?<number>.+): entered by hand, it stays as it is$/],
  ['supplierUnsureHere', /^a document with this number is here, and it could not be told whether its supplier is the same$/],
  // #1563, `doc-import/standing.ts`: what is in the system and not whole, in the review and in the import's answer.
  ['partDraft', /^imported as a draft, its goods have not moved (?:\(|— )(?<number>[^)]+)\)?$/],
  ['partMovement', /^booked in part, its goods that go the other way have not moved (?:\(|— )(?<number>[^)]+)\)?$/],
  ['partNoGoods', /^issued, but its goods have not moved (?:\(|— )(?<number>[^)]+)\)?$/],
  ['partNoPayment', /^issued, but its payment is not recorded (?:\(|— )(?<number>[^)]+)\)?$/],
  ['partChanged', /^imported in part, and not the same as this document any more (?:\(|— )(?<number>[^)]+)\)?$/],
  ['partHere', /^in the system, but not whole — /],
  ['importFinishes', /^the import of this document was cut — importing it now finishes (?<number>.+)$/],
  ['importBusy', /^(?<document>.+) is being imported right now, or its import was cut a moment ago — import it again from (?<time>.+) on$/],
  ['importClaimLost', /^(?<document>.+): its import took longer than a document is held for one — /],
  ['tillOverlap', /^all (?<n>\d+) line\(s\) of this invoice — (?<quantity>\S+) unit\(s\) — are covered by /],
]

/** Every key of the table: each language file has its sentence under `docImport.warn`. */
export const WARNING_KEYS = ROWS.flatMap(([key]) => (key === 'direction' ? ['isSale', 'isPurchase'] : [key]))

export function warningKey(warning: string): { key: string; params: Record<string, string> } | null {
  for (const [key, re] of ROWS) {
    const m = re.exec(warning)
    if (m) return { key, params: { ...m.groups } }
  }
  return null
}

/** #1700: the review asks whose document this is: it is not said to be in the system already. */
export const asksSupplier = (warnings: string[] | null | undefined): boolean => !!warnings?.some(w => /^(?:(?:supplier|paper|own|hand)(?:Unsure|Alike)|takenBack|goodsByOther|replacedSince)/.test(warningKey(w)?.key ?? ''))

/** #1764: what the import would ask of an analysed document, in the words it would refuse it with; null where it asks nothing. */
export function questionOf(a: { duplicate?: { reason: string; number?: string } | null } | null | undefined): string | null {
  const said = a?.duplicate && `${a.duplicate.reason}${a.duplicate.number ? ` (${a.duplicate.number})` : ''}`
  return said && asksSupplier([said]) ? said : null
}

/** What differs between the two papers of such a question, or is not known (`dedupe.ts#senders`): its words are under `docImport.differs`. */
const DIFFERS: Record<string, string> = {
  'supplier guessed': 'supplierGuessed', 'supplier not read': 'supplierNotRead', 'supplier not on file': 'supplierNotOnFile', 'no supplier in the system': 'noSupplierHere',
  'supplier name': 'supplierName', 'company number': 'companyNumber', 'the supplier twice on file': 'supplierTwice', 'no supplier number in the system': 'noNumberHere',
  'the number in the system is another': 'numberChanged',
  'number as written': 'zeros', date: 'date', total: 'total', goods: 'goods', prices: 'prices', warehouse: 'warehouse', 'not confirmed': 'notConfirmed',
}
export const DIFFERS_WORDS = DIFFERS

/** The warning in the reader's language. `t` is the component's own. */
export function warningText(warning: string, t: (key: string, params: Record<string, string>) => string): string {
  const known = warningKey(warning)
  if (!known) return warning
  const { differs } = known.params
  if (differs) return t(`docImport.warn.${known.key}`, { ...known.params, differs: differs.split(', ').map(d => (DIFFERS[d] ? t(`docImport.differs.${DIFFERS[d]}`, {}) : d)).join(', ') })
  if (known.key !== 'direction') return t(`docImport.warn.${known.key}`, known.params)
  return t(`docImport.warn.${known.params.is === 'outgoing' ? 'isSale' : 'isPurchase'}`, {})
}

/** A document's kind or type and its state, as words of the table (`docImport.kind`, `docImport.state`), or as they came. */
const KINDS = ['invoice', 'credit_note', 'debit_note', 'bill', 'cash_register', 'goods_receipt', 'correction', 'transfer_note', 'issue_note', 'store_operations', 'store_availability', 'unknown', 'sales_invoice', 'cash_sale', 'movement', 'outgoing', 'incoming']
const STATES = ['uploaded', 'extracted', 'analyzed', 'committed', 'superseded', 'error']
export const kindText = (kind: string | null | undefined, t: (key: string) => string): string => (kind && KINDS.includes(kind) ? t(`docImport.kind.${kind}`) : kind ?? '')
export const stateText = (state: string | null | undefined, t: (key: string) => string): string => (state && STATES.includes(state) ? t(`docImport.state.${state}`) : state ?? '')
export const KIND_KEYS = KINDS, STATE_KEYS = STATES

/**
 * Why an uploaded stock snapshot was not compared: what the role may not see in the reader's language, else the server's
 * own words. Who may read stock lacks only the costs (`compareRefusal` answers that with a code of its own).
 */
export const notComparedText = (compare: { error?: string; code?: string }, t: (key: string, params: Record<string, string>) => string): string =>
  (compare.code ? t(`files.compare.${compare.code === 'capability_required' ? 'costsNotYourRole' : 'notYourRole'}`, {}) : t('files.compare.failed', { reason: compare.error ?? '' }))

/** #1551: why an import refused one document, by what the role may not import (`doc-import/target-access#RefusedPart`). */
const REFUSED = ['sales_invoice', 'cash_sale', 'bill', 'movement', 'quote', 'storno', 'order', 'stock_note', 'unreadable', 'no_cost']
export const REFUSED_KEYS = REFUSED

/**
 * An import's answer for one document: the refusal in the reader's language under the document's number, with a word that
 * its direction was a guess (#1556), else its own text, each sentence of it the table knows in the reader's language.
 */
export function refusedText(r: { refused?: string; code?: string; reference?: string; guessed?: boolean; error?: string }, t: (key: string, params: Record<string, string>) => string): string {
  if (r.code === 'price_below_zero') return t('warehouse.refusals.price_below_zero', {})
  if (!r.refused || !REFUSED.includes(r.refused)) return (r.error ?? '').split('; ').map(s => warningText(s, t)).join('; ')
  return `${r.reference ? `${r.reference}: ` : ''}${t(`docImport.refused.${r.refused}`, {})}${r.guessed ? `. ${t('docImport.refusedGuess', {})}` : ''}`
}

/** Why a reconcile that was to book booked nothing (`doc-reconcile.service.ts`), or null: a cost the role is not shown (#1593), or lines not read. */
export function reconcileRefusedText(r: { refused?: string; reference?: string; error?: string; blocked?: boolean; unmatchedLines?: number; otherStore?: { booked: string; named: string }; others?: Array<{ whose: string | null }> }, t: (key: string, params: Record<string, any>) => string): string | null {
  // Its own sentence: there is no import to repeat, and what is booked is the difference.
  if (r.refused === 'no_cost') return `${r.reference ? `${r.reference}: ` : ''}${t('files.reconcile.noCost', {})}`
  if (r.refused) return refusedText(r, t)
  if (r.otherStore) return t('files.reconcile.otherStore', { ...r.otherStore, force: t('files.delete.optForce', {}) })
  if (r.blocked && r.others?.some(o => !o.whose)) return t('files.reconcile.whoseFirst', {})
  return r.blocked ? t('files.reconcile.unmatchedBlock', { n: r.unmatchedLines ?? 0 }) : null
}
