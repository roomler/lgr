import { calendarDate, knownTimeZone, BULGARIAN_TIME_ZONE } from 'services/biz/local-day'
import type { Migration, MigrationContext } from '../types.js'

type Db = MigrationContext['db']

/**
 * A document's `issueDate` is a day (#1355).
 *
 * Every document but a till one keeps its issue date as 00:00 UTC of its day, as the forms send it, and a list
 * filtered to a day reads it so: `to` is that day's 00:00 UTC (`document-list.ts#listFilter`). Five writers stamped
 * the moment instead (`new Date()`): an invoice converted from a quote, an invoice from a reservation, a number
 * clash's drafts, a supplier order from products or from an internal order. So regal-sf's INV-2000130766, converted
 * from a proforma at 13:47 UTC on 15.12.2026, was missing from the list filtered 15.12–15.12. From this release they
 * write the org's day (`services/biz/org-day.ts#orgToday`); this puts right what they wrote, and seeded documents
 * kept at Sofia midnight (22:00 or 23:00 UTC, the day before in UTC).
 *
 * In every org of this node (`orgFilter`): each invoice that is not a till document ({@link MOMENT_TYPES}: a till
 * sale, its storno, a payment's receipt and its storno keep the moment of sale, and their lists count them in the
 * org's days) and each supplier order, whose `issueDate` is not 00:00 UTC, takes the day it falls on in the org's time
 * zone (`Org.settings.timezone`, Bulgarian time otherwise). Each write is conditional on the date as the plan read it.
 *
 * Idempotent and convergent: a second run finds nothing, and a date the release before writes meanwhile is taken like
 * the rest. Not a contract step: the release before reads a day as it always did. Rollback: the log names every
 * document with its date before and after.
 */

/** The till's documents: they keep the moment of sale. Named here, not imported: a released file never changes. */
const MOMENT_TYPES = ['cash_sale', 'cash_storno', 'payment_receipt', 'payment_storno']

const COLLECTIONS: { name: string; filter: Record<string, unknown>; number: string }[] = [
  { name: 'invoices', filter: { type: { $nin: MOMENT_TYPES } }, number: 'invoiceNumber' },
  { name: 'orders', filter: {}, number: 'orderNumber' },
]

const NAMED_PER_ORG = 50

interface Change {
  collection: string
  _id: unknown
  orgId: unknown
  number?: string
  from: Date
  to: Date
}

async function plan(db: Db, orgFilter: Record<string, unknown>): Promise<Change[]> {
  const rows: { collection: string; doc: any }[] = []
  for (const c of COLLECTIONS) {
    const docs = await db.collection(c.name).find(
      {
        ...orgFilter,
        ...c.filter,
        issueDate: { $type: 'date' },
        $expr: { $ne: [{ $dateToString: { date: '$issueDate', format: '%H:%M:%S.%L' } }, '00:00:00.000'] },
      },
      { projection: { orgId: 1, issueDate: 1, [c.number]: 1 } },
    ).sort({ orgId: 1, issueDate: 1 }).toArray()
    for (const doc of docs) rows.push({ collection: c.name, doc: { ...doc, number: doc[c.number] } })
  }
  if (!rows.length) return []
  const orgIds = [...new Map(rows.map(r => [String(r.doc.orgId), r.doc.orgId])).values()]
  const orgs = await db.collection('orgs').find({ _id: { $in: orgIds } }, { projection: { 'settings.timezone': 1 } }).toArray()
  const zone = new Map<string, string>(orgs.map((o: any) => [String(o._id), knownTimeZone(o.settings?.timezone) ?? BULGARIAN_TIME_ZONE]))
  return rows.map(({ collection, doc }) => ({
    collection,
    _id: doc._id,
    orgId: doc.orgId,
    number: doc.number,
    from: doc.issueDate,
    to: calendarDate(doc.issueDate, zone.get(String(doc.orgId)) ?? BULGARIAN_TIME_ZONE),
  }))
}

/** A line per org, then a line per document, up to {@link NAMED_PER_ORG} of an org's. */
async function listChanges(db: Db, changes: Change[]): Promise<string[]> {
  const slugs = new Map<string, string>()
  const ids = [...new Map(changes.map(c => [String(c.orgId), c.orgId])).values()]
  for (const o of await db.collection('orgs').find({ _id: { $in: ids } }, { projection: { slug: 1 } }).toArray()) slugs.set(String(o._id), String(o.slug ?? o._id))
  const byOrg = new Map<string, Change[]>()
  for (const c of changes) byOrg.set(String(c.orgId), [...(byOrg.get(String(c.orgId)) ?? []), c])
  const lines: string[] = []
  for (const [orgId, list] of byOrg) {
    lines.push(`${slugs.get(orgId) ?? orgId}: ${list.length} issue date(s) become their day`)
    for (const c of list.slice(0, NAMED_PER_ORG)) {
      lines.push(`  ${c.collection} ${c.number ?? c._id}: ${c.from.toISOString()} → ${c.to.toISOString().slice(0, 10)}`)
    }
    if (list.length > NAMED_PER_ORG) lines.push(`  … and ${list.length - NAMED_PER_ORG} more`)
  }
  return lines
}

export const issueDateIsADay: Migration = {
  id: '0032-issue-date-is-a-day',
  description: "A document's issueDate is its day (00:00 UTC), as a list filtered to that day reads it: the invoices and orders a server path stamped with the moment take the day it fell on in the org's time zone",
  async preview({ db, orgFilter }: MigrationContext) {
    const changes = await plan(db, orgFilter)
    return changes.length ? listChanges(db, changes) : ['nothing to change']
  },
  async up({ db, log, orgFilter }) {
    const changes = await plan(db, orgFilter)
    let written = 0
    for (const c of COLLECTIONS) {
      const mine = changes.filter(x => x.collection === c.name)
      for (let i = 0; i < mine.length; i += 500) {
        const r = await db.collection(c.name).bulkWrite(
          mine.slice(i, i + 500).map(x => ({
            updateOne: { filter: { _id: x._id, orgId: x.orgId, issueDate: x.from }, update: { $set: { issueDate: x.to } } },
          })),
          { ordered: false },
        )
        written += r.modifiedCount
      }
    }
    if (changes.length) for (const line of await listChanges(db, changes)) log(line)
    log(`issue dates that became their day: ${written} of ${changes.length}`)
  },
}
