import { errorWords } from '../duplicate-words.js'
import { DocFile, File as FileModel, Warehouse, Invoice, StockMovement } from 'db/models'
import { createAuditEntry } from '../audit-log.service.js'
import { analyzeDocuments, profileForKind, type AnalyzeContext } from '../doc-import/analyze.js'
import { commitDocuments, userIdOf } from '../doc-import/commit.js'
import { mayRead, mayReadMovements, type ImportActor } from '../doc-import/target-access.js'
import { duplicateResultFor } from '../doc-import/duplicate-view.js'
import { DRAFT_HERE } from '../doc-import/duplicate-view.js'
import { REPLACED_SINCE, asksWhose, findMovementsOf } from '../doc-import/dedupe.js'
import { importKey } from '../doc-import/import-claim.js'
import { takenNumberOf } from '../doc-import/persist.js'
import { applyDeliveredPrices } from '../doc-import/persist-movement.js'
import { judgeStored, storedComparedWithTotal } from '../doc-import/arithmetic.js'
import { parseSpreadsheet } from '../doc-import/xlsx.js'
import { mapWithConcurrency } from '../doc-import/ocr-client.js'
import { standingOf } from '../doc-import/standing.js'
import type { DocKind, DuplicateHit, ImportTarget } from '../doc-import/types.js'
import { keepWithMovements, letGo } from './doc-keep.js'
import { DocClaimLostError, DocFileBusyError, withDocClaim, type DocClaim } from './doc-claim.js'
import { ocrDocument, isStaleBooking } from './doc-store.service.js'
import { draftFromLayoutText } from '../doc-import/parse-table.js'
import { findTillOverlap, loadCommittedTillDay, tillOverlapWarning, type TillDay } from '../doc-import/till-overlap.js'
import { resolveStored } from './stored-path.js'

/**
 * Files app — the OCR→analyze→commit orchestration. Thin wrappers over the existing doc-import
 * engine (analyzeDocuments / commitDocuments) keyed on a DocFile: pick the import target from the
 * DocFile's docType, feed the stored text (PDF) or parsed sheet (xlsx), persist the analysis, and
 * on commit book via the same tested path the CLI skills use. Nothing here is new booking logic.
 *
 * Batch variants (analyzeDocFilesBatch / commitDocFilesBatch) do the same per document but with
 * shared setup and no N+1: ONE `$in` load, the warehouse resolved ONCE, analysis persisted in a
 * single `bulkWrite`, and the sidecar-bound analyze phase run at bounded concurrency (the sidecar
 * spawns async, so concurrent /draft calls overlap — same 4-way the /extract endpoint uses).
 */

export function targetForDocType(docType: string): ImportTarget | null {
  if (docType === 'cash_register') return 'cash_sale'
  if (['goods_receipt', 'correction', 'transfer_note', 'issue_note', 'store_operations'].includes(docType)) return 'movement'
  if (docType === 'invoice') return 'sales_invoice' // direction refined inside analyze; a bill re-targets manually
  return null // store_availability → compare; unknown → not analyzable
}

/**
 * Settle the target once the SHEET has been read.
 *
 * `store_operations` is the one docType that does not determine its own meaning: „Складови
 * операции" is a generic report, and its „Операция:" filter decides whether the rows are a
 * delivery (stock IN, a movement) or a day of till takings (stock OUT, a cash sale — the same
 * business document as a `salesAnalysis` export, in a different layout). Both variants are live in
 * the data, so this cannot be decided from the filename: only the parsed header knows.
 *
 * Everything else passes through untouched — a docType that already names its target keeps it.
 */
function targetForItem(target: ImportTarget, item: any): ImportTarget {
  return item?.parsed?.storeOperations?.books === 'sale' ? 'cash_sale' : target
}

const isXlsx = (name: string) => /\.xlsx?$/i.test(name)

/**
 * The order a day must be processed in, whatever order the client selected.
 *
 * Receipts come first because they CREATE the products an invoice then sells — book the invoice
 * first and its line finds no product. Transfers and write-offs follow, then the sales documents,
 * and the availability snapshot last of all: it is the reconciliation, so everything else has to
 * be in the ledger before it is compared against.
 */
const TYPE_ORDER: Record<string, number> = {
  goods_receipt: 1, correction: 1,
  transfer_note: 2, issue_note: 2,
  invoice: 3, cash_register: 3,
  store_operations: 4,
  store_availability: 5,
}
/**
 * `store_operations` is the one docType that does not say which end of the day it belongs to — its
 * „Операция:" filter does, and only the parsed sheet carries that. Once analyzed, the target
 * answers it: a delivery sorts with the receipts (it may CREATE products the day then sells), a
 * day of till takings with the sales documents. Unanalyzed it keeps the middling fallback, which
 * costs nothing: analysis books nothing, so only the commit order has to be right.
 */
const typeOrder = (d: { docType?: string; analysis?: unknown }) => {
  // `DocFile.analysis` is Mixed (unknown): only its `target` is read here.
  const target = (d.analysis as { target?: string | null } | null | undefined)?.target
  if (d.docType === 'store_operations' && target) {
    return target === 'cash_sale' ? TYPE_ORDER.cash_register : TYPE_ORDER.goods_receipt
  }
  return TYPE_ORDER[d.docType || ''] ?? 8
}

export function inProcessingOrder<T extends {
  docType?: string; docDate?: string; docNumber?: string
  analysis?: unknown
}>(docs: T[]): T[] {
  return [...docs].sort((a, b) =>
    typeOrder(a) - typeOrder(b)
    || String(a.docDate || '').localeCompare(String(b.docDate || ''))
    || String(a.docNumber || '').localeCompare(String(b.docNumber || '')))
}
// Documents that take the deterministic fast path cost ~0.2 ms, so this only paces the few
// that still need the sidecar. Tunable because the ceiling is the OCR pod, not this process.
const ANALYZE_CONCURRENCY = Number(process.env.FILES_ANALYZE_CONCURRENCY) || 4

/**
 * What each day's till sold, for the overlap check below.
 *
 * Built per DATE present in the batch, and from two possible places: the cash sale already in the
 * ledger for that day, or — when the day's till export is in this very batch and not committed yet
 * — that document's own analysis. The second case is the normal one: a day is uploaded whole, so
 * the invoices are analyzed in the same pass as the till export and nothing is booked yet.
 *
 * Cheap by construction: one query per date, and the till analysis is already in hand.
 */
async function tillDaysFor(orgId: string, docs: any[]): Promise<Map<string, TillDay>> {
  const out = new Map<string, TillDay>()
  for (const date of new Set(docs.map((d) => String(d.docDate || '')).filter(Boolean))) {
    const inBatch = docs.find((d) => d.docDate === date
      && (d.docType === 'cash_register' || d.docType === 'store_operations')
      && (d.analysis as any)?.mapped?.type === 'cash_sale')
    if (inBatch) {
      const demand = new Map<string, number>()
      for (const l of ((inBatch.analysis as any).mapped.lines || [])) {
        if (!l.productId) continue
        demand.set(String(l.productId), (demand.get(String(l.productId)) || 0) + Number(l.quantity || 0))
      }
      if (demand.size) { out.set(date, { demand, docNumber: null, reference: `salesAnalysis:${date}` }); continue }
    }
    const committed = await loadCommittedTillDay(orgId, date)
    if (committed) out.set(date, committed)
  }
  return out
}

/** The org's default (movement) warehouse id, resolved once and reused across a batch. Never an external one: it keeps no stock. */
async function resolveDefaultWarehouseId(orgId: string): Promise<string | undefined> {
  const whs: any[] = await Warehouse.find({ orgId, isActive: { $ne: false }, isExternal: { $ne: true } }).select('_id isDefault').lean()
  const def = whs.find((w) => w.isDefault) || whs[0]
  return def ? String(def._id) : undefined
}

/** Build the engine AnalyzeItem for a DocFile — OCR-if-needed for PDFs, parse the sheet for xlsx,
 *  carry the filename-derived kind hint. Returns the (possibly re-read) extractedText inline. */
async function buildAnalyzeItem(orgId: string, userId: string, doc: any): Promise<any> {
  const item: any = { fileId: String(doc.fileId), filename: doc.originalName, booked: doc.committedIds }
  if (isXlsx(doc.originalName)) {
    const buf = Buffer.from(await Bun.file(resolveStored(doc.currentPath, orgId)).arrayBuffer())
    item.parsed = await parseSpreadsheet(buf as any)
    item.deterministic = true   // the spreadsheet parsers never call the model either
  } else {
    let text = doc.extractedText
    if (!text) {
      const read = (await ocrDocument(orgId, userId, String(doc._id))).docFile
      text = read.extractedText
      // `ocrDocument` writes its own copy of the row; the review reads this one.
      doc.extractMethod = read.extractMethod
    }
    item.text = text
    item.profile = profileForKind(doc.docType as DocKind)
    // The filename prefix is authoritative for these PlusMinus exports; pass it as a fallback so a
    // fragmented landscape title (СТОКОВА … РАЗПИСКА split across columns) doesn't defeat kind
    // detection. Content detection still wins, so a 2000 КОРЕКЦИЯ correction is caught.
    if (doc.docType !== 'unknown') item.kind = doc.docType as DocKind
    // Fast path: these PlusMinus exports have a fixed column layout, so the item table can be read
    // straight off the cached text — ~0.2 ms instead of a ~40 s model call, and every number is
    // checked against the document's own arithmetic. Refuses (→ null) rather than guess, and the
    // sidecar draft below is then used exactly as before.
    const parsed = draftFromLayoutText(text || '', (doc.docType || 'unknown') as DocKind)
    if (parsed) item.draft = parsed
  }
  return item
}

/** The persisted `analysis` sub-document from an AnalyzedDoc. */
function analysisRecord(target: ImportTarget, a: any, draftSource?: 'parsed' | 'llm') {
  return {
    target, draftSource, docKind: a.docKind, direction: a.direction, uncertain: a.uncertain,
    duplicate: a.duplicate, validation: a.validation, arithmetic: a.arithmetic, summed: a.summed,
    mapped: a.mapped, extraMovements: a.extraMovements, nothingToMove: a.nothingToMove,
    // A price-only разписка's whole payload. Dropping it here would make the commit a no-op again.
    priceOnly: a.priceOnly,
    diagnostics: a.diagnostics, error: a.error,
  }
}

/**
 * #1530: where a document's text came from. `unknown`: it was read before that was recorded, so nobody
 * can say it was not a scan. That is said only where it helps: not of a booked document, nor of one the layout
 * parser took, which checked every figure against the document's own. A spreadsheet has no text to misread.
 */
export function readFrom(
  doc: { originalName: string; extractMethod?: string; extractedText?: string; status?: string },
  draftSource?: 'parsed' | 'llm',
): 'scan' | 'text' | 'unknown' | null {
  if (isXlsx(doc.originalName) || (!doc.extractMethod && !doc.extractedText)) return null
  if (doc.extractMethod) return doc.extractMethod === 'tesseract' ? 'scan' : 'text'
  return draftSource === 'parsed' || doc.status === 'committed' || doc.status === 'superseded' ? null : 'unknown'
}

/**
 * #1530: a scan, or what may be one, whose lines were compared with no total of its own. A misread line that still
 * multiplies is then contradicted by nothing, so a person compares it before the commit. A text layer is not misread.
 */
export function noTotalOf(from: ReturnType<typeof readFrom>, a: any): boolean {
  return (from === 'scan' || from === 'unknown') && !!a?.mapped && !(a.summed ?? storedComparedWithTotal(a))
}

/** A booked document has nothing left to decide; one booked from other bytes has. */
const isSettled = (doc: any) => (doc.status === 'committed' || doc.status === 'superseded') && !isStaleBooking(doc)

/** The figures that do not add up: as judged by the analysis, or now, for one made before #1530. A booked
 *  document has nothing left to decide, so nothing is said of it; one booked from other bytes has. */
export function arithmeticOf(doc: { extractedText?: string; status?: string }, a: any) {
  if (isSettled(doc)) return []
  return (a?.arithmetic ?? (a ? judgeStored(a, doc.extractedText) : [])) as ReturnType<typeof judgeStored>
}

/**
 * Per-document result for the batch review step.
 *
 * The line detail is included, not just the counts: "46 of 49 matched" tells nobody WHICH line to
 * look at. Warnings are attributed to their line where the mapper quoted the description (the
 * quantity-reconciliation ones do), so the review table can point straight at the problem.
 */
function docSummary(doc: any, target: ImportTarget | null, a: any) {
  const perLine: any[] = a?.diagnostics?.perLine || []
  const matched = perLine.filter((l: any) => l.matched).length
  const error = a?.error
  const duplicate = !!a?.duplicate
  // A re-analyzed committed doc reuses its stale pre-commit analysis — never offer it again. A
  // superseded one is settled too: its content is already booked under the document that won.
  const alreadyCommitted = doc.status === 'committed' || doc.status === 'superseded'
  // #1700: „duplicate" alone would answer what the review asks. ⚠ Whole: `duplicate-view#duplicateFor` cuts it for who may not read it.
  const asked = !alreadyCommitted && asksWhose(a?.duplicate?.reason) ? [`${a.duplicate.reason} (${a.duplicate.number})`] : []
  const warnings: string[] = [...asked, ...(a?.diagnostics?.warnings || [])]
  // Pair each diagnostic with the mapped line it produced. Index alignment is NOT safe: a movement
  // re-emits its lines as [...positive, ...negative] and an order-split invoice pushes several
  // lines for one diagnostic, so match on the source text and fall back to position.
  // Both halves of a split document: a КОРЕКЦИЯ — and now any note carrying negative lines —
  // books its outgoing lines as a second movement, and those lines still need their diagnostic
  // paired or the review shows a row with no product and no quantity.
  const mappedLines: any[] = [
    ...(a?.mapped?.lines || []),
    ...((a?.extraMovements || []) as any[]).flatMap((m: any) => m?.lines || []),
  ]
  const used = new Set<number>()
  const mappedFor = (d: any, i: number) => {
    const hit = mappedLines.findIndex((m: any, j: number) => !used.has(j) && (m.sourceText || m.productName || m.description) === d.sourceText)
    const j = hit >= 0 ? hit : (used.has(i) ? -1 : i)
    if (j >= 0) used.add(j)
    return mappedLines[j]
  }
  /** A warning that quotes this line's text belongs to this line. */
  const BLOCKING = /VERIFY before committing/i
  const arithmetic = arithmeticOf(doc, a)
  const from = readFrom(doc, a?.draftSource)
  const noTotal = !isSettled(doc) && noTotalOf(from, a)
  const lines = perLine.map((d: any, i: number) => {
    const m = mappedFor(d, i) || {}
    const mine = warnings.filter(w => d.sourceText && w.includes(`"${d.sourceText}"`))
    // A mapping made before it kept the printed price: a line that does not add up quotes it.
    const printed = m.printedPrice ?? arithmetic.find(x => x.line === i + 1)?.unitPrice
    const severity = (mine.some(w => BLOCKING.test(w)) || arithmetic.some(m => m.line === i + 1)) ? 'error' : (mine.length || !d.matched) ? 'warning' : 'ok'
    return {
      index: i,
      sourceText: d.sourceText,
      matched: !!d.matched,
      matchedBy: d.matchedBy ?? null,
      productName: m.productName || m.description || d.candidateNew?.name || null,
      willCreate: !d.matched && !!d.candidateNew,
      quantity: m.quantity ?? null,
      // The document's own price, to compare with the paper, and the one the commit stores where that is derived from the
      // line's value. Never `unitCost`: that is our average cost (#1530).
      unitPrice: printed ?? m.unitPrice ?? null,
      ...(printed != null && m.unitPrice != null ? { storedPrice: m.unitPrice } : {}),
      severity,
      messages: mine,
    }
  })
  const hasBlocking = !!error || arithmetic.length > 0 || warnings.some(w => BLOCKING.test(w)) || lines.some(l => l.severity === 'error')
  return {
    docFileId: String(doc._id), docNumber: doc.docNumber, docType: doc.docType, originalName: doc.originalName,
    docDate: doc.docDate, target, status: doc.status, version: doc.version, docKind: a?.docKind, direction: a?.direction,
    draftSource: a?.draftSource,
    matched, total: perLine.length, unmatched: perLine.length - matched,
    warnings, duplicate, committed: alreadyCommitted, uncertain: !!a?.uncertain, error,
    lines, hasBlocking, arithmetic, readFrom: from, noTotal,
    // #1763: the deliveries entered by hand that the question is about, for a person to say which is this one.
    ...(!alreadyCommitted && a?.duplicate?.hand?.length ? { hand: a.duplicate.hand } : {}),
    // #1602: lines whose stated cost is not certain and stands beside the average they keep: a person may take it.
    statedCosts: mappedLines.filter(l => l?.statedCost > 0).length,
    // Booked, but from DIFFERENT bytes than the ones on disk now. Not a duplicate to shrug at — a
    // correction waiting to be applied, which only `reconcile` can do (commit would double-book).
    staleBooking: isStaleBooking(doc),
    committable: !!a?.mapped && !error && !alreadyCommitted,
    reconcilable: isStaleBooking(doc) && target === 'movement',
    // Pre-select only what is genuinely clean. Matching every line is not enough on its own: a
    // document can match perfectly and still carry a "VERIFY before committing" quantity warning, or
    // figures that do not add up, or be a scan with no total to check it against (#1530).
    recommended: !!a?.mapped && !error && !duplicate && !alreadyCommitted && !hasBlocking && !noTotal
      && perLine.length > 0 && matched === perLine.length,
  }
}

/**
 * #1818: a document that lost to another one, where that one's booking was taken back since: it can be booked now, or a
 * person is asked. ⚠ Asked live, not written by the removal: a document can have lost before #1818, or a person can have
 * taken the other one back in Movements. Answers whether it is so, and says it on `doc`, which the caller saves or does not.
 * ⚠ Ticked by itself only where a removal took the other one back (`replacedSince`). A sale whose number stays taken is not free.
 */
async function isFreeAgain(orgId: string, doc: any): Promise<boolean> {
  const a = doc.analysis
  if (doc.status !== 'superseded' || !a?.mapped) return false
  const found = await standingOf(orgId, a.target, a.mapped, a.extraMovements, { fileId: String(doc.fileId ?? ''), booked: doc.committedIds })
  if (found && !(found.is === 'unfinished' && asksWhose(found.hit.reason))) return false
  if (await sayTaken(orgId, a.target, a)) return false
  const duplicate = found?.hit ?? await replacedSince(orgId, doc, a.target, a) ?? null
  doc.status = 'analyzed'
  doc.analysis = { ...a, duplicate }
  return true
}

/**
 * #1818: a file that lost to another booking which is not in its way any more, and no removal of a document took that one back: a person
 * voided it, or changed it. They may have entered its goods in another way, and a bill or a till day is not looked for by its goods: the
 * file can be ticked, and is not ticked by itself. `a`: the analysis at hand; one that reads another document now lost to nothing.
 */
async function replacedSince(orgId: string, doc: any, target: ImportTarget, a: any): Promise<DuplicateHit | undefined> {
  const was = doc.analysis
  if (doc.status === 'committed' || !was?.mapped || importKey(was.target, was.mapped) !== importKey(target, a.mapped)) return undefined
  if (String(was.duplicate?.reason ?? '').startsWith(REPLACED_SINCE)) return was.duplicate
  if (doc.status !== 'superseded') return undefined
  const undone = target === 'movement' ? (await findMovementsOf(orgId, [a.mapped, ...(a.extraMovements ?? [])])).undone : []
  if (undone.some(m => !doc.supersededBy || m.movementNumber === doc.supersededBy)) return undefined
  return { id: '', number: doc.supersededBy || doc.docNumber, status: 'voided', reason: REPLACED_SINCE }
}

/** #1818: says on `a` why a sale cannot be booked whose number a voided document keeps. Asked as it is shown, and never stored. */
async function sayTaken(orgId: string, target: ImportTarget | null, a: any): Promise<boolean> {
  const taken = target === 'sales_invoice' && !a?.error ? await takenNumberOf(orgId, a?.mapped) : null
  if (taken) Object.assign(a, { error: taken }, String(a.duplicate?.reason).startsWith(REPLACED_SINCE) ? { duplicate: null } : {})
  return !!taken
}

/** #1818: what its stored analysis does not say, and stands now. Answers whether it is free again (`isFreeAgain`). */
async function sayNow(orgId: string, doc: any): Promise<boolean> {
  if (doc.status === 'superseded') return isFreeAgain(orgId, doc)
  if (doc.status !== 'committed') await sayTaken(orgId, doc.analysis?.target, doc.analysis)
  return false
}

/** OCR-if-needed → analyze via the engine → persist the mapped form + diff on the DocFile. */
export async function analyzeDocFile(orgId: string, userId: string, docFileId: string, context: AnalyzeContext = {}) {
  const doc = await DocFile.findOne({ orgId, _id: docFileId })
  if (!doc) throw new Error('DocFile not found')
  const declared = targetForDocType(doc.docType)
  if (!declared) throw new Error(`${doc.docType} is not analyzable`)

  const item = await buildAnalyzeItem(orgId, userId, doc)
  const target = targetForItem(declared, item)
  const ctx: AnalyzeContext = { ...context }
  // EVERY target needs a warehouse: invoice/cash-sale lines without one make
  // createInvoiceStockMovement a silent no-op (document issued, stock never dispatched).
  if (!ctx.warehouseId) ctx.warehouseId = await resolveDefaultWarehouseId(orgId)

  const [analyzed] = await analyzeDocuments(orgId, target, [item], ctx)
  analyzed.duplicate ??= await replacedSince(orgId, doc, target, analyzed)
  doc.analysis = analysisRecord(target, analyzed, (item.draft || item.deterministic) ? 'parsed' : 'llm') as any
  doc.status = 'analyzed'
  await doc.save()
  await sayTaken(orgId, target, analyzed)
  createAuditEntry({ orgId, userId, action: 'analyze', module: 'files', entityType: 'DocFile', entityId: docFileId, entityName: doc.originalName, changes: [{ field: 'target', oldValue: null, newValue: target }, { field: 'docKind', oldValue: null, newValue: analyzed.docKind }, { field: 'lines', oldValue: null, newValue: (analyzed.diagnostics?.perLine || []).length }] })
  const from = readFrom(doc, item.draft || item.deterministic ? 'parsed' : 'llm')
  return { target, analyzed, readFrom: from, noTotal: noTotalOf(from, analyzed), staleBooking: isStaleBooking(doc) && target === 'movement' }
}

/**
 * Batch analyze: one `$in` load, warehouse resolved once, per-doc analyze at 4-way concurrency
 * (the sidecar /draft is I/O-bound and spawns async), analysis persisted in ONE bulkWrite. Returns
 * a compact summary per document for the review/selection step. Already-analyzed docs are reused
 * unless `force`. Never books — that is `commitDocFilesBatch`.
 */
/**
 * Read back what a set of documents currently holds — the whole selection, or a whole date.
 *
 * This is the REVIEW view, and it deliberately runs no engine: opening it must never re-analyze,
 * re-OCR or cost a sidecar call. Every document is returned whatever its status, because "show me
 * this day" means all of it: one still `uploaded` (nothing to show yet but its state), one
 * `analyzed` (its full line detail), one already `committed` (plus the documents it booked). The
 * rows are the same shape the batch analyze returns, so the same table renders both.
 *
 * `reader`: whose review it is. What a document booked is named to who reads its kind, else only counted (#1556).
 */
export async function storedAnalyses(
  orgId: string,
  filter: { docFileIds?: string[]; docDate?: string; docType?: string; status?: string },
  reader?: ImportActor,
) {
  const q: Record<string, any> = { orgId, isActive: true }
  if (filter.docFileIds?.length) q._id = { $in: filter.docFileIds }
  if (filter.docDate) q.docDate = filter.docDate
  if (filter.docType) q.docType = filter.docType
  if (filter.status) q.status = filter.status
  const docs = inProcessingOrder(await DocFile.find(q))
  for (const doc of docs) await sayNow(orgId, doc)

  // What the committed ones booked, resolved in two queries rather than one per document.
  const ids = docs.flatMap((d: any) => (d.committedIds || []).map(String))
  /** A number, or null for one the reader may not see. */
  const numbers = new Map<string, string | null>()
  if (ids.length) {
    for (const inv of await Invoice.find({ orgId, _id: { $in: ids } }).select('invoiceNumber type direction').lean()) numbers.set(String(inv._id), !reader || mayRead(reader, inv) ? (inv as any).invoiceNumber : null)
    const movements = !reader || mayReadMovements(reader)
    for (const mv of await StockMovement.find({ orgId, _id: { $in: ids } }).select('movementNumber').lean()) numbers.set(String(mv._id), movements ? (mv as any).movementNumber : null)
  }

  return docs.map((doc: any) => {
    const a: any = doc.analysis
    // The ANALYZED target wins over the one docType implies: a „Складови операции" export filtered
    // to „Операция: Продажби" is a cash sale, which only the parsed sheet could reveal.
    const target = a?.target ?? targetForDocType(doc.docType)
    const booked = (doc.committedIds || []).map((id: any) => numbers.get(String(id))).filter(Boolean)
    const bookedHidden = (doc.committedIds || []).filter((id: any) => numbers.get(String(id)) === null).length
    const base = { booked, ...(bookedHidden ? { bookedHidden } : {}), committedTarget: doc.committedTarget ?? null, uploadedAt: doc.uploadedAt }
    // Nothing analyzed yet: report the state rather than an empty analysis, so the row reads
    // "uploaded — not analyzed" instead of looking like a document with no lines.
    if (!a?.mapped && !a?.error) {
      return {
        ...base,
        docFileId: String(doc._id), docNumber: doc.docNumber, docType: doc.docType, originalName: doc.originalName,
        docDate: doc.docDate, target, status: doc.status, version: doc.version, analyzed: false,
        matched: 0, total: 0, unmatched: 0, warnings: [], lines: [], hasBlocking: false,
        committable: false, recommended: false, committed: doc.status === 'committed',
        hasText: !!doc.extractedText,
      }
    }
    return { ...base, ...docSummary(doc, target, a), analyzed: true, hasText: !!doc.extractedText }
  })
}

export async function analyzeDocFilesBatch(
  orgId: string, userId: string, docFileIds: string[],
  opts: { force?: boolean } = {},
  onProgress?: (done: number, total: number, label: string) => void,
) {
  const docs: any[] = inProcessingOrder(await DocFile.find({ orgId, _id: { $in: docFileIds } }))
  const defaultWh = await resolveDefaultWarehouseId(orgId)
  const total = docs.length
  let done = 0

  const results = await mapWithConcurrency(docs, ANALYZE_CONCURRENCY, async (doc) => {
    const declared = targetForDocType(doc.docType)
    let target = declared
    try {
      if (!declared) return docSummary(doc, null, { error: `${doc.docType} is not analyzable` })
      // Reuse a prior analysis unless forced — skips the ~50s sidecar draft. The stored target is
      // what it was analyzed AS, which for a store_operations export is not derivable from docType.
      if (!opts.force && doc.status !== 'uploaded' && (doc.analysis as any)?.mapped) {
        if (await sayNow(orgId, doc)) await DocFile.updateOne({ orgId, _id: doc._id, status: 'superseded' }, { $set: { status: 'analyzed', 'analysis.duplicate': doc.analysis.duplicate }, $unset: { supersededBy: 1 } })
        return { ...docSummary(doc, (doc.analysis as any).target || declared, doc.analysis), reused: true }
      }
      const item = await buildAnalyzeItem(orgId, userId, doc)
      target = targetForItem(declared, item)
      const ctx: AnalyzeContext = defaultWh ? { warehouseId: defaultWh } : {}
      const [a] = await analyzeDocuments(orgId, target, [item], ctx)
      a.duplicate ??= await replacedSince(orgId, doc, target, a)
      const record = analysisRecord(target, a, (item.draft || item.deterministic) ? 'parsed' : 'llm')
      // Never walk a COMMITTED document back to 'analyzed': it is already booked, and showing it
      // as pending invites a second commit. Re-analysis refreshes the analysis, not the state.
      const nextStatus = doc.status === 'committed' ? 'committed' : 'analyzed'
      // Persist per document rather than in one bulkWrite at the end: a batch that falls back to
      // the model runs for many minutes, and a pod restart (or a client that gives up) must not
      // throw away every analysis already paid for. Re-running then reuses what landed.
      await DocFile.updateOne({ _id: doc._id } as any, { $set: { analysis: record, status: nextStatus } })
      createAuditEntry({ orgId, userId, action: 'analyze', module: 'files', entityType: 'DocFile', entityId: String(doc._id), entityName: doc.originalName, changes: [{ field: 'docKind', oldValue: null, newValue: a.docKind }, { field: 'lines', oldValue: null, newValue: (a.diagnostics?.perLine || []).length }] })
      // draftSource lives on the persisted record, so a FRESH analysis reported it as undefined
      // while a reused one carried it — the same document, two different answers.
      if (doc.status !== 'committed') await sayTaken(orgId, target, a)
      return docSummary(doc, target, { ...a, draftSource: record.draftSource })
    } catch (e: any) {
      return docSummary(doc, target, { error: errorWords(e) })
    } finally {
      onProgress?.(++done, total, doc.docNumber)
    }
  })

  // ── second pass: did the day's till already sell any of these invoices? ──
  //
  // After the main loop on purpose. A day is uploaded whole, so the till export is analyzed in
  // this very batch and its mapping does not exist until every document has been through — a
  // check inside the loop would race it and see nothing. This reads back what was persisted,
  // which also covers the case where the till was booked on an earlier run.
  //
  // It only ever ADDS a warning. See `till-overlap.ts` for why it must not suppress the dispatch.
  const fresh: any[] = await DocFile.find({ orgId, _id: { $in: docs.map((d: any) => d._id) } } as any)
    .select('docDate docType status version analysis committedIds committedTarget uploadedAt originalName docNumber extractedText extractMethod')
    .lean()
  const tills = await tillDaysFor(orgId, fresh)
  for (const [i, r] of results.entries()) {
    if ((r as any).target !== 'sales_invoice' || (r as any).committed || (r as any).error) continue
    const doc = fresh.find((d: any) => String(d._id) === (r as any).docFileId)
    const a: any = doc?.analysis
    const till = tills.get(String(doc?.docDate || ''))
    if (!a?.mapped || !till) continue
    const hit = findTillOverlap(a.mapped, till)
    if (!hit) continue
    const warnings = [...(a.diagnostics?.warnings || []), tillOverlapWarning(hit)]
    await DocFile.updateOne({ _id: doc._id } as any, { $set: { 'analysis.diagnostics.warnings': warnings } })
    a.diagnostics = { ...(a.diagnostics || {}), warnings }
    // Re-derive the row so `hasBlocking` and `recommended` reflect it — the warning carries
    // "VERIFY before committing", which is what drops a document out of the recommended set.
    results[i] = { ...docSummary(doc, 'sales_invoice', a), booked: (r as any).booked ?? [], reused: (r as any).reused } as any
  }

  return results
}

/** The engine CommitItem for a DocFile's stored analysis. */
function commitItemFor(doc: any, opts: CommitDocOptions) {
  const a: any = doc.analysis
  return {
    fileId: String(doc.fileId), booked: doc.committedIds, another: opts.another, mapped: a.mapped, extraMovements: a.extraMovements, uncertain: !!a.uncertain,
    options: { convert: opts.convert ?? true, adjustStock: opts.adjustStock ?? true, createMissingProducts: true, allowDuplicate: opts.allowDuplicate ?? false, takeStatedCosts: opts.takeStatedCosts ?? false, takeBelowZero: opts.takeBelowZero ?? false },
  }
}

/** The DocFile stamp after a successful commit, and its audit entry. */
async function stampCommitted(orgId: string, userId: string, doc: any, result: any) {
  const a: any = doc.analysis
  const target: ImportTarget = a.target
  const newMarkers = [a.mapped?.marker, ...((a.extraMovements || []) as any[]).map((m) => m?.marker)].filter(Boolean) as string[]
  // Record WHICH bytes were booked. Without it "already imported" is decided by the marker alone,
  // so a corrected re-upload reads as a plain duplicate and its changes are never applied.
  const set: any = {
    committedTarget: target === 'movement' ? 'movement' : 'invoice', status: 'committed',
    committedChecksum: doc.currentChecksum, committedVersion: doc.version,
  }
  const ids = ((result.ids?.length ? result.ids : [result.id]) as (string | undefined)[]).filter(Boolean) as string[]
  let party: unknown
  if (ids.length) {
    set.committedIds = ids
    // #1714: whom it named, before any person changes it.
    const booked: any = target === 'movement' ? await StockMovement.findOne({ orgId, _id: ids[0] }, { contactId: 1 }).lean() : await Invoice.findOne({ orgId, _id: ids[0] }, { contactId: 1 }).lean()
    party = booked?.contactId
    if (party) set.committedContactId = party
  }
  if (newMarkers.length) set.markers = Array.from(new Set([...(doc.markers || []), ...newMarkers]))
  // Products this import created — recorded so a later removal reverses exactly those, never a
  // name-match guess (see doc-delete.service).
  if (result.createdProductIds?.length) set.createdProductIds = Array.from(new Set([...(doc.createdProductIds || []).map(String), ...result.createdProductIds]))
  createAuditEntry({ orgId, userId, action: 'commit', module: 'files', entityType: 'DocFile', entityId: String(doc._id), entityName: doc.originalName, changes: [{ field: 'target', oldValue: null, newValue: target }, { field: 'id', oldValue: null, newValue: result.id }, { field: 'number', oldValue: null, newValue: result.issuedNumber || result.number }] })
  await DocFile.updateOne({ orgId, _id: doc._id }, { $set: set, $unset: { supersededBy: 1, ...(ids.length && !party ? { committedContactId: 1 } : {}) } })
}

/**
 * The document is already in the system — a re-export of a day that was booked from an earlier one.
 *
 * regal exports the cash register more than once a day (`salesAnalysis_20260831_185213` and again
 * at 21:12:01, byte-identical: 106 lines, 510.76). The duplicate guard refuses the second, which is
 * right, but leaving it `analyzed` leaves the day looking unfinished for ever and invites a retry
 * that can only fail again. `superseded` says what actually happened, and names the document that
 * won. Forcing it in remains possible via `allowDuplicate`. ⚠ A document refused for its own booking did not lose to
 * another one: committed twice, it stays the one that booked it.
 */
async function stampSuperseded(orgId: string, userId: string, doc: any, result: any) {
  if (result.id && (doc.committedIds ?? []).some((id: unknown) => String(id) === String(result.id))) return
  createAuditEntry({
    orgId, userId, action: 'supersede', module: 'files', entityType: 'DocFile', entityId: String(doc._id), entityName: doc.originalName,
    changes: [{ field: 'status', oldValue: doc.status, newValue: 'superseded' }, { field: 'supersededBy', oldValue: null, newValue: result.number ?? null }],
  })
  await DocFile.updateOne({ orgId, _id: doc._id }, { $set: { status: 'superseded' as const, supersededBy: result.number ?? null } })
}

export interface CommitDocOptions {
  convert?: boolean; adjustStock?: boolean; allowDuplicate?: boolean; takeStatedCosts?: boolean; takeBelowZero?: boolean
  /** #1763: a person's answers about the deliveries entered by hand, by id: `same` is this one, or its parts together (#1770), and nothing is booked; `another` are not. */
  same?: string | string[]
  another?: string[]
}

/**
 * #1563: what is in the system is this very file's own, and the server stopped before the file was stamped: the file
 * names it (`doc-import/persist#linkFile`), and the row does not.
 */
async function ownBooking(orgId: string, doc: any, result: any): Promise<boolean> {
  if (!result?.duplicate || !result.ids?.length || doc.committedIds?.length || !doc.fileId) return false
  return !!await FileModel.exists({ _id: doc.fileId, orgId, entityId: { $in: result.ids } })
}

/** Commit a document's stored analysis via the engine (book stock / issue doc) and stamp it. It is claimed (`withDocClaim`). */
async function commitClaimed(orgId: string, by: string | ImportActor, doc: any, opts: CommitDocOptions, claim: DocClaim) {
  const a: any = doc.analysis, userId = userIdOf(by)
  const same = [opts.same ?? []].flat()
  if (same.length) return keepWithMovements(orgId, userId, doc, same, opts.another ?? [], claim)
  let [result] = await commitDocuments(orgId, by, a.target, [commitItemFor(doc, opts)], undefined, claim.hold)
  const own = await ownBooking(orgId, doc, result)
  if (own && !result!.unfinished) {
    const { duplicate: _here, error: _said, ...booked } = result!
    result = { ...booked, ok: true, issuedNumber: booked.number }
  }
  if (result?.ok) await stampCommitted(orgId, userId, doc, result)
  // One that is not whole did not win over this file, nor did a draft of its own: it stays in the list. Another file's draft did.
  else if (result?.duplicate && (!result.unfinished || (result.code === DRAFT_HERE && !own))) await stampSuperseded(orgId, userId, doc, result)
  return result && typeof by !== 'string' ? duplicateResultFor(by, a.target, a.mapped, result) : result
}

/** `by`: `commitDocuments`'. */
export async function commitDocFile(orgId: string, by: string | ImportActor, docFileId: string, opts: CommitDocOptions = {}) {
  try {
    return await withDocClaim(orgId, docFileId, async (doc, claim) => {
      if (!doc.analysis?.mapped) throw new Error('Analyze the document first')
      return commitClaimed(orgId, by, doc, opts, claim)
    })
  } catch (e) {
    // Said as an answer, as every other reason a document was not booked.
    if (e instanceof DocFileBusyError) return { fileId: docFileId, ok: false, code: e.code, error: e.message } as Awaited<ReturnType<typeof commitClaimed>>
    throw e
  }
}

/** #1763: the paper is no longer kept with the delivery entered by hand. Null: the organisation has no such document. */
export async function letGoDocFile(orgId: string, userId: string, docFileId: string) {
  if (!/^[0-9a-f]{24}$/i.test(docFileId) || !await DocFile.exists({ orgId, _id: docFileId })) return null
  return withDocClaim(orgId, docFileId, (doc, claim) => letGo(orgId, userId, doc, claim)).catch((e) => {
    if (e instanceof DocFileBusyError || e instanceof DocClaimLostError) return { ok: false as const, code: e.code, error: e.message }
    throw e
  })
}

/**
 * Batch OCR — extract text for every selected PDF that has none yet, in the canonical order.
 * Analyze does this on demand anyway; this exists so the step can be run (and watched) on its own.
 */
export async function ocrDocFilesBatch(
  orgId: string, userId: string, docFileIds: string[],
  opts: { force?: boolean } = {},
  onProgress?: (done: number, total: number, label: string) => void,
) {
  const docs = inProcessingOrder(await DocFile.find({ orgId, _id: { $in: docFileIds } }))
  const total = docs.length
  let done = 0
  const results = await mapWithConcurrency(docs, ANALYZE_CONCURRENCY, async (doc: any) => {
    try {
      if (isXlsx(doc.originalName)) return { docFileId: String(doc._id), docNumber: doc.docNumber, skipped: true, reason: 'spreadsheet' }
      if (doc.extractedText && !opts.force) return { docFileId: String(doc._id), docNumber: doc.docNumber, skipped: true, reason: 'already extracted', chars: doc.extractedText.length }
      const r = await ocrDocument(orgId, userId, String(doc._id))
      return { docFileId: String(doc._id), docNumber: doc.docNumber, ok: true, chars: (r.docFile.extractedText || '').length, docDate: r.docFile.docDate, docType: r.docFile.docType }
    } catch (e: any) {
      return { docFileId: String(doc._id), docNumber: doc.docNumber, ok: false, error: errorWords(e) }
    } finally {
      onProgress?.(++done, total, doc.docNumber)
    }
  })
  return results
}

/**
 * Batch commit: one `$in` load, then commit each selected doc's stored analysis. Runs SERIALLY —
 * the sidecar isn't involved (fast), and serial keeps concurrent StockLevel updates from racing
 * when two documents touch the same product. Each is claimed and stamped by itself (#1602): read once for the whole batch,
 * the last document was as old as the batch was long, and nothing was stamped when the server stopped in it.
 */
export async function commitDocFilesBatch(
  orgId: string, by: string | ImportActor, docFileIds: string[],
  /** `takeStatedCosts`: the documents whose costs that are not certain a person took (#1602). `takeBelowZero`: those whose prices below zero are right (#1841). */
  opts: { convert?: boolean; adjustStock?: boolean; allowDuplicate?: boolean; takeStatedCosts?: string[]; takeBelowZero?: string[]; hand?: Array<{ docFileId: string; movementId: string; same: boolean }> } = {},
  onProgress?: (done: number, total: number, label: string) => void,
) {
  const userId = userIdOf(by)
  const docs: any[] = await DocFile.find({ orgId, _id: { $in: docFileIds } })
  const byId = new Map(docs.map((d) => [String(d._id), d]))
  const total = docFileIds.length
  const results: any[] = []
  let done = 0
  // Commit in the canonical order, not the order the client happened to send: a receipt has to
  // create its products before an invoice that sells them is booked.
  const ordered = inProcessingOrder(docFileIds.map(id => byId.get(String(id)) ?? { _id: id })) as any[]
  for (const doc0 of ordered) {
    const id = String(doc0._id)
    const listed = byId.get(id)
    try {
      results.push(await withDocClaim(orgId, id, async (doc, claim) => {
      const a: any = doc.analysis
      // A price-only разписка has no movement to book and never will — but it is NOT a no-op: it
      // exists to restate sale prices, so apply them. Until 2026-10-08 this branch stamped the
      // document committed and wrote nothing at all, which made the one thing the document says
      // vanish (4 pz documents, 2 sf, 43 priced lines). Re-applying is safe: the prices are
      // absolute values, not deltas, so a re-commit is idempotent.
      if (!a?.mapped && a?.nothingToMove) {
        const repriced = a.priceOnly?.length ? await applyDeliveredPrices(orgId, a.priceOnly) : 0
        await DocFile.updateOne({ orgId, _id: doc._id }, { $set: { status: 'committed', committedTarget: 'movement', committedChecksum: doc.currentChecksum, committedVersion: doc.version } })
        if (repriced) {
          createAuditEntry({
            orgId, userId, action: 'update', module: 'files', entityType: 'DocFile', entityId: String(doc._id),
            entityName: doc.originalName,
            changes: [{ field: 'repricedProducts', oldValue: null, newValue: repriced }],
          })
        }
        return {
          docFileId: id, docNumber: doc.docNumber, ok: true, repriced,
          error: `delivers nothing — no stock movement booked${repriced ? `; prices applied to ${repriced} product(s)` : ''}`,
        }
      }
      if (!a?.mapped) return { docFileId: id, docNumber: doc.docNumber, ok: false, error: 'Analyze the document first' }
      const answers = (opts.hand ?? []).filter(h => h.docFileId === id)
      const result: any = await commitClaimed(orgId, by, doc, { ...opts, takeStatedCosts: opts.takeStatedCosts?.includes(id), takeBelowZero: opts.takeBelowZero?.includes(id), same: answers.filter(h => h.same).map(h => h.movementId), another: answers.filter(h => !h.same).map(h => h.movementId) }, claim)
      return { docFileId: id, docNumber: doc.docNumber, ok: !!result?.ok, duplicate: !!result?.duplicate, id: result?.id, number: result?.number, issuedNumber: result?.issuedNumber, stockSource: result?.stockSource, ...(result?.kept ? { kept: true, differs: result.differs } : {}), ...(result?.code && !result.refused ? { code: result.code } : {}), ...(result?.hand ? { hand: result.hand } : {}), ...(result?.belowZero ? { belowZero: result.belowZero } : {}), ...(result?.refused ? { code: result.code, refused: result.refused, reference: result.reference, capabilities: result.capabilities, guessed: result.guessed } : {}), error: result?.error, ...(result?.warnings?.length ? { warnings: result.warnings } : {}) }
      }))
    } catch (e: any) {
      results.push({ docFileId: id, docNumber: listed?.docNumber, ok: false, ...(e instanceof DocFileBusyError ? { code: e.code } : {}), error: errorWords(e) })
    } finally {
      onProgress?.(++done, total, listed?.docNumber || id)
    }
  }
  return results
}
