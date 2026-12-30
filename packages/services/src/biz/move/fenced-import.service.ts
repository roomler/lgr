/**
 * The audited import of a fenced export (FR-20.84, FR-20.51, plan step P3-6e, second half): a person
 * asks for it on the Servers page, and global's tick brings the replaced server's work into the books.
 *
 * - **Kept as it was** (Прил. 42): a document new to lgrai.app is inserted with its own id, number,
 *   dates and content. An invoice also gets `importedFrom`: the source (the server, the promotion,
 *   the export), the method, when, and who asked. What the site's documents point at that stays
 *   behind (its journal entries, the stock movements its sales made) is dropped, and lgrai.app books
 *   each document itself, as it would have:
 *   - an issued sale: its stock, below zero if need be (the goods left), its journal entry, its
 *     payments' entries, and the orders it fulfils;
 *   - a till sale: its stock; its till session, imported with it, is journaled at its close;
 *   - a stock movement of its own (a delivery, a transfer, a write-off): confirmed here. So is one a
 *     document lists as its stock (a bill made from a receipt, an invoice converted from a note):
 *     that document moved nothing on the site, and books nothing here;
 *   - documents and their files, put where their rows say; the site's audit trail.
 * - **All or nothing per document**: a sale, its stock and the entries it owes are one transaction. A sale whose stock cannot be
 *   booked is not in the books, and is listed.
 * - **Never overwritten, never deleted**: a document lgrai.app already has (changed on both sides), a
 *   deletion, a sale naming what lgrai.app does not hold, and every kind not listed here are left for a
 *   person, each with its reason.
 * - **Deleted here since the promotion** (#1691): listed, never inserted again (`promotion-held.service.ts`). A sale the
 *   site finished is none, and the customer or article such a sale names is brought back for it, and said.
 * - ⚠ **A legal number lgrai.app gave to another document** is imported beside it, never renumbered:
 *   both exist on paper, so both are in the books. The imported one is flagged `numberClash` with the
 *   other, and the later of the two is annulled by a credit note and re-issued
 *   (`number-clash.service.ts`), never edited here (FR-20.51). A draft's number is no legal number: a
 *   draft whose number is taken gets the next one, and keeps the site's in `importedFrom`.
 * - **Numbering continues above** every number imported (`ensureSequenceAtLeast`), the УНП included.
 * - **Resumable**: one row per document (`fenced_import_items`), written with it or when it is done, and where the pass stood
 *   (`import.at`): a crash, a restart or another pod repeats nothing, and reads nothing before that again.
 * - ⚠ **One process at a time, and the write itself asks**: every transaction here first writes the import's own row under the
 *   name of the process that holds it (`Ctx.fence`). One that lost it to another changes nothing more, whatever it had checked before.
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { ClientSession, mongo } from 'mongoose'
import type { IStockMovement } from 'dal/entities'
import { nodeRole } from 'config'
import { isQuoteType } from 'config/constants'
import { mongoose } from 'db/connection'
import { AuditLog, FencedExport, FencedImportItem, Invoice, PostingJob, StockMovement } from 'db/models'
import { assertHomeIsHere, HomeElsewhereError } from 'db/home/home'
import { withNumberParts } from 'db/plugins/invoice-number-parts'
import { getRepos } from '../../context.js'
import { countWork } from '../../background/work-in-flight.js'
import { logger } from '../../logger/logger.js'
import { endIfStopping, pieceOfRun, ServerStopsError } from '../../scheduler/registry.js'
import type { OwedPosting } from '../postings/posting-rules.js'
import { enqueuePosting, runPosting } from '../postings/posting.service.js'
import { insertAuditEntries, recordAuditEntry } from '../audit-log.service.js'
import { createInvoiceStockMovement, stockTrackedIds } from '../invoicing.service.js'
import { nextMovementNumber } from '../movement-number.js'
import { inTransaction, isDuplicateKey, TransactionContendedError } from '../transaction.js'
import { clientKeyIs } from '../hot-path-key.js'
import { clashWords, errorWords } from '../duplicate-words.js'
import { continuousSuffixOf, draftSequenceKeyFor, getNextDraftInvoiceNumber, sequenceKeyFor } from '../invoice-numbering.service.js'
import { syncOrderForInvoice } from '../reservation.service.js'
import { ensureSequenceAtLeast, isContinuousSeries } from '../sequence.service.js'
import { numberYear } from '../org-day.js'
import { announceMovementConfirmed, confirmMovement, MovementClaimedError, unclaimedMovement } from '../warehouse.service.js'
import { normalizeStored, resolveStored } from '../files/stored-path.js'
import { fencedDocOf, fencedExportPath, fencedLines } from './fenced-export.service.js'
import { dropApart, inPlace, intoPlace, isNoRoom, NotWholeError, putApart, type Apart } from './fenced-files.js'
import { judgeLeft, legalDocOf, nameOf, namesOf, stockOfSale, unchanged, type LeftItem } from './fenced-judge.js'
import { APPLIED, heldAtPromotion, keyOf, type HeldAtPromotion } from './promotion-held.service.js'
import { moveCollections } from './move-bundle.js'
import { MoveError } from './move.service.js'
import { UNPROVED_STORNO_STATES } from '../cash-register/counting.js'
import { returnStornoStock } from '../cash-register/storno-return.js'

type ObjectId = mongo.ObjectId
type Doc = Record<string, any>

/** How long a tick works on an import before it lets go; the next one goes on where it stood. */
export const IMPORT_TICK_MS = 45_000
/** How long one process holds an import before another may take it over. Every write of a pass prolongs it. */
export const IMPORT_LEASE_MS = 2 * 60_000

/** Documents looked up together. */
const CHUNK = 500
/** A disk without room is tried again after this long. */
const ROOM_WAIT_MS = 10 * 60_000
/** The codes of `import.error` the page has words for: a full disk, and an organisation that is written elsewhere (#1766). */
const WAITS = { room: 'no_room', elsewhere: 'elsewhere' } as const
/** The page hears this often how many files were put apart. */
const SAY_MS = 2_000

const MASTER = ['contacts', 'productcategories', 'products', 'warehouses', 'tags']
/** In this order: what a sale names before the sale, a session before its sales, the files with their rows. */
const PHASES: string[][] = [MASTER, ['possessions'], ['invoices'], ['stockmovements'], ['docfiles', 'files'], ['auditlogs']]
const IMPORTED = new Set(PHASES.flat())
/** The kinds nothing brings in: the export's others. */
const OTHERS = new Set(moveCollections().map(e => e.collection).filter(c => !IMPORTED.has(c)))
/** A sale that moves money or goods once issued. */
const DEAD = new Set(['voided', 'cancelled', 'converted'])

const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v)) as unknown as ObjectId
const db = () => mongoose.connection.db as any
export { keyOf }

export interface Outcome {
  outcome: 'imported' | 'skipped' | 'failed'
  reason?: string
  detail?: string
  number?: string
}
/**
 * Who holds the data a detail speaks of: the node this code runs on. The fenced import runs on lgrai.app; a kept
 * file's import and a run of the sales lgrai.app's copy kept run on the org's server, which a detail calls this server.
 */
const holder = () => (nodeRole() === 'master' ? 'this server' : 'lgrai.app')

const imported = (reason?: string, number?: string, detail?: string): Outcome => ({ outcome: 'imported', ...(reason ? { reason } : {}), ...(number ? { number } : {}), ...(detail ? { detail } : {}) })
const skipped = (reason: string, detail?: string, number?: string): Outcome => ({ outcome: 'skipped', reason, ...(detail ? { detail: detail.slice(0, 2000) } : {}), ...(number ? { number } : {}) })
const failed = (detail: string, number?: string): Outcome => ({ outcome: 'failed', reason: 'booking_failed', detail: detail.slice(0, 2000), ...(number ? { number } : {}) })

/** ⚠ The sale IS in the books, and said to be: entered again by hand, it would be there twice. */
const bookedInPart = (e: any, number: string): Outcome => ({ outcome: 'failed', reason: 'booked_in_part', detail: `it is in the books, and not all of its booking was made: ${errorWords(e)}`.slice(0, 2000), ...(number ? { number } : {}) })

/**
 * One import run. `runId` is what its rows carry (`fenced_import_items.exportId`): the export's id, the
 * re-seed's (P3-7g, `kept-import.service.ts`), or a run of its own that asks lgrai.app for the sales its
 * copy kept (B41). `source` is what the documents it brings in say they came from (`importedFrom`, with
 * when and who).
 */
export interface Ctx {
  orgId: string
  org: ObjectId
  runId: ObjectId
  source:
    | { kind: 'fenced_export'; exportId: ObjectId; moveId: ObjectId; nodeId: string }
    | { kind: 'reseed_kept'; moveId: ObjectId; nodeId: string }
    | { kind: 'cloud_kept'; runId: ObjectId; nodeId: string }
  by: string
  at: Date
  /** A fenced export's import: what lgrai.app held at the promotion (#1691), and what the site's own documents name. */
  since?: { held: HeldAtPromotion; named: () => Promise<ReadonlySet<string>> }
  /** Asks, in the write's own transaction, whether this process still holds the import, and prolongs that. Throws `ImportLostError`. */
  fence?: (session: ClientSession) => Promise<void>
}

/** Another process went on with this import: this one writes nothing more of it. */
export class ImportLostError extends Error {
  constructor() {
    super('another process went on with this import')
  }
}

/** One write of the import: all of `fn` or nothing, and nothing at all once another process holds the import. ⚠ `fn` may run more than once. */
function write<T>(ctx: Pick<Ctx, 'fence'>, fn: (session: ClientSession) => Promise<T>): Promise<T> {
  return inTransaction(async (session) => {
    await ctx.fence?.(session)
    return fn(session)
  })
}

/**
 * An error that says nothing of the document: the pass ends with nothing said of it, and a later one goes on. ⚠ A movement held by
 * a confirm is one (it lapses by itself), and so is a commit whose answer was lost: called "not booked", the sale may be in the books.
 */
function saysNothing(e: any): boolean {
  if (e instanceof ImportLostError || e instanceof ServerStopsError || e instanceof MovementClaimedError || e instanceof HomeElsewhereError || e instanceof TransactionContendedError) return true
  if (e?.hasErrorLabel?.('TransientTransactionError') || e?.hasErrorLabel?.('UnknownTransactionCommitResult')) return true
  return /^Mongo(Network|ServerSelection|NotConnected|Pool|ConnectionPool|TopologyClosed|WaitQueue|ClientClosed)/.test(String(e?.name))
}

/** #1691: a document lgrai.app does not have, and why it is listed and not inserted: it was deleted here since. */
async function deletedHere(ctx: Ctx, coll: string, doc: Doc, number?: string): Promise<Outcome | null> {
  const why = await ctx.since?.held.deleted(coll, doc)
  if (!why) return null
  return why === 'deleted_here'
    ? skipped(why, 'lgrai.app held it when it took the organisation over, and it was deleted there since', number)
    : skipped(why, 'lgrai.app does not hold it, and kept no list of what it held when it took the organisation over: it is new from the server, or was deleted since', number)
}

/** The id that tells one run's documents from every other run's of the same kind. */
function sourceId(source: Ctx['source']): string {
  if (source.kind === 'fenced_export') return String(source.exportId)
  return String(source.kind === 'cloud_kept' ? source.runId : source.moveId)
}
/** A document this run brought in, on an earlier tick or before a crash: its `importedFrom` is the run's source. */
function isOurs(from: any, ctx: Ctx): boolean {
  return from?.kind === ctx.source.kind && sourceId(from) === sourceId(ctx.source)
}
/** The filter that matches only what this run brought in: an undo never takes anything else. */
function oursFilter(ctx: Ctx): Record<string, unknown> {
  if (ctx.source.kind === 'fenced_export') return { 'importedFrom.exportId': ctx.source.exportId }
  if (ctx.source.kind === 'cloud_kept') return { 'importedFrom.kind': 'cloud_kept', 'importedFrom.runId': ctx.source.runId }
  return { 'importedFrom.kind': 'reseed_kept', 'importedFrom.moveId': ctx.source.moveId }
}
/** Where the documents came from, as the audit trail says it. */
function sourceText(ctx: Ctx): string {
  if (ctx.source.kind === 'fenced_export') return `fenced export of ${ctx.source.nodeId} (promotion ${String(ctx.source.moveId)})`
  if (ctx.source.kind === 'cloud_kept') return `kept by lgrai.app's copy, asked for by the run ${String(ctx.source.runId)} on ${ctx.source.nodeId}`
  return `kept by the re-seed ${String(ctx.source.moveId)} on ${ctx.source.nodeId}`
}

// ── What is imported, and what stays for a person ──────────────────────────────────────────────

/** How lgrai.app books a sale once it is in: as `/send`, `/receive` or the till would have. */
export function bookingOf(doc: Doc): 'none' | 'sale' | 'bill' | 'register' {
  // A quote (a proforma, an offer) books nothing, issued or not: it is no sale (FR-22.22).
  if (doc.status === 'draft' || DEAD.has(String(doc.status)) || isQuoteType(doc.type)) return 'none'
  // FR-23: a payment's receipt books nothing. Its invoice comes in with the stock, the entry and the
  // payment row; `createInvoiceStockMovement` below would dispatch its lines a second time. A refund's
  // storno the same: its credit note comes in with the return and the payment row.
  if (doc.type === 'payment_receipt' || doc.type === 'payment_storno') return 'none'
  // A storno nothing has proved has booked nothing, and a person may yet say it never was. The settle
  // door books it, here, as the till's would have.
  if (doc.type === 'cash_storno' && UNPROVED_STORNO_STATES.includes(doc.register?.fiscal?.state)) return 'none'
  if (doc.type === 'cash_sale' || doc.type === 'cash_storno') return 'register'
  return doc.direction === 'incoming' ? 'bill' : 'sale'
}

/** What a sale names that lgrai.app must hold before it can be booked: its customer, its goods and stores. */
async function missingFor(org: ObjectId, doc: Doc): Promise<string | null> {
  for (const [coll, id] of namesOf(doc)) {
    if (!(await db().collection(coll).findOne({ _id: id, orgId: org }, { projection: { _id: 1 } }))) return `${coll} ${keyOf(id)}`
  }
  return null
}

/** `INV-2026-00042` → its year and running number. */
function seriesPart(number: unknown): { year: number; n: number } | null {
  const m = /-(\d{4})-(\d+)$/.exec(String(number ?? ''))
  return m ? { year: Number(m[1]), n: Number(m[2]) } : null
}

/** Numbering goes on above every number imported: lgrai.app never issues one of them again. Exported for its test. */
export async function continueSeries(orgId: string, doc: Doc): Promise<void> {
  let part = seriesPart(doc.invoiceNumber)
  const key = doc.status === 'draft' ? draftSequenceKeyFor(doc.type, doc.direction) : sequenceKeyFor(doc.type, doc.direction)
  // A continuous series' number carries no year (`INV-3000004106`). It is recorded on its issue date's year's
  // row, in the org's zone, as the allocation writes its mirror (#1402): any row keeps the series above it
  // (`getNextContinuousNumber`). Read by the series' own prefixes, and only where the org numbers so: a trailing run
  // of digits alone is no number of a series (a till day's `CSR-<date>` would send the cash sales to the millions).
  if (!part && key && doc.status !== 'draft' && await isContinuousSeries(orgId, key)) {
    const n = await continuousSuffixOf(orgId, key, doc.invoiceNumber)
    if (n !== null) part = { year: await numberYear(orgId, doc.issueDate), n }
  }
  if (part && key) await ensureSequenceAtLeast(orgId, key, part.year, part.n)
  // The УНП: `<device>-<operator>-<number>`, counted per device.
  const unp = /^([^-]{8})-[^-]+-(\d+)$/.exec(String(doc.register?.unp ?? ''))
  if (unp) await ensureSequenceAtLeast(orgId, `UNP-${unp[1]}`, 0, Number(unp[2]))
}

/** A site's sale as lgrai.app keeps it: every field as written, without what pointed at what stays behind. */
function asKept(doc: Doc, ctx: Ctx, number?: string): Doc {
  const out: Doc = { ...doc }
  delete out.journalEntryId
  delete out.leaseUntil
  if (Array.isArray(out.payments)) out.payments = out.payments.map((p: Doc) => { const q = { ...p }; delete q.journalEntryId; return q })
  if (out.register) {
    out.register = { ...out.register }
    delete out.register.movementId
    delete out.register.stockError
    // FR-23: a receipt or a refund's storno whose request died on the site, with its hold on its document,
    // or a storno with its claim on its sale. Every one arrives finishable, or what it holds stays locked for good. Its
    // device stayed behind, so one that was still printing cannot be proved, and a person settles it, as
    // anything that cannot be. Past the print only the money is left, and a lapsed lease is what lets
    // the next touch finish that. A copied POS row carries no `completedAt` of its own.
    if ((out.type === 'payment_receipt' || out.type === 'payment_storno' || out.type === 'cash_storno') && !out.completedAt && !out.register.legacy) {
      if (out.register.fiscal?.state === 'pending') out.register.fiscal = { ...out.register.fiscal, state: 'unknown', inDoubt: true }
      else if (!out.register.fiscal?.inDoubt) out.leaseUntil = ctx.at
    }
  }
  if (out.issue) {
    out.issue = { ...out.issue }
    delete out.issue.leaseUntil
  }
  out.importedFrom = { ...ctx.source, at: ctx.at, by: oid(ctx.by), ...(number ? { number } : {}) }
  return out
}

// ── One document each ─────────────────────────────────────────────────────────────────────────

/** A document that is only inserted, and its row with it: a pass cut short leaves both or neither. */
async function bringIn(ctx: Ctx, coll: string, doc: Doc, o: Outcome): Promise<Outcome> {
  await write(ctx, async (session) => {
    await db().collection(coll).insertOne(doc, { session })
    await record(ctx, coll, keyOf(doc._id), o, undefined, doc, session)
  })
  return o
}

/** `note`: what the row says of a document that comes in and for which nothing weightier is said. */
export async function importPlain(ctx: Ctx, coll: string, doc: Doc, note?: string): Promise<Outcome> {
  const there = await db().collection(coll).findOne({ _id: doc._id }, { promoteValues: false })
  // Ours from an earlier tick, or the same document all along.
  if (there) return unchanged(coll, there, doc) ? imported('already_here') : skipped('same_id', `${holder()} holds this document, changed since the cutoff`)
  const gone = await deletedHere(ctx, coll, doc)
  // ⚠ A sale of the site never stays behind for a customer or an article deleted here: what it names comes back for it.
  const back = !!gone && !!(await ctx.since?.named())?.has(`${coll}|${keyOf(doc._id)}`)
  if (gone && !back) return gone
  // ⚠ "Deleted here" only where a list says that lgrai.app held it: without one it may as well be new.
  const o = back && gone.reason === 'deleted_here' ? imported('brought_back', undefined, 'deleted on lgrai.app since the promotion; a document of the server names it') : imported(note)
  try {
    return await bringIn(ctx, coll, doc, o)
  } catch (e: any) {
    if (e?.code === 11000) return skipped('unique_conflict', clashWords(e))
    throw e
  }
}

/**
 * A storno's goods come back from the sale's dispatch here, whole or in part, as its own request would have brought them
 * (`returnStornoStock`). ⚠ Not `createInvoiceStockMovement`: it reads an outgoing document as a dispatch, which took
 * them out a second time, and the books were off by twice the quantity with nothing marking it. A sale that stayed
 * behind dispatched nothing here, so there is nothing to bring back.
 */
async function bringStornoBack(ctx: Ctx, doc: Doc, session: ClientSession): Promise<IStockMovement[]> {
  const saleId = doc.register?.storno?.originalId ?? doc.relatedInvoiceId
  const storno: any = await Invoice.collection.findOne({ _id: doc._id } as any, { session })
  const sale: any = await Invoice.collection.findOne({ _id: saleId, orgId: ctx.org } as any, { session })
  const booked: IStockMovement[] = []
  if (storno && sale) await returnStornoStock(ctx.by, storno, sale, { session, booked })
  return booked
}

/**
 * A sale's stock, once, in the sale's own transaction: the goods left the shop, so below zero if lgrai.app's count says otherwise.
 * What an earlier release's pass left of it is finished (`resume`). Answers what it booked, to be announced after the commit.
 */
async function bookStock(ctx: Ctx, doc: Doc, session: ClientSession): Promise<IStockMovement[]> {
  const kind = bookingOf(doc)
  if (kind === 'none') return []
  const r = getRepos()
  const booked = doc.type === 'cash_storno'
    ? await bringStornoBack(ctx, doc, session)
    : await createInvoiceStockMovement((await r.invoices.findOne({ id: String(doc._id), orgId: ctx.orgId } as any, { session })) as any, ctx.by, r, { allowNegative: true, resume: true, session })
  if (kind === 'register') {
    const m: any = await StockMovement.findOne({ orgId: ctx.org, invoiceId: doc._id }, { _id: 1 }, { session }).lean().exec()
    if (m) await Invoice.collection.updateOne({ _id: doc._id } as any, { $set: { 'register.movementId': m._id } }, { session })
  }
  return booked
}

/**
 * The entries a booked sale owes, its own and its payments', written in its transaction as its issue would have (FR-29.15): the
 * posting's key makes each once, whichever process makes it, and one the pass did not live to make is made by the postings' own
 * round. Answers their keys. A till sale owes none: its entry is its session's.
 */
async function oweEntries(ctx: Ctx, doc: Doc, session: ClientSession): Promise<string[]> {
  const kind = bookingOf(doc)
  // #171: an invoice for a cash sale books nothing of its own; the cash sale carries it.
  if (kind === 'none' || kind === 'register' || doc.cashSaleRef?.cashSaleId) return []
  const id = String(doc._id)
  const owed: OwedPosting[] = []
  if (kind === 'sale') {
    const fresh: any = await Invoice.collection.findOne({ _id: doc._id } as any, { projection: { journalEntryId: 1 }, session })
    if (!fresh?.journalEntryId) owed.push({ event: 'invoice.posted', invoiceId: id, userId: ctx.by })
  }
  for (const p of doc.payments ?? []) if (p?._id) owed.push({ event: 'payment.recorded', invoiceId: id, paymentId: String(p._id) })
  const keys: string[] = []
  for (const o of owed) {
    const key = await enqueuePosting(ctx.orgId, o, { session })
    if (key) keys.push(key)
  }
  return keys
}

/** Makes an owed entry now. Throws when it could not be made; the postings' round tries it again. */
async function makeEntry(orgId: string, postingKey: string): Promise<void> {
  const o = await runPosting(orgId, postingKey)
  if (o !== 'retry' && o !== 'failed') return
  const job: any = await PostingJob.findOne({ orgId, postingKey }, { lastError: 1 }).lean().exec()
  throw new Error(job?.lastError ?? 'its journal entry could not be made')
}

/** A storno with goods for which nothing came back, as its sale has no dispatch here: a person's, or the stock stays short by them. */
async function returnMissing(ctx: Ctx, doc: Doc): Promise<boolean> {
  if (doc.type !== 'cash_storno' || bookingOf(doc) === 'none') return false
  if (await StockMovement.exists({ orgId: ctx.org, invoiceId: doc._id, type: 'return' }).exec()) return false
  const saleId = doc.register?.storno?.originalId ?? doc.relatedInvoiceId
  if (saleId && await StockMovement.exists({ orgId: ctx.org, invoiceId: saleId, type: 'dispatch', status: { $in: [...APPLIED] } }).exec()) return false
  return (await stockTrackedIds(ctx.orgId, doc.lines ?? [])).size > 0
}

/** A receipt, a refund or a storno nobody knows printed or not (`asKept`, FR-23): it holds its document until a person says which. */
const inDoubt = (doc: Doc): boolean => ['payment_receipt', 'payment_storno', 'cash_storno'].includes(String(doc.type)) && !doc.completedAt && doc.register?.fiscal?.inDoubt === true

/** An id as the trail stores it: an ObjectId where it casts to one, as the trail's writer casts it, else the text. */
function trailId(id: unknown): ObjectId | string {
  try { return new mongoose.Types.ObjectId(String(id)) } catch { return String(id) }
}

/**
 * The import's entry of the sale `doc` in the org's trail, named `name`, unless the trail holds one already: one entry
 * per sale, whichever pass writes it, in the sale's own transaction.
 */
async function recordImport(ctx: Ctx, doc: Doc, name: string, clashedWith: string | null, session: ClientSession): Promise<void> {
  const entityId = trailId(doc._id)
  if (await AuditLog.findOne({ orgId: ctx.org, action: 'import', module: 'invoicing', entityType: 'invoice', entityId }, { _id: 1 }, { session }).lean().exec()) return
  await insertAuditEntries([{
    orgId: ctx.orgId, userId: ctx.by, action: 'import', module: 'invoicing', entityType: 'invoice', entityId: String(doc._id), entityName: name,
    changes: [
      { field: 'source', oldValue: null, newValue: sourceText(ctx) },
      ...(clashedWith ? [{ field: 'numberClash', oldValue: null, newValue: `${String(doc.invoiceNumber ?? '')} was issued twice: also ${clashedWith}` }] : []),
    ],
  }], session)
}

class NoDraftSeriesError extends Error {}

export async function importSale(ctx: Ctx, doc: Doc): Promise<Outcome> {
  const number = String(doc.invoiceNumber ?? '')
  /** The other document of this number, when the number was issued twice (AC 51). */
  let clashed: string | null = null
  const there: any = await Invoice.collection.findOne({ _id: doc._id } as any, { projection: { importedFrom: 1, invoiceNumber: 1, numberClash: 1, status: 1, type: 1, direction: 1, 'register.unp': 1 } })
  if (there && !isOurs(there.importedFrom, ctx)) {
    // Nobody changed it since (#1681: an export of every document holds many such): nothing to do, and nothing for a person.
    if (unchanged('invoices', await db().collection('invoices').findOne({ _id: doc._id }, { promoteValues: false }), doc)) return imported('already_here', number)
    return skipped('same_id', `${holder()} holds this document, changed since the cutoff`, number)
  }
  // Ours from an earlier pass, which may have been cut short right after its insert: its series goes up to its number
  // as it was kept here before it is booked, or the next document issued here would take a number below it.
  if (there) await continueSeries(ctx.orgId, there)
  /** Its number as kept here, by which the trail names it. */
  let name = String(there?.invoiceNumber ?? number)
  /** The sale as it goes in; none when it is in place. */
  let kept: Doc | null = null
  /** A draft whose number another document has: it gets the next one, drawn with it, so a cut leaves no gap. */
  let takesNext = false
  if (!there) {
    const gone = await deletedHere(ctx, 'invoices', doc, number)
    if (gone) return gone
    const missing = await missingFor(ctx.org, doc)
    if (missing) return skipped('missing_reference', `it names ${missing}, which ${holder()} does not hold`, number)
    kept = asKept(doc, ctx)
    // The document that holds this number here, a pair's second never being one.
    const clash: any = await Invoice.collection.findOne({ orgId: ctx.org, invoiceNumber: number, _id: { $ne: doc._id }, 'numberClash.withId': { $exists: false } } as any, { projection: { _id: 1 } })
    if (clash) {
      if (doc.status !== 'draft') {
        // ⚠ FR-20.51, AC 51: a legal number issued twice. Both exist on paper, so both are in the
        // books: this one keeps its number, flagged with the other, and the later of the two is
        // annulled by a credit note and re-issued (`number-clash.service.ts`), never edited here.
        kept = { ...kept, numberClash: { withId: clash._id, withNumber: number, source: ctx.source.kind, at: ctx.at } }
        clashed = String(clash._id)
      } else {
        takesNext = true
      }
    }
    // ⚠ Before it goes in: from here on no document issued here takes its number, or one below it.
    if (!takesNext) await continueSeries(ctx.orgId, kept)
  }
  let inserting = false
  let owed: string[] = []
  try {
    const booked = await write(ctx, async (session) => {
      if (takesNext) {
        const next = await getNextDraftInvoiceNumber(ctx.orgId, doc.direction, doc.type, doc.issueDate, { session })
        if (!next) throw new NoDraftSeriesError()
        kept = { ...asKept(doc, ctx, number), invoiceNumber: next }
        name = next
      }
      if (kept) {
        inserting = true
        // #929: its running number from its number as kept here (a draft may have taken the next draft number),
        // never as the exporting server stored it: that server may be older than the field.
        await Invoice.collection.insertOne(withNumberParts(kept) as any, { session })
        inserting = false
      }
      await recordImport(ctx, doc, name, clashed ?? (there?.numberClash?.withId ? String(there.numberClash.withId) : null), session)
      const moved = await bookStock(ctx, doc, session)
      owed = await oweEntries(ctx, doc, session)
      return moved
    })
    for (const m of booked) announceMovementConfirmed(m)
  } catch (e: any) {
    if (saysNothing(e)) throw e
    if (e instanceof NoDraftSeriesError) return skipped('number_taken', `no draft series for ${doc.type}`, number)
    if (inserting) {
      // Before migration 0010 the key holds one document per number; or a pair already holds it.
      if (e?.code === 11000 && /invoiceNumber/.test(String(e?.message))) return skipped('number_taken', `lgrai.app gave ${number} to another document`, number)
      // FR-20.135: the till sent the sale again, by its key, once this copy no longer held it: that sale is this one, in the
      // books already, and both would be its money twice. Another document's key is a clash, and either way it is named.
      const sent = e?.code === 11000 && doc.clientKey ? await db().collection('invoices').findOne({ orgId: ctx.org, clientKey: clientKeyIs(doc.clientKey) }, { projection: { invoiceNumber: 1, requestHash: 1 } }) : null
      if (!sent) throw e
      return doc.requestHash && sent.requestHash === doc.requestHash
        ? skipped('sent_again', `its till sent it again since, and ${holder()} booked it as ${sent.invoiceNumber}`, number)
        : skipped('unique_conflict', `${sent.invoiceNumber} was made with the same key`, number)
    }
    // A number of its stock or a level another booking took meanwhile, five times over.
    if (isDuplicateKey(e)) throw e
    // Nothing of it is in the books. One an earlier release's pass left in place is taken out again, unless goods moved for it.
    if (there && !(await takeOut(ctx, doc))) return bookedInPart(e, number)
    return failed(errorWords(e), number)
  }
  try {
    if (['sale', 'bill'].includes(bookingOf(doc))) await syncOrderForInvoice(ctx.orgId, await getRepos().invoices.findOne({ id: String(doc._id), orgId: ctx.orgId } as any), ctx.by)
    for (const key of owed) await makeEntry(ctx.orgId, key)
  } catch (e: any) {
    if (saysNothing(e)) throw e
    return bookedInPart(e, number)
  }
  // One of a pair, also when an earlier pass brought it in: its flag says so.
  const pair = clashed ?? (there?.numberClash?.withId ? String(there.numberClash.withId) : null)
  if (pair) return imported('number_clash', number, `${number} is also ${pair}: the later is annulled by a credit note and re-issued`)
  if (await returnMissing(ctx, doc)) return imported('return_not_booked', number, `it is in the books, and its goods did not come back into the stock: the sale it cancels has no dispatch on ${holder()}`)
  if (inDoubt(kept ?? asKept(doc, ctx))) return imported('in_doubt', number, 'nobody knows whether its receipt printed: a person settles it')
  return imported(undefined, number)
}

/** Takes a sale of this run out again with the drafts of its stock; false, and nothing, when goods moved for it. ⚠ Throws while one of them is being confirmed. */
async function takeOut(ctx: Ctx, doc: Doc): Promise<boolean> {
  return write(ctx, async (session) => {
    const left: any[] = await StockMovement.find({ orgId: ctx.org, invoiceId: doc._id }, { status: 1, movementNumber: 1 }, { session }).lean().exec()
    if (left.some(m => m.status !== 'draft')) return false
    for (const m of left) {
      const gone = await StockMovement.deleteOne({ _id: m._id, orgId: ctx.org, status: 'draft', ...unclaimedMovement() } as any, { session }).exec()
      if (!gone.deletedCount) throw new MovementClaimedError(m.movementNumber)
    }
    await Invoice.collection.deleteOne({ _id: doc._id, ...oursFilter(ctx) } as any, { session })
    return true
  })
}

export async function importSession(ctx: Ctx, doc: Doc): Promise<Outcome> {
  const kept = { ...doc }
  // Posted here at its close, from the sales imported with it.
  delete kept.journalEntryId
  const there = await db().collection('possessions').findOne({ _id: doc._id }, { promoteValues: false })
  if (there) return unchanged('possessions', there, doc) ? imported('already_here') : skipped('same_id', `${holder()} holds this session, changed since the cutoff`)
  const gone = await deletedHere(ctx, 'possessions', doc)
  if (gone) return gone
  return bringIn(ctx, 'possessions', kept, imported(undefined, undefined, doc.status === 'closed' ? 'closed' : undefined))
}

/**
 * `<document>|<movement>` per movement a document lists as its stock (`stockSource.movementIds`).
 * ⚠ The pair, never the movement alone: an invoice for a cash sale lists the sale's dispatch, whose
 * `invoiceId` names the sale, and the sale's import books that one again.
 */
export function noteListedMovements(doc: Doc, listed: Set<string>): void {
  for (const id of doc.stockSource?.movementIds ?? []) listed.add(`${keyOf(doc._id)}|${keyOf(id)}`)
}

/** A movement the document in its `invoiceId` lists as its stock: that document moved nothing itself. */
export function isListedByItsDocument(doc: Doc, listed: ReadonlySet<string>): boolean {
  return !!doc.invoiceId && listed.has(`${keyOf(doc.invoiceId)}|${keyOf(doc._id)}`)
}

export async function importMovement(ctx: Ctx, doc: Doc, listed: ReadonlySet<string> = new Set()): Promise<Outcome> {
  // Made by a sale: the sale's import books it again here, or the sale stayed behind with it. Not one
  // its document lists: it is the site's own, confirmed like any other, and it keeps its claim.
  const number = String(doc.movementNumber ?? '')
  const made = !!doc.invoiceId && !isListedByItsDocument(doc, listed)
  if (made && ctx.source.kind !== 'fenced_export') return skipped('made_by_its_sale', `the stock of ${keyOf(doc.invoiceId)}`, number)
  const there: any = await StockMovement.collection.findOne({ _id: doc._id } as any, { promoteValues: false })
  if (there && !isOurs(there.importedFrom, ctx)) {
    return unchanged('stockmovements', there, doc) ? imported('already_here', number) : skipped('same_id', `${holder()} holds this movement, changed since the cutoff`, number)
  }
  if (made) return { ...(await stockOfSale(ctx, doc)), ...(number ? { number } : {}) }
  if (!there) {
    const gone = await deletedHere(ctx, 'stockmovements', doc, number)
    if (gone) return gone
  }
  // Applied on the site, so applied here: inserted as a draft, then confirmed against lgrai.app's stock.
  const confirm = APPLIED.has(String(doc.status))
  if (there && !(confirm && there.status === 'draft')) return imported(undefined, number)
  try {
    const booked = await write(ctx, async (session) => {
      if (!there) {
        const kept: Doc = { ...doc, status: confirm ? 'draft' : doc.status, importedFrom: { ...ctx.source, at: ctx.at, by: oid(ctx.by) } }
        delete kept.journalEntryId
        // A movement number is no legal number: one lgrai.app has since used is given the next. When another movement takes
        // that one at the same moment, all of this runs again.
        if (await StockMovement.collection.findOne({ orgId: ctx.org, movementNumber: doc.movementNumber, _id: { $ne: doc._id } } as any, { projection: { _id: 1 }, session })) {
          kept.importedFrom.number = doc.movementNumber
          kept.movementNumber = await nextMovementNumber(ctx.orgId, session, kept.date)
        }
        await StockMovement.collection.insertOne(kept as any, { session })
      }
      return confirm ? confirmMovement(String(doc._id), getRepos(), { session }) : null
    })
    if (booked) announceMovementConfirmed(booked)
  } catch (e: any) {
    if (!confirm || saysNothing(e) || isDuplicateKey(e)) throw e
    // Nothing of it is here. A draft an earlier release's pass left goes too, unless somebody confirms it just now.
    if (there) {
      const gone = await write(ctx, session => StockMovement.collection.deleteOne({ _id: doc._id, status: 'draft', ...oursFilter(ctx), ...unclaimedMovement() } as any, { session }))
      if (!gone.deletedCount) throw e
    }
    return failed(errorWords(e), number)
  }
  return imported(undefined, number)
}

/** The stored path of the file a document row names, null when it names none kept here. */
function fileOf(coll: string, doc: Doc): string | null {
  const stored = coll === 'docfiles' ? doc.currentPath : doc.storagePath
  const local = coll === 'docfiles' ? doc.archived !== true : (doc.storageProvider ?? 'local') === 'local'
  return local && typeof stored === 'string' ? normalizeStored(stored) : null
}

/**
 * A document row and its file, moved from where the export's files were put apart to where the row says; a file there with other
 * bytes is not overwritten. ⚠ A pass killed after the move finds it in place, and nothing apart: it is in, as the row will say.
 */
async function importDocument(ctx: Ctx, coll: string, doc: Doc, apart: Apart | null): Promise<Outcome> {
  const rel = fileOf(coll, doc)
  let note: string | undefined
  // ⚠ Before its bytes: one deleted here leaves no file behind either.
  const gone = (await db().collection(coll).findOne({ _id: doc._id }, { projection: { _id: 1 } })) ? null : await deletedHere(ctx, coll, doc)
  if (gone) return gone
  if (rel) {
    const came = apart?.carried.get(rel)
    const conflict = skipped('file_conflict', `${rel} holds other bytes on lgrai.app`)
    if (existsSync(resolveStored(rel, ctx.orgId))) {
      if (came && !(await inPlace(came, ctx.orgId))) return conflict
    } else if (apart && came) {
      if (!(await intoPlace(apart, came, ctx.orgId))) return conflict
    } else {
      note = 'without_file'
    }
  }
  return importPlain(ctx, coll, doc, note)
}

// ── The run ──────────────────────────────────────────────────────────────────────────────────

/** A document's row, as the import left it. */
function rowOf(ctx: Ctx, coll: string, docKey: string, o: Outcome, sessionKey?: string, doc?: Doc): Record<string, unknown> {
  // What the review shows of it, when it shows it: a sale in full (#1694), another document by its name.
  const plain = o.outcome === 'imported' && (!o.reason || o.reason === 'already_here')
  const name = plain || coll === 'invoices' ? undefined : nameOf(coll, doc)
  return {
    exportId: ctx.runId, orgId: ctx.org, coll, docKey, outcome: o.outcome, ...(o.reason ? { reason: o.reason } : {}), ...(o.detail ? { detail: o.detail } : {}), ...(o.number ? { number: o.number } : {}),
    ...(sessionKey ? { sessionKey } : {}), ...(name ? { name } : {}), ...(doc && !plain && coll === 'invoices' ? { sale: legalDocOf(doc) } : {}), at: new Date(),
  }
}

/** Says of a document what became of it, once: a row that is there stays. In `session`, or in a write of its own. */
export async function record(ctx: Ctx, coll: string, docKey: string, o: Outcome, sessionKey?: string, doc?: Doc, session?: ClientSession): Promise<void> {
  const put = (s: ClientSession) => FencedImportItem.updateOne({ exportId: ctx.runId, coll, docKey }, { $setOnInsert: rowOf(ctx, coll, docKey, o, sessionKey, doc) }, { upsert: true, session: s })
  await (session ? put(session) : write(ctx, put))
}

/** `fn`, run at its first call and never again. */
function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined
  return () => (made ??= fn())
}

const sourceOf = (row: any) => fencedExportPath(String(row.orgId), String(row.moveId))
const sessionKeyOf = (coll: string, doc: Doc) => (coll === 'invoices' && doc.register?.sessionId ? keyOf(doc.register.sessionId) : undefined)

/** Which of these ids lgrai.app holds now. */
async function hereNow(coll: string, ids: unknown[]): Promise<Set<string>> {
  if (!ids.length) return new Set()
  return new Set((await db().collection(coll).find({ _id: { $in: ids } }, { projection: { _id: 1 } }).toArray()).map((d: Doc) => keyOf(d._id)))
}

/**
 * #1691: what the documents of the export that come in name (`contacts|<id>`): a sale's customer, goods and stores, and the category
 * of an article that comes in, with those above it. Read only once something it might bring back is not here.
 */
async function namedByTheSite(ctx: Ctx, row: any): Promise<ReadonlySet<string>> {
  const out = new Set<string>()
  const listed = new Set<string>()
  /** Articles and categories lgrai.app does not have: what each names, and whether it was deleted here, or may have been. */
  const goods = new Map<string, { names: string[]; gone: boolean }>()
  let batch: Array<{ coll: string; doc: Doc }> = []
  const look = async () => {
    const here = new Map<string, Set<string>>()
    for (const coll of new Set(batch.map(b => b.coll))) here.set(coll, await hereNow(coll, batch.filter(b => b.coll === coll).map(b => b.doc._id)))
    for (const { coll, doc } of batch) {
      if (here.get(coll)!.has(keyOf(doc._id))) continue
      const gone = !!(await ctx.since!.held.deleted(coll, doc))
      if (coll === 'products' || coll === 'productcategories') {
        const up = coll === 'products' ? doc.categoryId : doc.parentId
        goods.set(`${coll}|${keyOf(doc._id)}`, { names: up ? [`productcategories|${keyOf(up)}`] : [], gone })
      } else if (!gone) for (const [named, id] of namesOf(doc)) out.add(`${named}|${keyOf(id)}`)
    }
    batch = []
  }
  for await (const l of fencedLines(sourceOf(row), { docs: new Set(['productcategories', 'products', 'invoices', 'stockmovements']) })) {
    endIfStopping()
    const doc = fencedDocOf(l, ctx.orgId) as Doc
    if (l.coll === 'invoices') noteListedMovements(doc, listed)
    else if (l.coll === 'stockmovements' && doc.invoiceId && !isListedByItsDocument(doc, listed)) continue
    batch.push({ coll: l.coll, doc })
    if (batch.length >= CHUNK) await look()
  }
  await look()
  const add = (key: string) => {
    out.add(key)
    const g = goods.get(key)
    if (!g) return
    goods.delete(key)
    g.names.forEach(add)
  }
  for (const [key, g] of [...goods]) if (!g.gone || out.has(key)) add(key)
  return out
}

/** What a pass of the import holds on to: the write that says how far it came, and the ask before each document. */
export interface Hold {
  fence: (session: ClientSession) => Promise<void>
  /** Where the next pass goes on. */
  stand: (at: { phase: number; n: number }) => Promise<void>
  /** Before each document: prolongs a lease that runs out, and throws once another process has it. */
  ask: () => Promise<void>
  /** How many files of the export were put apart so far; null once they all are. */
  apart: (files: number | null) => Promise<void>
}

/**
 * One pass of an import, phase by phase, for about `forMs`. ⚠ It reads nothing before where the last one stood (`import.at`: the
 * phase, and how many of its documents are done), so an export of every document is read about once (#1681, #1691).
 */
export async function runImportBatch(row: any, hold: Hold, forMs = IMPORT_TICK_MS): Promise<{ processed: number; finished: boolean }> {
  // ⚠ The writes below are raw: they hold only while the org is written HERE. The request was
  // home-gated, but the org may have moved since; then nothing is written, and the error says why.
  await assertHomeIsHere(row.orgId, { fresh: true })
  const until = Date.now() + forMs
  const path = sourceOf(row)
  const ctx: Ctx = {
    orgId: String(row.orgId), org: row.orgId, runId: row._id,
    source: { kind: 'fenced_export', exportId: row._id, moveId: row.moveId, nodeId: row.nodeId },
    by: String(row.import.requestedBy), at: new Date(), fence: hold.fence,
  }
  ctx.since = { held: await heldAtPromotion(row.moveId), named: once(() => namedByTheSite(ctx, row)) }
  let processed = 0
  /** Before each document and each file: whether this process still holds the import, and goes on itself (#1756). */
  const ask = async () => {
    endIfStopping()
    await hold.ask()
  }

  /** Those of one kind with no row yet. A pass cut short left rows past where it stood. */
  const open = async (coll: string, docs: Doc[]) => {
    const said = new Set((await FencedImportItem.find({ exportId: ctx.runId, coll, docKey: { $in: docs.map(d => keyOf(d._id)) } }, { docKey: 1 }).lean()).map(i => i.docKey))
    return docs.filter(d => !said.has(keyOf(d._id)))
  }
  const one = async (coll: string, doc: Doc, run: () => Promise<Outcome>) => {
    await ask()
    await record(ctx, coll, keyOf(doc._id), await run(), sessionKeyOf(coll, doc), doc)
    processed++
  }
  // Read from the export, and not from what the import left here: a bill that stayed behind (its number taken, an article
  // missing) moved no stock either.
  const listed = once(async () => {
    const out = new Set<string>()
    for await (const l of fencedLines(path, { docs: new Set(['invoices']) })) {
      endIfStopping()
      if (l.line.includes('"movementIds"')) noteListedMovements(fencedDocOf(l, ctx.orgId), out)
    }
    return out
  })
  /** Documents of one kind: what is here as the export has it is said together, the rest one by one. */
  const bring = async (coll: string, docs: Doc[]) => {
    let left = await open(coll, docs)
    const there = new Map<string, Doc>()
    for (const d of left.length ? await db().collection(coll).find({ _id: { $in: left.map(d => d._id) } }, { promoteValues: false }).toArray() : []) there.set(keyOf(d._id), d)
    const same = left.filter((d) => {
      const t = there.get(keyOf(d._id))
      return !!t && !isOurs(t.importedFrom, ctx) && unchanged(coll, t, d)
    })
    const numbered = (d: Doc) => (coll === 'invoices' ? String(d.invoiceNumber ?? '') : coll === 'stockmovements' ? String(d.movementNumber ?? '') : undefined)
    // The site's own trail: nobody deletes from one, so what is not here is new.
    const trail = coll === 'auditlogs' ? left.filter(d => !there.has(keyOf(d._id))) : []
    const say = (of: Doc[], o: (d: Doc) => Outcome, bringIn: boolean) => write(ctx, async (session) => {
      if (bringIn) await db().collection(coll).insertMany(of, { session })
      await FencedImportItem.insertMany(of.map(d => rowOf(ctx, coll, keyOf(d._id), o(d), sessionKeyOf(coll, d), d)), { session })
    })
    if (same.length) await say(same, d => imported('already_here', numbered(d)), false)
    if (trail.length) await say(trail, () => imported(), true)
    const said = new Set([...same, ...trail])
    processed += said.size
    left = left.filter(d => !said.has(d))
    for (const doc of left) {
      if (processed && Date.now() > until) return false
      if (coll === 'invoices') await one(coll, doc, () => importSale(ctx, doc))
      else if (coll === 'possessions') await one(coll, doc, () => importSession(ctx, doc))
      else if (coll === 'stockmovements') {
        const by = await listed()
        await one(coll, doc, () => importMovement(ctx, doc, by))
      } else await one(coll, doc, () => importPlain(ctx, coll, doc))
    }
    return true
  }
  /**
   * #1690: the export's files, put apart in one reading that no pass's time cuts: the lease is prolonged through it, and it is what
   * every pass after it goes on from.
   */
  const apart = once(async () => {
    let saidAt = 0
    const files = await putApart(path, row.sha256, ctx.orgId, ask, async (n) => {
      if (Date.now() - saidAt < SAY_MS) return
      saidAt = Date.now()
      await hold.apart(n)
    })
    if (saidAt || typeof row.import.apart === 'number') await hold.apart(null)
    return files
  })
  /** Rows of documents, each with its file. */
  const bringFiles = async (rows: Array<{ coll: string; doc: Doc }>) => {
    const waiting: typeof rows = []
    for (const coll of new Set(rows.map(r => r.coll))) {
      for (const doc of await open(coll, rows.filter(r => r.coll === coll).map(r => r.doc))) waiting.push({ coll, doc })
    }
    // Read only when a row waits for a file.
    const from = waiting.some(r => fileOf(r.coll, r.doc)) ? await apart() : null
    for (const r of waiting) {
      if (processed && Date.now() > until) return false
      await one(r.coll, r.doc, () => importDocument(ctx, r.coll, r.doc, from))
    }
    return true
  }
  /** What is not imported here, each said with why: deletions, and the kinds a person brings in or lgrai.app makes itself. */
  const judge = async (items: LeftItem[]) => {
    const key = (it: LeftItem) => (it.kind === 'deleted' ? `deleted:${keyOf(it.id)}` : keyOf(it.doc._id))
    const said = new Set((await FencedImportItem.find({ exportId: ctx.runId, docKey: { $in: items.map(key) } }, { coll: 1, docKey: 1 }).lean()).map(i => `${i.coll}|${i.docKey}`))
    const rows = await judgeLeft(ctx, items.filter(it => !said.has(`${it.coll}|${key(it)}`)))
    if (rows.length) await write(ctx, session => FencedImportItem.insertMany(rows.map(({ key: docKey, coll, name, ...o }) => ({ exportId: ctx.runId, orgId: ctx.org, coll, docKey, ...o, ...(name && o.outcome !== 'imported' ? { name } : {}), at: new Date() })), { session }))
    processed += rows.length
  }

  const from: { phase: number; n: number } = row.import.at ?? { phase: 0, n: 0 }
  for (let phase = from.phase; phase <= PHASES.length; phase++) {
    const last = phase === PHASES.length
    const files = !last && PHASES[phase]!.includes('docfiles')
    let n = phase === from.phase ? from.n : 0
    let skip = n
    let chunk: LeftItem[] = []
    const flush = () => pieceOfRun('fenced', async (): Promise<boolean> => {
      if (chunk.length) {
        await ask()
        const docs = chunk as Array<{ kind: 'doc'; coll: string; doc: Doc }>
        if (last) await judge(chunk)
        else if (!(files ? await bringFiles(docs) : await bring(docs[0]!.coll, docs.map(d => d.doc)))) return false
        n += chunk.length
        chunk = []
        await hold.stand({ phase, n })
      }
      return Date.now() <= until
    })
    for await (const l of fencedLines(path, last ? { docs: OTHERS, deleted: true } : { docs: new Set(PHASES[phase]!) })) {
      endIfStopping()
      if (skip-- > 0) continue
      // One kind at a time, but for the rows of files.
      if (chunk.length >= CHUNK || (!last && !files && chunk.length && chunk[0]!.coll !== l.coll)) if (!(await flush())) return { processed, finished: false }
      const doc = fencedDocOf(l, ctx.orgId) as Doc
      chunk.push(l.part === 'deleted' ? { kind: 'deleted', coll: String(doc.coll), id: doc.id } : { kind: 'doc', coll: l.coll, doc })
    }
    const inTime = await flush()
    if (chunk.length) return { processed, finished: false }
    await hold.stand({ phase: phase + 1, n: 0 })
    if (!inTime) return { processed, finished: false }
  }
  return { processed, finished: true }
}

/**
 * A run's end: the till sessions journaled from the sales imported with them, and the counts. Shared
 * with the re-seed's kept import (P3-7g).
 */
export async function finishRun(orgId: string, runId: ObjectId, by: string, held: Pick<Ctx, 'fence'> = {}): Promise<Record<string, number>> {
  const sessions: any[] = await FencedImportItem.find({ exportId: runId, coll: 'possessions', $or: [{ outcome: 'imported', detail: 'closed' }, { reason: 'same_id' }] }, { docKey: 1, reason: 1 }).lean()
  // Of each of these sessions: its sales that came in, and those that stayed behind.
  const sales = new Map<string, { came: number; behind: number }>()
  if (sessions.length) {
    const cameIn = { $or: [{ $and: [{ $eq: ['$outcome', 'imported'] }, { $ne: ['$reason', 'already_here'] }] }, { $eq: ['$reason', 'booked_in_part'] }] }
    for (const g of await FencedImportItem.aggregate([
      { $match: { exportId: runId, coll: 'invoices', sessionKey: { $in: sessions.map(s => s.docKey) } } },
      { $group: { _id: '$sessionKey', came: { $sum: { $cond: [cameIn, 1, 0] } }, behind: { $sum: { $cond: [{ $ne: ['$outcome', 'imported'] }, 1, 0] } } } },
    ])) sales.set(g._id, g)
  }
  const say = (s: any, reason: string, detail: string) => write(held, session => FencedImportItem.updateOne({ _id: s._id }, { $set: { reason, detail: detail.slice(0, 2000) } }, { session }))
  for (const s of sessions) {
    endIfStopping()
    const its = sales.get(s.docKey)
    if (s.reason === 'same_id') {
      // ⚠ It was open here when the server was lost: nobody makes its entry again, and its totals lack what came in since.
      if (its?.came) await say(s, 'late_sales', `${holder()} holds this session, changed since the cutoff, and ${its.came} of its sales came in with this import: its totals and its journal entry may lack them`)
      continue
    }
    // Only once every sale of it is here: an entry over part of a day would be wrong for good.
    if (its?.behind) {
      await say(s, 'session_not_journaled', 'closed; some of its sales stayed behind, so its journal entry waits for a person')
      continue
    }
    try {
      const key = await write(held, session => enqueuePosting(orgId, { event: 'pos.session.closed', sessionId: s.docKey, userId: by }, { session }))
      if (key) await makeEntry(orgId, key)
    } catch (e: any) {
      if (saysNothing(e)) throw e
      await say(s, 'session_not_journaled', `closed; its journal entry could not be made: ${errorWords(e)}`)
    }
  }
  const counts: Record<string, number> = {}
  for (const c of await FencedImportItem.aggregate([{ $match: { exportId: runId } }, { $group: { _id: { o: '$outcome', r: '$reason' }, n: { $sum: 1 } } }])) {
    counts[`${c._id.o}${c._id.r ? `:${c._id.r}` : ''}`] = c.n
  }
  return counts
}

/** The import's end: the sessions and counts (`finishRun`), then that it is done, with its entry in the trail. */
async function finishImport(row: any, hold: Hold, ours: Record<string, unknown>): Promise<Record<string, number>> {
  const by = String(row.import.requestedBy)
  const counts = await finishRun(String(row.orgId), row._id, by, hold)
  await write(hold, async (session) => {
    await FencedExport.updateOne(ours, { $set: { 'import.state': 'done', 'import.doneAt': new Date(), 'import.counts': counts, 'import.leaseUntil': null }, $unset: { 'import.error': '', 'import.at': '', 'import.holder': '', 'import.apart': '' } }, { session })
    await insertAuditEntries([{
      orgId: String(row.orgId), userId: by, action: 'import', module: 'admin', entityType: 'fenced_export', entityId: String(row._id), entityName: `from ${row.nodeId}`,
      changes: Object.entries(counts).map(([field, n]) => ({ field, oldValue: null, newValue: n })),
    }], session)
  })
  return counts
}

/**
 * What `holder` has of an import. ⚠ The fence WRITES the import's row in the write's own transaction: a process that takes the
 * import over writes the same row, so one of the two waits for the other, and then finds that it lost.
 */
function holdOf(ours: Record<string, unknown>, from: Date): Hold & { end: () => void } {
  let renewAt = from.getTime() + IMPORT_LEASE_MS / 4
  const prolong = async (more: Record<string, unknown> = {}, session?: ClientSession) => {
    const at = Date.now()
    const r = await FencedExport.updateOne(ours, { $set: { 'import.leaseUntil': new Date(at + IMPORT_LEASE_MS), ...more } }, session ? { session } : {})
    if (!r.matchedCount) throw new ImportLostError()
    renewAt = at + IMPORT_LEASE_MS / 4
  }
  // Through a long read, between two documents.
  const timer = setInterval(() => void prolong().catch(() => { /* the next write asks again, and throws it */ }), IMPORT_LEASE_MS / 4)
  return {
    fence: session => prolong({}, session),
    stand: at => prolong({ 'import.at': at }),
    ask: async () => { if (Date.now() >= renewAt) await prolong() },
    apart: files => prolong({ 'import.apart': files }),
    end: () => clearInterval(timer),
  }
}

/** Global's tick: one pass of one import, under a lease. */
export async function fencedImportTick(now = new Date(), forMs = IMPORT_TICK_MS): Promise<number> {
  const holder = randomUUID()
  const row: any = await FencedExport.findOneAndUpdate(
    { 'import.state': { $in: ['requested', 'running'] }, $or: [{ 'import.leaseUntil': { $exists: false } }, { 'import.leaseUntil': null }, { 'import.leaseUntil': { $lt: now } }] },
    { $set: { 'import.state': 'running', 'import.holder': holder, 'import.leaseUntil': new Date(now.getTime() + IMPORT_LEASE_MS) }, $min: { 'import.startedAt': now } },
    { new: true },
  ).lean()
  if (!row) return 0
  const about = { orgId: String(row.orgId), exportId: String(row._id) }
  const ours = { _id: row._id, 'import.holder': holder }
  const hold = holdOf(ours, now)
  try {
    const r = await runImportBatch(row, hold, forMs)
    if (!r.finished) {
      await FencedExport.updateOne(ours, { $set: { 'import.leaseUntil': null }, $unset: { 'import.error': '' } })
      return r.processed
    }
    await dropApart(sourceOf(row))
    const counts = await pieceOfRun('fenced', () => finishImport(row, hold, ours))
    logger.warn({ ...about, counts }, 'Fenced import: what the replaced server did after the cutoff is in the books, the rest listed for a person')
    return r.processed + 1
  } catch (e: any) {
    if (e instanceof ImportLostError) {
      logger.warn(about, 'Fenced import: another process went on with it')
      return 0
    }
    if (e instanceof ServerStopsError) {
      // Let go of at once: the next process, or another that runs, goes on where this one stood.
      await countWork('import', 'fenced', () => FencedExport.updateOne(ours, { $set: { 'import.leaseUntil': null } }))
      logger.info(about, 'Fenced import: this server stops; the next one goes on with it')
      return 0
    }
    // A movement somebody confirms just now, a file that is unpacked again: nothing is wrong with the export, and nothing is said.
    const waits = e instanceof MovementClaimedError || e instanceof NotWholeError
    // What it waits for, minutes at a time: a try before that would find the same, and holds up the other imports.
    const wait = isNoRoom(e) ? WAITS.room : e instanceof HomeElsewhereError ? WAITS.elsewhere : null
    // Moved to a server: its unpacked files would lie here for good. They are unpacked again if it comes back. ⚠ Not while it only moves.
    const left = e instanceof HomeElsewhereError && e.info.home !== 'global'
    if (left) await dropApart(sourceOf(row))
    if (e instanceof NotWholeError) logger.warn({ ...about, err: e.message }, 'Fenced import: a file was not whole on this disk; the next tick unpacks it again')
    else if (e instanceof MovementClaimedError) logger.info({ ...about, movement: e.movementNumber }, 'Fenced import: waits for a movement that is being confirmed')
    else if (wait === WAITS.elsewhere) logger.warn({ ...about, err: e.message }, 'Fenced import: the organisation is not written here now; it waits')
    else logger.error({ ...about, err: e?.message ?? String(e) }, 'Fenced import: a pass failed; it goes on at the next tick')
    await FencedExport.updateOne(ours, { $set: { 'import.leaseUntil': wait ? new Date(Date.now() + ROOM_WAIT_MS) : null, ...(wait === WAITS.room || left ? { 'import.apart': null } : {}), ...(waits ? {} : { 'import.error': wait ?? errorWords(e).slice(0, 2000) }) } })
    return 0
  } finally {
    hold.end()
  }
}

/** A person asks for the import of a received export. Once: the tick does the rest. */
export async function requestFencedImport(orgId: string, exportId: string, by: { id: string; operatorCode?: string }) {
  if (!/^[0-9a-f]{24}$/.test(exportId)) throw new MoveError(404, 'not_found', 'No such export.')
  const row: any = await FencedExport.findOne({ _id: oid(exportId), orgId: oid(orgId) }).lean()
  if (!row) throw new MoveError(404, 'not_found', 'No such export.')
  if (row.state !== 'received') throw new MoveError(409, 'not_received', 'Only a received export, checked whole, is imported.')
  const now = new Date()
  const r = await FencedExport.updateOne({ _id: row._id, 'import.state': { $exists: false } }, { $set: { import: { state: 'requested', requestedBy: oid(by.id), requestedAt: now } } })
  if (!r.modifiedCount) throw new MoveError(409, 'already_imported', 'This export\'s import was already asked for.')
  await recordAuditEntry({ orgId, userId: by.id, operatorCode: by.operatorCode, action: 'import', module: 'admin', entityType: 'fenced_export', entityId: exportId, entityName: `from ${row.nodeId}`, changes: [{ field: 'import', oldValue: null, newValue: 'requested' }] })
  return FencedExport.findById(row._id).lean()
}
