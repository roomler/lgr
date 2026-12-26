import type { Model } from 'mongoose'
import { Contact, InternalOrder, Invoice, Order, Reservation, StockMovement } from 'db/models'
import { QUOTE_TYPES } from 'config/constants'
import type { CapabilityId } from 'config/access'
import {
  LOOKUP_LIMIT, beginsWith, containsPattern, lookupNumber, lookupSpellings, prefixPattern,
  type LookupAnswer, type LookupFamily, type LookupMatch,
} from 'config/document-lookup'
import { can, type AccessCaller } from './access/evaluate.js'
import { TILL_DOCUMENT_TYPES } from './cash-register/pos-union.js'
import { originOf } from './cash-register/journal.service.js'

/**
 * FR-31.22 (#796, slice B5) — jump to a document by its number.
 *
 * One read over the documents a number names: the invoices of every type, supplier orders (`Order`), customer orders
 * (`InternalOrder`), reservations and stock movements. The number matches exactly first: the document's number, or the
 * draft number an issued invoice or order had (`draftNumber`). Only when nothing matches exactly is it taken as a part
 * of a number, anywhere in it and in any case (owner, 2026-12-13), and then at most `LOOKUP_LIMIT` documents are
 * listed: those that begin with it, then the rest, each newest first. A draft number is found only whole.
 *
 * A family is searched only when the caller may open its page (`FAMILY_CAPS`, the capabilities of
 * `config/access/pages.ts`): a document the caller may not read is never found, so the lookup reveals nothing a list
 * would not. The invoices are split as the partitions split them (`config/access/partition.ts`), with the till's
 * documents on their own, since they open in the cash-register journal.
 *
 * ⚠ Every query reads through an index on the number (FR-31.22's last clause, `integration/document-lookup.flow`):
 * the unique `{ orgId, <number> }` keys, `Invoice { orgId, direction, invoiceNumber }`, and the partial
 * `{ orgId, draftNumber }` of invoices and orders. A spelling is an exact value or an anchored prefix, both of which
 * an index reads as a range. The part inside a number (`containsPattern`) is no range: the query names the org (and the
 * side), so the database reads the org's stretch of the number index, matches the pattern on its keys and fetches only
 * the documents that match, highest numbers first, stopping at the limit. The one field it names outside the index is
 * an invoice's `type`, for a role that reads some kinds only: checked on the documents whose number matched.
 */

/** What opens each family's page: the page's own capability (`config/access/pages.ts`). */
const FAMILY_CAPS: Readonly<Record<LookupFamily, readonly CapabilityId[]>> = {
  sales: ['sales-docs.view'],
  proforma: ['proforma.view'],
  bill: ['bills.view'],
  cash: ['cash-sales.view'],
  supplierOrder: ['orders.view', 'orders.browse'],
  customerOrder: ['orders.view'],
  reservation: ['orders.view'],
  movement: ['movements.view'],
}

/** The families this caller may open. */
export function lookupFamilies(user: AccessCaller | null | undefined): Set<LookupFamily> {
  const out = new Set<LookupFamily>()
  for (const [family, caps] of Object.entries(FAMILY_CAPS) as Array<[LookupFamily, readonly CapabilityId[]]>) {
    if (can(user, caps)) out.add(family)
  }
  return out
}

const CASH_TYPES: readonly string[] = TILL_DOCUMENT_TYPES
const QUOTES: readonly string[] = QUOTE_TYPES

/** The family of an invoice: incoming is a bill, then a quote, then a till document, and the rest are sales documents. */
export function invoiceFamily(doc: { direction?: string | null; type?: string | null }): LookupFamily {
  if (doc.direction === 'incoming') return 'bill'
  if (QUOTES.includes(String(doc.type))) return 'proforma'
  if (CASH_TYPES.includes(String(doc.type))) return 'cash'
  return 'sales'
}

/**
 * The outgoing invoices this caller may find, as a filter on `type`: `{}` for all of them, null for none. With the
 * sales documents among them it names what is left out (the sales documents are "every other type").
 */
function outgoingTypes(families: Set<LookupFamily>): Record<string, unknown> | null {
  const typesOf: Record<'proforma' | 'cash', readonly string[]> = { proforma: QUOTES, cash: CASH_TYPES }
  const sales = families.has('sales')
  const shown = (['proforma', 'cash'] as const).filter(f => families.has(f))
  if (!sales && !shown.length) return null
  if (sales && shown.length === 2) return {}
  if (sales) return { type: { $nin: (['proforma', 'cash'] as const).filter(f => !families.has(f)).flatMap(f => typesOf[f]) } }
  return { type: { $in: shown.flatMap(f => typesOf[f]) } }
}

interface Row {
  _id: unknown
  [field: string]: unknown
}

/** A condition on a number: `{ $in: [...] }` of values or anchored patterns, or one pattern (`containsPattern`). */
type NumberCond = Record<string, unknown> | RegExp

/**
 * One indexed query: the org, the number condition on one field, the family's own filter. The highest numbers first,
 * read backwards along the index: when more match than are kept, the newest of a series are the ones kept.
 */
async function rows(model: Model<any>, orgId: string, field: string, cond: NumberCond, extra: Record<string, unknown>, limit: number): Promise<Row[]> {
  // A draft number is kept by few documents: its index is partial, and the query states the index's condition.
  const onField = field === 'draftNumber' && !(cond instanceof RegExp) ? { $exists: true, ...cond } : cond
  return model.find({ orgId, ...extra, [field]: onField }).sort({ [field]: -1 }).limit(limit).lean<Row[]>().exec()
}

const str = (v: unknown): string | undefined => (v === undefined || v === null || v === '' ? undefined : String(v))
const iso = (v: unknown): string | undefined => {
  if (!v) return undefined
  const d = v instanceof Date ? v : new Date(String(v))
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
}

interface Found {
  match: LookupMatch
  contactId?: string
}

/**
 * Every document whose number meets `cond`, up to `limit` per query, of the families given. With `drafts`, an invoice's
 * or an order's draft number too: only an exact number names a draft (owner, 2026-12-13).
 */
async function search(orgId: string, families: Set<LookupFamily>, cond: NumberCond, limit: number, drafts: boolean): Promise<Found[]> {
  const out: Found[] = []
  const viaDraft = (row: Row, field: string) => (field === 'draftNumber' ? { draftNumber: str(row.draftNumber) } : {})
  const fieldsOf = (number: string) => (drafts ? [number, 'draftNumber'] : [number])
  const jobs: Array<Promise<void>> = []

  // Invoices, one side at a time, so each query reads `{ orgId, direction, invoiceNumber }`.
  const sides: Array<[string, Record<string, unknown>]> = []
  if (families.has('bill')) sides.push(['incoming', {}])
  const outgoing = outgoingTypes(families)
  if (outgoing) sides.push(['outgoing', outgoing])
  for (const [direction, types] of sides) {
    for (const field of fieldsOf('invoiceNumber')) {
      jobs.push(rows(Invoice, orgId, field, cond, { direction, ...types }, limit).then(found => {
        for (const r of found) {
          const family = invoiceFamily({ direction: str(r.direction), type: str(r.type) })
          out.push({
            contactId: str(r.contactId),
            match: {
              family, id: String(r._id), number: String(r.invoiceNumber ?? ''), type: str(r.type), status: str(r.status),
              date: iso(r.issueDate), ...viaDraft(r, field), ...(family === 'cash' ? { origin: originOf(r) } : {}),
            },
          })
        }
      }))
    }
  }

  const orderFamilies: Array<[LookupFamily, Model<any>]> = [['supplierOrder', Order], ['customerOrder', InternalOrder]]
  for (const [family, model] of orderFamilies) {
    if (!families.has(family)) continue
    for (const field of fieldsOf('orderNumber')) {
      jobs.push(rows(model, orgId, field, cond, {}, limit).then(found => {
        for (const r of found) {
          // A supplier order names its suppliers per group; the first one stands for it, as on its list.
          const groups = Array.isArray(r.supplierGroups) ? (r.supplierGroups as Array<{ supplierId?: unknown }>) : []
          out.push({
            contactId: str(family === 'supplierOrder' ? groups[0]?.supplierId : r.contactId),
            match: { family, id: String(r._id), number: String(r.orderNumber ?? ''), status: str(r.status), date: iso(r.issueDate), ...viaDraft(r, field) },
          })
        }
      }))
    }
  }

  if (families.has('reservation')) {
    jobs.push(rows(Reservation, orgId, 'reservationNumber', cond, {}, limit).then(found => {
      for (const r of found) {
        out.push({
          contactId: str(r.contactId),
          match: { family: 'reservation', id: String(r._id), number: String(r.reservationNumber ?? ''), status: str(r.status), date: iso(r.createdAt) },
        })
      }
    }))
  }

  if (families.has('movement')) {
    jobs.push(rows(StockMovement, orgId, 'movementNumber', cond, {}, limit).then(found => {
      for (const r of found) {
        out.push({
          contactId: str(r.contactId),
          match: { family: 'movement', id: String(r._id), number: String(r.movementNumber ?? ''), type: str(r.type), status: str(r.status), date: iso(r.date) },
        })
      }
    }))
  }

  await Promise.all(jobs)
  return out
}

/** The contacts' names, read in the org (S-35: a stored id is resolved inside its own org only). */
async function contactNames(orgId: string, ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)]
  if (!unique.length) return new Map()
  const found = await Contact.find({ _id: { $in: unique }, orgId }, { companyName: 1, firstName: 1, lastName: 1 })
    .lean<Array<{ _id: unknown; companyName?: string; firstName?: string; lastName?: string }>>().exec()
  return new Map(found.map(c => [String(c._id), c.companyName || [c.firstName, c.lastName].filter(Boolean).join(' ')]))
}

/** What an invoice is, as a match says it: its family, its type and, for a till document, its origin (`documentRoute`). */
export function invoiceKind(doc: Readonly<Record<string, unknown>>): Pick<LookupMatch, 'family' | 'type' | 'origin'> {
  const family = invoiceFamily({ direction: str(doc.direction), type: str(doc.type) })
  const type = str(doc.type)
  return { family, ...(type ? { type } : {}), ...(family === 'cash' ? { origin: originOf(doc) } : {}) }
}

/**
 * The documents several numbers name EXACTLY, for this caller: each number as `lookupDocuments` matches it first (the
 * document's number, as typed or in capitals, or the draft number an issued one had), never as the start of one. The
 * audit page's search by numbers finds a record's entries by the ids this resolves (`audit-log-search.ts`): an issued
 * invoice's entries from before its issue name its draft number.
 */
export async function resolveDocumentNumbers(orgId: string, user: AccessCaller | null | undefined, raw: readonly string[]): Promise<LookupMatch[]> {
  const families = lookupFamilies(user)
  const spellings = [...new Set(raw.map(lookupNumber).filter(Boolean).flatMap(lookupSpellings))]
  if (!spellings.length || !families.size) return []
  // A number is unique in its series: a few documents per spelling at most (a number and another's draft number).
  const found = await search(orgId, families, { $in: spellings }, spellings.length * 2, true)
  const seen = new Set<string>()
  return found.map(f => f.match).filter(m => {
    const key = `${m.family}:${m.id}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * The order of the list (owner, 2026-12-13): the numbers that begin with what was asked, then those that only contain
 * it; inside each, newest first (the match's date, a match without one last), then the higher number, the later of one
 * day.
 */
function byRank(asked: string): (a: Found, b: Found) => number {
  const rest = (m: LookupMatch) => (beginsWith(m.draftNumber ?? m.number, asked) ? 0 : 1)
  return (a, b) => rest(a.match) - rest(b.match)
    || cmp(b.match.date ?? '', a.match.date ?? '')
    || cmp(b.match.number, a.match.number)
    || cmp(a.match.family, b.match.family)
}

/** The documents a number names, for this caller. */
export async function lookupDocuments(orgId: string, user: AccessCaller | null | undefined, raw: unknown): Promise<LookupAnswer> {
  const number = lookupNumber(raw)
  const families = lookupFamilies(user)
  if (!number || !families.size) return { number, exact: true, matches: [], more: false }
  const spellings = lookupSpellings(number)

  // Each query keeps one more than is listed: when none of them is full, every match was read, and `more` is exact.
  let exact = true
  let found = await search(orgId, families, { $in: spellings }, LOOKUP_LIMIT + 1, true)
  if (!found.length) {
    exact = false
    // Those that begin with it are asked on their own, along the index's range: the highest numbers that contain it may
    // hold none of them, and they come first.
    const [begin, inside] = await Promise.all([
      search(orgId, families, { $in: spellings.map(prefixPattern) }, LOOKUP_LIMIT + 1, false),
      search(orgId, families, containsPattern(number), LOOKUP_LIMIT + 1, false),
    ])
    found = [...begin, ...inside]
  }

  // A document found twice (by its number and by its draft number, or as beginning with it and containing it) is one.
  const seen = new Set<string>()
  const unique = found.filter(f => {
    const key = `${f.match.family}:${f.match.id}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  unique.sort(byRank(number))
  const listed = unique.slice(0, LOOKUP_LIMIT)
  const names = await contactNames(orgId, listed.flatMap(f => (f.contactId ? [f.contactId] : [])))
  const matches = listed.map(f => {
    const contactName = f.contactId ? names.get(f.contactId) : undefined
    return contactName ? { ...f.match, contactName } : f.match
  })
  return { number, exact, matches, more: unique.length > LOOKUP_LIMIT }
}
