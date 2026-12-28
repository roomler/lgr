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
 * - **All or nothing per document**: a sale whose stock cannot be booked is taken out again, and listed.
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
 * - **Resumable**: one row per document (`fenced_import_items`), written when it is done, and every
 *   booking checks what it would create first: a crash, a restart or another pod repeats nothing.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { mongo } from 'mongoose'
import { nodeRole } from 'config'
import { isQuoteType } from 'config/constants'
import { mongoose } from 'db/connection'
import { AuditLog, FencedExport, FencedImportItem, Invoice, StockMovement } from 'db/models'
import { assertHomeIsHere } from 'db/home/home'
import { withNumberParts } from 'db/plugins/invoice-number-parts'
import { getRepos } from '../../context.js'
import { logger } from '../../logger/logger.js'
import { postInvoiceJournal, postPaymentJournal, postPosSessionJournal } from '../../events/handlers.js'
import { postingKeyOf } from '../postings/posting-rules.js'
import { recordAuditEntry } from '../audit-log.service.js'
import { createInvoiceStockMovement } from '../invoicing.service.js'
import { withMovementNumber } from '../movement-number.js'
import { clientKeyIs } from '../hot-path-key.js'
import { continuousSuffixOf, draftSequenceKeyFor, getNextDraftInvoiceNumber, sequenceKeyFor } from '../invoice-numbering.service.js'
import { syncOrderForInvoice } from '../reservation.service.js'
import { ensureSequenceAtLeast, isContinuousSeries } from '../sequence.service.js'
import { numberYear } from '../org-day.js'
import { confirmMovement, unclaimedMovement } from '../warehouse.service.js'
import { normalizeStored, resolveStored } from '../files/stored-path.js'
import { fencedExportPath, readFencedExport, type FencedItem } from './fenced-export.service.js'
import { judgeLeft, legalDocOf, nameOf, namesOf, stockOfSale, unchanged, type LeftItem } from './fenced-judge.js'
import { APPLIED, heldAtPromotion, keyOf, type HeldAtPromotion } from './promotion-held.service.js'
import { MoveError } from './move.service.js'
import { UNPROVED_STORNO_STATES } from '../cash-register/counting.js'
import { returnStornoStock } from '../cash-register/register.service.js'

type ObjectId = mongo.ObjectId
type Doc = Record<string, any>

/** Documents a tick handles at most; the next one goes on. */
export const IMPORT_BATCH = 200
/** How long one process holds an import before another may take it over. */
export const IMPORT_LEASE_MS = 2 * 60_000

/** Documents looked up together where nothing is booked. */
const LEFT_BATCH = 500

const MASTER = ['contacts', 'productcategories', 'products', 'warehouses', 'tags']
/** In this order: what a sale names before the sale, a session before its sales, the files with their rows. */
const PHASES: string[][] = [MASTER, ['possessions'], ['invoices'], ['stockmovements'], ['docfiles', 'files'], ['auditlogs']]
const IMPORTED = new Set(PHASES.flat())
/** A sale that moves money or goods once issued. */
const DEAD = new Set(['voided', 'cancelled', 'converted'])

const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v)) as unknown as ObjectId
const db = () => mongoose.connection.db as any
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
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
const bookedInPart = (e: any, number: string): Outcome => ({ outcome: 'failed', reason: 'booked_in_part', detail: `it is in the books, and not all of its booking was made: ${e?.message ?? e}`.slice(0, 2000), ...(number ? { number } : {}) })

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
}

/** A document that is here now, as the export has it, and was not at the promotion: a pass of this import cut short brought it in. */
async function cameByThisImport(ctx: Ctx, coll: string, doc: Doc): Promise<boolean> {
  return (await ctx.since?.held.had(coll, doc._id)) === false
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

export async function importPlain(ctx: Ctx, coll: string, doc: Doc): Promise<Outcome> {
  const there = await db().collection(coll).findOne({ _id: doc._id }, { promoteValues: false })
  // Ours from an earlier tick, or the same document all along.
  if (there) {
    if (!unchanged(coll, there, doc)) return skipped('same_id', `${holder()} holds this document, changed since the cutoff`)
    return (await cameByThisImport(ctx, coll, doc)) ? imported() : imported('already_here')
  }
  const gone = await deletedHere(ctx, coll, doc)
  // ⚠ A sale of the site never stays behind for a customer or an article deleted here: what it names comes back for it.
  const back = !!gone && !!(await ctx.since?.named())?.has(`${coll}|${keyOf(doc._id)}`)
  if (gone && !back) return gone
  try {
    await db().collection(coll).insertOne(doc)
  } catch (e: any) {
    if (e?.code === 11000) return skipped('unique_conflict', e?.message)
    throw e
  }
  return back ? imported('brought_back', undefined, 'deleted on lgrai.app since the promotion; a document of the server names it') : imported()
}

/**
 * A storno's goods come back from the sale's dispatch here, whole or in part, as its own request would have brought them
 * (`returnStornoStock`). ⚠ Not `createInvoiceStockMovement`: it reads an outgoing document as a dispatch, which took
 * them out a second time, and the books were off by twice the quantity with nothing marking it. A sale that stayed
 * behind dispatched nothing here, so there is nothing to bring back.
 */
async function bringStornoBack(ctx: Ctx, doc: Doc): Promise<void> {
  const saleId = doc.register?.storno?.originalId ?? doc.relatedInvoiceId
  const [storno, sale]: any[] = await Promise.all([
    Invoice.collection.findOne({ _id: doc._id } as any),
    Invoice.collection.findOne({ _id: saleId, orgId: ctx.org } as any),
  ])
  if (storno && sale) await returnStornoStock(ctx.by, storno, sale)
}

/** A sale's stock, once: the goods left the shop, so below zero if lgrai.app's count says otherwise. A pass cut short is finished (`resume`). */
async function bookStock(ctx: Ctx, doc: Doc): Promise<void> {
  if (bookingOf(doc) === 'none') return
  if (doc.type === 'cash_storno') return bringStornoBack(ctx, doc)
  const r = getRepos()
  await createInvoiceStockMovement((await r.invoices.findOne({ id: String(doc._id), orgId: ctx.orgId } as any)) as any, ctx.by, r, { allowNegative: true, resume: true })
}

/**
 * What a booked sale owes beside its stock: its till's movement, its orders, its entry and its payments'. ⚠ Each entry with its
 * posting key: a pass that died between an entry and its link to the sale finds it, and two passes at once make one.
 */
async function bookRest(ctx: Ctx, doc: Doc): Promise<void> {
  const kind = bookingOf(doc)
  if (kind === 'none') return
  const r = getRepos()
  const id = String(doc._id)
  const entity: any = await r.invoices.findOne({ id, orgId: ctx.orgId } as any)
  if (kind === 'register') {
    const m: any = await StockMovement.findOne({ orgId: ctx.org, invoiceId: doc._id }, { _id: 1 }).lean().exec()
    if (m) await Invoice.collection.updateOne({ _id: doc._id } as any, { $set: { 'register.movementId': m._id } })
    // Its journal entry is its till session's, posted at the session's close.
    return
  }
  await syncOrderForInvoice(ctx.orgId, entity, ctx.by)
  // #171: an invoice for a cash sale books nothing of its own; the cash sale carries it.
  if (doc.cashSaleRef?.cashSaleId) return
  if (kind === 'sale') {
    const fresh: any = await Invoice.collection.findOne({ _id: doc._id } as any, { projection: { journalEntryId: 1 } })
    if (!fresh?.journalEntryId) await postInvoiceJournal({ orgId: ctx.orgId, invoiceId: id, userId: ctx.by, postingKey: postingKeyOf({ event: 'invoice.posted', invoiceId: id }) })
  }
  for (const p of doc.payments ?? []) {
    if (p?._id) await postPaymentJournal({ orgId: ctx.orgId, invoiceId: id, paymentId: String(p._id), userId: ctx.by, postingKey: postingKeyOf({ event: 'payment.recorded', invoiceId: id, paymentId: String(p._id) }) })
  }
}

/** An id as the trail stores it: an ObjectId where it casts to one, as the trail's writer casts it, else the text. */
function trailId(id: unknown): ObjectId | string {
  try { return new mongoose.Types.ObjectId(String(id)) } catch { return String(id) }
}

/**
 * The import's entry of the sale `doc` in the org's trail, named `name`, unless the trail holds one already: one entry
 * per sale, whichever pass writes it. Waited for, so the next pass sees it.
 */
async function recordImport(ctx: Ctx, doc: Doc, name: string, clashedWith: string | null): Promise<void> {
  const entityId = trailId(doc._id)
  if (await AuditLog.exists({ orgId: ctx.org, action: 'import', module: 'invoicing', entityType: 'invoice', entityId }).exec()) return
  await recordAuditEntry({
    orgId: ctx.orgId, userId: ctx.by, action: 'import', module: 'invoicing', entityType: 'invoice', entityId: String(doc._id), entityName: name,
    changes: [
      { field: 'source', oldValue: null, newValue: sourceText(ctx) },
      ...(clashedWith ? [{ field: 'numberClash', oldValue: null, newValue: `${String(doc.invoiceNumber ?? '')} was issued twice: also ${clashedWith}` }] : []),
    ],
  }, { keepOnGlobal: true })
}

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
  if (!there) {
    const gone = await deletedHere(ctx, 'invoices', doc, number)
    if (gone) return gone
    const missing = await missingFor(ctx.org, doc)
    if (missing) return skipped('missing_reference', `it names ${missing}, which ${holder()} does not hold`, number)
    let kept = asKept(doc, ctx)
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
        const next = await getNextDraftInvoiceNumber(ctx.orgId, doc.direction, doc.type, doc.issueDate)
        if (!next) return skipped('number_taken', `no draft series for ${doc.type}`, number)
        kept = { ...asKept(doc, ctx, number), invoiceNumber: next }
      }
    }
    try {
      // #929: its running number from its number as kept here (a draft may have taken the next draft number),
      // never as the exporting server stored it: that server may be older than the field.
      await Invoice.collection.insertOne(withNumberParts(kept) as any)
    } catch (e: any) {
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
    await continueSeries(ctx.orgId, kept)
    name = String(kept.invoiceNumber)
  }
  // Its import's entry in the org's trail, written by this pass and waited for. A pass cut short right after its insert
  // wrote none, and the next one, which finds the sale in place, writes it then.
  await recordImport(ctx, doc, name, clashed ?? (there?.numberClash?.withId ? String(there.numberClash.withId) : null))
  try {
    await bookStock(ctx, doc)
  } catch (e: any) {
    // All or nothing: a sale whose stock cannot be booked goes back to the export, and is listed.
    await StockMovement.deleteMany({ orgId: ctx.org, invoiceId: doc._id, status: 'draft', ...unclaimedMovement() } as any).exec()
    if (await StockMovement.exists({ orgId: ctx.org, invoiceId: doc._id }).exec()) return bookedInPart(e, number)
    await Invoice.collection.deleteOne({ _id: doc._id, ...oursFilter(ctx) } as any)
    return failed(e?.message ?? String(e), number)
  }
  try {
    await bookRest(ctx, doc)
  } catch (e: any) {
    return bookedInPart(e, number)
  }
  if (clashed) return imported('number_clash', number, `${number} is also ${clashed}: the later is annulled by a credit note and re-issued`)
  // A run cut short after this one came in: its flag says so.
  if (there?.numberClash?.withId) return imported('number_clash', number, `${number} is also ${String(there.numberClash.withId)}: the later is annulled by a credit note and re-issued`)
  return imported(undefined, number)
}

export async function importSession(ctx: Ctx, doc: Doc): Promise<Outcome> {
  const kept = { ...doc }
  // Posted here at its close, from the sales imported with it.
  delete kept.journalEntryId
  const there = await db().collection('possessions').findOne({ _id: doc._id }, { promoteValues: false })
  const came = imported(undefined, undefined, doc.status === 'closed' ? 'closed' : undefined)
  // A pass cut short right after its insert: this session still waits for its journal entry.
  if (there && unchanged('possessions', there, kept) && await cameByThisImport(ctx, 'possessions', doc)) return came
  if (there) return unchanged('possessions', there, doc) ? imported('already_here') : skipped('same_id', `${holder()} holds this session, changed since the cutoff`)
  const gone = await deletedHere(ctx, 'possessions', doc)
  if (gone) return gone
  await db().collection('possessions').insertOne(kept)
  return came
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
  if (!there) {
    const kept: Doc = { ...doc, status: confirm ? 'draft' : doc.status, importedFrom: { ...ctx.source, at: ctx.at, by: oid(ctx.by) } }
    delete kept.journalEntryId
    const taken = await StockMovement.collection.findOne({ orgId: ctx.org, movementNumber: doc.movementNumber, _id: { $ne: doc._id } } as any, { projection: { _id: 1 } })
    // A movement number is no legal number: one lgrai.app has since used is given the next, and the one after
    // that when another movement takes it at the same moment.
    const insert = () => StockMovement.collection.insertOne(kept as any)
    if (taken) {
      kept.importedFrom.number = doc.movementNumber
      await withMovementNumber(ctx.orgId, (movementNumber) => {
        kept.movementNumber = movementNumber
        return insert()
      }, { day: kept.date })
    } else {
      await insert()
    }
  }
  if (confirm && (!there || there.status === 'draft')) {
    try {
      await confirmMovement(String(doc._id), getRepos())
    } catch (e: any) {
      await StockMovement.collection.deleteOne({ _id: doc._id, status: 'draft', ...oursFilter(ctx) } as any)
      return failed(e?.message ?? String(e), String(doc.movementNumber ?? ''))
    }
  }
  return imported(undefined, String(doc.movementNumber ?? ''))
}

/** A document row and its bytes, put where the row says; a file there with other bytes is not overwritten. */
async function importDocument(ctx: Ctx, coll: string, doc: Doc, bytes: Map<string, Buffer>): Promise<Outcome> {
  const stored = coll === 'docfiles' ? doc.currentPath : doc.storagePath
  const local = coll === 'docfiles' ? doc.archived !== true : (doc.storageProvider ?? 'local') === 'local'
  let note: string | undefined
  // ⚠ Before its bytes: one deleted here leaves no file behind either.
  const gone = (await db().collection(coll).findOne({ _id: doc._id }, { projection: { _id: 1 } })) ? null : await deletedHere(ctx, coll, doc)
  if (gone) return gone
  if (local && typeof stored === 'string') {
    const rel = normalizeStored(stored)
    const abs = resolveStored(rel, ctx.orgId)
    const content = bytes.get(rel)
    if (existsSync(abs)) {
      if (content && sha(Buffer.from(await Bun.file(abs).arrayBuffer())) !== sha(content)) return skipped('file_conflict', `${rel} holds other bytes on lgrai.app`)
    } else if (content) {
      await mkdir(dirname(abs), { recursive: true })
      await writeFile(abs, content)
    } else {
      note = 'without_file'
    }
  }
  const o = await importPlain(ctx, coll, doc)
  return o.outcome === 'imported' && o.reason !== 'already_here' && note ? { ...o, reason: note } : o
}

// ── The run ──────────────────────────────────────────────────────────────────────────────────

export async function record(ctx: Ctx, coll: string, docKey: string, o: Outcome, sessionKey?: string, doc?: Doc): Promise<void> {
  // What the review shows of it, when it shows it: a sale in full (#1694), another document by its name.
  const plain = o.outcome === 'imported' && (!o.reason || o.reason === 'already_here')
  const name = plain || coll === 'invoices' ? undefined : nameOf(coll, doc)
  await FencedImportItem.updateOne(
    { exportId: ctx.runId, coll, docKey },
    {
      $setOnInsert: {
        orgId: ctx.org, outcome: o.outcome, ...(o.reason ? { reason: o.reason } : {}), ...(o.detail ? { detail: o.detail } : {}), ...(o.number ? { number: o.number } : {}),
        ...(sessionKey ? { sessionKey } : {}), ...(name ? { name } : {}), ...(doc && !plain && coll === 'invoices' ? { sale: legalDocOf(doc) } : {}), at: new Date(),
      },
    },
    { upsert: true },
  )
}

async function* itemsOf(row: any): AsyncGenerator<FencedItem> {
  const gen = readFencedExport(fencedExportPath(String(row.orgId), String(row.moveId)), { orgId: String(row.orgId), moveId: String(row.moveId) })
  for (;;) {
    const r = await gen.next()
    if (r.done) return
    yield r.value
  }
}

/** `fn`, run at its first call and never again. */
function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined
  return () => (made ??= fn())
}

/**
 * #1691: what the documents of the export that come in name (`contacts|<id>`): their customers, goods and stores. Read only once
 * something it might bring back was deleted here.
 */
async function namedByTheSite(ctx: Ctx, row: any): Promise<ReadonlySet<string>> {
  const out = new Set<string>()
  const listed = new Set<string>()
  let batch: Array<{ coll: string; doc: Doc }> = []
  const look = async () => {
    const here = new Set<string>()
    for (const coll of ['invoices', 'stockmovements']) {
      const ids = batch.filter(b => b.coll === coll).map(b => b.doc._id)
      if (ids.length) for (const d of await db().collection(coll).find({ _id: { $in: ids } }, { projection: { _id: 1 } }).toArray()) here.add(keyOf(d._id))
    }
    for (const { coll, doc } of batch) {
      if (here.has(keyOf(doc._id)) || await ctx.since!.held.deleted(coll, doc)) continue
      for (const [named, id] of namesOf(doc)) out.add(`${named}|${keyOf(id)}`)
    }
    batch = []
  }
  for await (const it of itemsOf(row)) {
    if (it.kind !== 'doc' || (it.coll !== 'invoices' && it.coll !== 'stockmovements')) continue
    const doc = it.doc as Doc
    if (it.coll === 'invoices') noteListedMovements(doc, listed)
    else if (doc.invoiceId && !isListedByItsDocument(doc, listed)) continue
    batch.push({ coll: it.coll, doc })
    if (batch.length >= LEFT_BATCH) await look()
  }
  await look()
  return out
}

/** One batch of an import: up to `budget` documents not done yet, phase by phase. True when none is left. */
export async function runImportBatch(row: any, budget = IMPORT_BATCH): Promise<{ processed: number; finished: boolean }> {
  // ⚠ The writes below are raw: they hold only while the org is written HERE. The request was
  // home-gated, but the org may have moved since; then nothing is written, and the error says why.
  await assertHomeIsHere(row.orgId, { fresh: true })
  const ctx: Ctx = {
    orgId: String(row.orgId), org: row.orgId, runId: row._id,
    source: { kind: 'fenced_export', exportId: row._id, moveId: row.moveId, nodeId: row.nodeId },
    by: String(row.import.requestedBy), at: new Date(),
  }
  ctx.since = { held: await heldAtPromotion(row.moveId), named: once(() => namedByTheSite(ctx, row)) }
  const done = new Set((await FencedImportItem.find({ exportId: row._id }, { coll: 1, docKey: 1 }).lean()).map((i: any) => `${i.coll}|${i.docKey}`))
  let processed = 0
  const handle = async (coll: string, doc: Doc, run: () => Promise<Outcome>, sessionKey?: string) => {
    const docKey = keyOf(doc._id)
    await record(ctx, coll, docKey, await run(), sessionKey, doc)
    done.add(`${coll}|${docKey}`)
    processed++
  }
  // Read from the export as it goes by, and not from what the import left
  // here: a bill that stayed behind (its number taken, an article missing) moved no stock either.
  const listed = new Set<string>()
  for (const phase of PHASES) {
    const files = phase.includes('docfiles')
    const rows: Array<{ coll: string; doc: Doc }> = []
    const bytes = new Map<string, Buffer>()
    for await (const it of itemsOf(row)) {
      if (it.kind === 'file') {
        if (files) bytes.set(it.path, it.bytes)
        continue
      }
      if (it.kind === 'doc' && it.coll === 'invoices') noteListedMovements(it.doc, listed)
      if (it.kind !== 'doc' || !phase.includes(it.coll) || done.has(`${it.coll}|${keyOf(it.doc._id)}`)) continue
      if (files) {
        // A row waits for the files section, which comes after every document.
        if (rows.length < budget - processed) rows.push({ coll: it.coll, doc: it.doc })
        continue
      }
      if (processed >= budget) return { processed, finished: false }
      const doc = it.doc as Doc
      if (it.coll === 'invoices') await handle(it.coll, doc, () => importSale(ctx, doc), doc.register?.sessionId ? keyOf(doc.register.sessionId) : undefined)
      else if (it.coll === 'possessions') await handle(it.coll, doc, () => importSession(ctx, doc))
      else if (it.coll === 'stockmovements') await handle(it.coll, doc, () => importMovement(ctx, doc, listed))
      else await handle(it.coll, doc, () => importPlain(ctx, it.coll, doc))
    }
    for (const r of rows) await handle(r.coll, r.doc, () => importDocument(ctx, r.coll, r.doc, bytes))
    if (processed >= budget) return { processed, finished: false }
  }
  // What is not imported here, each said with why: deletions, and the kinds a person brings in or lgrai.app makes itself.
  let left: LeftItem[] = []
  const say = async () => {
    const rows = await judgeLeft(ctx, left)
    if (rows.length) {
      await FencedImportItem.bulkWrite(rows.map(({ key, coll, name, ...o }) => ({
        updateOne: { filter: { exportId: ctx.runId, coll, docKey: key }, update: { $setOnInsert: { orgId: ctx.org, ...o, ...(name && o.outcome !== 'imported' ? { name } : {}), at: new Date() } }, upsert: true },
      })), { ordered: false })
    }
    processed += left.length
    left = []
  }
  for await (const it of itemsOf(row)) {
    if (it.kind === 'file' || done.has(`${it.coll}|${it.kind === 'deleted' ? `deleted:${keyOf(it.id)}` : keyOf(it.doc._id)}`)) continue
    if (it.kind === 'doc' && IMPORTED.has(it.coll)) continue
    left.push(it)
    if (left.length >= LEFT_BATCH) await say()
  }
  await say()
  return { processed, finished: true }
}

/**
 * A run's end: the till sessions journaled from the sales imported with them, and the counts. Shared
 * with the re-seed's kept import (P3-7g).
 */
export async function finishRun(orgId: string, runId: ObjectId, by: string): Promise<Record<string, number>> {
  const sessions = await FencedImportItem.find({ exportId: runId, coll: 'possessions', outcome: 'imported', detail: 'closed' }, { docKey: 1 }).lean()
  for (const s of sessions as any[]) {
    // Only once every sale of it is here: an entry over part of a day would be wrong for good.
    const behind = await FencedImportItem.exists({ exportId: runId, coll: 'invoices', outcome: { $ne: 'imported' }, sessionKey: s.docKey })
    if (behind) {
      await FencedImportItem.updateOne({ _id: s._id }, { $set: { reason: 'session_not_journaled', detail: 'closed; some of its sales stayed behind, so its journal entry waits for a person' } })
      continue
    }
    try {
      await postPosSessionJournal({ orgId, sessionId: s.docKey, userId: by, postingKey: postingKeyOf({ event: 'pos.session.closed', sessionId: s.docKey }) })
    } catch (e: any) {
      await FencedImportItem.updateOne({ _id: s._id }, { $set: { reason: 'session_not_journaled', detail: `closed; its journal entry could not be made: ${e?.message ?? e}`.slice(0, 2000) } })
    }
  }
  const counts: Record<string, number> = {}
  for (const c of await FencedImportItem.aggregate([{ $match: { exportId: runId } }, { $group: { _id: { o: '$outcome', r: '$reason' }, n: { $sum: 1 } } }])) {
    counts[`${c._id.o}${c._id.r ? `:${c._id.r}` : ''}`] = c.n
  }
  return counts
}

/** The import's end: the sessions and counts (`finishRun`), and the trail. */
async function finishImport(row: any): Promise<Record<string, number>> {
  const by = String(row.import.requestedBy)
  const counts = await finishRun(String(row.orgId), row._id, by)
  await recordAuditEntry({
    orgId: String(row.orgId), userId: by, action: 'import', module: 'admin', entityType: 'fenced_export', entityId: String(row._id), entityName: `from ${row.nodeId}`,
    changes: Object.entries(counts).map(([field, n]) => ({ field, oldValue: null, newValue: n })),
  })
  return counts
}

/** Global's tick: one batch of one import, under a lease. */
export async function fencedImportTick(now = new Date()): Promise<number> {
  const row: any = await FencedExport.findOneAndUpdate(
    { 'import.state': { $in: ['requested', 'running'] }, $or: [{ 'import.leaseUntil': { $exists: false } }, { 'import.leaseUntil': null }, { 'import.leaseUntil': { $lt: now } }] },
    { $set: { 'import.state': 'running', 'import.leaseUntil': new Date(now.getTime() + IMPORT_LEASE_MS) }, $min: { 'import.startedAt': now } },
    { new: true },
  ).lean()
  if (!row) return 0
  try {
    const r = await runImportBatch(row)
    if (!r.finished) {
      await FencedExport.updateOne({ _id: row._id }, { $set: { 'import.leaseUntil': null } })
      return r.processed
    }
    const counts = await finishImport(row)
    await FencedExport.updateOne({ _id: row._id }, { $set: { 'import.state': 'done', 'import.doneAt': new Date(), 'import.counts': counts, 'import.leaseUntil': null }, $unset: { 'import.error': '' } })
    logger.warn({ orgId: String(row.orgId), exportId: String(row._id), counts }, 'Fenced import: what the replaced server did after the cutoff is in the books, the rest listed for a person')
    return r.processed + 1
  } catch (e: any) {
    logger.error({ orgId: String(row.orgId), exportId: String(row._id), err: e?.message ?? String(e) }, 'Fenced import: a batch failed; it goes on at the next tick')
    await FencedExport.updateOne({ _id: row._id }, { $set: { 'import.error': String(e?.message ?? e).slice(0, 2000), 'import.leaseUntil': null } })
    return 0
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
