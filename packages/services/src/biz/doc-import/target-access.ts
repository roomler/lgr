import { kindOfDocument, readsKind, type CapabilityId } from 'config/access'
import { Invoice, StockMovement } from 'db/models'
import { accessRefusal, can, grantOf } from '../access/evaluate'
import { orderLinkRefusal } from '../document/document-checks.js'
import type { ImportTarget } from './types.js'

/**
 * What a session needs to put a document into a target: one rule, asked by the import dialog
 * (`doc-import.controller`) and by the Files app (`files/doc-access`), so what a document may book
 * does not depend on which door it came in by.
 */

/** Uploading and analysing is a write on the surface being imported into. */
export const PERMISSION_BY_TARGET: Record<ImportTarget, string> = {
  sales_invoice: 'invoicing.write',
  bill: 'invoicing.write',
  cash_sale: 'invoicing.write',
  movement: 'inventory.write',
}

/**
 * FR-27.5: the same, as capabilities, for an org on `roles`. On the legacy model each is exactly its permission's
 * (`invoicing.write` gives the sales documents' and the bills' create, `inventory.write` the movements'), so the
 * legacy branch below is left as it was.
 */
export const CAPABILITY_BY_TARGET: Record<ImportTarget, readonly CapabilityId[]> = {
  sales_invoice: ['sales-docs.create', 'sales-docs.import'],
  bill: ['bills.create'],
  cash_sale: ['sales-docs.create', 'sales-docs.import'],
  movement: ['movements.create'],
}

/** What the rule reads of a session: its role's grant (FR-27.5, attached by the auth plugins). */
export interface ImportActor {
  id?: string
  orgId?: string
  /** Legacy claims a test may still state; FR-27 P3-5: no session carries them, and nothing here reads them. */
  role?: string
  permissions?: readonly string[]
  areas?: readonly string[] | null
  /** FR-27.5: the role's grant. */
  access?: any
}

/**
 * Why this session may not import into `target`, or null. FR-27.6 (FR-26.6): a bill also needs bills.
 *
 * #493 item 5, FR-27 Phase 2: importing a sales document (an invoice, a cash sale) is `sales-docs.import`, which the
 * invoices list's Import button already asked for. A session whose claim carries an `areas` list (the Seller, the
 * Sales Consultant) does not hold it (`legacy.ts#NOT_WITH_AN_AREAS_LIST`); every other session that writes
 * invoices does, as before.
 */
export function targetRefusal(user: ImportActor, target: ImportTarget) {
  // FR-27.5: a role decides by its capabilities. FR-27 P3-5 (#529): every session is decided so; the token's legacy
  // permissions are never read (it carries none).
  const missing = (CAPABILITY_BY_TARGET[target] ?? []).filter(c => !can(user as any, c))
  return missing.length ? { code: 'capability_required', capabilities: missing, message: 'Importing into this is not part of your role.' } : null
}

/** What an imported document is, whatever page it came in by. */
export type ImportedKind = ImportTarget | 'quote' | 'storno'
/** What of an item the role may not import: the document itself, or something it names. `unreadable`: nobody may (`unreadableField`); `no_cost`: a cost is not known (`withheld-costs.ts`). */
export type RefusedPart = ImportedKind | 'order' | 'stock_note' | 'unreadable' | 'no_cost'

const CAPABILITY_BY_KIND: Record<ImportedKind, readonly CapabilityId[]> = {
  ...CAPABILITY_BY_TARGET,
  // What each takes elsewhere: `POST /invoices` asks the quote's own right, a storno's routes `cash-sales.storno`.
  quote: ['proforma.create', 'sales-docs.import'],
  storno: ['cash-sales.storno', 'sales-docs.import'],
}

const NAME_OF: Record<Exclude<RefusedPart, 'unreadable' | 'no_cost'>, string> = {
  sales_invoice: 'a sales document',
  cash_sale: 'a cash sale',
  bill: 'a purchase',
  movement: 'a stock document',
  quote: 'a proforma or an offer',
  storno: 'a storno',
  order: 'linked to an order',
  stock_note: 'linked to a stock note, as only a sale is',
}

/** The document as the commit makes it: `type` and `direction` come from the body, or from the draft an id names. */
export function kindOfImport(target: ImportTarget, doc: { type?: string | null; direction?: string | null } | null | undefined): ImportedKind {
  if (target === 'movement') return 'movement'
  // ⚠ Before the direction: `persistCashSale` issues a cash sale as outgoing, whatever direction the body gives it.
  if (doc?.type === 'cash_sale') return 'cash_sale'
  if (doc?.type === 'cash_storno' || doc?.type === 'payment_storno') return 'storno'
  const kind = kindOfDocument(doc)
  return kind === 'bills' ? 'bill' : kind === 'proforma' ? 'quote' : 'sales_invoice'
}

export interface DocumentRefusal {
  code: 'capability_required' | 'document_unreadable' | 'cost_unknown'
  refused: RefusedPart
  capabilities?: readonly CapabilityId[]
  /** The document's own number, for a person to find it by. */
  reference?: string
  /** Refused as a sale or a purchase, which the analysis only guessed: its text does not show the company's own ЕИК. */
  guessed?: boolean
  error: string
}

/** The refusal of a document whose direction the analysis only guessed, saying so: the person may hold a purchase in hand. */
export function guessedRefusal(r: DocumentRefusal): DocumentRefusal {
  if (r.refused !== 'sales_invoice' && r.refused !== 'bill' && r.refused !== 'quote') return r
  return { ...r, guessed: true, error: `${r.error} Whether it is a sale or a purchase is a guess: the company was not found in its text.` }
}

/** The document's own number, or nothing: `mapped` comes from the body, and an object there is no number. */
const numberOf = (reference: unknown): string => (typeof reference === 'string' || typeof reference === 'number' ? String(reference).trim() : '')

/** The model's own list of types: the save takes no other. */
const typesOf = (model: { schema: any }): readonly unknown[] => model.schema.path('type').options.enum
/** What else of `mapped` a check compares as it is, while the save casts it. */
const COMPARED = ['reference', 'marker', 'contactId', 'fromWarehouseId', 'toWarehouseId'] as const
/** A JSON object or array. An ObjectId of a stored analysis is neither. */
const isJsonObject = (v: unknown): boolean => Array.isArray(v) || (!!v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype)

/**
 * The first field of `mapped` the import cannot read as it stands, or null. ⚠ `mapped` is whatever the body says, the
 * rules here compare strings, and Mongoose casts `{ _id: 'incoming' }` to `'incoming'` as it saves: a kind read before
 * this is asked is not the kind that is saved.
 */
export function unreadableField(target: ImportTarget, mapped: any): string | null {
  const movement = target === 'movement'
  const type = mapped?.type
  if (typeof type !== 'string' || !typesOf(movement ? StockMovement : Invoice).includes(type)) return 'type'
  // A cash sale is issued as outgoing whatever its direction says (`persistCashSale`), so it keeps any.
  if (!movement && type !== 'cash_sale' && mapped.direction !== 'outgoing' && mapped.direction !== 'incoming') return 'direction'
  return COMPARED.find(f => isJsonObject(mapped[f])) ?? null
}

function refusal(user: ImportActor, part: Exclude<RefusedPart, 'unreadable' | 'no_cost'>, needs: readonly CapabilityId[], reference: unknown): DocumentRefusal | null {
  const missing = needs.filter(c => !can(user, c))
  if (!missing.length) return null
  const number = numberOf(reference)
  return {
    code: 'capability_required', refused: part, capabilities: missing,
    ...(number ? { reference: number } : {}),
    error: `${number || 'The document'} is ${NAME_OF[part]}: importing one is not part of your role.`,
  }
}

/**
 * #1551: why this session may not import THIS document, or null. `targetRefusal` asks for the page; what is saved is
 * the document's own `type` and `direction`, so each is held to those: every item of a commit (both doors, through
 * `commitDocuments`) and every draft `/doc-import/convert` issues.
 */
export function documentRefusal(user: ImportActor, target: ImportTarget, doc: any): DocumentRefusal | null {
  const kind = kindOfImport(target, doc)
  return refusal(user, kind, CAPABILITY_BY_KIND[kind], doc?.reference)
}

/**
 * May this session know of the document an id names? As `GET /invoices/:id` answers: one of a kind the role does not
 * read is not found, so its number and its kind stay untold.
 */
export const mayRead = (user: ImportActor, doc: any): boolean => readsKind(grantOf(user), kindOfDocument(doc))

/** Who may read a stock document is asked of the route that shows one, so the two cannot differ. */
export const mayReadMovements = (user: ImportActor): boolean => !accessRefusal(user, 'GET', '/api/org/:orgId/warehouse/movement/:id')

/** `documentRefusal`, and what else the item names that a right of its own guards elsewhere in the app. */
export function itemRefusal(
  user: ImportActor, target: ImportTarget, item: { mapped?: any; extraMovements?: any[]; options?: { stockSource?: unknown } },
): DocumentRefusal | null {
  for (const doc of [item.mapped, ...(target === 'movement' ? item.extraMovements ?? [] : [])]) {
    const field = unreadableField(target, doc)
    if (!field) continue
    const number = numberOf(item.mapped?.reference)
    return {
      code: 'document_unreadable', refused: 'unreadable', ...(number ? { reference: number } : {}),
      error: `${number || 'The document'} cannot be imported: its ${field} is not one an import writes. Analyze it again.`,
    }
  }
  const own = documentRefusal(user, target, item.mapped)
  if (own || target === 'movement') return own
  // As `POST /invoices`: a role without the orders links a document to none.
  if (orderLinkRefusal(user, item.mapped)) return refusal(user, 'order', ['orders.view'], item.mapped?.reference)
  // A stock note is made a sales document's source by `sales-docs.create` (`movement.controller`), so a bill claims none.
  return item.options?.stockSource ? refusal(user, 'stock_note', ['sales-docs.create'], item.mapped?.reference) : null
}
