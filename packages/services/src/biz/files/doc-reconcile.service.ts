import { seesCosts } from 'config/access'
import { isCostJump } from 'config/cost-jump'
import { reconcileMarker, reconcileNote } from 'config/movement-notes'
import type { IStockMovement } from 'dal/entities'
import { Contact, DocFile, StockMovement, Product, Warehouse } from 'db/models'
import type { ClientSession } from 'mongoose'
import { getRepos } from '../../context.js'
import { grantOf } from '../access/evaluate.js'
import { createAuditEntry } from '../audit-log.service.js'
import { costingOfArticles } from '../costing.service.js'
import { analyzeDocFile, targetForDocType } from './doc-pipeline.service.js'
import { userIdOf } from '../doc-import/commit.js'
import { movementsMarked, ownMovements } from '../doc-import/dedupe.js'
import { averageOffWarning, costGivenUpWarning, costJumpWarning, costNotBookedWarning, costNotTakenWarning, costStaysWarning, costTakenBackWarning, keptAt, noCostWarning, ofAverage } from '../doc-import/line-cost.js'
import type { DocumentRefusal, ImportActor } from '../doc-import/target-access.js'
import { costUnknown } from '../doc-import/withheld-costs.js'
import { createNumberedMovement } from '../movement-number.js'
import { inTransaction, TransactionContendedError } from '../transaction.js'
import { announceMovementConfirmed, confirmMovement, MovementClaimedError, unclaimedMovement } from '../warehouse.service.js'
import { averageAfter, cameSince, foundBy, levelsOf, setAverage, type Level } from './doc-average.js'
import { reconcileMovementsOf } from './doc-booked.js'
import { auditParts, partDraftWarning, partsByHand, settleParts } from './doc-keep.js'
import { withDocClaim, type DocClaim } from './doc-claim.js'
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
 * ⚠ Goods that opened a level (0 or below as they came in), or of which nothing is left before or after this, have no value
 * there to take back or to add to: the average is then worked out anew from what the first booking found (`doc-average.ts`).
 *
 * ⚠ A delivery is compared with what its own row booked (`committedIds`, #1713). Another movement of its number that nobody
 * can tell from it is named (`others`), and nothing is booked until a person says of each whether it is this document's.
 *
 * The versions are compared in the store the goods were booked in. One that names another store is not booked: it says so.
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
  return movs.flatMap(m => (m?.lines ?? []).filter(lineOf(productId)).map((l: any) => ({ l, stated: Number(l.statedCost ?? l.statedAsAverage) })).map(({ l, stated }: { l: any; stated: number }) => ({
    quantity: (m.toWarehouseId ? 1 : -1) * Number(l.quantity), cost: Number(l.resolvedUnitCost ?? l.unitCost) || 0,
    documentCost: l.documentCost === true, ...(stated > 0 ? { statedCost: stated } : {}),
  })))
}

/** The average a level would have without the goods this document booked at its own cost; 0 where nothing else is left. */
function averageWithout(level: Level, own: Part): number {
  if (!own.quantity) return level.avgCost
  const quantity = level.quantity - own.quantity, worth = level.quantity * level.avgCost - own.quantity * own.cost
  return quantity > 1e-6 && worth > 1e-6 ? +(worth / quantity).toFixed(6) : 0
}

/**
 * Whether the level is left with a value once these goods have gone back: sold on at a misread cost, they took it along,
 * and `moveLevel` then leaves the average where it is.
 */
function holdsValue(level: Level, back: Part, comes: Part[]): boolean {
  const quantity = level.quantity + together(comes).quantity, value = quantity * averageAfter(level, comes)
  return quantity - back.quantity <= 1e-6 || value - back.quantity * back.cost > 0
}

const NONE: Level = { quantity: 0, avgCost: 0 }
/** The store a movement moved goods in: of a transfer, the one they went to. */
const storeOf = (m: any): string => String(m?.toWarehouseId || m?.fromWarehouseId || '')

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
  /** Execution refused because the read was incomplete, or because of the store — see blockedReason. */
  blocked?: boolean; blockedReason?: string
  /** This version names another store than the goods were booked in, or they are in more than one: nothing is compared. */
  otherStore?: { booked: string; named: string }
  /** #1713: movements of its number that this row did not book, and nobody can tell whose they are. Counted only where `whose` is 'mine'. */
  others?: OtherMovement[]
  /** The row does not say what it booked, and more than one movement has its number: which is its own is among `others`. */
  unrecorded?: boolean
}
export interface OtherMovement {
  id: string; number: string; date: string
  supplier: string | null
  quantity: number; articles: number
  /** What the person said of it. */
  whose: 'mine' | 'theirs' | null
  /** #1770: a person entered it, and the paper may have come in parts. */
  hand?: true
}

export interface ReconcileOptions {
  execute?: boolean
  force?: boolean
  /** A person takes the costs `statedCosts` counts. Only from a role that sees costs. */
  takeStatedCosts?: boolean
  /** A person's answers about `others`, by id: this document's, or another's. An id that is not among them is nothing. */
  mine?: string[]
  theirs?: string[]
}

/** What one article's goods do: go back and come in by the versions, or, compared by quantity alone, leave at the average. */
interface Booking {
  back: VersionChange['back']; comes: Array<Part & { documentCost?: boolean }>; out: number
  /** What the document's first goods found, where nothing else moved the average since, and all of it as it stands after this. */
  alone?: { found: Level; at: number; stands: Part[] }
}

/** `by` is the session that asks. ⚠ A route passes its `user`; a bare user id is a caller without a session, and is refused nothing. */
export async function reconcileDocFile(orgId: string, by: string | ImportActor, docFileId: string, opts: ReconcileOptions = {}): Promise<ReconcileResult> {
  if (opts.execute) return withDocClaim(orgId, docFileId, (doc, claim) => reconcile(orgId, by, doc, opts, claim))
  const doc = await DocFile.findOne({ orgId, _id: docFileId })
  if (!doc) throw new Error('DocFile not found')
  return reconcile(orgId, by, doc, opts)
}

async function reconcile(orgId: string, by: string | ImportActor, doc: any, opts: ReconcileOptions, claim?: DocClaim): Promise<ReconcileResult> {
  const userId = userIdOf(by), docFileId = String(doc._id)
  const execute = !!opts.execute, take = opts.takeStatedCosts === true && (typeof by === 'string' || seesCosts(grantOf(by)))
  if (targetForDocType(doc.docType) !== 'movement') throw new Error('Reconcile supports movement documents (receipt / correction / transfer / write-off) only')

  // 1) new intended net — re-analyze the current version, by the averages of the store its goods are in
  const first: any = await StockMovement.findOne({ orgId, _id: { $in: doc.committedIds ?? [] }, status: { $ne: 'cancelled' }, reversedBy: null }).select('toWarehouseId fromWarehouseId').lean()
  const analyzed: any = (await analyzeDocFile(orgId, userId, docFileId, first && storeOf(first) ? { warehouseId: storeOf(first) } : {})).analyzed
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
  // A movement taken back holds nothing, and its mirror does not carry the marker. Another delivery of the number may (#1700, #1713).
  const { own: recorded, untold } = await ownMovements(orgId, newMovs, markers, await movementsMarked(orgId, patterns, { reversedBy: null }), doc.committedIds ?? [])
  // A row that booked something and does not say what: the only booking of its number is its own, as it always was.
  const silent = !doc.committedIds?.length && !!doc.markers?.length, sole = silent && untold.length === 1
  const whoseIs = (m: any): OtherMovement['whose'] => (opts.mine?.includes(String(m._id)) ? 'mine' : opts.theirs?.includes(String(m._id)) ? 'theirs' : null)
  // #1770: kept with one delivery entered by hand, and another has its number: it may be the rest of the paper.
  const { parts, drafts: partDrafts } = await partsByHand(orgId, doc, newMovs), told = { mine: parts.filter(m => whoseIs(m) === 'mine'), theirs: parts.filter(m => whoseIs(m) === 'theirs') }
  const asked = [...(sole ? [] : untold), ...parts], counted = [...(sole ? untold : untold.filter(m => whoseIs(m) === 'mine')), ...told.mine]
  const others = asked.length ? (await othersOf(orgId, asked, whoseIs)).map(o => (parts.some(m => String(m._id) === o.id) ? { ...o, hand: true as const } : o)) : undefined
  const marker = String(newMovs[0]?.marker ?? '')
  const question = { ...(others ? { others } : {}), ...(others && silent ? { unrecorded: true } : {}) }
  const committed: any[] = [...recorded, ...counted]
  // ⚠ A draft of a reconcile that stopped halfway moved nothing: counted as booked, it hid that the goods are there twice.
  const reconciled = await reconcileMovementsOf(orgId, doc), halfway = reconciled.filter(m => m.status === 'draft')
  const bookedReal: any[] = [...committed, ...reconciled.filter(m => m.status !== 'draft')]
  const bookedNet = netFromMovements(bookedReal)

  // The delta lands in the SAME warehouse the document's own movements touch (so per-warehouse stock stays
  // consistent, not just the global total), falling back to the org default. Never an external
  // warehouse: it keeps no stock, and a completed movement names none in these two fields.
  const whs: any[] = await Warehouse.find({ orgId, isExternal: { $ne: true } }).lean()
  const stores = [...new Set(bookedReal.map(storeOf).filter(Boolean))], named = storeOf(newMovs.find((m: any) => m.namesWarehouse))
  const docWhId = stores[0] || newMovs.map(storeOf).find(Boolean)
  const wh = (docWhId && whs.find(w => String(w._id) === docWhId)) || whs.find(w => w.isDefault) || whs[0]
  // ⚠ Never moved over by a new version: the goods of the first would go back out of a store they never came into. A name that
  // matches none of ours is a store renamed since: the one of the booking.
  if (stores.length > 1 || (stores.length && (String(wh?._id) !== stores[0] || (named && named !== stores[0])))) {
    const names = new Map((await Warehouse.find({ orgId }).select('name').lean()).map(w => [String(w._id), String(w.name)]))
    const otherStore = { booked: stores.map(id => names.get(id) ?? '—').join(', '), named: names.get(named || String(wh?._id)) ?? '—' }
    return {
      docNumber: doc.docNumber, version: doc.version, bookedMovements: bookedReal.map((m: any) => m.movementNumber),
      deltas: [], creates: 0, updates: 0, deletes: 0, executed: false, unmatchedLines, warnings: [], blocked: true, otherStore, ...question,
      blockedReason: `Booked in ${otherStore.booked}, and this version names ${otherStore.named}: it is not booked. Remove the document and import it again.`,
    }
  }

  // 3) per product: the delta, and what has to be booked for it
  const pids = [...new Set<string>([...newNet.keys(), ...bookedNet.keys()])]
  const costing = await costingOfArticles(orgId, pids)
  const deltas: ReconcileDelta[] = []
  const bookings = new Map<string, Booking>()
  // #1571: what comes in never opens an average at 0 in silence: what the document says it cost, else what it is bought at.
  // Said in the preview too: a person decides before it is booked.
  const arriving: Array<{ cost: number; free: boolean }> = []
  const marks = new Set<string>(partDrafts.map(m => partDraftWarning(m.movementNumber)))
  const said = (analyzed.diagnostics?.warnings ?? []) as string[]
  const delivery = ['goods_receipt', 'store_operations'].includes(String(analyzed.docKind))
  const levels = await levelsOf(orgId, pids, wh?._id)
  const founds = new Map(pids.flatMap(id => { const f = foundBy(bookedReal, id, wh?._id); return f ? [[id, f] as const] : [] }))
  const own = bookedReal.map(m => m._id), since = await cameSince(orgId, wh?._id, new Map([...founds].map(([id, f]) => [id, f.at])), own)
  const now = Date.now()
  /** Articles whose average this cannot put right: said, and never `verified`. */
  let off = false
  let statedCosts = 0

  for (const pid of pids) {
    const nv = newNet.get(pid) || 0, bv = bookedNet.get(pid) || 0, d = round6(nv - bv)
    const averaged = (costing.get(pid)?.method ?? 'wac') === 'wac'
    const was = linesOf(bookedReal, pid), is = linesOf(newMovs, pid)
    const level = levels.get(pid) ?? NONE, found = founds.get(pid) ?? { at: now, level }, alone = found.level && !since.get(pid)?.any ? found.level : undefined
    const article: any = await Product.findOne({ orgId, _id: pid }).select('name sku').lean()
    const name = article?.name?.trim() || article?.sku || pid

    // Line by line only what came in with a delivery and still would: goods that leave go at the average.
    // Nor a commit left a draft: its goods are not on the shelf to go back.
    const cameWithIt = averaged && delivery && is.every(l => l.quantity > 0) && committed.every(m => (cameIn(m) && m.status !== 'draft') || !m.lines?.some(lineOf(pid)))
    const average = alone ? alone.avgCost : averageWithout(level, together(was.filter(l => l.documentCost))) || (found.level?.avgCost ?? 0)
    const compare = (ticked: boolean) => (cameWithIt ? compareVersions(was, is, { take: ticked, keepsAverage: average > 0 }) : null)
    const change = compare(take)
    if (change) {
      const waits = JSON.stringify(compare(true)) !== JSON.stringify(compare(false))
      if (waits) statedCosts++
      for (const p of change.notTaken) marks.add(costNotTakenWarning(name, { quantity: p.quantity, cost: p.was }, p.cost))
      for (const p of change.stays) marks.add(costStaysWarning(name, p))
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
      const keptCost = booking.comes.find(p => !p.documentCost)?.cost ?? 0
      if (alone && (alone.quantity <= 0 || level.quantity <= 0 || level.quantity + d <= 0)) booking.alone = { found: alone, at: found.at, stands: change.stands.map(p => ({ quantity: p.quantity, cost: p.cost ?? keptCost })) }
      else if (booking.back.length && !holdsValue(level, together(booking.back), booking.comes)) { marks.add(averageOffWarning(name)); off = true }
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
    executed: false, unmatchedLines, warnings: [...marks], ...(statedCosts ? { statedCosts } : {}), ...question,
  }
  if (!execute) return preview

  // Also one that came in after the plan was read. `force` is about lines, not about this.
  const open = others?.filter(o => !o.whose) ?? []
  if (open.length) {
    return {
      ...preview, blocked: true,
      blockedReason: `${open.map(o => o.number).join(', ')} has the same number, and it could not be told whether it belongs to this document. Say whose it is, and run it again.`,
    }
  }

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
      await claim?.hold(session)
      await dropHalfway(orgId, halfway, session)
      await settleParts(orgId, doc, marker, told, session)
      await settle(orgId, doc, counted.map(m => String(m._id)), session)
    })
    auditParts(orgId, userId, doc, marker, told.mine)
    return { ...preview, executed: true, bookedNow: [], verified: true }
  }

  // 4) book ONE compensating movement per direction: a receipt for what comes in, an adjustment for what leaves at the
  //    average, and a return for goods that go back at the cost they came in at. In before out: the level then holds the
  //    value that is taken back. ⚠ All or nothing: stopped between two of them, the goods were there twice.
  if (!wh) throw new Error('Org has no warehouse')
  const reconciles = reconcileMarker(doc.docNumber, doc.version)
  // The correction belongs to the DOCUMENT's day, not to the day someone noticed it was short.
  // Stamping `new Date()` filed разписка 0000615710's two missing lines under 2026-09-08 while the
  // разписка itself is dated 2026-09-01, so every date-windowed report (FR-07, the daily digest,
  // the snapshot reconciliation) saw stock move on a day nothing was delivered.
  const docDate = doc.docDate ? new Date(`${doc.docDate}T12:00:00Z`) : new Date()
  const bookDate = Number.isFinite(docDate.getTime()) ? docDate : new Date()
  const r = getRepos()
  const line = (productId: string, p: Part & { documentCost?: boolean }) => ({ productId, quantity: p.quantity, unitCost: p.cost, totalCost: round2(p.quantity * p.cost), ...(p.documentCost ? { documentCost: true } : {}) })

  const { booked, missed } = await inTransaction(async (session) => {
    // ⚠ Ten minutes on, somebody else may have the document in hand: then nothing is booked.
    await claim?.hold(session)
    await dropHalfway(orgId, halfway, session)
    const ids = deltas.map(d => d.productId), before = await levelsOf(orgId, ids, wh._id, session)
    const all = [...bookings]
    const sets = [
      ['receipt', 'toWarehouseId', all.flatMap(([pid, b]) => b.comes.map(p => line(pid, p)))],
      ['adjustment', 'fromWarehouseId', all.flatMap(([pid, b]) => (b.out ? [line(pid, { quantity: b.out, cost: (before.get(pid) ?? NONE).avgCost })] : []))],
      ['return', 'fromWarehouseId', all.flatMap(([pid, b]) => b.back.map(p => line(pid, p)))],
    ] as const
    const booked: IStockMovement[] = []
    for (const [type, side, lines] of sets) {
      if (!lines.length) continue
      const draft = await createNumberedMovement(r, orgId, {
        type, status: 'draft', date: bookDate, [side]: String(wh._id), totalAmount: round2(lines.reduce((s, l) => s + l.totalCost, 0)),
        notes: reconcileNote(doc.originalName, doc.version, reconciles), lines, createdBy: userId,
      }, { session })
      booked.push(await confirmMovement(String(draft.id), r, { session, keepsLevel: true, ...(type === 'return' ? { atOwnCost: true } : {}) }))
    }
    const alone = all.flatMap(([pid, b]) => (b.alone ? [[pid, b.alone] as const] : []))
    if (alone.length) {
      const others = await cameSince(orgId, wh._id, new Map(alone.map(([pid, a]) => [pid, a.at])), [...own, ...booked.map(m => m.id)], session)
      // Goods came in between the comparison and this: compared again, it is right.
      if ([...others.values()].some(s => s.any)) throw new TransactionContendedError()
      for (const [pid, a] of alone) await setAverage(orgId, pid, wh._id, averageAfter(a.found, a.stands), session)
    }
    // verify each product landed on booked_before + delta
    const missed: string[] = [], landed = await levelsOf(orgId, ids, wh._id, session)
    for (const d of deltas) {
      const after = (landed.get(d.productId) ?? NONE).quantity, want = round6((before.get(d.productId) ?? NONE).quantity + d.delta)
      if (Math.abs(after - want) > 0.001) missed.push(`${d.sku}: got ${after}, want ${want}`)
    }
    await settleParts(orgId, doc, marker, told, session)
    await settle(orgId, doc, [...counted.map(m => String(m._id)), ...booked.map(m => String(m.id))], session)
    return { booked, missed }
  })
  // After the commit (FR-29.7), as a confirm sends it.
  for (const m of booked) announceMovementConfirmed(m)
  auditParts(orgId, userId, doc, marker, told.mine)
  createAuditEntry({ orgId, userId, action: 'reconcile', module: 'files', entityType: 'DocFile', entityId: docFileId, entityName: doc.originalName, changes: deltas.map(d => ({ field: `${d.change}:${d.sku}`, oldValue: d.bookedNet, newValue: d.newNet })) })

  return { ...preview, executed: true, bookedNow: booked.map(m => m.movementNumber), verified: missed.length === 0 && !off, warnings: [...missed, ...marks] }
}

/** Such movements, as a person knows them again. */
async function othersOf(orgId: string, movements: any[], whose: (m: any) => OtherMovement['whose']): Promise<OtherMovement[]> {
  const names = new Map((await Contact.find({ orgId, _id: { $in: movements.map(m => m.contactId).filter(Boolean) } }).select('companyName firstName lastName').lean<any[]>())
    .map(c => [String(c._id), c.companyName || [c.firstName, c.lastName].filter(Boolean).join(' ')]))
  return movements.map(m => ({
    id: String(m._id), number: m.movementNumber, date: new Date(m.date).toISOString(), supplier: names.get(String(m.contactId)) || null,
    quantity: round6((m.lines ?? []).reduce((s: number, l: any) => s + Number(l.quantity), 0)), articles: new Set((m.lines ?? []).map((l: any) => String(l.productId))).size,
    whose: whose(m),
  }))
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
