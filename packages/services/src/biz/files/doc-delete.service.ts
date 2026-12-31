import { errorWords } from '../duplicate-words.js'
import { stornoDeliveriesOfDocument } from '../deliveries/delivery.service.js'
import { DocFile, Invoice, StockMovement, Product, StockLevel } from 'db/models'
import { getRepos } from '../../context.js'
import { createAuditEntry } from '../audit-log.service.js'
import { reverseInvoiceStockMovement } from '../invoicing.service.js'
import { liveInvoiceNumbersFor } from '../cash-sale-invoice.service.js'
import { releaseReceiptLinks } from '../receipt-bill.service.js'
import { releaseDispatchLinks } from '../dispatch-invoice.service.js'
import { syncOrderForInvoice } from '../reservation.service.js'
import { isImmutableRegisterDocument, REGISTER_DOCUMENT_IMMUTABLE } from '../cash-register/immutability.js'
import { isImportedDocument } from '../cash-register/imported-document.js'
import { freezeRefusal } from '../cash-register/payment-receipt.service.js'
import { removalReversalNote } from 'config/movement-notes'
import type { IStockMovement } from 'dal/entities'
import type { ClientSession } from 'mongoose'
import { costingOfArticles } from '../costing.service.js'
import { mirrorLines, reversalShape } from '../movement-revert.service.js'
import { announceMovementConfirmed, confirmMovement, MovementClaimedError, unclaimedMovement } from '../warehouse.service.js'
import { createNumberedMovement } from '../movement-number.js'
import { inTransaction } from '../transaction.js'
import { documentDay } from '../local-day.js'
import { orgTimeZone } from '../org-day.js'
import { averagesOf } from './doc-average.js'
import { reconcileMovementsOf } from './doc-booked.js'
import { unmarkByHand } from './doc-keep.js'
import { DocClaimLostError, DocFileBusyError, withDocClaim, type DocClaim } from './doc-claim.js'
import { removeDocument } from './doc-trash.js'

/**
 * Files app — batch removal of uploaded documents WITH rollback of everything their commit
 * created: issued invoices are voided (stock restored), stock movements are reversed by a
 * mirrored compensating movement, and products the import created are deactivated when nothing
 * else references them. The DocFile row is then hard-deleted (the unique {orgId,docType,docNumber}
 * index would otherwise block a corrected re-upload) and its bytes moved to `docs/_deleted/`.
 *
 * DRY-RUN by default: `planDeleteDocFiles` (and `deleteDocFiles` without `execute`) return the full
 * manifest — what would be voided, reversed, deactivated and deleted, plus the resulting stock
 * impact per product — and change nothing.
 *
 * ⚠ THE PROVENANCE GUARD is the important part. A document can be re-uploaded over a booking made
 * by an EARLIER version of itself (this happened on 2026-08-31: a day's worth of already-booked
 * 08-28 documents was re-uploaded by mistake, which re-dated the DocFile rows but left the real
 * invoices and movements untouched). Reversing then would destroy a legitimate accounting day.
 * So: when a booking was created BEFORE the current file version was uploaded, the plan marks it
 * `provenanceMismatch` and refuses to roll it back unless the caller passes `force`. Not where a person reconciled the
 * document to that version (#1602): what the earlier ones booked is then part of what this one says.
 *
 * ⚠ A document's stock goes back whole or not at all, what its reconciles booked included (`doc-booked.ts`): a part of it
 * taken back left the average, the ledger and the quantity saying three different things.
 */

export type DocDeleteAction = 'void' | 'reverse' | 'deactivate' | 'skip' | 'already_reversed' | 'in_use'

export interface PlannedInvoice { id: string; number: string; status: string; total: number; issueDate?: string; action: DocDeleteAction }
export interface PlannedMovement { id: string; number: string; type: string; status: string; date?: string; lineCount: number; action: DocDeleteAction }
export interface PlannedProduct { id: string; sku?: string; name?: string; action: DocDeleteAction; reason?: string }
export interface StockImpact { productId: string; sku?: string; name?: string; delta: number; current: number; after: number; negative: boolean }

export interface DocDeletePlan {
  docFileId: string; docNumber: string; docType: string; docDate: string; originalName: string
  status: string; version: number
  invoices: PlannedInvoice[]; movements: PlannedMovement[]; products: PlannedProduct[]
  warnings: string[]
  /** A booking predates this file's current version — the upload did not create it. */
  provenanceMismatch: boolean
  /** Set when the document cannot be processed as asked; nothing is touched. */
  blocked?: string
}

export interface DocDeleteResult {
  plans: DocDeletePlan[]
  stockImpact: StockImpact[]
  totals: { docs: number; invoices: number; movements: number; products: number; blocked: number }
  executed: boolean
  voided?: string[]; reversals?: string[]; deactivated?: string[]; deleted?: string[]
  warnings?: string[]
}

export interface DocDeleteOptions {
  /** Undo what the commit created. With `false` only the file + DocFile row go (bookings stay). */
  rollback?: boolean
  /** Deactivate products this import created, when nothing else references them. */
  removeProducts?: boolean
  /** Roll back even where the booking predates the current file version. Requires intent. */
  force?: boolean
  /** Perform it. Without this nothing is written. */
  execute?: boolean
}

const r2 = (v: number) => +v.toFixed(2)

/** Products the commit created: exact when recorded, else the analysis' new-product drafts by name. */
async function resolveCreatedProducts(orgId: string, doc: any): Promise<any[]> {
  const ids = (doc.createdProductIds || []).map(String)
  if (ids.length) return Product.find({ orgId, _id: { $in: ids } }).select('_id sku name').lean()
  const drafts = ((doc.analysis as any)?.mapped?.newProducts || []) as any[]
  const names = drafts.map((d) => String(d?.name || '').trim()).filter(Boolean)
  if (!names.length) return []
  const lowered = names.map((n) => n.toLocaleLowerCase('bg'))
  return Product.find({ orgId, nameLower: { $in: lowered } }).select('_id sku name').lean()
}

/** Does anything outside this document's own bookings still reference the product? */
async function productIsInUse(orgId: string, productId: string, ownMovementIds: string[], ownInvoiceIds: string[]): Promise<boolean> {
  const mv = await StockMovement.countDocuments({ orgId, 'lines.productId': productId, _id: { $nin: ownMovementIds } } as any)
  if (mv > 0) return true
  const inv = await Invoice.countDocuments({ orgId, 'lines.productId': productId, _id: { $nin: ownInvoiceIds } } as any)
  return inv > 0
}

/** Build the manifest for one document. Reads only. */
async function planOne(orgId: string, doc: any, opts: DocDeleteOptions): Promise<DocDeletePlan> {
  const zone = await orgTimeZone(orgId)
  const plan: DocDeletePlan = {
    docFileId: String(doc._id), docNumber: doc.docNumber, docType: doc.docType, docDate: doc.docDate,
    originalName: doc.originalName, status: doc.status, version: doc.version,
    invoices: [], movements: [], products: [], warnings: [], provenanceMismatch: false,
  }
  const ids = [...new Set<string>([...(doc.committedIds || []), ...(await reconcileMovementsOf(orgId, doc)).map(m => m._id)].map(String))]
  const reconciled = !!doc.committedChecksum && doc.committedChecksum === doc.currentChecksum && doc.committedVersion === doc.version
  const uploadedAt = doc.uploadedAt && !reconciled ? new Date(doc.uploadedAt) : null

  // ── invoices + movements this document booked ──
  for (const id of ids) {
    const inv: any = await Invoice.findOne({ orgId, _id: id }).select('invoiceNumber type direction reference statusHistory status total issueDate createdAt register.origin register.stornoState').lean()
    if (inv) {
      const stale = uploadedAt && inv.createdAt && new Date(inv.createdAt) < uploadedAt
      if (stale) plan.provenanceMismatch = true
      // FR-21.11: a till document or a storno is never voided, whatever booked it.
      const immutable = isImmutableRegisterDocument(inv)
      if (immutable) plan.warnings.push(`${inv.invoiceNumber}: ${REGISTER_DOCUMENT_IMMUTABLE.message}`)
      // FR-23 §2.7: nor a document a receipt or a refund's storno stands on, printed or held. The device has
      // that money, and a void here would leave a fiscal document the books say was never paid. ⚠ Asked here,
      // not left to what a commit books today: `printsAtCounter` keeps a receipt off an imported document, and
      // nothing tells this path if that ever stops being true. In the refusal's own words, each its way out.
      const frozen: any = !immutable && opts.rollback && inv.status !== 'voided' ? await freezeRefusal(orgId, String(inv._id)) : null
      if (frozen) plan.warnings.push(`${inv.invoiceNumber}: ${frozen.message}`)
      let action: DocDeleteAction = inv.status === 'voided' ? 'already_reversed' : immutable || frozen || !opts.rollback ? 'skip' : stale && !opts.force ? 'skip' : 'void'
      // #171: an invoice issued for this cash sale says the goods left on it. Voiding the sale
      // under it would put them back on the shelf while the customer's invoice still stands.
      if (action === 'void' && inv.type === 'cash_sale') {
        const invoiced = await liveInvoiceNumbersFor(orgId, String(inv._id))
        if (invoiced.length) {
          plan.blocked = `${inv.invoiceNumber} is invoiced by ${invoiced.join(', ')} — void those invoices before rolling it back`
          action = 'skip'
        }
      }
      if (action === 'void' && inv.direction === 'outgoing' && isImportedDocument(inv) && /^\d+$/.test(String(inv.reference ?? '')) && String(inv.invoiceNumber).endsWith(`-${inv.reference}`)) plan.warnings.push(numberStaysTaken(inv.invoiceNumber))
      plan.invoices.push({
        id: String(inv._id), number: inv.invoiceNumber, status: inv.status, total: inv.total, issueDate: documentDay(inv.issueDate, zone) || undefined,
        action,
      })
      continue
    }
    // #1763: a person entered it, and the file is only kept with it: it stays, whatever else goes.
    const hand = (doc.handIds ?? []).some((h: unknown) => String(h) === id)
    const mv: any = await StockMovement.findOne({ orgId, _id: id }).select('movementNumber type status date lines createdAt invoiceId reversedBy').lean()
    if (mv) {
      const stale = !hand && uploadedAt && mv.createdAt && new Date(mv.createdAt) < uploadedAt
      if (hand) plan.warnings.push(`${mv.movementNumber}: entered by hand, it stays as it is`)
      if (stale) plan.provenanceMismatch = true
      let action: DocDeleteAction = hand ? 'skip' : mv.status === 'cancelled' || mv.reversedBy ? 'already_reversed' : !opts.rollback ? 'skip' : stale && !opts.force ? 'skip' : 'reverse'
      // FR-22 §5.4: a live document that took this movement as its stock — a bill made from the
      // receipt (`stockSource`, FR-22.31), an invoice converted from the note — moved nothing
      // itself. Reversing the movement under it would leave that document standing on goods
      // that are no longer booked. Void the document first.
      if (action === 'reverse' && mv.invoiceId) {
        const holder: any = await Invoice.findOne({ orgId, _id: mv.invoiceId, 'stockSource.movementIds': mv._id })
          .select('invoiceNumber status').lean()
        if (holder && !['voided', 'cancelled'].includes(holder.status)) {
          plan.blocked = `${mv.movementNumber} is billed by ${holder.invoiceNumber} — void that document before rolling it back`
          action = 'skip'
        }
      }
      plan.movements.push({
        id: String(mv._id), number: mv.movementNumber, type: mv.type, status: mv.status, date: documentDay(mv.date, zone) || undefined, lineCount: (mv.lines || []).length,
        action,
      })
      continue
    }
    plan.warnings.push(`committed id ${id} no longer resolves to an invoice or movement`)
  }

  if (plan.provenanceMismatch && !opts.force) for (const m of plan.movements) if (m.action === 'reverse') m.action = 'skip'
  if (plan.provenanceMismatch) {
    plan.warnings.push(
      'a booking predates this file\'s current version — it was NOT created by this upload' +
      (opts.force ? ' (forced: it will still be rolled back)' : ' (rollback skipped; pass force to override)'),
    )
  }

  // ── products the import created ──
  if (opts.rollback && opts.removeProducts) {
    const ownMv = plan.movements.map((m) => m.id)
    const ownInv = plan.invoices.map((i) => i.id)
    for (const p of await resolveCreatedProducts(orgId, doc)) {
      const inUse = await productIsInUse(orgId, String(p._id), ownMv, ownInv)
      const exact = (doc.createdProductIds || []).length > 0
      plan.products.push({
        id: String(p._id), sku: p.sku, name: String(p.name || '').trim(),
        action: inUse ? 'in_use' : 'deactivate',
        reason: inUse ? 'referenced by other documents' : exact ? undefined : 'matched by name (not recorded at commit time) — verify before removing',
      })
    }
  }
  return plan
}

/** Net stock change the rollback would cause, per product (reversals + invoice voids). */
async function computeStockImpact(orgId: string, plans: DocDeletePlan[]): Promise<StockImpact[]> {
  const delta = new Map<string, number>()
  for (const plan of plans) {
    for (const m of plan.movements) {
      if (m.action !== 'reverse') continue
      // A draft moved nothing: it is cancelled.
      const mv: any = await StockMovement.findOne({ orgId, _id: m.id, status: { $ne: 'draft' } }).select('lines toWarehouseId fromWarehouseId').lean()
      if (!mv) continue
      // Reversing mirrors the original: a receipt (to) gives back stock, a transfer/adjustment (from) returns it.
      const sign = mv.toWarehouseId ? -1 : 1
      for (const l of mv.lines || []) delta.set(String(l.productId), (delta.get(String(l.productId)) || 0) + sign * Number(l.quantity))
    }
    for (const i of plan.invoices) {
      if (i.action !== 'void') continue
      const inv: any = await Invoice.findOne({ orgId, _id: i.id }).select('lines direction').lean()
      if (!inv) continue
      // Voiding an outgoing invoice puts the dispatched goods back; an incoming one takes them out.
      const sign = inv.direction === 'incoming' ? -1 : 1
      for (const l of inv.lines || []) if (l.productId) delta.set(String(l.productId), (delta.get(String(l.productId)) || 0) + sign * Number(l.quantity || 0))
    }
  }
  const out: StockImpact[] = []
  for (const [productId, d] of delta) {
    if (Math.abs(d) < 0.001) continue
    const p: any = await Product.findOne({ orgId, _id: productId }).select('sku name').lean()
    const levels: any[] = await StockLevel.find({ orgId, productId }).select('quantity').lean()
    const current = levels.reduce((s, l) => s + (Number(l.quantity) || 0), 0)
    const after = r2(current + d)
    out.push({ productId, sku: p?.sku, name: String(p?.name || '').trim(), delta: r2(d), current: r2(current), after, negative: after < 0 })
  }
  return out.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
}

interface Mirror { of: any; draft: Record<string, unknown>; bringsIn: boolean }

/**
 * What takes a completed movement back, as `movement-revert.service` does: at the costs it moved at, so that the average
 * goes back to what it would be without the document, and with its journal entry swapped. ⚠ Taken out at the average, as
 * until #1602, goods imported at 2.00 left their weight in the average for good, and the receipt's entry stood.
 *
 * An article in layers or at a standard cost has no average to put back: its goods go by an adjustment at the average, as
 * before #1602, and come back by one (ruled for #1602). ⚠ An adjustment posts no journal entry.
 */
async function mirrorsOf(orgId: string, mv: any): Promise<Mirror[]> {
  const shape = reversalShape(mv)
  if (!shape) throw new Error(`${mv.movementNumber} names no warehouse: it moved no stock to put back`)
  const { negate: _negate, ...sides } = shape
  const costing = await costingOfArticles(orgId, mv.lines.map((l: any) => l.productId))
  const averaged = (l: any) => (costing.get(String(l.productId))?.method ?? 'wac') === 'wac'
  const both = !!mv.fromWarehouseId && !!mv.toWarehouseId
  const lines = await mirrorLines(orgId, both ? mv : { ...mv, lines: mv.lines.filter(averaged) }, shape)
  const layered = both ? [] : mv.lines.filter((l: any) => !averaged(l)).map((l: any) => ({ productId: l.productId, quantity: l.quantity, unitCost: l.unitCost, totalCost: l.totalCost }))
  return [
    ...(layered.length ? [{ of: mv, bringsIn: !mv.toWarehouseId, draft: { type: 'adjustment', ...(mv.toWarehouseId ? { fromWarehouseId: mv.toWarehouseId } : { toWarehouseId: mv.fromWarehouseId }), lines: layered } }] : []),
    ...(lines.length ? [{ of: mv, bringsIn: !shape.fromWarehouseId && !shape.negate, draft: { ...sides, lines, reversalOf: mv._id } }] : []),
  ]
}

/** The articles of a removal whose average cost could not be put back (`doc-average.ts`), by name: the first few. */
async function averageUnknownWarning(orgId: string, docNumber: string, productIds: string[]): Promise<string> {
  const named = await Product.find({ orgId, _id: { $in: productIds.slice(0, 5) } }).select('name sku').lean()
  const names = named.map(p => String(p.name || p.sku || '').trim()).join(', ')
  return `${docNumber}: the average cost of these articles could not be put back, check it: ${names}${productIds.length > named.length ? ` (+${productIds.length - named.length})` : ''}`
}

/** Take back all the stock of one document, or none of it. Answers the numbers of what it booked, and what a person has to look at. */
async function reverseMovements(orgId: string, userId: string, ids: string[], docNumber: string, claim: DocClaim): Promise<{ numbers: string[]; warnings: string[] }> {
  if (!ids.length) return { numbers: [], warnings: [] }
  const r = getRepos()
  const { booked, unknown } = await inTransaction(async (session: ClientSession) => {
    await claim.hold(session)
    const found: any[] = await StockMovement.find({ orgId, _id: { $in: ids } }, {}, { session }).lean()
    const gone = ids.find(id => !found.some(m => String(m._id) === id))
    if (gone) throw new Error(`movement ${gone} not found`)
    for (const mv of found.filter(m => m.status === 'draft')) {
      const { modifiedCount } = await StockMovement.updateOne({ orgId, _id: mv._id, status: 'draft', ...unclaimedMovement() }, { $set: { status: 'cancelled' } }, { session })
      if (!modifiedCount) throw new MovementClaimedError(mv.movementNumber)
    }
    const costing = await costingOfArticles(orgId, found.flatMap(m => m.lines.map((l: any) => l.productId)))
    const putAveragesBack = await averagesOf(orgId, found, id => (costing.get(id)?.method ?? 'wac') === 'wac', session)
    const mirrors: Mirror[] = []
    for (const mv of found.filter(m => m.status !== 'draft')) mirrors.push(...await mirrorsOf(orgId, mv))
    // What comes back in goes first: the level then holds the value the rest takes with it (`moveLevel`).
    mirrors.sort((a, b) => Number(b.bringsIn) - Number(a.bringsIn))
    const booked: IStockMovement[] = []
    // One moment dates the mirrors and gives their numbers their year (#1402).
    const at = new Date()
    for (const { of: mv, draft } of mirrors) {
      const lines = draft.lines as Array<{ totalCost?: number }>
      const rev = await createNumberedMovement(r, orgId, {
        status: 'draft', date: at, ...draft, totalAmount: r2(lines.reduce((s, l) => s + (l.totalCost ?? 0), 0)), createdBy: userId,
        notes: removalReversalNote(mv.movementNumber, docNumber),
      }, { session })
      booked.push(await confirmMovement(String(rev.id), r, { session }))
      // ⚠ Reverted by hand a moment ago (`movement-revert.service`): taken back twice, the goods would be gone twice.
      const { matchedCount } = await StockMovement.updateOne(
        { orgId, _id: mv._id, $or: [{ reversedBy: null }, { reversedBy: { $in: booked.map(m => m.id) } }] } as any,
        { $set: { reversedBy: rev.id, reversedAt: new Date() } }, { session },
      )
      if (!matchedCount) throw new Error(`${mv.movementNumber} was reverted a moment ago`)
    }
    return { booked, unknown: await putAveragesBack() }
  })
  // After the commit (FR-29.7), as a confirm sends it.
  for (const m of booked) announceMovementConfirmed(m)
  return { numbers: booked.map(m => m.movementNumber), warnings: unknown.length ? [await averageUnknownWarning(orgId, docNumber, unknown)] : [] }
}

/** Void an issued invoice through the same path the invoicing controller uses. */
async function voidInvoice(orgId: string, userId: string, invId: string): Promise<void> {
  const r = getRepos()
  const inv: any = await r.invoices.findOne({ id: invId, orgId } as any)
  if (!inv) throw new Error(`invoice ${invId} not found`)
  await reverseInvoiceStockMovement(inv, userId, undefined, inv.orderId ? { allowNegative: true } : undefined)
  const history = [...(inv.statusHistory || []), { status: 'voided', fromStatus: inv.status, changedAt: new Date(), changedBy: userId, reason: 'source document removed' }]
  const updated = await r.invoices.update(invId, { status: 'voided', voidedAt: new Date(), statusHistory: history } as any)
  try { await syncOrderForInvoice(orgId, updated || inv, userId) } catch { /* no order linkage on migration invoices */ }
  // A bill linked to goods receipts gives them back, and a supplier it gave them, as the void route does.
  await releaseReceiptLinks(orgId, inv, userId)
  // And an invoice linked to stock notes gives those back (FR-22.61).
  await releaseDispatchLinks(orgId, inv, userId)
  // FR-35 (R5): its deliveries and certificates are storno'd with it.
  await stornoDeliveriesOfDocument(orgId, invId, userId)
}

/** #1812: a removal of which a newer version came while it took back the bookings; #1818: or left them standing. */
export const newerStays = (docNumber: string) => `${docNumber}: a newer version of it was uploaded meanwhile, and stays as a document that is not booked`
export const newerStaysBooked = (docNumber: string) => `${docNumber}: a newer version of it was uploaded meanwhile, and stays; what was booked before was not taken back`
/** #1818: what of its paper's file the person has to know of. */
export const fileDamaged = (docNumber: string) => `${docNumber}: its file was damaged, and is in the trash folder as it was`
export const fileNotTrashed = (docNumber: string) => `${docNumber}: file bytes could not be moved to the trash folder`
/** #1818: a sale of its own number (`persist.ts#numberTaken`). Said in the plan, before it is done. */
export const numberStaysTaken = (number: string) => `${number}: it is voided and keeps its number, so this document cannot be imported again`

/** Plan only — reads nothing but the manifest. */
export async function planDeleteDocFiles(orgId: string, docFileIds: string[], opts: DocDeleteOptions = {}): Promise<DocDeleteResult> {
  return deleteDocFiles(orgId, '', docFileIds, { ...opts, execute: false })
}

export async function deleteDocFiles(
  orgId: string, userId: string, docFileIds: string[],
  opts: DocDeleteOptions = {},
  onProgress?: (done: number, total: number, label: string) => void,
): Promise<DocDeleteResult> {
  const options: DocDeleteOptions = { rollback: opts.rollback !== false, removeProducts: !!opts.removeProducts, force: !!opts.force, execute: !!opts.execute }
  const docs: any[] = await DocFile.find({ orgId, _id: { $in: docFileIds } }).lean()
  const byId = new Map(docs.map((d) => [String(d._id), d]))

  const plans: DocDeletePlan[] = []
  for (const id of docFileIds) {
    const doc = byId.get(String(id))
    if (!doc) {
      plans.push({ docFileId: String(id), docNumber: '?', docType: '?', docDate: '?', originalName: '?', status: '?', version: 0, invoices: [], movements: [], products: [], warnings: [], provenanceMismatch: false, blocked: 'DocFile not found' })
      continue
    }
    plans.push(await planOne(orgId, doc, options))
  }
  const stockImpact = await computeStockImpact(orgId, plans)
  const totals = {
    docs: plans.filter((p) => !p.blocked).length,
    invoices: plans.reduce((s, p) => s + p.invoices.filter((i) => i.action === 'void').length, 0),
    movements: plans.reduce((s, p) => s + p.movements.filter((m) => m.action === 'reverse').length, 0),
    products: plans.reduce((s, p) => s + p.products.filter((x) => x.action === 'deactivate').length, 0),
    blocked: plans.filter((p) => p.blocked).length,
  }
  const preview: DocDeleteResult = { plans, stockImpact, totals, executed: false }
  if (!options.execute) return preview

  // ── execute, in the reverse of the order things were created ──
  const voided: string[] = [], reversals: string[] = [], deactivated: string[] = [], deleted: string[] = [], warnings: string[] = []
  let done = 0
  for (const [index, planned] of plans.entries()) {
    if (planned.blocked) { onProgress?.(++done, plans.length, planned.docNumber); continue }
    try {
      await withDocClaim(orgId, planned.docFileId, async (claimed, claim) => {
        // Planned again: what was read before the claim may have been booked, reconciled or removed since.
        const doc = claimed.toObject(), plan = plans[index] = await planOne(orgId, doc, options)
        if (plan.blocked) { warnings.push(`${plan.docNumber}: ${plan.blocked}`); return }
        for (const i of plan.invoices) if (i.action === 'void') { await claim.hold(); await voidInvoice(orgId, userId, i.id); voided.push(i.number) }
        const reversed = await reverseMovements(orgId, userId, plan.movements.filter(m => m.action === 'reverse').map(m => m.id), plan.docNumber, claim)
        reversals.push(...reversed.numbers); warnings.push(...reversed.warnings)
        for (const p of plan.products) if (p.action === 'deactivate') {
          await Product.updateOne({ orgId, _id: p.id } as any, { $set: { isActive: false, deactivatedAt: new Date() } })
          deactivated.push(p.sku || p.id)
        }
        // HARD delete: the unique {orgId,docType,docNumber} index must not block a corrected re-upload.
        const standing = [...plan.invoices, ...plan.movements].filter(b => b.action === 'skip').map(b => b.id)
        const { trashed, newer, damaged } = await removeDocument(orgId, doc, standing)
        // ⚠ Not of a newer version: its row still names the delivery entered by hand.
        if (!newer) await unmarkByHand(orgId, userId, doc)
        if (newer) warnings.push((standing.length ? newerStaysBooked : newerStays)(plan.docNumber))
        else if (damaged) warnings.push(fileDamaged(plan.docNumber))
        else if (!trashed) warnings.push(fileNotTrashed(plan.docNumber))
        deleted.push(plan.docNumber)
        createAuditEntry({
          orgId, userId, action: 'delete', module: 'files', entityType: 'DocFile', entityId: plan.docFileId, entityName: plan.originalName,
          changes: [
            { field: 'docDate', oldValue: plan.docDate, newValue: null },
            { field: 'voidedInvoices', oldValue: null, newValue: plan.invoices.filter((i) => i.action === 'void').map((i) => i.number).join(', ') || null },
            { field: 'reversedMovements', oldValue: null, newValue: plan.movements.filter((m) => m.action === 'reverse').map((m) => m.number).join(', ') || null },
            { field: 'deactivatedProducts', oldValue: null, newValue: plan.products.filter((p) => p.action === 'deactivate').map((p) => p.sku).join(', ') || null },
          ],
        })
      })
    } catch (e: any) {
      warnings.push(e instanceof DocFileBusyError || e instanceof DocClaimLostError ? e.message : `${planned.docNumber}: ${errorWords(e)}`)
    } finally {
      onProgress?.(++done, plans.length, planned.docNumber)
    }
  }
  return { ...preview, executed: true, voided, reversals, deactivated, deleted, warnings }
}
