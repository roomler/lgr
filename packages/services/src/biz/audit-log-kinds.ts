import { nodeRole } from 'config'
import {
  AUDIT_APPS, AUDIT_DOCUMENT_ENTITY, AUDIT_DOCUMENT_KINDS, AUDIT_JOURNAL_ENTITY, AUDIT_JOURNAL_SERIES, AUDIT_LEGACY_TYPE_APPS,
  AUDIT_ORDER_KINDS, AUDIT_PLAIN_TYPES, AUDIT_TYPE_SYNONYMS, auditKindOf, auditKindValue, auditTypesOf,
  type AuditApp, type AuditDocumentKind, type AuditJournalSeries, type AuditTypeOption,
} from 'config/audit-kinds'
import { isRecordId } from 'config/audit-search'
import { escapeSearchRegex } from 'config/search-text'
import { mongoose } from 'db/connection'
import { AuditLog, GlobalAuditEntry, Invoice } from 'db/models'
import { ENTRY_NUMBER_PREFIX, SHADOW_ENTRY_NUMBER_PREFIX, SHADOW_NIGHTLY_ACTOR } from './accounting-books/registry.js'
import { LEGACY_DISPLAY_ALIASES, resolveDefPrefix, sequenceDefFor, sequenceGroupFor, type SequenceGroup, type SequenceVariant } from './sequence-registry.js'

/**
 * The audit page's type filter by kind (owner, 2026-12-10; the catalog and its values: `config/audit-kinds.ts`).
 *
 * - What the filter offers an org (`auditTypeOptions`): every kind, the draft kind of each series the registry gives
 *   drafts, every plain type, and whatever else the org's trail holds, by app, each with the prefix its numbers carry
 *   in this org. A prefix is the registry's (`resolveDefPrefix`), never a literal: one shop's cash sales are CSR, the
 *   other's CS.
 * - The list's condition for the values chosen (`auditTypeFilter`): one per value, any of which an entry may meet.
 *   Nothing is migrated: a kind is read off what every entry already holds, its type, its record and its name.
 * - The object search narrowed to a kind (`kindSearch`).
 *
 * What a document kind costs: one distinct over the `{ orgId, entityType, entityId }` index (the ids the trail's
 * document entries name, a few thousand in the busiest org), one read of those invoices by `_id` (their type and
 * direction), and the list itself, whose `entityId $in` reads the same index. Only when a kind is chosen. Kept apart
 * from the audit service, which much of the app writes through, as `audit-log-search.ts` is.
 */

const { Types } = mongoose

/** A name that begins with one of the prefixes and its dash, whatever space stands before it: `DRF-BILL-2026-00001`. */
function namePattern(prefixes: readonly string[]): RegExp {
  return new RegExp(`^\\s*(?:${prefixes.map(escapeSearchRegex).join('|')})-`)
}

/** The registry's series of a document kind: the one its numbers are drawn from. */
const groupOfDocument = (kind: AuditDocumentKind): SequenceGroup => sequenceGroupFor(kind.type, kind.direction)

/** A group named by the catalog, if the registry has it. */
const registryGroup = (group: string): SequenceGroup | null =>
  sequenceDefFor(group as SequenceGroup, 'issued') || sequenceDefFor(group as SequenceGroup, 'draft') ? group as SequenceGroup : null

/** The prefixes of one org's series, each read once per call (two small reads at most, `resolveDefPrefix`). */
function prefixReader(orgId: string) {
  const known = new Map<string, Promise<string | null>>()
  return (group: SequenceGroup | null, variant: SequenceVariant): Promise<string | null> => {
    if (!group) return Promise.resolve(null)
    const key = `${group}/${variant}`
    if (!known.has(key)) {
      const def = sequenceDefFor(group, variant)
      known.set(key, def ? resolveDefPrefix(orgId, def) : Promise.resolve(null))
    }
    return known.get(key)!
  }
}

/**
 * The draft series' prefixes of a group in this org: the org's own, the registry's, and those the registry says its
 * counter rendered in the past (`LEGACY_DISPLAY_ALIASES`), so neither a renamed prefix nor an older one hides a draft.
 * Never a literal: a past prefix the registry does not list is no draft's.
 */
async function draftPrefixes(orgId: string, group: SequenceGroup | null, read = prefixReader(orgId)): Promise<string[]> {
  const def = group ? sequenceDefFor(group, 'draft') : null
  if (!def) return []
  return [...new Set([def.defaultDisplay, (await read(group, 'draft')) ?? def.defaultDisplay, ...(LEGACY_DISPLAY_ALIASES[def.prefix] ?? [])])]
}

/** A plain type whose records are numbered in a registry series: its label shows the prefix. */
const PLAIN_SERIES: Readonly<Record<string, string>> = { reservation: 'reservation', pos_session: 'pos_session' }

/** The prefix a journal series' numbers carry: the books' series and the shadow's; the rest have none in common. */
const JOURNAL_PREFIX: Readonly<Record<AuditJournalSeries, string | null>> = {
  imported: ENTRY_NUMBER_PREFIX,
  shadow: SHADOW_ENTRY_NUMBER_PREFIX,
  other: null,
}

/** The entity types the kinds split whole: offered only as their kinds. The plain `invoice` stays (`AUDIT_PLAIN_TYPES`). */
const SPLIT_TYPES: ReadonlySet<string> = new Set([...AUDIT_ORDER_KINDS.map(k => k.entityType), AUDIT_JOURNAL_ENTITY])

/**
 * What the filter offers this org, by app in the page's order: the catalog's kinds and plain types, and every type its
 * trail holds that the catalog does not name (`trailTypes`, the distinct types), under its app, else under `other`.
 */
export async function auditTypeOptions(orgId: string, trailTypes: readonly string[]): Promise<AuditTypeOption[]> {
  const read = prefixReader(orgId)
  const byApp = new Map<AuditApp, Array<Promise<AuditTypeOption>>>(AUDIT_APPS.map(app => [app, []]))
  const offer = (app: AuditApp, value: string, prefix: Promise<string | null> | string | null = null) => {
    byApp.get(app)!.push(Promise.resolve(prefix).then(p => ({ value, app, ...(p ? { prefix: p } : {}) })))
  }
  /** A series' issued kind, and its draft kind where the registry gives the series drafts. */
  const withDraft = (app: AuditApp, entityType: string, kind: string, group: SequenceGroup | null) => {
    offer(app, auditKindValue(entityType, kind), read(group, 'issued'))
    if (group && sequenceDefFor(group, 'draft')) offer(app, auditKindValue(entityType, kind, true), read(group, 'draft'))
  }

  for (const kind of AUDIT_DOCUMENT_KINDS) withDraft('invoicing', AUDIT_DOCUMENT_ENTITY, kind.kind, groupOfDocument(kind))
  for (const kind of AUDIT_ORDER_KINDS) withDraft('invoicing', kind.entityType, kind.kind, registryGroup(kind.group))
  for (const series of AUDIT_JOURNAL_SERIES) offer('accounting', auditKindValue(AUDIT_JOURNAL_ENTITY, series), JOURNAL_PREFIX[series])
  for (const app of AUDIT_APPS) {
    for (const value of AUDIT_PLAIN_TYPES[app]) offer(app, value, PLAIN_SERIES[value] ? read(registryGroup(PLAIN_SERIES[value]!), 'issued') : null)
  }

  const covered = new Set([...Object.values(AUDIT_PLAIN_TYPES).flat(), ...Object.values(AUDIT_TYPE_SYNONYMS).flat(), ...SPLIT_TYPES])
  for (const type of [...new Set(trailTypes)].filter(t => t && !covered.has(t)).sort()) offer(AUDIT_LEGACY_TYPE_APPS[type] ?? 'other', type)

  const groups = await Promise.all(AUDIT_APPS.map(app => Promise.all(byApp.get(app)!)))
  return groups.flat()
}

/** The kinds the object search can search: those whose entity type it reads (`searchable`, `SEARCHABLE_ENTITY_TYPES`). */
export function searchableKinds(searchable: readonly string[]): string[] {
  const types = new Set(searchable)
  const out: string[] = []
  const withDraft = (entityType: string, kind: string, group: SequenceGroup | null) => {
    if (!types.has(entityType)) return
    out.push(auditKindValue(entityType, kind))
    if (group && sequenceDefFor(group, 'draft')) out.push(auditKindValue(entityType, kind, true))
  }
  for (const kind of AUDIT_DOCUMENT_KINDS) withDraft(AUDIT_DOCUMENT_ENTITY, kind.kind, groupOfDocument(kind))
  for (const kind of AUDIT_ORDER_KINDS) withDraft(kind.entityType, kind.kind, registryGroup(kind.group))
  if (types.has(AUDIT_JOURNAL_ENTITY)) out.push(...AUDIT_JOURNAL_SERIES.map(s => auditKindValue(AUDIT_JOURNAL_ENTITY, s)))
  return out
}

const documentKindOf = (kind: string) => AUDIT_DOCUMENT_KINDS.find(k => k.kind === kind)
const orderKindOf = (entityType: string, kind: string) => AUDIT_ORDER_KINDS.find(k => k.entityType === entityType && k.kind === kind)
const journalSeriesOf = (kind: string) => (AUDIT_JOURNAL_SERIES as readonly string[]).includes(kind) ? kind as AuditJournalSeries : null
const documentFilter = (kind: AuditDocumentKind) => ({ type: kind.type, ...(kind.direction ? { direction: kind.direction } : {}) })

/** A condition no entry meets: a draft kind of a series without drafts. */
const NOTHING: Readonly<Record<string, unknown>> = { _id: { $in: [] } }

/**
 * The ids the trail's document entries name, by the kind of their document (one distinct, one read by `_id`), as the
 * entries hold them. A document deleted since is no kind: its entries are found under the plain `invoice`.
 */
async function documentIds(orgId: string, kinds: readonly AuditDocumentKind[]): Promise<Map<string, unknown[]>> {
  const out = new Map<string, unknown[]>(kinds.map(k => [k.kind, []]))
  const filter = { orgId: new Types.ObjectId(orgId), entityType: AUDIT_DOCUMENT_ENTITY }
  const [trail, kept] = await Promise.all([
    AuditLog.distinct('entityId', filter).exec(),
    // On global, the entries it kept for itself while the org's home was elsewhere (`auditPage` lists them too).
    nodeRole() === 'global' ? GlobalAuditEntry.distinct('entityId', filter).exec() : Promise.resolve([]),
  ])
  // `entityId` is Mixed: an id is an ObjectId, and now and then its text. Each is matched as it is held.
  const held = new Map<string, unknown[]>()
  for (const value of [...trail, ...kept]) {
    const hex = String(value).toLowerCase()
    if (!isRecordId(hex)) continue
    const values = held.get(hex) ?? []
    if (!values.some(v => typeof v === typeof value)) values.push(value)
    held.set(hex, values)
  }
  if (!held.size) return out
  const docs = await Invoice.find(
    { orgId: filter.orgId, _id: { $in: [...held.keys()].map(id => new Types.ObjectId(id)) }, $or: kinds.map(documentFilter) },
    { type: 1, direction: 1 },
  ).lean<Array<{ _id: unknown; type?: string; direction?: string }>>().exec()
  for (const doc of docs) {
    const values = held.get(String(doc._id)) ?? []
    for (const kind of kinds) {
      if (doc.type === kind.type && (!kind.direction || doc.direction === kind.direction)) out.get(kind.kind)!.push(...values)
    }
  }
  return out
}

/** The draft/issued split by the entry's name: a draft's is in the draft series, an issued one's any other (or none). */
function byName(prefixes: readonly string[], draft: boolean): Record<string, unknown> | null {
  if (!prefixes.length) return draft ? null : {}
  const pattern = namePattern(prefixes)
  return { entityName: draft ? pattern : { $not: pattern } }
}

/** A journal series' condition: by the series its number is drawn from; the nightly shadow run's own rows are the shadow's. */
function journalCondition(series: AuditJournalSeries): Record<string, unknown> {
  const imported = namePattern([ENTRY_NUMBER_PREFIX])
  const shadow = namePattern([SHADOW_ENTRY_NUMBER_PREFIX])
  const base = { entityType: AUDIT_JOURNAL_ENTITY }
  if (series === 'imported') return { ...base, entityName: imported }
  if (series === 'shadow') return { ...base, $or: [{ entityName: shadow }, { 'actor.name': SHADOW_NIGHTLY_ACTOR }] }
  return { ...base, entityName: { $not: namePattern([ENTRY_NUMBER_PREFIX, SHADOW_ENTRY_NUMBER_PREFIX]) }, 'actor.name': { $ne: SHADOW_NIGHTLY_ACTOR } }
}

/**
 * The list's condition for the values the type filter sends: a plain type (and its synonyms), a kind, or both, any of
 * which an entry may meet. Null when none is sent. A value that is no kind the catalog knows is a plain type, which
 * no entry carries.
 */
export async function auditTypeFilter(orgId: string, values: readonly string[]): Promise<Record<string, unknown> | null> {
  if (!values.length) return null
  const plain: string[] = []
  const documents: Array<{ kind: AuditDocumentKind; draft: boolean }> = []
  const conditions: Array<Promise<Record<string, unknown>>> = []
  const read = prefixReader(orgId)

  for (const value of values) {
    const parts = auditKindOf(value)
    const document = parts?.entityType === AUDIT_DOCUMENT_ENTITY ? documentKindOf(parts.kind) : undefined
    const order = parts ? orderKindOf(parts.entityType, parts.kind) : undefined
    const series = parts?.entityType === AUDIT_JOURNAL_ENTITY ? journalSeriesOf(parts.kind) : null
    if (parts && document) documents.push({ kind: document, draft: parts.draft })
    else if (parts && order) {
      conditions.push(draftPrefixes(orgId, registryGroup(order.group), read).then(p => {
        const name = byName(p, parts.draft)
        return name ? { entityType: order.entityType, ...name } : NOTHING
      }))
    } else if (parts && series && !parts.draft) conditions.push(Promise.resolve(journalCondition(series)))
    else plain.push(...auditTypesOf(value))
  }

  if (documents.length) {
    const ids = await documentIds(orgId, [...new Set(documents.map(d => d.kind))])
    for (const { kind, draft } of documents) {
      conditions.push(draftPrefixes(orgId, groupOfDocument(kind), read).then(p => {
        const name = byName(p, draft)
        return name ? { entityType: AUDIT_DOCUMENT_ENTITY, entityId: { $in: ids.get(kind.kind) ?? [] }, ...name } : NOTHING
      }))
    }
  }

  const all = await Promise.all(conditions)
  const uniquePlain = [...new Set(plain)]
  if (uniquePlain.length) all.unshift({ entityType: uniquePlain.length === 1 ? uniquePlain[0] : { $in: uniquePlain } })
  return all.length === 1 ? all[0]! : { $or: all }
}

/** How the object search reads a kind: its entity type, what narrows that type's records, and the fields it searches. */
export interface KindSearch {
  entityType: string
  filter: Record<string, unknown>
  fields?: string[]
}

/** The object search narrowed to a kind (`searchEntitiesByType`); null for a plain type. */
export function kindSearch(value: string): KindSearch | null {
  const parts = auditKindOf(value)
  if (!parts) return null
  const document = parts.entityType === AUDIT_DOCUMENT_ENTITY ? documentKindOf(parts.kind) : undefined
  // A draft kind's record is found by the number it had as a draft too.
  if (document) return { entityType: AUDIT_DOCUMENT_ENTITY, filter: documentFilter(document), fields: ['invoiceNumber', 'draftNumber'] }
  if (orderKindOf(parts.entityType, parts.kind)) return { entityType: parts.entityType, filter: {}, fields: ['orderNumber', 'draftNumber'] }
  const series = parts.entityType === AUDIT_JOURNAL_ENTITY ? journalSeriesOf(parts.kind) : null
  if (!series) return null
  const own = JOURNAL_PREFIX[series]
  const filter = own
    ? { entryNumber: namePattern([own]) }
    : { entryNumber: { $not: namePattern([ENTRY_NUMBER_PREFIX, SHADOW_ENTRY_NUMBER_PREFIX]) } }
  return { entityType: AUDIT_JOURNAL_ENTITY, filter }
}
