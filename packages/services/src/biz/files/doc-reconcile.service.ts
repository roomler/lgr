import { seesCosts } from 'config/access'
import { isCostJump } from 'config/cost-jump'
import { reconcileMarker, reconcileNote } from 'config/movement-notes'
import type { IStockMovement } from 'dal/entities'
import { DocFile, StockMovement, StockLevel, Product, Warehouse } from 'db/models'
import type { ClientSession } from 'mongoose'
import { getRepos } from '../../context.js'
import { grantOf } from '../access/evaluate.js'
import { createAuditEntry } from '../audit-log.service.js'
import { costingOfArticles } from '../costing.service.js'
import { analyzeDocFile, targetForDocType } from './doc-pipeline.service.js'
import { userIdOf } from '../doc-import/commit.js'
import { averageOffWarning, costGivenUpWarning, costJumpWarning, costNotBookedWarning, costNotTakenWarning, costTakenBackWarning, keptAt, noCostWarning, ofAverage } from '../doc-import/line-cost.js'
import type { DocumentRefusal, ImportActor } from '../doc-import/target-access.js'
import { costUnknown } from '../doc-import/withheld-costs.js'
import { createNumberedMovement } from '../movement-number.js'
import { inTransaction } from '../transaction.js'
import { announceMovementConfirmed, confirmMovement, MovementClaimedError, unclaimedMovement } from '../warehouse.service.js'
import { reconcileMovementsOf } from './doc-booked.js'
import { withDocClaim } from './doc-claim.js'
import { changes, compareVersions, together, type Part, type VersionChange, type VersionLine } from './doc-versions.js'

/**
 * Files app — idempotent create/update/DELETE reconciliation for MOVEMENT documents. When a doc
 * that was already committed is re-uploaded with changed content, diff the NEW intended net-per-
 * product against what is currently BOOKED (found by the doc's marker), and book a single
 * compensating movement for the delta — receipt for +, adjustment for −. A removed line reverses
 * its booked quantity (delete). This is the manual 12676 fix, generalized.
 *
 * #1602: of an article costed at its average, a delivery's versions are compared line by line (`doc-versions.ts`): the
 * average, and the ledger, are then what this version alone would have made them. ⚠ Goods booked at the average (every
 * import before #1602) are compared by quantity, unless a person takes the new cost. ⚠ An article in layers or at a standard
 * cost, and goods that leave, are compared by quantity alone: another price of the first books nothing, and that is said.
 *
 * All of it is one transaction, and one person at a time (`doc-claim.ts`).
 *
 * DRY-RUN by default (returns the delta preview, books nothing). Only `execute:true` writes, and
 * every product is verified to land on `booked_before + delta` before the call returns.
 */

const round2 = (v: number) => +v.toFixed(2)
const round6 = (v: number) => +v.toFixed(6)

/** Net signed quantity per product across movements — sign from which warehouse field is set
 *  (toWarehouseId → +, fromWarehouseId → −), identical to the stock engine. Works for the NEW
 *  mapped movements and the BOOKED movements alike. */
function netFromMovements(movs: any[]): Map<string, number> {
  const net = new Map<string, number>()
  for (const m of movs || []) {
    const sign = m.toWarehouseId ? 1 : m.fromWarehouseId ? -1 : 0
    if (!sign) continue
    for (const l of m.lines || []) {
      const pid = String(l.productId?._id || l.productId || '')
      if (!pid || pid === 'undefined') continue
      net.set(pid, (net.get(pid) || 0) + sign * Number(l.quantity))
    }
  }
  return net
}

const lineOf = (productId: string) => (l: any) => String(l.productId?._id || l.productId || '') === productId
const cameIn = (m: any) => !!m?.toWarehouseId && !m.fromWarehouseId

/** An article's lines in these movements, those that take goods out again below 0. */
function linesOf(movs: any[], productId: string): VersionLine[] {
  return movs.flatMap(m => (m?.lines ?? []).filter(lineOf(productId)).map((l: any) => ({
    quantity: (m.toWarehouseId ? 1 : -1) * Number(l.quantity), cost: Number(l.resolvedUnitCost ?? l.unitCost) || 0,
    documentCost: l.documentCost === true, ...(l.statedCost > 0 ? { statedCost: Number(l.statedCost) } : {}),
  })))
}

/** The average a level would have without the goods this document booked at its own cost; 0 where nothing else is left. */
function averageWithout(level: { qty: number; avgCost: number }, own: Part): number {
  if (!own.quantity) return level.avgCost
  const quantity = level.qty - own.quantity, worth = level.qty * level.avgCost - own.quantity * own.cost
  return quantity > 1e-6 && worth > 1e-6 ? +(worth / quantity).toFixed(6) : 0
}

/**
 * Whether the level is left with a value once these goods have gone back: sold on at a misread cost, they took it along,
 * and `moveLevel` then leaves the average where it is.
 */
function holdsValue(level: { qty: number; avgCost: number }, back: Part, comes: Part): boolean {
  const quantity = level.qty + comes.quantity
  const value = level.qty > 0 ? level.qty * level.avgCost + comes.quantity * comes.cost : quantity * (comes.cost || level.avgCost)
  return quantity - back.quantity <= 1e-6 || value - back.quantity * back.cost > 0
}

async function stockQty(orgId: string, productId: string, warehouseId: any, session?: ClientSession): Promise<{ qty: number; avgCost: number }> {
  const sl: any = await StockLevel.findOne({ orgId, productId, warehouseId }, {}, session ? { session } : {}).lean()
  return { qty: Number(sl?.quantity) || 0, avgCost: Number(sl?.avgCost) || 0 }
}

/** The lines that bring an article in, how a sentence of each begins, and what a unit of them costs, by weight. */
function saidOf(movements: any[], productId: string): { lines: any[]; texts: string[]; cost: number } {
  const lines = movements.filter(m => m?.toWarehouseId).flatMap(m => m.lines ?? []).filter((l: any) => String(l.productId) === productId)
  const quantity = lines.reduce((s: number, l: any) => s + Number(l.quantity), 0)
  const cost = quantity ? +(lines.reduce((s: number, l: any) => s + Number(l.quantity) * (Number(l.unitCost) || 0), 0) / quantity).toFixed(6) : 0
  return { lines, texts: lines.map((l: any) => `"${l.sourceText ?? l.productName}": `), cost }
}

/** The analysis' sentences of an article's lines that keep the average, naming the one they are booked at. `take`: the person took what they say. */
function keptSaid(warnings: string[], movements: any[], productId: string, average: number, take: boolean): string[] {
  const lines = saidOf(movements, productId).lines.filter((l: any) => !(take && l.statedCost > 0))
  const texts = lines.map((l: any) => `"${l.sourceText ?? l.productName}": `)
  return warnings.filter(w => texts.some(t => w.startsWith(t))).map(w => keptAt(w, average)).filter((w): w is string => !!w)
}

/** How the document names the line that states this cost. */
const textAt = (movements: any[], productId: string, cost: number): string | undefined => {
  const l = saidOf(movements, productId).lines.find((x: any) => [x.statedCost, x.unitCost].some(c => Math.abs(Number(c) - cost) < 1e-6))
  return l && (l.sourceText ?? l.productName)
}

/**
 * What goods without an average cost, that a reconcile brings in: as the document's own analysis has it (`map-movement.ts`),
 * else the purchase price. And what the analysis asks a person of these lines, or that nobody states a price of them.
 */
async function arrivalOf(orgId: string, movements: any[], warnings: string[], productId: string, name: string): Promise<{ cost: number; free: boolean; marks: string[] }> {
  const { lines: said, texts, cost: stated } = saidOf(movements, productId)
  let cost = stated
  const free = said.some((l: any) => l.free)
  if (!(cost > 0) && !free) {
    const p: any = await Product.findOne({ orgId, _id: productId }).select('purchasePrice').lean()
    cost = Number(p?.purchasePrice) || 0
  }
  // A sentence that names no line is said of the whole document.
  const marks = said.length ? warnings.filter(w => w.includes('VERIFY before committing') && (!w.startsWith('"') || texts.some(t => w.startsWith(t)))) : []
  return { cost, free, marks: cost || free || marks.some(w => texts.some(t => w === noCostWarning(t.slice(1, -3)))) ? marks : [...marks, noCostWarning(name)] }
}

export interface ReconcileDelta { productId: string; sku?: string; name?: string; bookedNet: number; newNet: number; delta: number; /** `cost`: the same goods, at another cost. */ change: 'create' | 'update' | 'delete' | 'cost' }
export interface ReconcileResult extends Partial<DocumentRefusal> {
  docNumber: string; version: number; bookedMovements: string[]
  deltas: ReconcileDelta[]; creates: number; updates: number; deletes: number
  executed: boolean; bookedNow?: string[]; verified?: boolean
  /** What did not land, and what a person has to look at of the costs, in the mappers' sentences (`docWarningText`). */
  warnings?: string[]
  /** #1602: articles whose new cost waits for a person's tick (`takeStatedCosts`): it is not certain, or the average did not take the first one. */
  statedCosts?: number
  /** Lines the analysis could not match. While this is > 0 the delta set is incomplete by definition. */
  unmatchedLines?: number
  /** Execution refused because the read was incomplete — see blockedReason. */
  blocked?: boolean; blockedReason?: string
}

export interface ReconcileOptions {
  execute?: boolean
  force?: boolean
  /** A person takes the costs `statedCosts` counts. Only from a role that sees costs. */
  takeStatedCosts?: boolean
}

/** What one article's goods do: go back and come in by the versions, or, compared by quantity alone, leave at the average. */
interface Booking { back: VersionChange['back']; comes: Array<Part & { documentCost?: boolean }>; out: number }

/** `by` is the session that asks. ⚠ A route passes its `user`; a bare user id is a caller without a session, and is refused nothing. */
export async function reconcileDocFile(orgId: string, by: string | ImportActor, docFileId: string, opts: ReconcileOptions = {}): Promise<ReconcileResult> {
  if (opts.execute) return withDocClaim(orgId, docFileId, doc => reconcile(orgId, by, doc, opts))
  const doc = await DocFile.findOne({ orgId, _id: docFileId })
  if (!doc) throw new Error('DocFile not found')
  return reconcile(orgId, by, doc, opts)
}

async function reconcile(orgId: string, by: string | ImportActor, doc: any, opts: ReconcileOptions): Promise<ReconcileResult> {
  const userId = userIdOf(by), docFileId = String(doc._id)
  const execute = !!opts.execute, take = opts.takeStatedCosts === true && (typeof by === 'string' || seesCosts(grantOf(by)))
  if (targetForDocType(doc.docType) !== 'movement') throw new Error('Reconcile supports movement documents (receipt / correction / transfer / write-off) only')

  // 1) new intended net — re-analyze the current version
  const analyzed: any = (await analyzeDocFile(orgId, userId, docFileId)).analyzed
  const newMovs = [analyzed.mapped, ...(analyzed.extraMovements || [])].filter(Boolean)
  const newNet = netFromMovements(newMovs)

  // A line that could not be matched to a product contributes NOTHING to newNet — which is
  // indistinguishable from "the document no longer has this line". The delta for those products
  // therefore comes out as a full reversal of whatever they had booked, and executing it unbooks
  // live stock. For an unread line newNet is not 0, it is UNKNOWN.
  //
  // This is not hypothetical: correction 3000619342 is a wide-layout export the deterministic parser
  // refuses, so re-reading fell to the model, which truncated the names („СИЛИКОН - CERESIT - CS24 -
  // УНИВ.") and reported seven products already in the catalog as missing. The reconcile proposed
  // reversing all seven — and the availability snapshot showed those deltas moving AWAY from it.
  const unmatchedLines = (analyzed.diagnostics?.perLine || []).filter((l: any) => !l.matched).length

  // 2) booked net — the CURRENT net this document has already booked: its original commit movement(s)
  //    PLUS every prior reconcile of THIS doc (else re-running would re-apply the same delta and
  //    double-book). Movements are found by this document's idempotency marker — stable per document
  //    and identifying exactly its movements; a docNumber substring is not (storeOperations markers
  //    are date-based). Stored markers ∪ freshly-analyzed markers ∪ this doc's own reconcile marker.
  //    All ASCII, so the regex is safe from the Cyrillic→\uXXXX transpile trap.
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const markers = Array.from(new Set([...(doc.markers || []), ...newMovs.map((m: any) => m?.marker)].filter(Boolean))) as string[]
  const patterns = markers.map(esc)
  const committed: any[] = patterns.length
    // A movement taken back holds nothing, and its mirror does not carry the marker.
    ? await StockMovement.find({ orgId, status: { $ne: 'cancelled' }, reversedBy: null, notes: { $regex: patterns.join('|') } }).lean()
    : []
  // ⚠ A draft of a reconcile that stopped halfway moved nothing: counted as booked, it hid that the goods are there twice.
  const reconciled = await reconcileMovementsOf(orgId, doc), halfway = reconciled.filter(m => m.status === 'draft')
  const bookedReal: any[] = [...committed, ...reconciled.filter(m => m.status !== 'draft')]
  const bookedNet = netFromMovements(bookedReal)

  // The delta lands in the SAME warehouse the document's own movements touch (so per-warehouse stock stays
  // consistent, not just the global total), falling back to the org default. Never an external
  // warehouse: it keeps no stock, and a completed movement names none in these two fields.
  const whs: any[] = await Warehouse.find({ orgId, isExternal: { $ne: true } }).lean()
  const docWhId = newMovs.map((m: any) => m?.toWarehouseId || m?.fromWarehouseId).find(Boolean)
  const wh = (docWhId && whs.find(w => String(w._id) === String(docWhId))) || whs.find(w => w.isDefault) || whs[0]

  // 3) per product: the delta, and what has to be booked for it
  const pids = [...new Set<string>([...newNet.keys(), ...bookedNet.keys()])]
  const costing = await costingOfArticles(orgId, pids)
  const deltas: ReconcileDelta[] = []
  const bookings = new Map<string, Booking>()
  // #1571: what comes in never opens an average at 0 in silence: what the document says it cost, else what it is bought at.
  // Said in the preview too: a person decides before it is booked.
  const arriving: Array<{ cost: number; free: boolean }> = []
  const marks = new Set<string>()
  const said = (analyzed.diagnostics?.warnings ?? []) as string[]
  const delivery = ['goods_receipt', 'store_operations'].includes(String(analyzed.docKind))
  let statedCosts = 0

  for (const pid of pids) {
    const nv = newNet.get(pid) || 0, bv = bookedNet.get(pid) || 0, d = round6(nv - bv)
    const averaged = (costing.get(pid)?.method ?? 'wac') === 'wac'
    const was = linesOf(bookedReal, pid), is = linesOf(newMovs, pid)
    const level = wh ? await stockQty(orgId, pid, wh._id) : { qty: 0, avgCost: 0 }
    const article: any = await Product.findOne({ orgId, _id: pid }).select('name sku').lean()
    const name = article?.name?.trim() || article?.sku || pid

    // Line by line only what came in with a delivery and still would: goods that leave go at the average.
    // Nor a commit left a draft: its goods are not on the shelf to go back.
    const cameWithIt = averaged && delivery && is.every(l => l.quantity > 0) && committed.every(m => (cameIn(m) && m.status !== 'draft') || !m.lines?.some(lineOf(pid)))
    const own = together(was.filter(l => l.documentCost)), average = averageWithout(level, own)
    const compare = (ticked: boolean) => (cameWithIt ? compareVersions(was, is, { take: ticked, keepsAverage: average > 0 }) : null)
    const change = compare(take)
    if (change) {
      const waits = JSON.stringify(compare(true)) !== JSON.stringify(compare(false))
      if (waits) statedCosts++
      for (const p of change.notTaken) marks.add(costNotTakenWarning(name, { quantity: p.quantity, cost: p.was }, p.cost))
      if (!changes(change)) {
        if (waits) for (const w of keptSaid(said, newMovs, pid, average || level.avgCost, take)) marks.add(w)
        continue
      }
      const booking: Booking = { back: change.back, comes: change.comes.map(p => ({ ...p, documentCost: true })), out: 0 }
      const base = average || level.avgCost
      if (base) {
        if (change.comesKept) booking.comes.push({ quantity: change.comesKept, cost: base })
        const stated = change.back.filter(p => p.documentCost)
        if (change.back.length && change.comes.length) marks.add(costTakenBackWarning(name, together(stated.length ? stated : change.back), together(change.comes)))
        else if (stated.length && change.comesKept) marks.add(costGivenUpWarning(name, together(stated), base))
        for (const p of change.comes) if (isCostJump(p.cost, base)) marks.add(costJumpWarning(textAt(newMovs, pid, p.cost) ?? name, p.cost, base))
        if (change.comesKept || waits) for (const w of keptSaid(said, newMovs, pid, base, take)) marks.add(w)
      } else if (booking.comes.length || change.comesKept) {
        const arrival = await arrivalOf(orgId, newMovs, said, pid, name)
        arriving.push(arrival)
        for (const w of arrival.marks) marks.add(w)
        if (change.comesKept) {
          const kept = together(is.filter(l => !l.documentCost))
          booking.comes.push({ quantity: change.comesKept, cost: kept.cost || (change.comes.length || arrival.free ? 0 : arrival.cost) })
        }
      }
      if (booking.back.length && !holdsValue(level, together(booking.back), together(booking.comes))) marks.add(averageOffWarning(name))
      bookings.set(pid, booking)
    } else {
      // Another price of an article in layers or at a standard cost: what is booked stays, and the person is told.
      if (!averaged && was.length) for (const cost of new Set(is.filter(l => l.documentCost && !was.some(b => b.documentCost && Math.abs(b.cost - l.cost) < 1e-5)).map(l => l.cost))) marks.add(costNotBookedWarning(name, cost))
      if (Math.abs(d) < 0.001) continue
      const booking: Booking = { back: [], comes: [], out: d < 0 ? -d : 0 }
      if (d > 0 && level.avgCost) {
        const here = saidOf(newMovs, pid)
        // More of what is in layers comes in at the average, as before #1602; of an article new to the document, at its cost.
        booking.comes.push({ quantity: d, cost: averaged || !was.length ? here.cost || level.avgCost : level.avgCost })
        for (const w of said) if (ofAverage(w) && here.texts.some(t => w.startsWith(t))) marks.add(w)
      } else if (d > 0) {
        const arrival = await arrivalOf(orgId, newMovs, said, pid, name)
        arriving.push(arrival)
        booking.comes.push({ quantity: d, cost: arrival.cost })
        for (const w of arrival.marks) marks.add(w)
      }
      bookings.set(pid, booking)
    }
    deltas.push({ productId: pid, sku: article?.sku, name: article?.name?.trim(), bookedNet: bv, newNet: nv, delta: d, change: Math.abs(d) < 0.001 ? 'cost' : bv === 0 ? 'create' : nv === 0 ? 'delete' : 'update' })
  }

  const preview: ReconcileResult = {
    docNumber: doc.docNumber, version: doc.version, bookedMovements: bookedReal.map((m: any) => m.movementNumber),
    deltas, creates: deltas.filter(d => d.change === 'create').length, updates: deltas.filter(d => d.change === 'update' || d.change === 'cost').length, deletes: deltas.filter(d => d.change === 'delete').length,
    executed: false, unmatchedLines, warnings: [...marks], ...(statedCosts ? { statedCosts } : {}),
  }
  if (!execute) return preview

  // Refuse rather than guess. `force` exists for the case where the operator has read the paper
  // document and knows the unmatched lines really are gone — it is never the default.
  if (unmatchedLines > 0 && !opts.force) {
    return {
      ...preview,
      blocked: true,
      blockedReason:
        `${unmatchedLines} line(s) in this document did not match a product, so what those products `
        + `should now hold is unknown, not zero. Applying these deltas could reverse a booking that is `
        + `still correct. Fix the mapping (or the read) and run it again; pass force to override.`,
    }
  }
  // #1593: as the import. Only somebody whose role sees costs may let goods in at 0, said to be free or not; `force` is about lines.
  // ⚠ Nor where a paid line of the same article hides the free one in one cost for both.
  if (typeof by !== 'string' && !seesCosts(grantOf(by)) && arriving.some(a => a.free || !(a.cost > 0))) {
    return { ...preview, ...costUnknown(doc.docNumber) }
  }
  // Nothing to book — but an EXECUTED reconcile that finds no difference has just proved the booking
  // matches these bytes, which is precisely what clears the "needs reconcile" flag. Without this a
  // document re-uploaded for a reason that never touched its lines (a re-export, a corrected filing
  // date) would ask to be reconciled for ever, and the flag would stop meaning anything.
  if (!deltas.length) {
    await inTransaction(async (session) => {
      await dropHalfway(orgId, halfway, session)
      await settle(orgId, doc, [], session)
    })
    return { ...preview, executed: true, bookedNow: [], verified: true }
  }

  // 4) book ONE compensating movement per direction: a receipt for what comes in, an adjustment for what leaves at the
  //    average, and a return for goods that go back at the cost they came in at. In before out: the level then holds the
  //    value that is taken back. ⚠ All or nothing: stopped between two of them, the goods were there twice.
  if (!wh) throw new Error('Org has no warehouse')
  const marker = reconcileMarker(doc.docNumber, doc.version)
  // The correction belongs to the DOCUMENT's day, not to the day someone noticed it was short.
  // Stamping `new Date()` filed разписка 0000615710's two missing lines under 2026-09-08 while the
  // разписка itself is dated 2026-09-01, so every date-windowed report (FR-07, the daily digest,
  // the snapshot reconciliation) saw stock move on a day nothing was delivered.
  const docDate = doc.docDate ? new Date(`${doc.docDate}T12:00:00Z`) : new Date()
  const bookDate = Number.isFinite(docDate.getTime()) ? docDate : new Date()
  const r = getRepos()
  const line = (productId: string, p: Part & { documentCost?: boolean }) => ({ productId, quantity: p.quantity, unitCost: p.cost, totalCost: round2(p.quantity * p.cost), ...(p.documentCost ? { documentCost: true } : {}) })

  const { booked, missed } = await inTransaction(async (session) => {
    await dropHalfway(orgId, halfway, session)
    const before = new Map<string, { qty: number; avgCost: number }>()
    for (const d of deltas) before.set(d.productId, await stockQty(orgId, d.productId, wh._id, session))
    const all = [...bookings]
    const sets = [
      ['receipt', 'toWarehouseId', all.flatMap(([pid, b]) => b.comes.map(p => line(pid, p)))],
      ['adjustment', 'fromWarehouseId', all.flatMap(([pid, b]) => (b.out ? [line(pid, { quantity: b.out, cost: before.get(pid)?.avgCost ?? 0 })] : []))],
      ['return', 'fromWarehouseId', all.flatMap(([pid, b]) => b.back.map(p => line(pid, p)))],
    ] as const
    const booked: IStockMovement[] = []
    for (const [type, side, lines] of sets) {
      if (!lines.length) continue
      const draft = await createNumberedMovement(r, orgId, {
        type, status: 'draft', date: bookDate, [side]: String(wh._id), totalAmount: round2(lines.reduce((s, l) => s + l.totalCost, 0)),
        notes: reconcileNote(doc.originalName, doc.version, marker), lines, createdBy: userId,
      }, { session })
      booked.push(await confirmMovement(String(draft.id), r, { session, ...(type === 'return' ? { atOwnCost: true } : {}) }))
    }
    // verify each product landed on booked_before + delta
    const missed: string[] = []
    for (const d of deltas) {
      const after = (await stockQty(orgId, d.productId, wh._id, session)).qty, want = round6((before.get(d.productId)?.qty ?? 0) + d.delta)
      if (Math.abs(after - want) > 0.001) missed.push(`${d.sku}: got ${after}, want ${want}`)
    }
    await settle(orgId, doc, booked.map(m => String(m.id)), session)
    return { booked, missed }
  })
  // After the commit (FR-29.7), as a confirm sends it.
  for (const m of booked) announceMovementConfirmed(m)
  createAuditEntry({ orgId, userId, action: 'reconcile', module: 'files', entityType: 'DocFile', entityId: docFileId, entityName: doc.originalName, changes: deltas.map(d => ({ field: `${d.change}:${d.sku}`, oldValue: d.bookedNet, newValue: d.newNet })) })

  return { ...preview, executed: true, bookedNow: booked.map(m => m.movementNumber), verified: missed.length === 0, warnings: [...missed, ...marks] }
}

/** The drafts a reconcile left that stopped halfway: this run books anew what they were to book. */
async function dropHalfway(orgId: string, drafts: any[], session: ClientSession): Promise<void> {
  if (!drafts.length) return
  const { modifiedCount } = await StockMovement.updateMany({ orgId, _id: { $in: drafts.map(m => m._id) }, status: 'draft', ...unclaimedMovement() }, { $set: { status: 'cancelled' } }, { session })
  // Somebody confirms one of them by hand right now: whether its goods move is not known yet.
  if (modifiedCount < drafts.length) throw new MovementClaimedError(drafts[0].movementNumber)
}

/**
 * The document is booked as these bytes say. Without the checksum it would read as stale for ever (`isStaleBooking` falls
 * back to `version > committedVersion`), and the "needs reconcile" chip would never clear. What was booked is the
 * document's own: undone with it, in Files (`movement-revert.service#movementHolder`).
 */
async function settle(orgId: string, doc: any, ids: string[], session: ClientSession): Promise<void> {
  await DocFile.updateOne({ orgId, _id: doc._id }, {
    $set: { status: 'committed', committedChecksum: doc.currentChecksum, committedVersion: doc.version, ...(ids.length ? { committedTarget: 'movement' } : {}) },
    ...(ids.length ? { $addToSet: { committedIds: { $each: ids } } } : {}),
  }, { session })
}
