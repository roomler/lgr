import {
  AbsenceEntry, Account, BankAccount, BankReconciliation, CashOrder, Contact, EmploymentContract, FiscalDevice,
  FiscalPeriod, FiscalPosition, FiscalYear, FixedAsset, InternalOrder, InventoryCount, Invite, Invoice, Journal, JournalEntry,
  OperationType, Order, PaymentOrder, PaymentTerm, PayrollRun, Payslip, POSPaymentMethod, POSSession, PriceList, Product, Reservation,
  StockLocation, StockLot, StockMovement, Tag, TaxReturn, Timesheet, User, Warehouse, Workstation,
} from 'db/models'
import { isSearchMirror } from 'config/audit-changes'
import { logger } from '../logger/logger.js'

/**
 * An audit entry for a `create` shows the values the record was created with (owner, 2026-12-09). Most of the call
 * sites that write one say nothing of what they made, so the trail looks the record up as it writes the entry
 * (`audit-log.service.ts#writeEntry`, after the request has its answer) and stores its fields as changes from nothing.
 * A call site that passes its own changes keeps them.
 *
 * What is stored, and what never is:
 *   - every field the record has a value in, but the bookkeeping a reader learns nothing from (`BOOKKEEPING_FIELDS`,
 *     the search mirrors, `_id`s, and `diffChanges`'s own: the org, the timestamps);
 *   - never a secret: a key that names one (`SECRET_KEY`: a password, a token, a key's hash, a sealed blob) reads
 *     `[REDACTED]` wherever it is, and so does each of a type's `private` fields (FR-25 §3.11: pay and personal data,
 *     "what changed, never to what");
 *   - never a file's contents: a binary value, or a `data:` URL, is left out;
 *   - small: a list keeps its first `LIST_CAP` items and ends with `{ truncated: true, total }`, a text its first
 *     `TEXT_CAP` characters, and one entry's values weigh at most `ENTRY_VALUES_CAP` (`capCreatedValues`).
 *
 * Who reads them: the values are figures like any change, so the trail gives each reader only what their role sees
 * (`audit-visible.ts`, FR-27.11.C.5), down to a key inside a line.
 */

interface CreatedRecordSource {
  /** The model the record lives in. */
  model: () => { findOne(filter: Record<string, unknown>): { lean(): { exec(): Promise<unknown> } } }
  /** Fields whose value never enters the trail: stored as set (`[REDACTED]`), never what to. */
  private?: readonly string[]
}

/**
 * Every entity type a `create` entry is written for, with the record it names. A type a create is written for and
 * that is not here is in `NO_CREATED_RECORD`, with the reason (`unit/audit-create-values.test.ts` holds the two to
 * every create the code writes).
 */
export const CREATED_RECORDS: Readonly<Record<string, CreatedRecordSource>> = {
  absence: { model: () => AbsenceEntry, private: ['detail'] },
  account: { model: () => Account },
  bank_account: { model: () => BankAccount },
  cash_order: { model: () => CashOrder },
  contact: { model: () => Contact },
  employment_contract: { model: () => EmploymentContract, private: ['pay'] },
  fiscal_device: { model: () => FiscalDevice },
  fiscal_period: { model: () => FiscalPeriod },
  fiscal_position: { model: () => FiscalPosition },
  fiscal_year: { model: () => FiscalYear },
  fixed_asset: { model: () => FixedAsset },
  internal_order: { model: () => InternalOrder },
  inventory_count: { model: () => InventoryCount },
  invite: { model: () => Invite, private: ['code'] },
  invoice: { model: () => Invoice },
  journal: { model: () => Journal },
  journal_entry: { model: () => JournalEntry },
  operation_type: { model: () => OperationType },
  order: { model: () => Order },
  payment_order: { model: () => PaymentOrder },
  payment_term: { model: () => PaymentTerm },
  payroll_run: { model: () => PayrollRun, private: ['items', 'totals', 'filed'] },
  payslip: { model: () => Payslip, private: ['earnings', 'deductions', 'grossPay', 'totalDeductions', 'netPay', 'yearToDate'] },
  pos_payment_method: { model: () => POSPaymentMethod },
  pos_session: { model: () => POSSession },
  // A till's sale is its cash-sale document (`cash-register/register.service.ts`).
  pos_transaction: { model: () => Invoice },
  price_list: { model: () => PriceList },
  product: { model: () => Product },
  reconciliation: { model: () => BankReconciliation },
  reservation: { model: () => Reservation },
  stock_location: { model: () => StockLocation },
  stock_lot: { model: () => StockLot },
  stock_movement: { model: () => StockMovement },
  tag: { model: () => Tag },
  tax_return: { model: () => TaxReturn },
  timesheet: { model: () => Timesheet },
  user: { model: () => User },
  warehouse: { model: () => Warehouse },
  workstation: { model: () => Workstation },
}

/** The entity types a create is written for that name no record to look up, and why. */
export const NO_CREATED_RECORD: Readonly<Record<string, string>> = {
  // FR-25 §3.11–3.12 (`integration/personal-data.flow.test.ts`): a person's name is on the record beside its sealed
  // data, and their rows name neither. Payslips, contracts and absences name the person by id only.
  employee: 'a person: no audit row names the person or their values',
  // `integration/reference-feed.flow.test.ts`: a system rate belongs to no organisation, and its readers are counted.
  exchange_rate: 'a rate: its entry names the pair, and the system rates are read through the census\'d feed only',
  desktop: 'a credential: its entry says what was minted, and a snapshot would copy its key material',
  node: 'a credential: its entry says what was minted, and a snapshot would copy its key material',
  role: 'its entry carries the capabilities it was made with',
  group_cost_override: 'its entry carries the figures it was made with',
  backup: 'a file on the server, not a record',
  restore: 'a file on the server, not a record',
}

/** Every list keeps at most this many items; a cut one ends with `{ truncated: true, total }`. */
export const LIST_CAP = 50
/** A text keeps at most this many characters. */
export const TEXT_CAP = 1000
/** The most one entry's values weigh, as JSON in UTF-8 bytes. */
export const ENTRY_VALUES_CAP = 32 * 1024
/** How deep a value is followed, and how many values of one record are read at most. */
const DEPTH_CAP = 6
const VALUE_CAP = 20_000

const REDACTED = '[REDACTED]'

/**
 * Fields a reader learns nothing from, never among a create's values (with the search mirrors, `*Lower`): the
 * number's derived parts, who wrote it (the entry names its author), a retry's keys, a write's own lease, and a bill's
 * mark that its goods wait to be booked again (`recostDue`, #1789), and what a receipt's corrections
 * left beyond the shelf (`correctedBeyond`, #1841), which no read of them shows.
 */
export const BOOKKEEPING_FIELDS: ReadonlySet<string> = new Set([
  'numberHead', 'numberSeq', 'createdBy', 'updatedBy', 'clientKey', 'requestHash', 'closeRequestHash', 'requestId', 'leaseUntil',
  'claimedUntil', 'completedAt', 'recostDue', 'correctedBeyond',
])

/** A key whose value is a secret wherever it is: a password, a token, a key or its hash, a sealed blob. */
export const SECRET_KEY = /password|passwd|secret|token|apikey|api_key|privatekey|private_key|hash|hmac|salt|sealed|credential|creditcard|oauthproviders/i

const DROP = Symbol('drop')
type Walk = { left: number }

const isMarker = (v: unknown): boolean =>
  !!v && typeof v === 'object' && !Array.isArray(v) && (v as { truncated?: unknown }).truncated === true && Object.keys(v).length <= 2

function keepsKey(key: string): boolean {
  return key !== '_id' && key !== '__v' && !key.startsWith('$') && !key.includes('.') && !isSearchMirror(key) && !BOOKKEEPING_FIELDS.has(key)
}

function plainText(s: string): string | typeof DROP {
  if (!s || /^data:/i.test(s)) return DROP
  return s.length > TEXT_CAP ? `${s.slice(0, TEXT_CAP)}…` : s
}

/** A value as plain JSON: ids as hex, dates as ISO text, numbers as numbers; nothing binary, nothing empty. */
function plainValue(value: unknown, depth: number, walk: Walk): unknown {
  if (value === null || value === undefined) return DROP
  if (walk.left-- <= 0) return { truncated: true }
  switch (typeof value) {
    case 'string': return plainText(value)
    case 'number': return Number.isFinite(value) ? value : DROP
    case 'boolean': return value
    case 'bigint': return String(value)
    case 'object': break
    default: return DROP
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? DROP : value.toISOString()
  const bson = (value as { _bsontype?: unknown })._bsontype
  if (bson === 'ObjectId' || bson === 'ObjectID') return String(value)
  if (bson === 'Decimal128' || bson === 'Long' || bson === 'Double' || bson === 'Int32') {
    const n = Number(String(value))
    return Number.isFinite(n) ? n : DROP
  }
  // A binary value is a file's contents (or a key): never in the trail.
  if (bson || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return DROP
  if (depth >= DEPTH_CAP) return { truncated: true }
  if (value instanceof Map) return plainObject(Object.fromEntries(value), depth, walk)
  if (Array.isArray(value)) return plainList(value, depth, walk)
  return plainObject(value as Record<string, unknown>, depth, walk)
}

function plainList(list: readonly unknown[], depth: number, walk: Walk): unknown {
  const items = list.slice(0, LIST_CAP).map(v => plainValue(v, depth + 1, walk)).filter(v => v !== DROP)
  if (list.length > LIST_CAP) return [...items, { truncated: true, total: list.length }]
  return items.length ? items : DROP
}

function plainObject(obj: Record<string, unknown>, depth: number, walk: Walk, hidden?: ReadonlySet<string>): unknown {
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(obj)) {
    if (!keepsKey(key)) continue
    if (hidden?.has(key) || SECRET_KEY.test(key)) {
      if (v !== null && v !== undefined && v !== '') out[key] = REDACTED
      continue
    }
    const plain = plainValue(v, depth + 1, walk)
    if (plain !== DROP) out[key] = plain
  }
  return Object.keys(out).length ? out : DROP
}

/** A record's values as a create entry stores them: its private fields as set, never what to. */
export function recordValues(doc: Record<string, unknown>, privateFields: readonly string[] = []): Record<string, unknown> {
  const values = plainObject(doc, 0, { left: VALUE_CAP }, new Set(privateFields))
  return values === DROP ? {} : values as Record<string, unknown>
}

const OBJECT_ID = /^[0-9a-f]{24}$/i

/**
 * The record a create entry is about, as its values (`recordValues`), or null: a type that names no record, an id
 * that is none, a record not found. A failed read is logged and is null too: the entry is written without values.
 */
export async function createdRecord(orgId: unknown, entityType: string, entityId: unknown): Promise<Record<string, unknown> | null> {
  const source = Object.hasOwn(CREATED_RECORDS, entityType) ? CREATED_RECORDS[entityType] : undefined
  const id = String(entityId ?? '')
  if (!source || !OBJECT_ID.test(id) || !OBJECT_ID.test(String(orgId ?? ''))) return null
  try {
    const doc = await source.model().findOne({ _id: id, orgId: String(orgId) }).lean().exec()
    if (!doc || typeof doc !== 'object') return null
    return recordValues(doc as Record<string, unknown>, source.private)
  } catch (err) {
    logger.warn({ entityType, entityId: id, error: err instanceof Error ? err.message : String(err) }, 'Audit: the created record could not be read; its entry is written without values')
    return null
  }
}

const weight = (v: unknown): number => Buffer.byteLength(JSON.stringify(v ?? null), 'utf8')

/** A value made smaller: a list keeps the first half of its items and says how many it had; anything else is cut whole. */
function smaller(value: unknown): unknown {
  if (!Array.isArray(value)) return { truncated: true }
  const marked = value.length > 0 && isMarker(value[value.length - 1])
  const items = marked ? value.slice(0, -1) : value
  const total = marked ? Number((value[value.length - 1] as { total?: unknown }).total) || items.length : items.length
  return items.length > 1 ? [...items.slice(0, Math.ceil(items.length / 2)), { truncated: true, total }] : { truncated: true, total }
}

/**
 * One entry's values within `ENTRY_VALUES_CAP`: while they weigh more, the heaviest value gives way, a list by half its
 * items (marked `{ truncated: true, total }`) and anything else whole (`{ truncated: true }`).
 */
export function capCreatedValues<C extends { newValue: unknown }>(changes: readonly C[]): C[] {
  const out = changes.map(c => ({ ...c }))
  const weights = out.map(c => weight(c.newValue))
  let total = weight(out)
  while (total > ENTRY_VALUES_CAP) {
    let at = -1
    for (let i = 0; i < out.length; i++) {
      if (!isMarker(out[i]!.newValue) && (at < 0 || weights[i]! > weights[at]!)) at = i
    }
    if (at < 0) break
    out[at] = { ...out[at]!, newValue: smaller(out[at]!.newValue) }
    const now = weight(out[at]!.newValue)
    total += now - weights[at]!
    weights[at] = now
  }
  return out
}
