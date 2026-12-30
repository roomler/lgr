/**
 * Writing analysed documents. The review step decides *what* to commit; this decides *how*.
 *
 * Per-item failures are captured, never thrown: one unparseable document out of forty must
 * not abandon the other thirty-nine, and the caller needs to tell the user exactly which
 * one failed and why. That was the single biggest gap in the old batch importer, which
 * collected per-item errors into an array nothing ever read.
 */
import type { IInvoice } from 'dal/entities'
import { errorWords } from '../duplicate-words.js'
import { movementWarehouseRefusal } from 'config/movement-warehouses'
import { seesCosts } from 'config/access'
import { grantOf } from '../access/evaluate.js'
import { movementExternalSides } from '../external-warehouses.js'
import { getRepos } from '../../context.js'
import { inTransaction } from '../transaction.js'
import { syncOrderForInvoice } from '../reservation.service.js'
import { convertDraftIn, draftOf, finishCashSale, linkFile, persistCashSale } from './persist.js'
import { bookMovements, prepareMovement, type PreparedMovement } from './persist-movement.js'
import { ImportBusyError, comeBackAt, importKey, withImportClaim, type Hold } from './import-claim.js'
import { asksWhose } from './dedupe.js'
import { DRAFT_HERE, UNSURE_HERE } from './duplicate-view.js'
import { sideOf, standingOf, type Standing } from './standing.js'
import { HIDDEN_CONVERSION, conversionWarning, findStockNoteConversion, linkNamedStockSource, linkStockSource } from './conversion.js'
import { settleMappedContact } from './matching.js'
import { stockKindOf } from '../invoicing.service.js'
import { billCostWarnings } from './bill-costs.js'
import { withoutAmounts } from './cost-view.js'
import { analysisOf, withWithheldCosts } from './withheld-costs.js'
import { validateReservationLineRefs } from '../document/document-checks.js'
import { guessedRefusal, itemRefusal, mayReadMovements, type DocumentRefusal, type ImportActor, type RefusedPart } from './target-access.js'
import { belowZeroQuestion, billBelowZero, importBelowZero, movementComingIn, type BelowZeroLine } from '../price-below-zero.js'
import type { HandDelivery, ImportTarget, MappedInvoice, MappedMovement } from './types.js'

export interface CommitItemOptions {
  /** Issue the document immediately after creating it (batch "convert now"). */
  convert?: boolean
  /** Move stock on convert. False mirrors the CLI skills' `--no-stock`. */
  adjustStock?: boolean
  /** Goods receipts: create catalog-new products before booking their quantity. */
  createMissingProducts?: boolean
  /** Import anyway even though the document is already in the system. Off by default. */
  allowDuplicate?: boolean
  /**
   * What moved this invoice's goods, as the source system itself records it. Issued with no
   * dispatch, and it stays that way: see `plusminusStockSource`.
   */
  stockSource?: { marker: string; docNumber: string }
  /**
   * #1321: a document of the past, brought by a history import. It moves no stock, no counter and no price: a
   * sales document keeps its number, a till day and a bill take a history number (`persist.ts`).
   */
  history?: boolean
  /** #1602: a person takes the costs of a stock document that are not certain: they move the averages. Only from a role that sees costs. */
  takeStatedCosts?: boolean
  /** #1841: a person said that prices below zero are right. */
  takeBelowZero?: boolean
}

export interface CommitItem {
  fileId?: string
  /** `AnalyzeItem.booked`. */
  booked?: unknown[]
  /** `Own.another`. */
  another?: string[]
  mapped: MappedInvoice | MappedMovement | Record<string, any>
  /** A correction's second movement — booked alongside `mapped`. */
  extraMovements?: MappedMovement[]
  options?: CommitItemOptions
  /** What the analysis said of the direction, where the caller holds it (Files): a refusal then says that it is a guess. */
  uncertain?: boolean
}

export interface CommitResult {
  fileId?: string
  ok: boolean
  /** Created entity id (invoice or movement). */
  id?: string
  /** EVERY created entity id — a correction books TWO movements from one document. */
  ids?: string[]
  /** Draft number as created. */
  number?: string
  /** Issued number, when `convert` was requested and succeeded. */
  issuedNumber?: string
  /** Products this commit created (`createMissingProducts`) — the exact set a rollback undoes. */
  createdProductIds?: string[]
  /** Refused because the document is already in the system; `id`/`number` name the one that is. */
  duplicate?: boolean
  /** #1763: with `duplicate`: the deliveries entered by hand that may be this one. */
  hand?: HandDelivery[]
  /** #1763: the file is kept with the delivery entered by hand `id`, and nothing was booked; `differs`: the paper says something else than it. */
  kept?: boolean
  differs?: boolean
  /** #1563: with `duplicate`: what is in the system is not whole, and an import cannot finish it. `error` says what is missing. */
  unfinished?: boolean
  /** Set when the document was recognised as a складова-разписка conversion and moved no stock. ⚠ It holds the note's number: only to a role that reads stock documents. */
  stockSource?: string
  /** Why it was refused, when a person can be told in their language. */
  code?: string
  /** #1841: with `price_below_zero`: the goods it asks about. Nothing was made. */
  belowZero?: BelowZeroLine[]
  /** #1551: what of it the role may not import, the document's own number, and the capabilities the role lacks. */
  refused?: RefusedPart
  reference?: string
  capabilities?: readonly string[]
  /** #1556: refused as a sale or a purchase, which was only a guess. */
  guessed?: boolean
  error?: string
  /** #1602: it was booked, and this has to be seen of it: goods at a cost far from their average. */
  warnings?: string[]
}

/** The person of a session, or the id itself. */
export const userIdOf = (by: string | ImportActor): string => (typeof by === 'string' ? by : String(by.id))

/** What one document is booked with: its claim, held in the transaction that books it, and what an import that was cut left of it. */
interface Booking { hold: Hold; half?: Extract<Standing, { is: 'half' }> }

/**
 * Re-check for a duplicate at commit time.
 *
 * Analysis already flags them and the review step leaves them unchecked, but a user can
 * override, and the API can be called directly. Without this the second import creates a
 * draft, then dies on the unique index while issuing — leaving an orphan draft and a raw
 * Mongo error where a sentence would do.
 *
 * ⚠ Under the document's claim (#1563). What it finds half made is finished, or named with what is missing of it: only a
 * whole document is one that is here already.
 */
async function lookBefore(orgId: string, userId: string, target: ImportTarget, item: CommitItem): Promise<{ refused: CommitResult } | Pick<Booking, 'half'>> {
  const found = await standingOf(orgId, target, item.mapped, item.extraMovements, item)
  if (!found) return {}
  if (found.is === 'half') return { half: found }
  if (found.is === 'live') throw new ImportBusyError(importKey(target, item.mapped)!.split(':').pop()!, await comeBackAt(orgId, found.until))
  // Its order's figures follow its commit, and may have been cut: worked out anew, which changes nothing where they were not.
  if (found.is === 'whole' && found.invoice) await syncOrderForInvoice(orgId, found.invoice, userId)
  const { hit, ids } = found
  // Flagged, not just worded: a caller has to tell "this document is already in the system"
  // apart from a real failure without matching on the message.
  return { refused: { fileId: item.fileId, ok: false, duplicate: true, id: hit.id, ids, number: hit.number, error: `${hit.reason} — ${hit.number}`, ...(hit.hand ? { hand: hit.hand } : {}), ...(found.is === 'unfinished' ? { unfinished: true, code: asksWhose(hit.reason) ? UNSURE_HERE : target !== 'movement' && hit.status === 'draft' ? DRAFT_HERE : 'import_unfinished' } : {}) } }
}

async function commitInvoice(
  orgId: string,
  userId: string,
  item: CommitItem,
  readsNotes: boolean,
  { hold, half }: Booking,
): Promise<CommitResult> {
  const mapped = item.mapped as MappedInvoice

  // Cash sales skip the draft/convert dance entirely — they are issued and paid on
  // creation, so `convert` has nothing to do and `adjustStock` applies at creation time.
  if (mapped.type === 'cash_sale') {
    const opts = { adjustStock: item.options?.adjustStock !== false, history: item.options?.history === true, hold, fileId: item.fileId }
    const cs: any = half?.sale
      ? await finishCashSale(orgId, userId, half.sale, { ...opts, adjustStock: opts.adjustStock && !opts.history })
      : await persistCashSale(orgId, userId, mapped, opts)
    const csId = String(cs.id || cs._id)
    return { fileId: item.fileId, ok: true, id: csId, number: cs.invoiceNumber, issuedNumber: cs.invoiceNumber }
  }

  // #1580: a line whose article was made since the analysis: the review could not ask what its goods cost.
  const unmatched = stockKindOf(mapped).type === 'receipt' && item.options?.adjustStock !== false && !item.options?.history ? mapped.lines.filter(l => !l.productId) : []
  const draft = await draftOf(orgId, userId, mapped)

  // Re-checked here rather than trusted from the analysis: the складова разписка this invoice
  // was converted from is very often committed in the SAME batch, moments earlier, so at
  // analysis time its movements did not exist yet.
  const named = item.options?.stockSource
  const conversion = item.options?.adjustStock === false || item.options?.history || named ? null : await findStockNoteConversion(orgId, mapped)
  // #1841: asked before anything is made: a draft left behind would be found as this document when the answer comes.
  const books = item.options?.convert && item.options.adjustStock !== false && !item.options.history && !conversion && !named
  const below = books && !item.options?.takeBelowZero ? await billBelowZero(orgId, { ...draft, orgId } as unknown as IInvoice) : null
  if (below) return { fileId: item.fileId, ...importBelowZero(below) }
  // The draft, what moved its goods, its file and its conversion: all of it or nothing (#1563).
  const { id, conv } = await inTransaction(async (session) => {
    await hold(session)
    const invoice: any = await getRepos().invoices.create({ ...draft } as any, { session })
    const id = String(invoice.id || invoice._id)
    await linkFile(orgId, item.fileId, 'invoice', id, session)
    if (conversion) await linkStockSource(orgId, id, conversion, 'lines', session)
    if (named) await linkNamedStockSource(orgId, id, named, session)
    if (!item.options?.convert) return { id, conv: null }
    // A conversion's goods left on the разписка — issuing must not dispatch them again.
    const adjustStock = item.options.adjustStock !== false && !conversion && !named
    return { id, conv: await convertDraftIn(orgId, id, userId, { adjustStock, history: item.options.history === true, looked: true, takeBelowZero: true }, session) }
  })
  await conv?.after?.()

  const result: CommitResult = { fileId: item.fileId, ok: true, id, number: draft.invoiceNumber }
  if (conversion && readsNotes) result.stockSource = conversion.marker
  if (conv?.ok) result.issuedNumber = conv.invoiceNumber
  // A draft that failed to convert still exists and is still useful — report the reason
  // and let the user retry from the list rather than deleting their work.
  else if (conv) result.error = `created, but convert failed: ${conv.error}`
  // Same channel `commitMovement` uses for "created, but…": not a failure, but the operator has
  // to see that this document deliberately moved no stock.
  const uncosted = await billCostWarnings(orgId, unmatched, !!result.issuedNumber)
  if (uncosted.length) result.error = [result.error, ...uncosted].filter(Boolean).join('; ')
  if (conversion) result.error = [result.error, readsNotes ? conversionWarning(conversion) : HIDDEN_CONVERSION].filter(Boolean).join('; ')
  return result
}

async function commitMovement(
  orgId: string,
  userId: string,
  item: CommitItem,
  seesCosts: boolean,
  { hold, half }: Booking,
): Promise<CommitResult> {
  const mapped = item.mapped as MappedMovement
  // A correction books two movements from one document; both must land or neither is useful.
  const all: MappedMovement[] = [mapped, ...((item.extraMovements as MappedMovement[]) || [])]
  // The client shapes what it sends here (`/doc-import/commit` takes `mapped` as it comes), and
  // confirming writes stock. Before anything books: both must land or neither is useful.
  for (const m of all) {
    const misfit = movementWarehouseRefusal({ ...m, ...await movementExternalSides(orgId, m) })
    if (misfit) return { fileId: item.fileId, ok: false, code: misfit.code, error: misfit.message }
  }
  if (item.options?.adjustStock !== false && !item.options?.takeBelowZero) {
    const stated = seesCosts && item.options?.takeStatedCosts === true
    // At the article's average (`atAverage`) the paper's price counts only where a person takes it.
    const coming = all.filter(m => !half?.booked.has(sideOf(m))).flatMap(m => movementComingIn({ ...m, lines: m.lines.map(l => ({ ...l, unitCost: (stated ? l.statedCost : undefined) ?? (l.atAverage ? 0 : l.unitCost) })) }))
    const below = await belowZeroQuestion(orgId, coming, { showsPrices: seesCosts })
    if (below) return { fileId: item.fileId, ...importBelowZero(below) }
  }
  const numbers: string[] = []
  const allIds: string[] = []
  const createdProductIds: string[] = []
  const notes: string[] = [], warnings: string[] = []

  const prepared: PreparedMovement[] = []
  for (const m of all) {
    // What an import that was cut has booked of it stands.
    if (half?.booked.has(sideOf(m))) continue
    prepared.push({ ...await prepareMovement(orgId, userId, m, {
      createMissingProducts: item.options?.createMissingProducts === true,
      // Confirming is what writes stock; `adjustStock: false` books the draft only.
      confirm: item.options?.adjustStock !== false,
      takeStatedCosts: seesCosts && item.options?.takeStatedCosts === true,
    }), draft: half?.drafts.get(sideOf(m)) })
  }
  const standing = [...(half?.booked.values() ?? [])]
  for (const m of standing) { allIds.push(String(m._id)); numbers.push(m.movementNumber) }
  const booked = await bookMovements(orgId, prepared, {
    before: hold,
    after: (ids, session) => linkFile(orgId, item.fileId, 'stock_movement', allIds[0] ?? ids[0]!, session),
  })
  for (const res of booked) {
    warnings.push(...(seesCosts ? res.warnings : res.warnings.map(withoutAmounts)))
    allIds.push(res.id)
    numbers.push(res.movementNumber)
    if (res.createdProducts.some(p => p.created)) {
      notes.push(`${res.createdProducts.filter(p => p.created).length} new product(s) created`)
      createdProductIds.push(...res.createdProducts.filter(p => p.created).map(p => p.productId))
    }
    if (res.droppedLines.length) {
      notes.push(`${res.droppedLines.length} line(s) skipped without a product: ${res.droppedLines.slice(0, 3).join(', ')}`)
    }
  }

  return {
    fileId: item.fileId,
    ok: true,
    id: allIds[0],
    ids: allIds,
    number: numbers.join(', '),
    issuedNumber: numbers.join(', '),
    createdProductIds: createdProductIds.length ? createdProductIds : undefined,
    // Not a failure — surfaced so "created, but…" is visible in the result table.
    error: notes.length ? notes.join('; ') : undefined,
    ...(warnings.length ? { warnings } : {}),
  }
}

/** `itemRefusal`; where the direction it was refused by is a guess of the analysis, it says so. */
async function refusalOf(orgId: string, by: ImportActor, target: ImportTarget, item: CommitItem): Promise<DocumentRefusal | null> {
  const refused = itemRefusal(by, target, item)
  if (!refused || target === 'movement') return refused
  const guessed = item.uncertain ?? (await analysisOf(orgId, userIdOf(by), item.fileId))?.uncertain
  return guessed ? guessedRefusal(refused) : refused
}

/** One document, under its claim: looked for, and made or finished. */
async function commitOne(orgId: string, by: string | ImportActor, target: ImportTarget, sent: CommitItem, costs: boolean, hold: Hold): Promise<CommitResult> {
  const userId = userIdOf(by)
  let item = sent
  const before = item.options?.allowDuplicate ? {} : await lookBefore(orgId, userId, target, item)
  if ('refused' in before) return before.refused
  if (target === 'movement') {
    // #1536: what the role was not shown of the analysis it sends back.
    const whole = await withWithheldCosts(orgId, userId, item, costs)
    if ('refused' in whole) return { fileId: item.fileId, ok: false, ...whole.refused }
    item = whole.item
  } else {
    // #1556: a reservation is used up by a sales invoice alone, and no further than it reserves, as `POST /invoices` has it.
    const misfit = await validateReservationLineRefs(orgId, item.mapped as MappedInvoice)
    if (misfit) return { fileId: item.fileId, ok: false, error: misfit }
  }
  // #484: the contact the analysis only described, created or filled now, before the document names it.
  await settleMappedContact(orgId, item.mapped as any, userId)
  for (const extra of (item.extraMovements || []) as any[]) await settleMappedContact(orgId, extra, userId)
  const booking: Booking = { hold, half: before.half }
  return target === 'movement'
    ? commitMovement(orgId, userId, item, costs, booking)
    : commitInvoice(orgId, userId, item, typeof by === 'string' || mayReadMovements(by), booking)
}

/**
 * `by` is the session that commits: each item is held to the right of what it is (`itemRefusal`, #1551), and one the
 * role may not import is refused by name while the others are saved. ⚠ A route passes its `user`; a bare user id is a
 * caller without a session, and is asked nothing.
 */
export async function commitDocuments(
  orgId: string,
  by: string | ImportActor,
  target: ImportTarget,
  items: CommitItem[],
  onProgress?: (done: number, total: number, label: string) => Promise<void> | void,
  /** What else has to hold in the transaction that books: the claim of a document of Files (`files/doc-claim`). */
  alsoHeld?: Hold,
): Promise<CommitResult[]> {
  const costs = typeof by === 'string' || seesCosts(grantOf(by))
  const out: CommitResult[] = []
  for (let i = 0; i < items.length; i++) {
    await onProgress?.(i, items.length, `Committing ${i + 1}/${items.length}`)
    try {
      // Before the duplicate check, which names a document the role may not read, and before a contact is made.
      const item = items[i]
      const refused = typeof by === 'string' ? null : await refusalOf(orgId, by, target, item)
      if (refused) { out.push({ fileId: items[i].fileId, ok: false, ...refused }); continue }
      const key = item.options?.allowDuplicate ? null : importKey(target, item.mapped)
      const run = (hold?: Hold) => commitOne(orgId, by, target, item, costs, async (session) => { await hold?.(session); await alsoHeld?.(session) })
      out.push(key ? await withImportClaim(orgId, key, run) : await run())
    } catch (e: any) {
      out.push({ fileId: items[i].fileId, ok: false, ...(e instanceof ImportBusyError ? { code: e.code } : {}), error: errorWords(e) })
    }
  }
  await onProgress?.(items.length, items.length, 'Commit complete')
  return out
}
