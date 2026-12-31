import type { ClientSession } from 'mongoose'
import { nodeRole } from 'config'
import {
  Account, AuditLog, Contact, Desktop, Employee, GlobalAuditEntry, InternalOrder, Invoice, JournalEntry, Order, Org, POSSession, Product, Reservation,
  StockMovement, User, Warehouse,
} from 'db/models'
import { mongoose } from 'db/connection'
import { HomeElsewhereError } from 'db/home/home'
import { currentRequest } from 'db/home/request-context'
import { countWork } from '../background/work-in-flight.js'
import { logger } from '../logger/logger.js'
import { buildSearchFilter } from './search.utils.js'
import { BULGARIAN_TIME_ZONE, isDateOnly, knownTimeZone, localDayEnd, localDayStart } from './local-day.js'
import { capCreatedValues, createdRecord } from './audit-create-values.js'
import { visibleChanges } from './audit-visible.js'
import { employeeNumberIsNationalId } from './payroll/employee-number.js'
import { type Grant } from 'config/access'
import { isRecordId } from 'config/audit-search'
import { escapeSearchRegex } from 'config/search-text'

// FR-27.11.C.5: the changes a reader is given, down to a key inside a value (`audit-visible.ts`).
export { visibleChanges }
const { Types } = mongoose

const SENSITIVE_FIELDS = new Set(['password', 'token', 'secret', 'apiKey', 'creditCard', 'oauthProviders'])

/** The placeholder a value that is not stored reads as: a payroll entry's, a secret's. */
export const WITHHELD = '[REDACTED]'

/** FR-25 §3.12: why a sealed value is read. A reveal's entry keeps it (its old value), and the value never. */
export const PAYROLL_REVEAL_REASONS = ['edit', 'declaration', 'employee_request', 'audit'] as const

/** The entity types of payroll (FR-25 §3.11): an entry about one is payroll's whatever module its caller named. */
const PAYROLL_ENTITY_TYPES: ReadonlySet<string> = new Set([
  'employee', 'employment_contract', 'absence', 'leave_balance', 'timesheet', 'payroll_run', 'payroll_month', 'payslip',
])

const isIdValue = (v: unknown): boolean => {
  if (v instanceof Types.ObjectId) return true
  return typeof v === 'string' && /^[0-9a-f]{24}$/i.test(v)
}

/**
 * A payroll value that is not a person's: an id (a field `…Id` holding one), a record's status (a code word), an
 * employee NUMBER, which is never an ЕГН (`payroll/employee-number.ts`; one from before that rule is withheld), a
 * reveal's reason (one of its fixed words, as its old value). Anything else is withheld.
 */
function plainPayrollValue(entry: Pick<AuditEntry, 'action'>, field: string, side: 'old' | 'new', v: unknown): boolean {
  if (v == null) return true
  if (field === 'employeeNumber') return typeof v === 'string' && !employeeNumberIsNationalId(v)
  if (field === 'status') return typeof v === 'string' && /^[a-z_]{1,32}$/.test(v)
  if (/^[A-Za-z]*Id$/.test(field)) return isIdValue(v)
  return entry.action === 'reveal' && side === 'old' && (PAYROLL_REVEAL_REASONS as readonly unknown[]).includes(v)
}

/**
 * FR-25 §3.11 ("never in: … audit payloads"): an entry of payroll never carries a person's values. Each change keeps its
 * field's name, and its old and new values read `[REDACTED]`, but what is not a person's (`plainPayrollValue`). Every
 * entry is stored through here (`auditDoc`, and a create's looked-up values), so no caller can say otherwise: a
 * payslip's gross and net, an employee's name or email, a contract's pay, a run's lines.
 */
export function storedChanges(entry: Pick<AuditEntry, 'action' | 'module' | 'entityType'>, changes: AuditChange[] | undefined): AuditChange[] | undefined {
  if (!changes || (entry.module !== 'payroll' && !PAYROLL_ENTITY_TYPES.has(entry.entityType))) return changes
  return changes.map(c => ({
    field: c.field,
    oldValue: plainPayrollValue(entry, c.field, 'old', c.oldValue) ? (c.oldValue ?? null) : WITHHELD,
    newValue: plainPayrollValue(entry, c.field, 'new', c.newValue) ? (c.newValue ?? null) : WITHHELD,
  }))
}

/** One changed field, as an entry stores it. */
export interface AuditChange { field: string; oldValue: unknown; newValue: unknown }

/**
 * FR-29.19: what changed, as a caller may say it: the stored array, or a map of the fields it names to their old and
 * new values (`{ invoiceNumber: { from, to } }`). Both are stored as the array. Any other shape does not compile.
 */
export type AuditChanges = AuditChange[] | Record<string, { from?: unknown; to?: unknown }>

/**
 * FR-29.20: who made the entry when it is not a person: the system, naming the job or the event that wrote it
 * (`invoice.posted`, `backup`). The audit page shows "System".
 */
export interface AuditActor { kind: 'system'; name: string }

/** The system as the actor of an entry, named by its job or event. */
export const systemActor = (name: string): AuditActor => ({ kind: 'system', name })

export interface AuditEntry {
  orgId: string
  /** The person who acted. Absent for the system (`actor`) and a sys-admin script (`via: 'scripts/…'`). */
  userId?: string
  actor?: AuditActor
  operatorCode?: string
  action: string
  module: string
  entityType: string
  entityId: string
  entityName?: string
  unpNumber?: string
  correlationId?: string
  changes?: AuditChanges
  ipAddress?: string
  userAgent?: string
  /** FR-20.48: where it came from, when the request context cannot say (a socket's own event). */
  via?: string
}

/** FR-29.19: the changes as an entry stores them, whichever shape the caller used. */
export function changesOf(changes: AuditChanges | undefined): AuditChange[] | undefined {
  if (!changes) return undefined
  if (Array.isArray(changes)) return changes
  return Object.entries(changes).map(([field, c]) => ({ field, oldValue: c?.from ?? null, newValue: c?.to ?? null }))
}

/**
 * FR-29.21: audit writes that failed since this process started, and the entries global kept for itself about an org
 * whose home is elsewhere (`GlobalAuditEntry`), for health.
 */
const failures = { count: 0, lastAt: undefined as Date | undefined }
const keptHere = { count: 0, lastAt: undefined as Date | undefined }
export function auditHealth(): { writeFailures: number; lastFailureAt?: Date; keptOnGlobal: number; lastKeptAt?: Date } {
  return {
    writeFailures: failures.count,
    ...(failures.lastAt ? { lastFailureAt: failures.lastAt } : {}),
    keptOnGlobal: keptHere.count,
    ...(keptHere.lastAt ? { lastKeptAt: keptHere.lastAt } : {}),
  }
}

/**
 * FR-29.21 (D-6): a failed audit write is loud, and the action it belongs to still succeeds. Logged at error level with
 * what was being recorded (never its values) and counted for health.
 */
function auditWriteFailed(entry: AuditEntry, err: unknown): void {
  failures.count++
  failures.lastAt = new Date()
  logger.error(
    { module: entry.module, action: entry.action, entityType: entry.entityType, entityId: String(entry.entityId ?? ''), error: err instanceof Error ? err.message : String(err) },
    'Audit log write failed',
  )
}

export interface AuditQueryOptions {
  modules?: string[]
  module?: string
  entityTypes?: string[]
  entityType?: string
  /**
   * The audit page's type filter as one condition, plain types and kinds alike (`audit-log-kinds.ts#auditTypeFilter`).
   * Given, it stands in for `entityTypes` / `entityType`.
   */
  typeCondition?: Record<string, unknown> | null
  entityIds?: string[]
  userIds?: string[]
  userId?: string
  actions?: string[]
  action?: string
  /** A calendar date (`YYYY-MM-DD`) is a whole day in `timeZone`; anything else is the instant it names. */
  dateFrom?: string
  dateTo?: string
  /** The zone the period's days are counted in (the person's); absent or unknown, the org's, else Bulgarian time. */
  timeZone?: string
  /**
   * The audit page's search by numbers (`config/audit-search.ts`): an entry whose `entityName` is one of the terms in
   * any case, or whose `entityId` is a term that is an id or one of `termIds` (the records the numbers name).
   */
  terms?: string[]
  termIds?: string[]
  page?: number
  size?: number
  /** FR-27.11.C.5: the caller's grant; changes of a figure it does not see are dropped. Absent: every change. */
  viewer?: Grant | null
}

/** ObjectId when castable, else the raw string (entityId is Mixed — e.g. sequence prefixes). */
function idOrString(v: unknown): InstanceType<typeof Types.ObjectId> | string | undefined {
  if (v == null) return undefined
  try { return new Types.ObjectId(String(v)) } catch { return String(v) }
}

/**
 * Create an audit log entry. Fire-and-forget — errors are logged, never thrown.
 * (Casts must not throw synchronously either: entityIds like "CASH_SALE" — sequence
 * prefixes — are not ObjectIds; they store as strings.)
 * On global, an entry about an org whose home is elsewhere is kept there (`GlobalAuditEntry`).
 */
export function createAuditEntry(entry: AuditEntry): void {
  // Nobody waits for it: counted (#1283), so that neither a stop nor a handover cuts it.
  void countWork('audit', 'entry', () => writeEntry(entry, true))
}

/**
 * `createAuditEntry`, awaited: for an entry that must be written before what follows changes the
 * org's home (FR-20.79's freeze), after which this node refuses the org's writes. Never throws either.
 *
 * True when the org's trail has the entry. ⚠ An entry global keeps for itself is not in the org's trail, so it is
 * written only when the caller asks (`keepOnGlobal`, then true too): a caller that refuses to go on without the trail
 * (a payroll reveal: no entry, no file) stays refused where the org is not home.
 * `session`: in the caller's transaction, which the caller ends by an error when this is false.
 */
export async function recordAuditEntry(entry: AuditEntry, opts: { keepOnGlobal?: boolean; session?: ClientSession } = {}): Promise<boolean> {
  return (await writeEntry(entry, opts.keepOnGlobal === true, opts.session)) !== 'failed'
}

/**
 * Many entries written together (#1224: Update Prices writes one per changed article, up to a whole catalogue): one
 * insert per thousand instead of an insert each. Never throws; a failed insert is counted and logged as a failed
 * entry is. It is a writing route's: the home gate has refused the request already where the org is not home, so no
 * entry here is one global keeps for itself. Counted as work (#1283): a price run answers without waiting for it.
 */
export async function recordAuditEntries(entries: readonly AuditEntry[]): Promise<void> {
  if (entries.length) await countWork('audit', 'entries', () => insertEntries(entries))
}

async function insertEntries(entries: readonly AuditEntry[]): Promise<void> {
  for (let i = 0; i < entries.length; i += 1000) {
    const batch = entries.slice(i, i + 1000)
    try {
      await AuditLog.insertMany(batch.map(auditDoc), { ordered: false })
    } catch (err) {
      auditEntriesNotWritten(batch, err)
    }
  }
}

/**
 * #1231: entries written in the caller's transaction, so that they commit with what they describe, or not at all (an
 * Update Prices batch: its prices and their entries). Unlike the others it THROWS, as a write in a transaction must for
 * the transaction to abort. A caller that then goes on without the entries says so with `auditEntriesNotWritten`: the
 * action still succeeds, and the failure is loud (D-6).
 */
export async function insertAuditEntries(entries: readonly AuditEntry[], session: ClientSession): Promise<void> {
  if (entries.length) await AuditLog.insertMany(entries.map(auditDoc), { session, ordered: true })
}

/** Entries that could not be written, logged at error level and counted for health as a failed entry is (D-6). */
export function auditEntriesNotWritten(entries: readonly AuditEntry[], err: unknown): void {
  if (!entries.length) return
  failures.count += entries.length
  failures.lastAt = new Date()
  logger.error(
    { module: entries[0]!.module, action: entries[0]!.action, entries: entries.length, error: err instanceof Error ? err.message : String(err) },
    'Audit log write failed',
  )
}

/** The write guard's refusal of an org whose home is not here, as global meets it. */
function refusedOnGlobal(err: unknown): err is HomeElsewhereError {
  if (nodeRole() !== 'global' || typeof err !== 'object' || err === null) return false
  return err instanceof HomeElsewhereError || ((err as { code?: unknown }).code === 'org_home_elsewhere' && 'info' in err)
}

/**
 * The entry into the org's trail, or, on global and only when the write guard refused it there because the org's home
 * is elsewhere, into global's own (`GlobalAuditEntry`) when `keep` allows. Never throws.
 */
async function writeEntry(entry: AuditEntry, keep: boolean, session?: ClientSession): Promise<'trail' | 'kept' | 'failed'> {
  let doc: ReturnType<typeof auditDoc> | undefined
  try {
    doc = auditDoc(entry)
    // A create that says nothing of what it made carries the values the record was made with. Never throws.
    if (entry.action === 'create' && !doc.changes?.length) doc.changes = storedChanges(entry, await createdValues(entry))
    await AuditLog.create([doc], { session })
    return 'trail'
  } catch (err) {
    if (!(doc && keep && refusedOnGlobal(err))) {
      auditWriteFailed(entry, err)
      return 'failed'
    }
    try {
      await GlobalAuditEntry.create([{ ...doc, home: err.info.home, homeState: err.info.state, homeEpoch: err.info.epoch }], { session })
    } catch (keptErr) {
      auditWriteFailed(entry, keptErr)
      return 'failed'
    }
    keptHere.count++
    keptHere.lastAt = new Date()
    return 'kept'
  }
}

/**
 * The values a record was created with, as changes from nothing (`audit-create-values.ts`: which records, which fields,
 * the size caps). Undefined when the type names no record, the record is not found or cannot be read: the entry is
 * then written without them. Looked up after the request's own writes, in the entry's fire-and-forget write.
 */
async function createdValues(entry: AuditEntry): Promise<AuditChange[] | undefined> {
  try {
    const made = await createdRecord(entry.orgId, entry.entityType, entry.entityId)
    if (!made) return undefined
    const changes = capCreatedValues(diffChanges({}, made).map(c => ({ ...c, oldValue: null })))
    return changes.length ? changes : undefined
  } catch (err) {
    logger.warn({ entityType: entry.entityType, error: err instanceof Error ? err.message : String(err) }, 'Audit: the values of a created record were left out')
    return undefined
  }
}

function auditDoc(entry: AuditEntry) {
  // FR-29.20: `userId: 'system'` is how the handlers used to say it, and the cast threw, so the entry was never written.
  const actor = entry.actor ?? (entry.userId === 'system' ? systemActor(entry.action) : undefined)
  return {
    orgId: new Types.ObjectId(entry.orgId),
    // A script's entry has no person (`via: 'scripts/…'`), nor does the system's: an empty id is no id, never a cast
    // that throws.
    userId: entry.userId && !actor ? new Types.ObjectId(entry.userId) : undefined,
    ...(actor ? { actor } : {}),
    operatorCode: entry.operatorCode,
    action: entry.action,
    module: entry.module,
    entityType: entry.entityType,
    entityId: idOrString(entry.entityId),
    entityName: entry.entityName,
    unpNumber: entry.unpNumber,
    correlationId: entry.correlationId ? idOrString(entry.correlationId) : undefined,
    changes: storedChanges(entry, changesOf(entry.changes)),
    ipAddress: entry.ipAddress,
    userAgent: entry.userAgent,
    via: viaOf(entry),
    timestamp: new Date(),
  }
}

/**
 * FR-20.48: on a master, every entry says where it came from: the request's `via` (a till, the
 * org's address, the console), and `loopback` for the server's own work (a tick, a job outside any
 * request). Nothing on lgrai.app, which has no shop network or tunnel of its own.
 */
function viaOf(entry: AuditEntry): string | undefined {
  if (entry.via) return entry.via
  const via = currentRequest()?.via
  if (via) return via
  return nodeRole() === 'master' ? 'loopback' : undefined
}

/** Who an entry names: the person, or "System" for the system's own (FR-29.20), or the script that wrote it. */
function actorNameOf(d: any): string {
  if (d.actor?.kind === 'system') return 'System'
  return d.userId?.firstName
    ? `${d.userId.firstName} ${d.userId.lastName || ''}`.trim()
    : d.userId?.email || d.userId?.username || (d.userId ? String(d.userId) : String(d.via ?? ''))
}

/** The desktops a page of entries names (`lan:<desktopId>`), by id, with their names. */
async function viaDesktops(orgId: string, docs: any[]): Promise<Map<string, string>> {
  const ids = [...new Set(docs.map(d => (typeof d.via === 'string' && d.via.startsWith('lan:') ? d.via.slice(4) : '')).filter(id => /^[0-9a-f]{24}$/.test(id)))]
  if (!ids.length) return new Map()
  const rows: any[] = await Desktop.find({ orgId: new Types.ObjectId(orgId), _id: { $in: ids.map(id => new Types.ObjectId(id)) } }, { name: 1 }).lean().exec()
  return new Map(rows.map(r => [String(r._id), String(r.name ?? '')]))
}

/** The entry's origin as the audit page shows it: the code, and the desktop's name for a till. */
function viaWire(d: any, desktops: Map<string, string>) {
  if (!d.via) return {}
  const desktop = typeof d.via === 'string' && d.via.startsWith('lan:') ? desktops.get(d.via.slice(4)) : undefined
  return { via: d.via, ...(desktop ? { viaDesktop: desktop } : {}) }
}

/**
 * Compute field-level changes between two objects.
 * Sensitive fields are redacted.
 */
export function diffChanges(
  oldDoc: Record<string, any>,
  newDoc: Record<string, any>,
  fields?: string[],
): { field: string; oldValue: any; newValue: any }[] {
  const changes: { field: string; oldValue: any; newValue: any }[] = []
  const keys = fields || Object.keys(newDoc)

  for (const key of keys) {
    if (key === '_id' || key === 'id' || key === 'orgId' || key === 'createdAt' || key === 'updatedAt' || key === '__v') continue

    if (SENSITIVE_FIELDS.has(key)) {
      const oldExists = oldDoc[key] != null
      const newExists = newDoc[key] != null
      if (oldExists !== newExists || (oldExists && JSON.stringify(oldDoc[key]) !== JSON.stringify(newDoc[key]))) {
        changes.push({ field: key, oldValue: '[REDACTED]', newValue: '[REDACTED]' })
      }
      continue
    }

    const oldVal = oldDoc[key]
    const newVal = newDoc[key]
    const oldStr = JSON.stringify(oldVal ?? null)
    const newStr = JSON.stringify(newVal ?? null)

    if (oldStr !== newStr) {
      changes.push({ field: key, oldValue: oldVal ?? null, newValue: newVal ?? null })
    }
  }

  return changes
}

const AUTHOR_FIELDS = 'firstName lastName email username'

/** Newest first, the later id first within one millisecond. */
const newestFirst = (a: any, b: any) => (new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()) || (String(b._id) > String(a._id) ? 1 : -1)

/**
 * A page of entries, newest first: the org's trail, and on global also the entries global kept for itself while the
 * org's home was elsewhere (`GlobalAuditEntry`), merged by time. An org without such entries reads its trail alone,
 * as it always did. With them, each side is read up to the end of the page (`limit(0)` reads all, as `size` 0 does).
 */
async function auditPage(filter: Record<string, any>, skip: number, size: number): Promise<{ docs: any[]; total: number }> {
  const kept = nodeRole() === 'global' ? await GlobalAuditEntry.countDocuments(filter).exec() : 0
  if (!kept) {
    const [docs, total] = await Promise.all([
      AuditLog.find(filter).sort({ timestamp: -1 }).skip(skip).limit(size).populate('userId', AUTHOR_FIELDS).lean().exec(),
      AuditLog.countDocuments(filter).exec(),
    ])
    return { docs, total }
  }
  const upTo = size > 0 ? skip + size : 0
  const [trail, ours, total] = await Promise.all([
    AuditLog.find(filter).sort({ timestamp: -1 }).limit(upTo).populate('userId', AUTHOR_FIELDS).lean().exec(),
    GlobalAuditEntry.find(filter).sort({ timestamp: -1 }).limit(upTo).populate('userId', AUTHOR_FIELDS).lean().exec(),
    AuditLog.countDocuments(filter).exec(),
  ])
  const merged = [...trail, ...ours].sort(newestFirst)
  return { docs: size > 0 ? merged.slice(skip, skip + size) : merged.slice(skip), total: total + kept }
}

/**
 * The search by numbers as a condition: the entry's `entityName` is one of the terms, in any case and whatever space
 * surrounds it (one anchored pattern, each term escaped), or its `entityId` is a term that is an id or a record a
 * number names. Null: no search.
 */
function termsFilter(terms: readonly string[] | undefined, termIds: readonly string[] | undefined): Record<string, unknown>[] | null {
  if (!terms?.length) return null
  const or: Record<string, unknown>[] = [{ entityName: new RegExp(`^\\s*(?:${terms.map(escapeSearchRegex).join('|')})\\s*$`, 'i') }]
  const ids = [...new Set([...terms.filter(isRecordId), ...(termIds ?? [])].map(id => id.toLowerCase()))]
  // `entityId` is Mixed: an id is stored as an ObjectId (`idOrString`), and is matched as its string too.
  if (ids.length) or.push({ entityId: { $in: ids.flatMap(id => [new Types.ObjectId(id), id]) } })
  return or
}

/** The org's time zone (`Org.settings.timezone`), when it names one; Bulgarian time otherwise. */
async function orgTimeZone(orgId: string): Promise<string> {
  const org: { settings?: { timezone?: unknown } } | null = await Org.findById(orgId, { 'settings.timezone': 1 }).lean().exec()
  return knownTimeZone(org?.settings?.timezone) ?? BULGARIAN_TIME_ZONE
}

/**
 * The period as instants. A calendar date (`YYYY-MM-DD`, what a date field holds) is a WHOLE day: `dateFrom` from its
 * 00:00:00.000 and `dateTo` to its 23:59:59.999, in the zone the page names (the person's) or else the org's, so the
 * same date in both finds that day. `new Date('2026-12-09')` as the end, as this read before, was the day's first
 * millisecond in UTC and found nothing of it. Any other value is the instant it names; one that is no date bounds
 * nothing.
 */
async function auditPeriod(orgId: string, options: AuditQueryOptions): Promise<{ $gte?: Date; $lte?: Date } | null> {
  const { dateFrom: from, dateTo: to } = options
  if (!from && !to) return null
  const zone = isDateOnly(from) || isDateOnly(to) ? knownTimeZone(options.timeZone) ?? await orgTimeZone(orgId) : BULGARIAN_TIME_ZONE
  const at = (value: string | undefined, day: (date: string, zone: string) => Date): Date | undefined => {
    if (!value) return undefined
    const d = isDateOnly(value) ? day(value, zone) : new Date(value)
    return Number.isNaN(d.getTime()) ? undefined : d
  }
  const window: { $gte?: Date; $lte?: Date } = {}
  const start = at(from, localDayStart)
  const end = at(to, localDayEnd)
  if (start) window.$gte = start
  if (end) window.$lte = end
  return start || end ? window : null
}

/**
 * Query audit logs with filters and pagination.
 */
export async function queryAuditLogs(orgId: string, options: AuditQueryOptions = {}) {
  const filter: Record<string, any> = { orgId: new Types.ObjectId(orgId) }

  // Multi-value filters (arrays take precedence over single values)
  const modules = options.modules?.length ? options.modules : options.module ? [options.module] : null
  if (modules) filter.module = modules.length === 1 ? modules[0] : { $in: modules }

  // Every condition an entry must meet besides the plain fields: the type filter (when it names a kind), the numbers.
  const and: Record<string, unknown>[] = []
  const entityTypes = options.entityTypes?.length ? options.entityTypes : options.entityType ? [options.entityType] : null
  if (options.typeCondition) and.push(options.typeCondition)
  else if (entityTypes) filter.entityType = entityTypes.length === 1 ? entityTypes[0] : { $in: entityTypes }

  const actions = options.actions?.length ? options.actions : options.action ? [options.action] : null
  if (actions) filter.action = actions.length === 1 ? actions[0] : { $in: actions }

  const userIds = options.userIds?.length ? options.userIds : options.userId ? [options.userId] : null
  if (userIds) filter.userId = userIds.length === 1 ? new Types.ObjectId(userIds[0]) : { $in: userIds.map(id => new Types.ObjectId(id)) }

  if (options.entityIds?.length) {
    // `entityId` is Mixed: an id is stored as an ObjectId, a sequence prefix as its string
    // (`idOrString`). Casting every value, as this did, threw on a prefix.
    filter.entityId = { $in: options.entityIds.flatMap(id => [idOrString(id), String(id)]) }
  }

  const termFilter = termsFilter(options.terms, options.termIds)
  if (termFilter) and.push({ $or: termFilter })
  if (and.length) filter.$and = and

  const period = await auditPeriod(orgId, options)
  if (period) filter.timestamp = period

  const page = options.page ?? 0
  const size = options.size ?? 25
  const skip = page * size

  const { docs, total } = await auditPage(filter, skip, size)
  const desktops = await viaDesktops(orgId, docs)

  const logs = docs.map((d: any) => ({
    _id: String(d._id),
    userId: d.userId?._id ? String(d.userId._id) : d.userId ? String(d.userId) : null,
    userName: actorNameOf(d),
    // FR-29.20: the system's entry, and the job or event that wrote it; the page shows "System".
    ...(d.actor?.kind === 'system' ? { system: true, systemName: d.actor.name } : {}),
    operatorCode: d.operatorCode,
    action: d.action,
    module: d.module,
    entityType: d.entityType,
    entityId: String(d.entityId),
    entityName: d.entityName || '',
    unpNumber: d.unpNumber,
    correlationId: d.correlationId ? String(d.correlationId) : undefined,
    changes: visibleChanges(options.viewer, d.entityType, d.changes),
    ipAddress: d.ipAddress,
    userAgent: d.userAgent,
    ...viaWire(d, desktops),
    timestamp: d.timestamp?.toISOString(),
  }))

  return { auditLogs: logs, total, page, size, totalPages: size > 0 ? Math.ceil(total / size) : Math.min(total, 1) }
}

/** A field's values in the org's trail, and on global in the entries it kept for itself (`GlobalAuditEntry`). */
async function distinctOfBoth(field: 'module' | 'action' | 'entityType', filter: Record<string, unknown>): Promise<string[]> {
  const [trail, ours] = await Promise.all([
    AuditLog.distinct(field, filter).exec(),
    nodeRole() === 'global' ? GlobalAuditEntry.distinct(field, filter).exec() : Promise.resolve([]),
  ])
  return [...new Set([...trail, ...ours].map(String))]
}

/**
 * Get distinct values for filter dropdowns.
 */
export async function queryDistinctFilters(orgId: string) {
  const filter = { orgId: new Types.ObjectId(orgId) }
  const [modules, actions, entityTypes] = await Promise.all([
    distinctOfBoth('module', filter),
    distinctOfBoth('action', filter),
    distinctOfBoth('entityType', filter),
  ])
  // FR-29.22: the types the entity search can search; the page offers the search for those only.
  return { modules: modules.sort(), actions: actions.sort(), entityTypes: entityTypes.sort(), searchableEntityTypes: [...SEARCHABLE_ENTITY_TYPES] }
}

/**
 * FR-29.22: the entity types the audit page can search, each by the fields its documents are known by. A type not here
 * is not offered (`/audit-logs/filters` answers `searchableEntityTypes`): the four the search used to offer without a
 * repository behind them (department, lead, deal, pipeline) returned nothing.
 */
const ENTITY_SEARCH: Record<string, { model: () => any; label: string; fields: string[]; lowered?: Record<string, string> }> = {
  product: { model: () => Product, label: 'name', fields: ['name', 'sku'], lowered: { name: 'nameLower', sku: 'skuLower' } },
  warehouse: { model: () => Warehouse, label: 'name', fields: ['name', 'code'], lowered: { name: 'nameLower', code: 'codeLower' } },
  contact: {
    model: () => Contact, label: 'companyName', fields: ['companyName', 'firstName', 'lastName'],
    lowered: { companyName: 'companyNameLower', firstName: 'firstNameLower', lastName: 'lastNameLower' },
  },
  invoice: { model: () => Invoice, label: 'invoiceNumber', fields: ['invoiceNumber'] },
  account: { model: () => Account, label: 'name', fields: ['code', 'name'] },
  employee: { model: () => Employee, label: 'firstName', fields: ['firstName', 'lastName'] },
  stock_movement: { model: () => StockMovement, label: 'movementNumber', fields: ['movementNumber'] },
  journal_entry: { model: () => JournalEntry, label: 'entryNumber', fields: ['entryNumber'] },
  order: { model: () => Order, label: 'orderNumber', fields: ['orderNumber'] },
  internal_order: { model: () => InternalOrder, label: 'orderNumber', fields: ['orderNumber'] },
  reservation: { model: () => Reservation, label: 'reservationNumber', fields: ['reservationNumber'] },
  pos_session: { model: () => POSSession, label: 'sessionNumber', fields: ['sessionNumber'] },
}

/** FR-29.22: the entity types `searchEntitiesByType` searches. */
export const SEARCHABLE_ENTITY_TYPES: readonly string[] = Object.keys(ENTITY_SEARCH)

/**
 * Search entities by type for autocomplete. The keyword goes through `buildSearchFilter`, as every other search does:
 * escaped, so a keyword of pattern characters finds the rows that contain those characters and nothing else.
 * `narrow`: a kind of the type (`audit-log-kinds.ts#kindSearch`), its records only, searched in its fields.
 */
export async function searchEntitiesByType(orgId: string, entityType: string, query: string, limit = 10, narrow?: { filter: Record<string, unknown>; fields?: string[] }) {
  const cfg = ENTITY_SEARCH[entityType]
  if (!cfg) return []
  const keyword = query ? buildSearchFilter(query, narrow?.fields ?? cfg.fields, cfg.lowered ? { lowered: cfg.lowered } : undefined) : {}
  const parts = [narrow?.filter, keyword].filter(p => p && Object.keys(p).length)
  const filter = { orgId: new Types.ObjectId(orgId), ...(parts.length ? { $and: parts } : {}) }
  const rows: any[] = await cfg.model().find(filter, { [cfg.label]: 1 }).sort({ [cfg.label]: 1 }).limit(limit).lean().exec()
  return rows.map(r => ({ id: String(r._id), label: String(r[cfg.label] ?? r._id) }))
}

/**
 * Search users for autocomplete.
 */
export async function searchUsers(orgId: string, query: string, limit = 10) {
  // FR-29.22: the keyword escaped by the shared builder, as every other search.
  const filter = { orgId: new Types.ObjectId(orgId), ...(query ? buildSearchFilter(query, ['firstName', 'lastName', 'email', 'username']) : {}) }

  const docs = await User.find(filter).select('firstName lastName email username').limit(limit).lean().exec()
  return docs.map((d: any) => ({
    id: String(d._id),
    label: `${d.firstName || ''} ${d.lastName || ''}`.trim() || d.email || d.username,
  }))
}

/**
 * Generate a new correlation ID for grouping related audit entries.
 */
export function generateCorrelationId(): string {
  return new Types.ObjectId().toHexString()
}

/**
 * Query all audit entries sharing a correlation ID.
 */
export async function queryByCorrelationId(orgId: string, correlationId: string, viewer?: Grant | null) {
  const filter = { orgId: new Types.ObjectId(orgId), correlationId: new Types.ObjectId(correlationId) }
  const [trail, ours] = await Promise.all([
    AuditLog.find(filter).sort({ timestamp: 1 }).populate('userId', AUTHOR_FIELDS).lean().exec(),
    // On global, with the entries it kept for itself while the org's home was elsewhere.
    nodeRole() === 'global' ? GlobalAuditEntry.find(filter).sort({ timestamp: 1 }).populate('userId', AUTHOR_FIELDS).lean().exec() : Promise.resolve([]),
  ])
  const docs: any[] = [...trail, ...ours].sort((a, b) => newestFirst(b, a))

  return docs.map((d: any) => ({
    _id: String(d._id),
    userId: d.userId?._id ? String(d.userId._id) : d.userId ? String(d.userId) : null,
    userName: actorNameOf(d),
    // FR-29.20: the system's entry, and the job or event that wrote it; the page shows "System".
    ...(d.actor?.kind === 'system' ? { system: true, systemName: d.actor.name } : {}),
    action: d.action,
    module: d.module,
    entityType: d.entityType,
    entityId: String(d.entityId),
    entityName: d.entityName || '',
    correlationId: d.correlationId ? String(d.correlationId) : undefined,
    changes: visibleChanges(viewer, d.entityType, d.changes),
    timestamp: d.timestamp?.toISOString(),
  }))
}
