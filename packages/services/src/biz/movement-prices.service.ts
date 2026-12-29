/**
 * The prices a stock movement keeps of its articles (owner, 2026-12-10; the shape is `config/movement-prices`).
 *
 * „Print Stock Movement" prints one or more price levels of each article, and a reprint a month later prints the same
 * figures: the values the prices had when the movement happened. So the catalogue's prices are TAKEN onto the
 * movement's lines, by these writers and no other:
 *   - its booking (`warehouse.service#bookMovement`, `pricesFrom: 'booking'`), in the booking's own update;
 *   - an edit of the booked movement (`movement-edit.service`, `'edit'`), in the edit's own compare-and-set;
 *   - a save of the document that holds it (`invoiceId`: `retakeDocumentPrices`, `'document'`), after the save
 *     (`updateDocument`) and after a bill's receive has carried its prices to the articles
 *     (`document/bill-prices#carryLinkedBillPrices`);
 *   - migration 0029, for what was booked before (`'backfill'`).
 * ⚠ A print never writes it: it reads what was kept, and the catalogue only where nothing was (a draft, or a movement
 * no writer has reached yet).
 *
 * A re-take writes only on a change: when every line holds what the catalogue holds now, the movement keeps its
 * `pricesAt` (those were, and are, the prices). A movement with no snapshot always takes one.
 */
import type { RepositoryRegistry } from 'dal'
import type { IStockMovement } from 'dal/entities'
import type { ClientSession } from 'mongoose'
import { hasMovementPrices, movementPricesOf, type MovementLinePrice, type MovementPricesFrom } from 'config/movement-prices'
import { StockMovement } from 'db/models'
import { getRepos } from '../context.js'
import { logger } from '../logger/logger.js'
import { createAuditEntry, type AuditChange, type AuditEntry } from './audit-log.service.js'

/** What the snapshot reads of an article (`movementPricesOf`): its selling price and its slots' names and prices. */
export const ARTICLE_PRICE_FIELDS: readonly string[] = ['sellingPrice', 'priceTiers.name', 'priceTiers.finalPrice']

/**
 * A booked movement: what a document's save may take the prices of again. `confirmed` is how a movement booked before
 * `confirmMovement` wrote `completed` says it (the importers and the reports read both as booked).
 */
export const BOOKED_MOVEMENT_STATUSES: readonly string[] = ['completed', 'confirmed']

export interface TakeOptions {
  /** The caller's transaction: the read joins it (a booking, an edit). */
  session?: ClientSession
  repos?: RepositoryRegistry
}

/** A line as the snapshot reads it: its article, and the prices it holds (none until they are taken). */
export interface PricedLineLike {
  productId?: unknown
  prices?: readonly MovementLinePrice[] | null
}

/**
 * These articles' prices at every level, as the catalogue holds them now: ONE read whatever the number of articles
 * (FR-29.5), in the caller's session when there is one. An article that is not found has none.
 */
export async function articlePrices(orgId: string, productIds: readonly unknown[], opts: TakeOptions = {}): Promise<Map<string, MovementLinePrice[]>> {
  const ids = [...new Set(productIds.filter(Boolean).map(String))]
  const out = new Map<string, MovementLinePrice[]>()
  if (!ids.length) return out
  const r = opts.repos ?? getRepos()
  const rows = await r.products.findMany({ orgId, id: { $in: ids } }, {}, { select: ARTICLE_PRICE_FIELDS, session: opts.session })
  for (const p of rows) out.set(String(p.id), movementPricesOf(p))
  return out
}

/**
 * The lines, each with its article's prices from `prices`. An article `prices` does not hold (no longer in the
 * catalogue) keeps what `held` says it had, else none: a figure is never dropped for a price that cannot be read.
 */
export function withPrices<L extends { productId?: unknown }>(
  lines: readonly L[], prices: ReadonlyMap<string, MovementLinePrice[]>, held: (line: L) => readonly MovementLinePrice[] | null | undefined = () => undefined,
): Array<L & { prices: MovementLinePrice[] }> {
  return lines.map(l => ({ ...l, prices: prices.get(String(l.productId)) ?? [...(held(l) ?? [])] }))
}

/** The same figure at every level, whatever the order: a line that holds none and one that takes none are the same. */
export function samePrices(a: readonly MovementLinePrice[] | null | undefined, b: readonly MovementLinePrice[] | null | undefined): boolean {
  const x = Array.isArray(a) ? a : []
  const y = Array.isArray(b) ? b : []
  if (x.length !== y.length) return false
  const at = new Map(y.map(p => [p.level, Number(p.price)]))
  return x.every(p => at.has(p.level) && at.get(p.level) === Number(p.price))
}

/**
 * What a booking writes of the prices, in the update that completes the movement (`warehouse.service#bookMovement`):
 * every line with its article's `prices` (read by the booking's own costing read, in its session: FR-29.5, and after
 * whatever the caller's transaction wrote before it), `pricesAt` now, `pricesFrom: 'booking'`. Nothing in a booking
 * writes an article's prices, so a read at its start holds what its end would.
 *
 * ⚠ Except a movement a site replays (`move/fenced-import`, `importedFrom`) that already carries a snapshot: the site
 * took it when the goods moved there (FR-20), and its lines keep it. One that carries none takes it here, as any.
 */
export function pricesAtBooking<L extends PricedLineLike>(
  movement: Pick<IStockMovement, 'pricesAt'>, lines: L[], prices: ReadonlyMap<string, MovementLinePrice[]>, at: Date = new Date(),
): { lines: L[]; pricesAt?: Date; pricesFrom?: MovementPricesFrom } {
  if (replayed(movement) && hasMovementPrices(movement)) return { lines }
  return { lines: withPrices(lines, prices, l => l.prices), pricesAt: at, pricesFrom: 'booking' }
}

/** Brought in by a move from another site (`importedFrom`, written raw by the import and on no type). */
function replayed(movement: object): boolean {
  return !!(movement as { importedFrom?: unknown }).importedFrom
}

/**
 * An edit's prices (`movement-edit.service`): the lines the edit leaves, each with its article's `prices` as read in
 * the edit's session, and how many of them hold other figures than the movement kept for that article (its first
 * line of it; an article it did not carry kept none). `changed` says whether the movement takes them, with `pricesAt`
 * and `pricesFrom: 'edit'`: a line repriced, or no snapshot at all yet. Unchanged, it keeps its `pricesAt`.
 */
export function pricesAtEdit<L extends { productId?: unknown }>(
  original: Pick<IStockMovement, 'pricesAt'> & { lines: readonly PricedLineLike[] }, lines: readonly L[], prices: ReadonlyMap<string, MovementLinePrice[]>,
): { lines: Array<L & { prices: MovementLinePrice[] }>; repriced: number; changed: boolean } {
  const kept = new Map<string, readonly MovementLinePrice[] | null | undefined>()
  for (const l of original.lines) if (!kept.has(String(l.productId))) kept.set(String(l.productId), l.prices)
  const priced = withPrices(lines, prices, l => kept.get(String(l.productId)))
  const repriced = priced.filter(l => !samePrices(kept.get(String(l.productId)), l.prices)).length
  return { lines: priced, repriced, changed: repriced > 0 || !hasMovementPrices(original) }
}

/**
 * The audit rows of a re-take: when the prices were taken and on what, before and after, and how many lines' prices
 * changed. Never the price lists themselves: the movement holds them, and the trail would hold every figure twice.
 */
export function priceTakeChanges(
  before: { pricesAt?: unknown; pricesFrom?: unknown }, after: { pricesAt?: unknown; pricesFrom?: unknown }, repriced: number,
): AuditChange[] {
  return [
    { field: 'pricesAt', oldValue: before.pricesAt ?? null, newValue: after.pricesAt ?? null },
    { field: 'pricesFrom', oldValue: before.pricesFrom ?? null, newValue: after.pricesFrom ?? null },
    { field: 'repricedLines', oldValue: null, newValue: repriced },
  ]
}

/** A movement a document's save reads: what the compare-and-set and the comparison need, and nothing else. */
interface StandingMovement {
  _id: unknown
  movementNumber?: string
  revision?: number
  pricesAt?: Date
  pricesFrom?: MovementPricesFrom
  lines?: Array<{ productId?: unknown; prices?: MovementLinePrice[] }>
}

/** What a movement must still be for a save of its document to take its prices again: booked, not reverted, no reversal. */
const STANDING = { status: { $in: [...BOOKED_MOVEMENT_STATUSES] }, reversedBy: null, reversalOf: null }

/** A document whose movements a void (or a cancel) has taken back: they all keep the prices of their time. */
const UNDONE_DOCUMENT = new Set(['voided', 'cancelled'])

/**
 * A save of a document takes the prices of the movements it holds again (owner, 2026-12-10: "update BILL or INV or any
 * other doc that produced the SM, should update the snapshotted prices on the SM level").
 *
 * Every movement whose `invoiceId` is the document and that still stands (`STANDING`): the one it booked, and the
 * receipts or notes it was made from, which name it too. A reverted movement keeps the prices of its time, and so
 * does its reversal; so do all of a voided or cancelled document's (a void books its reversal under the document's
 * `invoiceId`, and marks the two only where it takes out what came in, #1822). Two reads whatever the number of movements (theirs, then their articles'),
 * then per movement:
 *   - nothing is written when every line holds what the catalogue holds now (its `pricesAt` stays);
 *   - otherwise each line's prices, `pricesAt` now, `pricesFrom: 'document'`, in a compare-and-set on what was read
 *     (`revision`, `pricesAt`, still standing): an edit, a revert or another save meanwhile wins, and is not
 *     overwritten;
 *   - each movement written gets one audit entry, correlated by the document (as `movement-party` audits).
 *
 * Runs after the document is saved, so a failure here is put right by its next save, never a refused edit: the caller
 * logs it. `audit` writes each entry (the request's fire-and-forget one by default).
 */
export async function retakeDocumentPrices(
  orgId: string, doc: { _id?: unknown; id?: unknown; status?: unknown } | null | undefined, userId: string, audit: (entry: AuditEntry) => unknown = createAuditEntry,
): Promise<number> {
  const docId = idText(doc?._id ?? doc?.id)
  if (!docId || UNDONE_DOCUMENT.has(String(doc?.status))) return 0
  const rows = await StockMovement.find(
    { orgId, invoiceId: docId, ...STANDING },
    { movementNumber: 1, revision: 1, pricesAt: 1, pricesFrom: 1, 'lines.productId': 1, 'lines.prices': 1 },
  ).lean<StandingMovement[]>().exec()
  if (!rows.length) return 0
  const prices = await articlePrices(orgId, rows.flatMap(m => (m.lines ?? []).map(l => l.productId)))
  let retaken = 0
  for (const m of rows) {
    const lines = withPrices(m.lines ?? [], prices, l => l.prices)
    const repriced = lines.filter((l, i) => !samePrices(m.lines?.[i]?.prices, l.prices)).length
    if (repriced === 0 && hasMovementPrices(m)) continue
    const at = new Date()
    const set: Record<string, unknown> = { pricesAt: at, pricesFrom: 'document' }
    lines.forEach((l, i) => { set[`lines.${i}.prices`] = l.prices })
    const res = await StockMovement.updateOne(
      {
        _id: m._id, orgId, invoiceId: docId, ...STANDING,
        revision: m.revision ?? { $exists: false }, pricesAt: m.pricesAt ?? null,
      },
      { $set: set },
    ).exec()
    if (res.modifiedCount !== 1) continue
    retaken++
    await audit({
      orgId, userId, action: 'update', module: 'warehouse', entityType: 'stock_movement',
      entityId: idText(m._id), entityName: m.movementNumber, correlationId: docId,
      changes: priceTakeChanges(m, { pricesAt: at, pricesFrom: 'document' }, repriced),
    })
  }
  if (retaken) logger.info({ orgId, documentId: docId, retaken }, 'movement-prices: movements took their articles\' prices again')
  return retaken
}

/** A 24-hex id as text, from an id, an ObjectId or a populated document; '' for anything else. */
function idText(v: unknown): string {
  const s = v == null ? '' : String((v as { _id?: unknown })._id ?? v)
  return /^[0-9a-f]{24}$/i.test(s) ? s : ''
}
