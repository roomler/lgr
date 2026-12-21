import type { ClientSession } from 'mongoose'
import { mongoose } from 'db/connection'

const isValidObjectId = (id: unknown) => mongoose.isValidObjectId(id)
import {
  deliveredLinesRefusal, deliveryProgress, deliveryRequired, deliveryRequiredMethodsOf, inDeliveryScope, keepDeliveredLineIds, lineKeyOf,
  type DeliveredLinesRefusal, type DeliveryLineProgress, type DeliveryStatus,
} from 'config/deliveries'
import { QTY_DECIMALS, roundTo } from 'config/price-precision'
import { Delivery, DeliveryCertificate, Invoice, Org } from 'db/models'
import { getNextNumber } from '../sequence.service.js'
import { resolveDefPrefix, sequenceDefFor, type SequenceGroup } from '../sequence-registry.js'
import { numberYear, orgToday } from '../org-day.js'
import { inTransaction, isDuplicateKey } from '../transaction.js'
import { logger } from '../../logger/logger.js'

/**
 * FR-35: deliveries of a sales document, each with its one handover protocol (PPP), and the certificates (CERT) over
 * them. Paperwork only (R1): nothing here moves stock or posts to a ledger.
 *
 * Every write runs in a transaction that also writes the document's `deliveryStatus` / `deliveryCount` /
 * `certificateCount` (`refreshDeliveryState`). Two writes on one document at once therefore conflict on it, and the one
 * that runs again reads what the other committed: two deliveries made at once can never hand over more than the
 * document holds (R4), and a delivery is never in two active certificates (R3).
 *
 * R5, as built: a storno of a delivery that an ACTIVE certificate covers storno's that certificate too, with the same
 * reason; the certificate's other deliveries stay active and free for a new certificate. Voiding the document storno's
 * every active delivery and certificate of it (`stornoDeliveriesOfDocument`).
 */

export class DeliveryError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'DeliveryError'
  }
}

const qty = (n: unknown) => roundTo(Number(n) || 0, QTY_DECIMALS)
const DAY = /^\d{4}-\d{2}-\d{2}$/
const sess = (session?: ClientSession) => (session ? { session } : {})

/** An id from a request: one that is no id names nothing, as a missing record does. */
function idOf(id: unknown, what: string): string {
  if (!isValidObjectId(id)) throw new DeliveryError(404, 'not_found', `${what} not found`)
  return String(id)
}

/** The next number of a registry series, drawn inside `session` (a rolled-back transaction draws none). */
async function allocate(orgId: string, group: SequenceGroup, day: Date, session?: ClientSession): Promise<string> {
  const def = sequenceDefFor(group, 'issued')!
  const year = await numberYear(orgId, day)
  const raw = await getNextNumber(orgId, def.prefix, def.padLength ?? 5, year, sess(session))
  return `${await resolveDefPrefix(orgId, def)}-${year}-${raw.split('-').pop()}`
}

/**
 * A day the body names (`YYYY-MM-DD`), as a document keeps one (00:00 UTC), or the org's today. It is never after the
 * org's today (a protocol records a handover that happened) and never before 1 January of the previous year (its number
 * is drawn in the year of its date). It may be before the document's issue date: goods are handed over before their
 * invoice is issued (the tax event comes first, the invoice up to 5 days after it).
 */
async function dayOf(orgId: string, given: string | undefined): Promise<Date> {
  const today = await orgToday(orgId)
  if (given === undefined || given === '') return today
  const day = String(given).slice(0, 10)
  const at = new Date(`${day}T00:00:00.000Z`)
  if (!DAY.test(day) || Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day) {
    throw new DeliveryError(422, 'invalid_date', `"${String(given).slice(0, 32)}" is not a date (YYYY-MM-DD)`)
  }
  const earliest = `${today.getUTCFullYear() - 1}-01-01`
  const latest = today.toISOString().slice(0, 10)
  if (day > latest) throw new DeliveryError(422, 'invalid_date', `${day} is after today (${latest}): a delivery is recorded once it is made`, { earliest, latest })
  if (day < earliest) throw new DeliveryError(422, 'invalid_date', `${day} is before ${earliest}: a delivery is dated this year or last`, { earliest, latest })
  return at
}

/** The document a delivery or a certificate is made for: in scope (R2), issued, not voided. */
async function deliverableDocument(orgId: string, invoiceId: string, session?: ClientSession): Promise<any> {
  const doc: any = await Invoice.findOne({ _id: idOf(invoiceId, 'Document'), orgId }).session(session ?? null).lean().exec()
  if (!doc) throw new DeliveryError(404, 'not_found', 'Document not found')
  if (!inDeliveryScope(doc)) {
    throw new DeliveryError(422, 'not_in_scope', 'Deliveries are made for sales invoices, credit notes and debit notes only. This document prints its declaration and protocol as before.')
  }
  if (doc.status === 'draft') throw new DeliveryError(422, 'not_issued', `${doc.invoiceNumber} is a draft: issue it before delivering it`)
  if (doc.status === 'voided' || doc.status === 'cancelled') throw new DeliveryError(422, 'document_voided', `${doc.invoiceNumber} is voided: nothing of it is delivered`)
  return doc
}

export interface DeliveryState {
  deliveryStatus: DeliveryStatus
  deliveryCount: number
  certificateCount: number
}

/**
 * Write the document's delivery status and counts from its active deliveries and certificates. Inside a transaction
 * this write is what makes two writes on one document conflict. `updatedAt` is left alone: no field of the document
 * that a person edits changed.
 */
export async function refreshDeliveryState(orgId: string, invoiceId: unknown, session?: ClientSession): Promise<DeliveryState> {
  const doc: any = await Invoice.findOne({ _id: invoiceId, orgId }, { lines: 1 }).session(session ?? null).lean().exec()
  const active: any[] = await Delivery.find({ orgId, invoiceId, status: 'active' }, { lines: 1, status: 1 }).session(session ?? null).lean().exec()
  const certificateCount = await DeliveryCertificate.countDocuments({ orgId, invoiceId, status: 'active' }).session(session ?? null).exec()
  const state: DeliveryState = {
    deliveryStatus: deliveryProgress(doc?.lines, active).status,
    deliveryCount: active.length,
    certificateCount,
  }
  if (doc) await Invoice.updateOne({ _id: invoiceId, orgId }, { $set: state }, { ...sess(session), timestamps: false }).exec()
  return state
}

export interface LinesForEdit {
  /** The edit's lines, each stored line's id kept on the line of the same article (`keepDeliveredLineIds`). */
  lines: any[]
  /** Why the edit may not stand: it removes a delivered line or brings one below what was delivered. */
  refusal: DeliveredLinesRefusal | null
  /**
   * What the edit's write must still find on the document: the delivery count read here, before the deliveries were.
   * A delivery made or reversed since changes it, and the write finds nothing (409 `document_changed`).
   */
  guard: Record<string, unknown>
}

/**
 * An edit of an issued sales document's lines (`updateDocument`): its stored line ids are read from the model (the
 * repository's read drops every nested `_id`), kept on the edit's lines of the same article, and the edit is checked
 * against what the document's active deliveries handed over. Run for every such edit, with or without deliveries: a
 * first delivery made while the edit is on its way names ids the edit keeps.
 */
export async function linesForEdit(orgId: string, invoiceId: string, lines: any[]): Promise<LinesForEdit> {
  const stored: any = await Invoice.findOne(
    { _id: invoiceId, orgId },
    { 'lines._id': 1, 'lines.productId': 1, 'lines.description': 1, deliveryCount: 1 },
  ).lean().exec()
  const active: any[] = await Delivery.find({ orgId, invoiceId, status: 'active' }, { lines: 1, status: 1 }).lean().exec()
  const kept = keepDeliveredLineIds(lines, stored?.lines)
  return {
    lines: kept,
    refusal: deliveredLinesRefusal(kept, stored?.lines, active),
    guard: { deliveryCount: typeof stored?.deliveryCount === 'number' ? stored.deliveryCount : null },
  }
}

/** After an edit of a sales document's lines: its delivery state measured again, in a transaction of its own. */
export function refreshDeliveryStateNow(orgId: string, invoiceId: unknown): Promise<DeliveryState> {
  return inTransaction(session => refreshDeliveryState(orgId, invoiceId, session))
}

export interface DeliveryLineInput {
  lineId: string
  quantity: number
}

export interface CreateDeliveryInput {
  invoiceId: string
  date?: string
  lines: DeliveryLineInput[]
  receivedBy?: string
  note?: string
  withCertificate?: boolean
}

/** R4: the lines asked for, each a line of the document with a quantity in (0, what remains]. */
function deliveryLines(progress: DeliveryLineProgress[], asked: DeliveryLineInput[], docLines: any[]): any[] {
  if (!Array.isArray(asked) || asked.length === 0) throw new DeliveryError(422, 'no_lines', 'A delivery holds at least one line')
  const byId = new Map(progress.map(l => [l.lineId, l]))
  const seen = new Set<string>()
  return asked.map((a) => {
    const lineId = String(a.lineId)
    const line = byId.get(lineId)
    if (!line) throw new DeliveryError(422, 'unknown_line', `The document has no line ${lineId.slice(0, 40)}`, { lineId })
    if (seen.has(lineId)) throw new DeliveryError(422, 'duplicate_line', `Line ${line.index + 1} is named twice`, { lineId })
    seen.add(lineId)
    const quantity = qty(a.quantity)
    if (!(quantity > 0)) throw new DeliveryError(422, 'invalid_quantity', `Line ${line.index + 1}: a quantity delivered is more than zero`, { lineId })
    if (quantity > line.remaining) {
      throw new DeliveryError(422, 'over_delivered', `Line ${line.index + 1} (${line.name}): ${quantity} asked, ${line.remaining} still to deliver`, {
        lineId, remaining: line.remaining, asked: quantity,
      })
    }
    const source = docLines[line.index]
    return {
      lineId,
      ...(source?.productId ? { productId: source.productId } : {}),
      name: line.name,
      unit: line.unit,
      quantity,
    }
  })
}

const trimmed = (s: unknown, max: number): string | undefined => {
  const t = typeof s === 'string' ? s.trim().slice(0, max) : ''
  return t || undefined
}

/**
 * Issue a delivery (DEL) with its protocol (PPP), and a certificate (CERT) over it when asked: one transaction, so
 * never one number without the other.
 */
export async function createDelivery(orgId: string, userId: string, input: CreateDeliveryInput): Promise<{ delivery: any; certificate: any | null; state: DeliveryState }> {
  await adoptBeforeWrite(orgId, input.invoiceId)
  const date = await dayOf(orgId, input.date)
  return inTransaction(async (session) => {
    const doc = await deliverableDocument(orgId, input.invoiceId, session)
    const active: any[] = await Delivery.find({ orgId, invoiceId: doc._id, status: 'active' }, { lines: 1, status: 1 }).session(session).lean().exec()
    const progress = deliveryProgress(doc.lines, active).lines
    const lines = deliveryLines(progress, input.lines, doc.lines || [])

    const number = await allocate(orgId, 'delivery', date, session)
    const pppNumber = await allocate(orgId, 'pp_protocol', date, session)
    const [created] = await Delivery.create([{
      orgId, number, pppNumber, invoiceId: doc._id, invoiceNumber: doc.invoiceNumber, invoiceType: doc.type,
      ...(doc.contactId ? { contactId: doc.contactId } : {}),
      date, lines, receivedBy: trimmed(input.receivedBy, 200), note: trimmed(input.note, 1000),
      status: 'active', createdBy: userId,
    }], { session })

    let certificate: any = null
    if (input.withCertificate) {
      const certNumber = await allocate(orgId, 'certificate', date, session)
      const [cert] = await DeliveryCertificate.create([{
        orgId, number: certNumber, invoiceId: doc._id, invoiceNumber: doc.invoiceNumber, invoiceType: doc.type,
        ...(doc.contactId ? { contactId: doc.contactId } : {}),
        date, deliveryIds: [created!._id], status: 'active', createdBy: userId,
      }], { session })
      await Delivery.updateOne({ _id: created!._id, orgId }, { $set: { certificateId: cert!._id } }, { session }).exec()
      certificate = cert!.toObject()
    }
    const state = await refreshDeliveryState(orgId, doc._id, session)
    const delivery = await Delivery.findOne({ _id: created!._id, orgId }).session(session).lean().exec()
    return { delivery, certificate, state }
  })
}

function reasonOf(reason: unknown): string {
  const r = trimmed(reason, 500)
  if (!r) throw new DeliveryError(422, 'reason_required', 'A storno says why')
  return r
}

/** Storno a certificate inside `session`, freeing its deliveries for another one. */
async function stornoCertificateIn(orgId: string, cert: any, userId: string, reason: string, session: ClientSession): Promise<void> {
  await DeliveryCertificate.updateOne(
    { _id: cert._id, orgId, status: 'active' },
    { $set: { status: 'storno', stornoAt: new Date(), stornoBy: userId, stornoReason: reason } },
    { session },
  ).exec()
  await Delivery.updateMany({ orgId, certificateId: cert._id }, { $unset: { certificateId: 1 } }, { session }).exec()
}

/**
 * R5: storno a delivery (and its protocol). Its numbers stay used, its quantities become deliverable again, and an
 * active certificate that covers it is storno'd with it (answered as `certificate`).
 */
export async function stornoDelivery(orgId: string, userId: string, id: string, reasonGiven: unknown): Promise<{ delivery: any; certificate: any | null; state: DeliveryState }> {
  const reason = reasonOf(reasonGiven)
  return inTransaction(async (session) => {
    const d: any = await Delivery.findOne({ _id: idOf(id, 'Delivery'), orgId }).session(session).lean().exec()
    if (!d) throw new DeliveryError(404, 'not_found', 'Delivery not found')
    if (d.status !== 'active') throw new DeliveryError(409, 'already_storno', `${d.number} is already reversed`)
    let certificate: any = null
    if (d.certificateId) {
      const cert: any = await DeliveryCertificate.findOne({ _id: d.certificateId, orgId, status: 'active' }).session(session).lean().exec()
      if (cert) {
        await stornoCertificateIn(orgId, cert, userId, `${d.number}: ${reason}`, session)
        certificate = await DeliveryCertificate.findOne({ _id: cert._id, orgId }).session(session).lean().exec()
      }
    }
    await Delivery.updateOne(
      { _id: d._id, orgId, status: 'active' },
      { $set: { status: 'storno', stornoAt: new Date(), stornoBy: userId, stornoReason: reason }, $unset: { certificateId: 1 } },
      { session },
    ).exec()
    const state = await refreshDeliveryState(orgId, d.invoiceId, session)
    const delivery = await Delivery.findOne({ _id: d._id, orgId }).session(session).lean().exec()
    return { delivery, certificate, state }
  })
}

export interface CreateCertificateInput {
  invoiceId: string
  deliveryIds: string[]
  date?: string
}

/** R3: a certificate over one or more active deliveries of one document, none of them in another active certificate. */
export async function createCertificate(orgId: string, userId: string, input: CreateCertificateInput): Promise<{ certificate: any; state: DeliveryState }> {
  const ids = [...new Set((input.deliveryIds ?? []).map(String))]
  if (!ids.length) throw new DeliveryError(422, 'no_deliveries', 'A certificate covers at least one delivery')
  const bad = ids.filter(i => !isValidObjectId(i))
  if (bad.length) throw new DeliveryError(422, 'unknown_delivery', 'A delivery named is not one of this organization', { deliveryIds: bad })
  await adoptBeforeWrite(orgId, input.invoiceId)
  const date = await dayOf(orgId, input.date)
  return inTransaction(async (session) => {
    const doc = await deliverableDocument(orgId, input.invoiceId, session)
    const found: any[] = await Delivery.find({ orgId, _id: { $in: ids } }).session(session).lean().exec()
    if (found.length !== ids.length) {
      const known = new Set(found.map(d => String(d._id)))
      throw new DeliveryError(422, 'unknown_delivery', 'A delivery named is not one of this organization', { deliveryIds: ids.filter(i => !known.has(i)) })
    }
    for (const d of found) {
      if (String(d.invoiceId) !== String(doc._id)) throw new DeliveryError(422, 'delivery_of_another_document', `${d.number} delivers ${d.invoiceNumber}, not ${doc.invoiceNumber}`, { deliveryId: String(d._id) })
      if (d.status !== 'active') throw new DeliveryError(422, 'delivery_storno', `${d.number} is reversed`, { deliveryId: String(d._id) })
      if (d.certificateId) {
        const cert: any = await DeliveryCertificate.findOne({ _id: d.certificateId, orgId }, { number: 1 }).session(session).lean().exec()
        throw new DeliveryError(409, 'delivery_certified', `${d.number} is already in ${cert?.number ?? 'a certificate'}`, { deliveryId: String(d._id), certificateNumber: cert?.number })
      }
    }
    const number = await allocate(orgId, 'certificate', date, session)
    const [cert] = await DeliveryCertificate.create([{
      orgId, number, invoiceId: doc._id, invoiceNumber: doc.invoiceNumber, invoiceType: doc.type,
      ...(doc.contactId ? { contactId: doc.contactId } : {}),
      date, deliveryIds: found.map(d => d._id), status: 'active', createdBy: userId,
    }], { session })
    await Delivery.updateMany({ orgId, _id: { $in: found.map(d => d._id) }, certificateId: null }, { $set: { certificateId: cert!._id } }, { session }).exec()
    const state = await refreshDeliveryState(orgId, doc._id, session)
    return { certificate: cert!.toObject(), state }
  })
}

/** R5: storno a certificate. Its number stays used; its deliveries stay active and may be covered again. */
export async function stornoCertificate(orgId: string, userId: string, id: string, reasonGiven: unknown): Promise<{ certificate: any; state: DeliveryState }> {
  const reason = reasonOf(reasonGiven)
  return inTransaction(async (session) => {
    const cert: any = await DeliveryCertificate.findOne({ _id: idOf(id, 'Certificate'), orgId }).session(session).lean().exec()
    if (!cert) throw new DeliveryError(404, 'not_found', 'Certificate not found')
    if (cert.status !== 'active') throw new DeliveryError(409, 'already_storno', `${cert.number} is already reversed`)
    await stornoCertificateIn(orgId, cert, userId, reason, session)
    const state = await refreshDeliveryState(orgId, cert.invoiceId, session)
    return { certificate: await DeliveryCertificate.findOne({ _id: cert._id, orgId }).session(session).lean().exec(), state }
  })
}

/** Whether a document has an active delivery or certificate: a voided one with any is a void whose storno failed. */
export async function hasActiveDeliveries(orgId: string, invoiceId: unknown): Promise<boolean> {
  if (!isValidObjectId(invoiceId)) return false
  return !!(await Delivery.exists({ orgId, invoiceId, status: 'active' }) || await DeliveryCertificate.exists({ orgId, invoiceId, status: 'active' }))
}

/** R5: a voided document's active deliveries and certificates are storno'd, all with one reason. */
export async function stornoDeliveriesOfDocument(orgId: string, invoiceId: unknown, userId: unknown, reason = 'The document was voided'): Promise<{ deliveries: number; certificates: number }> {
  if (!(await hasActiveDeliveries(orgId, invoiceId))) return { deliveries: 0, certificates: 0 }
  return inTransaction(async (session) => {
    const at = new Date()
    const stamp = { stornoAt: at, ...(userId ? { stornoBy: userId } : {}), stornoReason: reason }
    const certs = await DeliveryCertificate.updateMany({ orgId, invoiceId, status: 'active' }, { $set: { status: 'storno', ...stamp } }, { session }).exec()
    const dels = await Delivery.updateMany({ orgId, invoiceId, status: 'active' }, { $set: { status: 'storno', ...stamp }, $unset: { certificateId: 1 } }, { session }).exec()
    await refreshDeliveryState(orgId, invoiceId, session)
    return { deliveries: dels.modifiedCount, certificates: certs.modifiedCount }
  })
}

/**
 * R5 for `POST /invoices/:id/void`, which has no transaction (its stock, its order and its links are written one after
 * another): the voided document's deliveries and certificates are storno'd after it, all or none, in a transaction of
 * their own. Null when that is done; else the refusal the route answers (409 `deliveries_not_reversed`): the document is
 * voided and its deliveries still stand, nothing more can be delivered of it (`document_voided`), and a void of it again
 * finishes the storno.
 */
export async function stornoAfterVoid(orgId: string, invoiceId: string, invoiceNumber: string, userId: unknown): Promise<{ code: string; message: string } | null> {
  try {
    await stornoDeliveriesOfDocument(orgId, invoiceId, userId)
    return null
  } catch (e: any) {
    logger.error({ orgId, documentId: invoiceId, err: e?.message }, 'deliveries: the voided document\'s deliveries were not reversed')
    return { code: 'deliveries_not_reversed', message: `${invoiceNumber} is voided, but its deliveries were not reversed. Void it again to reverse them.` }
  }
}

/** What `GET /invoices/:id/deliveries` answers: the document's deliveries, certificates and what remains of each line. */
export async function deliveriesOfDocument(orgId: string, invoiceId: string): Promise<Record<string, unknown> | null> {
  if (!isValidObjectId(invoiceId)) return null
  const doc: any = await Invoice.findOne({ _id: invoiceId, orgId }).lean().exec()
  // Only a document that is delivered (R2) has deliveries to read. Any other (a supplier bill, a proforma) is not found
  // here, as it is not for a role that reads sales documents only (`GET /invoices/:id` reads by its kind; this route's
  // rule is the sales one).
  if (!doc || !inDeliveryScope(doc)) return null
  const [deliveries, certificates, org]: [any[], any[], any] = await Promise.all([
    Delivery.find({ orgId, invoiceId: doc._id }).sort({ date: 1, number: 1 }).lean().exec(),
    DeliveryCertificate.find({ orgId, invoiceId: doc._id }).sort({ date: 1, number: 1 }).lean().exec(),
    Org.findById(orgId, { 'settings.invoicing': 1 }).lean().exec(),
  ])
  const progress = deliveryProgress(doc.lines, deliveries)
  const certNumber = new Map((certificates).map(c => [String(c._id), c.number]))
  return {
    invoice: { _id: doc._id, invoiceNumber: doc.invoiceNumber, type: doc.type, status: doc.status, issueDate: doc.issueDate, paymentMethod: doc.paymentMethod },
    inScope: inDeliveryScope(doc),
    deliveries: (deliveries).map(d => ({ ...d, certificateNumber: d.certificateId ? certNumber.get(String(d.certificateId)) ?? null : null })),
    certificates,
    lines: progress.lines,
    deliveryStatus: progress.status,
    deliveryCount: (deliveries).filter(d => d.status === 'active').length,
    certificateCount: (certificates).filter(c => c.status === 'active').length,
    required: deliveryRequired(doc, deliveryRequiredMethodsOf(org)),
    // The legacy numbers the document carried before deliveries (R7), readable until a later release drops them.
    legacy: { ppProtocolNumber: doc.ppProtocolNumber ?? null, certificateNumber: doc.certificateNumber ?? null },
  }
}

// ── R7: the numbers a document carried before deliveries existed ──────────────────────────────────────────────────

export type AdoptResult = 'adopted' | 'has_deliveries' | 'nothing_to_adopt' | 'not_in_scope' | 'not_issued' | 'not_found'

/**
 * R7, for one document: its `ppProtocolNumber` and/or `certificateNumber` become ONE full delivery (every deliverable
 * line, its whole quantity, dated the document's issue date) that keeps the PPP number, with a newly issued PPP when it
 * had a CERT only, and a certificate over it that keeps the CERT number when it had one. The delivery gets a new DEL
 * number. A voided document's are made already storno'd: the numbers stay used, nothing stays delivered.
 *
 * Idempotent: a document with any delivery is left alone (`has_deliveries`), and one migrated delivery per document is
 * all the index allows (`one_migrated_delivery`). The migration (`0034-deliveries-from-companion-numbers`) runs it for
 * every such document of the node's orgs; the first delivery write on a document runs it too, so a document printed
 * before the migration ran is never delivered twice.
 */
export async function adoptLegacyCompanions(orgId: string, invoiceId: string): Promise<AdoptResult> {
  if (!isValidObjectId(invoiceId)) return 'not_found'
  return inTransaction(async (session) => {
    const doc: any = await Invoice.findOne({ _id: invoiceId, orgId }).session(session).lean().exec()
    if (!doc) return 'not_found'
    if (!inDeliveryScope(doc)) return 'not_in_scope'
    // A draft delivered nothing (a draft is never delivered): numbers it carries are left to its issue.
    if (doc.status === 'draft') return 'not_issued'
    const ppp = typeof doc.ppProtocolNumber === 'string' ? doc.ppProtocolNumber.trim() : ''
    const cert = typeof doc.certificateNumber === 'string' ? doc.certificateNumber.trim() : ''
    if (!ppp && !cert) return 'nothing_to_adopt'
    if (await Delivery.exists({ orgId, invoiceId: doc._id }).session(session)) return 'has_deliveries'

    const date: Date = doc.issueDate
    const voided = doc.status === 'voided' || doc.status === 'cancelled'
    const storno = voided ? { status: 'storno', stornoAt: doc.voidedAt ?? new Date(), stornoReason: 'The document was voided' } : { status: 'active' }
    const lines = (doc.lines || [])
      .map((l: any, index: number) => ({ l, index }))
      .filter(({ l }: any) => qty(l.quantity) > 0)
      .map(({ l, index }: any) => ({
        lineId: lineKeyOf(l, index), ...(l.productId ? { productId: l.productId } : {}),
        name: l.description ?? '', unit: l.unit ?? '', quantity: qty(l.quantity),
      }))
    const base = {
      orgId, invoiceId: doc._id, invoiceNumber: doc.invoiceNumber, invoiceType: doc.type,
      ...(doc.contactId ? { contactId: doc.contactId } : {}), date, migrated: true,
      ...(doc.createdBy ? { createdBy: doc.createdBy } : {}),
    }
    const number = await allocate(orgId, 'delivery', date, session)
    const pppNumber = ppp || await allocate(orgId, 'pp_protocol', date, session)
    const [delivery] = await Delivery.create([{ ...base, number, pppNumber, lines, note: trimmed(doc.companionNote, 1000), ...storno }], { session })
    if (cert) {
      const [certificate] = await DeliveryCertificate.create([{ ...base, number: cert, deliveryIds: [delivery!._id], ...storno }], { session })
      if (!voided) await Delivery.updateOne({ _id: delivery!._id, orgId }, { $set: { certificateId: certificate!._id } }, { session }).exec()
    }
    await refreshDeliveryState(orgId, doc._id, session)
    return 'adopted'
  })
}

/**
 * R7 before the first delivery write on a document, for one printed before the migration ran. A document whose old
 * numbers cannot be taken over (a number another document of the org already holds) is logged and delivered as it is.
 */
async function adoptBeforeWrite(orgId: string, invoiceId: string): Promise<void> {
  try {
    await adoptLegacyCompanions(orgId, invoiceId)
  } catch (e: any) {
    if (isDuplicateKey(e)) {
      console.warn(`[deliveries] the old companion numbers of document ${invoiceId} (org ${orgId}) were not taken over: ${e?.message ?? e}`)
      return
    }
    throw e
  }
}
