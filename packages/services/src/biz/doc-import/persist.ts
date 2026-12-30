/**
 * Turning a mapping into stored documents.
 *
 * Everything that writes lives here, so `map-*.ts` stays a pure(ish) transform that the
 * single-document path can run without touching the database.
 */
import type { ClientSession } from 'mongoose'
import { billBelowZero, importBelowZero, type BelowZeroLine } from '../price-below-zero.js'
import { getRepos } from '../../context.js'
import { File as FileModel, Invoice, Org, Product, StockMovement, SupplierProductAlias, normalizeAlias, Warehouse } from 'db/models'
import { matchProductsExact } from './matching.js'
import { logger } from '../../logger/logger.js'
import { createInvoiceStockMovement, unbookableStockLines, unbookableStockMessage } from '../invoicing.service.js'
import { createAuditEntry } from '../audit-log.service.js'
import { ensureSequenceAtLeast } from '../sequence.service.js'
import { numberYear } from '../org-day.js'
import { documentRate } from 'config/document-rate'
import { isImportedDocument } from '../cash-register/imported-document.js'
import { lineRuleRefusal } from '../document/line-rules.js'
import { syncOrderForInvoice } from '../reservation.service.js'
import { settleWithin } from '../cash-settlement.service.js'
import { RegisterRefusal, insertRegisterDocument, runSaleSteps } from '../cash-register/register.service.js'
import { PENDING_NUMBER, isPendingNumber } from '../cash-register/pending-number.js'
import { inTransaction } from '../transaction.js'
import { announceMovementConfirmed } from '../warehouse.service.js'
import { unclaimedDraft } from '../invoice-payment.js'
import { IMPORT_CLAIM_MS, ImportClaimLostError, type Hold } from './import-claim.js'
import {
  getNextDraftInvoiceNumber,
  getNextInvoiceNumber,
  historyPrefix,
  issuableRefusal,
  nextHistoryNumber,
  resolveDocPrefix,
  sequenceKeyFor,
} from '../invoice-numbering.service.js'
import { orgLocalParts } from '../digest/digest-time.js'

/** The year of a document's day in Sofia, which is the year its number carries. */
const sofiaYear = (at: Date): number => Number(orgLocalParts(at, 'Europe/Sofia').date.slice(0, 4))
import { clean } from './detect.js'
import { asksWhose, findDuplicateInvoice } from './dedupe.js'
import { UNSURE_HERE } from './duplicate-view.js'
import type { MappedInvoice } from './types.js'

/**
 * Create the DRAFT document for a mapping.
 *
 * Cash sales have no draft state, so `getNextDraftInvoiceNumber` returns null for them and
 * the caller is expected to issue directly instead (see `persistCashSale`).
 */
/**
 * Match the lines the ANALYSIS could not, just before the document is written.
 *
 * A day is imported in one pass: the стокова разписка that CREATES a product commits before the
 * invoice that sells it (that is what `inProcessingOrder` is for) — but both were ANALYSED earlier,
 * when the product did not exist yet. The invoice therefore kept `productId: null`, and because
 * `createInvoiceStockMovement` only books lines that carry a product and a warehouse, it sold 40 of
 * something and moved no stock at all (INV-3000703879 on 2026-08-31: four ШПИЛКА lines, 160 units
 * that stayed on the shelf in LGR). Re-matching here closes the window between analysis and commit.
 *
 * Exact-name matching only — the same rung the analysis used — so this resolves what has appeared
 * since, and never guesses.
 */
async function matchLinesCreatedSinceAnalysis(orgId: string, mapped: MappedInvoice): Promise<number> {
  const pending = mapped.lines.filter(l => !l.productId && String(l.description || '').trim())
  if (!pending.length) return 0

  const hits = await matchProductsExact(orgId, pending.map(l => String(l.description)))
  let resolved = 0
  let fallbackWh: string | undefined
  for (const [i, line] of pending.entries()) {
    const hit = hits[i]
    if (!hit) continue
    line.productId = hit.productId
    if (!line.warehouseId) {
      // A product line with no warehouse is refused outright by the stock booking, so give it the
      // one its siblings use, or the org's default. Never an external one: it keeps no stock.
      if (fallbackWh === undefined) {
        const whs = await Warehouse.find({ orgId, isActive: { $ne: false }, isExternal: { $ne: true } } as any).select('_id isDefault').lean() as any[]
        fallbackWh = mapped.lines.find(l => l.warehouseId)?.warehouseId
          ?? String((whs.find(w => w.isDefault) ?? whs[0])?._id ?? '')
      }
      if (fallbackWh) line.warehouseId = fallbackWh
    }
    resolved++
  }
  if (resolved) logger.info({ orgId, reference: mapped.reference, resolved }, 'doc-import: matched line(s) against products created since the analysis')
  return resolved
}

/**
 * The document a кредитно/дебитно известие corrects, resolved from its „Известие към:" number.
 *
 * PlusMinus numbers notes in the SAME series as the invoices, so the credited document is found
 * the same way `findDuplicateInvoice` finds any legacy number: by `reference` while it is still a
 * draft, or by the org’s configured issued prefix once it has one. A note whose target has not
 * been imported yet simply carries no link — that is not a reason to refuse the note. A note received corrects its own
 * supplier's document, and links none it cannot be sure of (#1700).
 */
async function resolveRelatedInvoice(orgId: string, mapped: MappedInvoice): Promise<string | undefined> {
  if (mapped.type !== 'credit_note' && mapped.type !== 'debit_note') return undefined
  const ref = clean(mapped.relatedReference)
  if (!ref) return undefined
  const hit = await findDuplicateInvoice(orgId, ref, 'invoice', mapped.direction, mapped)
  if (!hit || asksWhose(hit.reason)) {
    logger.warn({ orgId, note: mapped.reference, corrects: ref }, 'doc-import: the note names a document that is not in the system')
    return undefined
  }
  return hit.id
}

/** An analysis kept from before #1587 carries the lev's rate beside a document in the org's own currency. */
async function rateOf(orgId: string, mapped: MappedInvoice): Promise<number> {
  const org = await Org.findById(orgId, { 'settings.baseCurrency': 1 }).lean()
  return documentRate(mapped, org?.settings?.baseCurrency)
}

/**
 * Attach the uploaded source file to the document it produced, so the PDF stays reachable. In the transaction that books
 * it (#1563): the file then says which document is its own, whatever is cut after it (`files/doc-pipeline#ownBooking`).
 */
export async function linkFile(orgId: string, fileId: string | undefined, entityType: string, entityId: string, session: ClientSession): Promise<void> {
  // An importer of ours names its source there, which is no row of Files.
  if (!fileId || !/^[0-9a-f]{24}$/i.test(fileId)) return
  // ⚠ The id is the body's: a file of another org is never written.
  await FileModel.updateOne({ _id: fileId, orgId }, { $set: { entityType, entityId } }, { session })
}

/** The draft of a mapping, as it will be written: its number is drawn here, before any transaction that writes it. */
export async function draftOf(
  orgId: string,
  userId: string,
  mapped: MappedInvoice,
): Promise<Record<string, any>> {
  await matchLinesCreatedSinceAnalysis(orgId, mapped)
  const relatedInvoiceId = await resolveRelatedInvoice(orgId, mapped)
  const exchangeRate = await rateOf(orgId, mapped)
  const issueDate = mapped.issueDate ? new Date(mapped.issueDate) : new Date()
  // The draft number's year is its issue date's (#1402).
  const draftNumber = await getNextDraftInvoiceNumber(orgId, mapped.direction, mapped.type, issueDate)
  const dueDate = mapped.dueDate ? new Date(mapped.dueDate) : new Date(issueDate.getTime() + 30 * 86_400_000)

  return {
    orgId,
    type: mapped.type,
    direction: mapped.direction,
    orderId: mapped.orderId,
    orderGroupId: mapped.orderGroupId,
    contactId: mapped.contactId,
    invoiceNumber: draftNumber, draftNumber,
    reference: mapped.reference,
    ...(relatedInvoiceId ? { relatedInvoiceId } : {}),
    issueDate, dueDate,
    currency: mapped.currency,
    exchangeRate,
    lines: mapped.lines,
    subtotal: mapped.subtotal,
    discountTotal: 0,
    taxTotal: mapped.taxTotal,
    total: mapped.total,
    totalBase: +(mapped.total * exchangeRate).toFixed(2),
    amountDue: mapped.total,
    amountPaid: 0,
    paymentMethod: mapped.paymentMethod,
    terms: mapped.terms,
    notes: mapped.notes,
    preparedBy: mapped.preparedBy,
    placeOfTransaction: mapped.placeOfTransaction,
    billingAddress: mapped.billingAddress,
    status: 'draft',
    statusHistory: [{ status: 'draft', changedAt: new Date(), changedBy: userId, reason: 'ocr_import' }],
    numberHistory: draftNumber ? [{ number: draftNumber, allocatedAt: new Date(), status: 'draft' }] : [],
    createdBy: userId,
    tags: mapped.tags,
  }
}

export async function persistInvoiceDraft(orgId: string, userId: string, mapped: MappedInvoice): Promise<any> {
  return getRepos().invoices.create(await draftOf(orgId, userId, mapped) as any)
}

/**
 * Create an ISSUED cash sale.
 *
 * Cash sales have no draft state — the registry marks their draft counter `unused` — so
 * this allocates an issued number straight away and books the document as paid, mirroring
 * what `POST /invoices` does for `type: 'cash_sale'`.
 *
 * The number's prefix comes from the org's sequences configuration; an import never forces
 * one. (The CLI script pins `CSR` for regal-pz — that belongs on the configuration page,
 * not in an importer.)
 *
 * Stock is dispatched unless `adjustStock === false`, in the transaction that writes the sale: a cash
 * sale that exists without its dispatch is worse than none at all.
 */
export async function persistCashSale(
  orgId: string,
  userId: string,
  mapped: MappedInvoice,
  /** `history` (#1321): a till day of the past. Its own number series, and no stock. */
  opts: { adjustStock?: boolean; history?: boolean } & ImportStep = {},
): Promise<any> {
  // A cash sale has no draft step, so it needs the same late match the draft path gets.
  await matchLinesCreatedSinceAnalysis(orgId, mapped)
  const issueDate = mapped.issueDate ? new Date(mapped.issueDate) : new Date()

  const exchangeRate = await rateOf(orgId, mapped)
  // FR-21 (D-4): a till day is a cash-register document (origin `import`), written by the one
  // service: numbered from CASH_SALE, its stock dispatched through the invoice path — below zero
  // if need be, since the export can name goods the warehouse has not booked yet.
  const fields = {
    orgId,
    type: 'cash_sale',
    direction: 'outgoing',
    contactId: mapped.contactId,
    reference: mapped.reference,
    issueDate,
    dueDate: issueDate,
    currency: mapped.currency,
    exchangeRate,
    lines: mapped.lines,
    subtotal: mapped.subtotal,
    discountTotal: 0,
    taxTotal: mapped.taxTotal,
    total: mapped.total,
    totalBase: +(mapped.total * exchangeRate).toFixed(2),
    amountPaid: mapped.total,
    amountDue: 0,
    paidAt: new Date(),
    paymentMethod: mapped.paymentMethod || 'cash',
    notes: mapped.notes,
    preparedBy: mapped.preparedBy,
    placeOfTransaction: mapped.placeOfTransaction,
    billingAddress: mapped.billingAddress || { street: '-', city: '-', postalCode: '-', country: '-' },
    status: 'paid',
    statusHistory: [{ status: 'paid', changedAt: new Date(), changedBy: userId, reason: 'cash_register_import' }],
    createdBy: userId,
    tags: mapped.tags,
    register: { origin: 'import' },
  }
  try {
    const history = opts.history === true
    const sale = await bookSale(orgId, userId, async (session) => {
      // `leaseUntil` (#1563): while it is being made. Gone once it is complete: one that keeps it was cut (`standing.ts`).
      const outcome = await insertRegisterDocument(orgId, { ...fields, leaseUntil: new Date(Date.now() + IMPORT_CLAIM_MS) }, undefined, {
        session, ...(history ? { number: () => nextHistoryNumber(orgId, 'cash_sale', 'outgoing', sofiaYear(issueDate)) } : {}),
      })
      if (!('inserted' in outcome)) throw new Error('A keyless insert cannot meet an existing document')
      return outcome.inserted
    }, { ...opts, adjustStock: !history && opts.adjustStock !== false })
    return await completeSale(orgId, userId, sale)
  } catch (e: any) {
    // The import reports a failed item by its message, as it did when it wrote the sale itself.
    if (e instanceof RegisterRefusal) throw new Error(String(e.body.message ?? e.message))
    throw e
  }
}

/** What a document's booking is held by, and the file it came from. */
export interface ImportStep { hold?: Hold; fileId?: string }

/**
 * A till day (`write`: the sale itself), its goods, the movement they left with and its file, all of it or nothing (#1563).
 * What an earlier import of it booked stands (`resume`), so it is done again after a cut. ⚠ Nothing here is taken back
 * afterwards: a commit whose answer was lost has booked it, and the next import finishes it.
 */
async function bookSale(orgId: string, userId: string, write: (session: ClientSession) => Promise<any>, opts: { adjustStock?: boolean } & ImportStep): Promise<any> {
  const { sale, movements } = await inTransaction(async (session) => {
    await opts.hold?.(session)
    const sale = await write(session), id = String(sale._id)
    // Its messages name the document, never the number it waits under.
    const entity = { ...sale, id, orgId, invoiceNumber: isPendingNumber(sale.invoiceNumber) ? '' : sale.invoiceNumber }
    // ⚠ With its own number it is past its goods, whatever they were: they are not asked again. Some moved: so do the rest.
    const asked = isPendingNumber(sale.invoiceNumber) && (opts.adjustStock !== false || !!await StockMovement.exists({ orgId, invoiceId: id, type: 'dispatch' }).session(session))
    const movements = !asked ? [] : await createInvoiceStockMovement(entity, userId, getRepos(), { allowNegative: true, resume: true, session })
    const first = await StockMovement.findOne({ orgId, invoiceId: id, type: 'dispatch' }, { _id: 1 }, { session }).sort({ _id: 1 }).lean()
    if (first) await Invoice.updateOne({ _id: id, orgId }, { $set: { 'register.movementId': first._id } }, { session })
    await linkFile(orgId, opts.fileId, 'invoice', id, session)
    return { sale, movements }
  })
  for (const m of movements) announceMovementConfirmed(m)
  return sale
}

/**
 * Its number, its end and its entry in the trail, by the one write path of the register. Its goods are settled by then.
 * ⚠ The number is drawn in the transaction that writes it on the sale, or a cut between the two loses it, and CS has a gap
 * nobody can explain. A transaction of its own: the tills draw from the same counter, and it is held for two writes only.
 */
async function completeSale(orgId: string, userId: string, sale: any): Promise<any> {
  const pending = { _id: sale._id, orgId, invoiceNumber: { $regex: `^${PENDING_NUMBER}` } }
  await inTransaction(async (session) => {
    if (!await Invoice.exists(pending).session(session)) return
    const number = await getNextInvoiceNumber(orgId, 'outgoing', 'cash_sale', { day: sale.issueDate, session })
    await Invoice.updateOne(pending, { $set: { invoiceNumber: number, numberHistory: [{ number, allocatedAt: new Date(), status: sale.status }] } }, { session })
  })
  return runSaleSteps({
    orgId, user: { id: userId }, allowNegative: true, skipStock: true, audit: { module: 'invoicing', entityType: 'invoice' },
  }, String(sale._id))
}

/** #1563: a till day whose import was cut, finished: the goods that have not moved, its number, its end. */
export async function finishCashSale(orgId: string, userId: string, sale: any, opts: { adjustStock?: boolean } & ImportStep): Promise<any> {
  const its = { _id: sale._id, orgId }
  return completeSale(orgId, userId, await bookSale(orgId, userId, async (session) => {
    // From here on it is this import's, and says so should it be cut again. ⚠ Not one the import before finished meanwhile.
    await Invoice.updateOne({ ...its, completedAt: null }, { $set: { leaseUntil: new Date(Date.now() + IMPORT_CLAIM_MS) } }, { session })
    const now = await Invoice.findOne(its, null, { session }).lean()
    if (!now) throw new ImportClaimLostError(clean(sale.reference).split(':').pop()!)
    return now
  }, opts))
}

/**
 * Persist learned supplier wording → product mappings from a confirmed (received)
 * bill. Identity aliases (wording == catalog name modulo whitespace) are skipped.
 * Runs at convert time so review-step corrections are what gets learned.
 */
export async function learnSupplierAliases(orgId: string, invoice: any, session?: ClientSession): Promise<number> {
  const supplierId = invoice?.contactId ? String((invoice.contactId as any)?._id || invoice.contactId) : ''
  if (!supplierId || invoice?.direction !== 'incoming') return 0
  let learned = 0
  const seen = new Set<string>()
  for (const line of invoice?.lines || []) {
    if (!line.productId || !line.sourceText) continue
    const norm = normalizeAlias(line.sourceText)
    if (!norm || seen.has(norm)) continue
    seen.add(norm)
    const prod: any = await Product.findById(line.productId).lean()
    if (!prod) continue
    if (normalizeAlias(prod.name || '') === norm) continue
    await SupplierProductAlias.updateOne(
      { orgId, supplierId, aliasNormalized: norm } as any,
      {
        $set: { aliasText: String(line.sourceText), productId: line.productId, source: 'import', lastUsedAt: new Date() },
        $inc: { hits: 1 },
      },
      { upsert: true, ...(session ? { session } : {}) },
    )
    learned++
  }
  return learned
}

/**
 * Convert a draft (sales → sent / bill → received): preserve the original number, move stock.
 *
 * The issued number reuses the legacy document number when `reference` is all digits, and
 * bumps the counter past it so future LGR numbers continue beyond the migrated set. The
 * prefix comes from the org's sequences configuration — never a literal.
 */
export interface ConvertOptions {
  adjustStock?: boolean
  /**
   * `history` (#1321): a document of the past. It moves no stock and no counter: a sales document keeps its own
   * number (`<prefix>-<number>`, below the series' current one), a bill takes the source's receipt number in the
   * history series (`<prefix>H-<number>`), since a supplier's or a receipt's number is no number of ours.
   */
  history?: boolean
  /** Its document was looked for already: by the import that makes the draft, or by a person, who said to import it all the same. */
  looked?: boolean
  /** #1841: a person said that its prices below zero are right. */
  takeBelowZero?: boolean
}
export type Converted = { ok: boolean; invoiceNumber?: string; direction?: string; error?: string; code?: string; lines?: Array<{ line: number; problem: string }>; belowZero?: BelowZeroLine[] }

/** #1818: said of a sale whose number a voided document has. Nothing of it is kept. */
export const numberTaken = (number: string) => `a voided document has the number ${number}, and a voided number is not given again`
const isVoidedNumber = async (orgId: string, invoiceNumber: string, except?: string, session: ClientSession | null = null): Promise<boolean> =>
  !!await Invoice.exists({ orgId, invoiceNumber, status: 'voided', ...(except ? { _id: { $ne: except } } : {}) }).session(session)
/** #1818: the same, asked of a sale before anybody imports it: why it cannot be booked, or null. */
export async function takenNumberOf(orgId: string, mapped: MappedInvoice | null | undefined): Promise<string | null> {
  const number = clean(mapped?.reference)
  if (!mapped || mapped.direction !== 'outgoing' || mapped.type === 'cash_sale' || !/^\d+$/.test(number)) return null
  const issued = `${await resolveDocPrefix(orgId, mapped.type || 'invoice', 'outgoing', 'issued')}-${number}`
  return await isVoidedNumber(orgId, issued) ? numberTaken(issued) : null
}

/** It left draft while it was being converted: the transaction goes back whole. */
class NotDraftError extends Error {}

export async function convertDraftInvoice(orgId: string, invoiceId: string, userId: string, opts?: ConvertOptions): Promise<Converted> {
  try {
    const { after, ...converted } = await inTransaction(session => convertDraftIn(orgId, invoiceId, userId, opts, session))
    await after?.()
    return converted
  } catch (e) {
    if (e instanceof NotDraftError) return { ok: false, error: e.message }
    throw e
  }
}

/**
 * The conversion in the caller's transaction (#1563): its goods, its number, its status, the payment of one paid at the
 * counter and what its bill teaches, all of it or nothing. It wrote them one after the other, and one cut between two of
 * them stood as issued with its goods on the shelf. The caller runs `after` once the transaction has committed.
 */
export async function convertDraftIn(orgId: string, invoiceId: string, userId: string, opts: ConvertOptions | undefined, session: ClientSession): Promise<Converted & { after?: () => Promise<void> }> {
  const history = opts?.history === true
  if (history) opts = { ...opts, adjustStock: false }
  const r = getRepos()
  const invoice: any = await r.invoices.findOne({ id: invoiceId, orgId } as any, { session })
  if (!invoice) return { ok: false, error: 'not found' }
  if (invoice.status !== 'draft') return { ok: false, error: 'not in draft status' }
  // The name rung refuses a name several contacts share rather than pick one (`matchContact`), and
  // marks the draft. Issuing it as it is would issue it to nobody: it stays a draft until a person
  // chooses the contact.
  if (!invoice.contactId && (invoice.tags || []).includes('needs-contact')) {
    const side = invoice.direction === 'incoming' ? 'supplier' : 'customer'
    return { ok: false, error: `several contacts match the ${side}'s name: choose the ${side}, then issue it` }
  }
  // #1485: a draft a person made (the form, stock notes, an order) is issued here as `/send` issues it: no line at 0 on
  // a document we issue, and none without an article where the org allows none (`document/line-rules`). A draft the
  // import wrote (its first status says so, `isImportedDocument`) carries another system's lines as they were printed,
  // and is not asked, as the import itself is not.
  if (!isImportedDocument(invoice)) {
    const lineRule = await lineRuleRefusal(orgId, invoice, invoice.lines)
    if (lineRule) return { ok: false, code: lineRule.code, lines: lineRule.lines, error: lineRule.message }
  }

  /**
   * ⚠ Refuse BEFORE anything is mutated.
   *
   * The booking guard inside `createInvoiceStockMovement` used to be the only check, and it runs
   * AFTER this function has allocated the issued number and flipped the invoice to sent/received.
   * A document with an unmatchable line therefore ended up persisted as `sent`, carrying its
   * issued number and NO stock movement, while its DocFile still read `analyzed` — and a
   * re-commit could not fix it, because `persist` creates invoices and never upserts by number,
   * so the retry produced a second row of the same number.
   *
   * It happened three times on regal-sf in two days (INV-2000732121, -151, -165), each needing a
   * manual delete before the document could be booked. Same predicate as the booking guard, so
   * the two cannot disagree about what is bookable.
   */
  if (opts?.adjustStock !== false) {
    const unresolved = unbookableStockLines(invoice)
    if (unresolved.length) return { ok: false, error: unbookableStockMessage(invoice, unresolved) }
    // #1841: as `/receive` asks. An import asks before it makes the draft (`commit.ts`).
    const below = opts?.takeBelowZero ? null : await billBelowZero(orgId, invoice)
    if (below) return importBelowZero(below)
  }
  // FR-20.81 (P3-6d): a document that needs a new legal number waits with its series; one that
  // carries its own number allocates none.
  if (!/^\d+$/.test(clean(invoice.reference))) {
    const frozen = await issuableRefusal(orgId, invoice.direction, invoice.type)
    if (frozen) return { ok: false, error: frozen.message }
  }

  const direction = invoice.direction as string
  const type = invoice.type as string
  const draftNumber = invoice.invoiceNumber
  // #1700: a draft waits while its paper is booked from another copy, by an import or by hand: its goods are in already.
  // ⚠ Read outside the transaction, so that one tried again sees what was booked meanwhile.
  if (direction === 'incoming' && !opts?.looked) {
    const paper = { contactId: String(invoice.contactId?._id ?? invoice.contactId ?? ''), total: invoice.total, issueDate: invoice.issueDate }
    const held = await findDuplicateInvoice(orgId, clean(invoice.reference), type, direction, paper, { issuing: String(invoiceId) })
    if (held) return { ok: false, error: `${held.reason} — ${held.number}`, ...(asksWhose(held.reason) ? { code: UNSURE_HERE } : {}) }
  }
  // The year of its issue date in the org's zone, never the clock's: a document of 31 December imported on 1 January
  // takes, and writes its own number to, the old year's series (#1402).
  const year = await numberYear(orgId, invoice.issueDate)

  const orig = clean(invoice.reference)
  const itsOwn = /^\d+$/.test(orig)
  let issuedNumber = ''
  if (history && direction === 'incoming') {
    if (!itsOwn) return { ok: false, error: `a bill of the past is numbered by its source's number, and "${orig}" is none` }
    issuedNumber = `${await historyPrefix(orgId, type, direction)}-${orig}`
  } else if (itsOwn) {
    issuedNumber = `${await resolveDocPrefix(orgId, type, direction, 'issued')}-${orig}`
  } else if (history) {
    return { ok: false, error: `a document of the past keeps its own number, and "${orig}" is none` }
  }

  // A number of a document received is its sender's, and another one's document has it already, or one of our own series:
  // this one takes the next of ours, as a bill keyed by hand does. Its own stands in `reference`.
  if (issuedNumber && direction === 'incoming' && await Invoice.exists({ orgId, invoiceNumber: issuedNumber, _id: { $ne: invoiceId } }).session(session)) {
    const frozen = history ? null : await issuableRefusal(orgId, direction, type)
    if (frozen) return { ok: false, error: frozen.message }
    issuedNumber = history ? await nextHistoryNumber(orgId, type, direction, year) : ''
  }

  // #1818: a sale keeps its paper's number, and so does one that was voided: a number is given once.
  if (issuedNumber && direction === 'outgoing' && await isVoidedNumber(orgId, issuedNumber, invoiceId, session)) throw new Error(numberTaken(issuedNumber))

  // Stock is skippable: when the inventory baseline (opening-stock / availability
  // snapshot) already reflects these sales, converting must not dispatch again.
  // allowNegative — migration dispatches items that may not be in the warehouse yet.
  const movements = opts?.adjustStock === false ? []
    : await createInvoiceStockMovement({ ...invoice, invoiceNumber: issuedNumber || invoice.invoiceNumber }, userId, r, { allowNegative: true, session })

  // The counter last, as an issue draws it (FR-29.11): held for a moment, and a conversion that failed moved none.
  if (!issuedNumber) issuedNumber = await getNextInvoiceNumber(orgId, direction, type, { day: invoice.issueDate, session })
  else if (!history) await ensureSequenceAtLeast(orgId, sequenceKeyFor(type, direction), year, Number(orig), { session })

  const newStatus = direction === 'outgoing' ? 'sent' : 'received'
  const statusHistory = [...(invoice.statusHistory || []), { status: newStatus, fromStatus: invoice.status, changedAt: new Date(), changedBy: userId }]
  const numberHistory = [...(invoice.numberHistory || []), { number: issuedNumber, allocatedAt: new Date(), status: newStatus }]
  const updated = await r.invoices.updateInOrg(invoiceId, orgId, {
    status: newStatus, sentAt: new Date(), statusHistory, invoiceNumber: issuedNumber, draftNumber, numberHistory,
  } as any, unclaimedDraft(), { session })
  if (!updated) throw new NotDraftError('not in draft status')

  // Confirmed bills teach the per-supplier alias dictionary.
  if (direction === 'incoming') await learnSupplierAliases(orgId, updated, session)
  // A sales invoice paid in cash („Плащане: В брой") is paid as it is issued, like one from /send,
  // and a credit note refunded in cash or by card gives its money back as it is issued.
  const settled = await settleWithin(orgId, invoiceId, userId, {}, { session, undo: step => step() })

  const after = async () => {
    for (const m of movements) announceMovementConfirmed(m)
    // ORDO-linked documents book their receipt onto the order (receivedQuantity, status, holds): worked out anew each time.
    await syncOrderForInvoice(orgId, updated, userId)
    settled.after?.()
    createAuditEntry({
      orgId, userId, action: newStatus, module: 'invoicing', entityType: 'invoice',
      entityId: invoiceId, entityName: issuedNumber, changes: { invoiceNumber: { from: draftNumber, to: issuedNumber } },
    })
  }
  return { ok: true, invoiceNumber: issuedNumber, direction, after }
}
