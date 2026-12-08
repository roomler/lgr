import type { Migration, MigrationContext } from '../types.js'

type Db = MigrationContext['db']

/**
 * A stock movement names its document's party (owner, 2026-12-08).
 *
 * Booking writes the document's contact onto each movement it makes, and a claim writes it onto each receipt or note
 * it takes that named nobody. Nothing wrote it again: an invoice or a bill moved to another contact on its form, or by
 * `scripts/repair-invoice-customer.ts`, left its movements naming the old one. On regal-pz that was a deleted contact
 * (INV-3000102219's dispatch SM-2026-03148), so the movement page, the ledgers and every report that reads a movement's
 * contact named a company the document no longer names, and a completed movement cannot be edited. Movements a script
 * booked for a document named nobody at all. From this release every save of a document carries its party
 * (`services/biz/document/movement-party.ts`); this puts right what is already there, by the same rule.
 *
 * In every org of this node (`orgFilter`), each movement whose `invoiceId` is a document of its org that names a
 * contact, and which names another contact or none, takes the document's. Except a movement the document was made
 * FROM (`stockSource.movementIds`) that names nobody: a claim names every receipt or note it takes, so such a one is a
 * correction an older import linked, nobody's delivery, and it stays nobody's.
 *
 * Each write is conditional on the movement's party and document as the plan read them. Idempotent and convergent: a
 * second run finds nothing, and a movement the release before leaves behind meanwhile is taken like the rest. Not a
 * contract step: it removes nothing, and the release before reads `contactId` as it always did. Rollback: the dry run
 * and the run's log name every movement with its party before and after.
 */

interface Change {
  _id: unknown
  orgId: unknown
  invoiceId: unknown
  movementNumber?: string
  invoiceNumber?: string
  /** What the movement names now: another contact, or nothing. */
  from: unknown
  /** The document's party. */
  to: unknown
}

const NAMED_PER_ORG = 50

async function plan(db: Db, orgFilter: Record<string, unknown>): Promise<Change[]> {
  const rows: any[] = await db.collection('stockmovements').aggregate([
    { $match: { ...orgFilter, invoiceId: { $type: 'objectId' } } },
    {
      $lookup: {
        from: 'invoices', localField: 'invoiceId', foreignField: '_id', as: 'doc',
        pipeline: [{ $project: { orgId: 1, contactId: 1, invoiceNumber: 1, madeFrom: { $ifNull: ['$stockSource.movementIds', []] } } }],
      },
    },
    { $unwind: '$doc' },
    {
      $match: {
        $expr: {
          $and: [
            { $eq: ['$doc.orgId', '$orgId'] },
            { $eq: [{ $type: '$doc.contactId' }, 'objectId'] },
            { $ne: ['$contactId', '$doc.contactId'] },
          ],
        },
      },
    },
    {
      $project: {
        orgId: 1, invoiceId: 1, movementNumber: 1, contactId: 1,
        to: '$doc.contactId', invoiceNumber: '$doc.invoiceNumber', madeFrom: { $in: ['$_id', '$doc.madeFrom'] },
      },
    },
    { $sort: { orgId: 1, movementNumber: 1 } },
  ]).toArray()
  return rows
    .filter(r => r.contactId || !r.madeFrom)
    .map(r => ({ _id: r._id, orgId: r.orgId, invoiceId: r.invoiceId, movementNumber: r.movementNumber, invoiceNumber: r.invoiceNumber, from: r.contactId ?? null, to: r.to }))
}

/** The orgs' slugs and the contacts' names, for the log: an id where there is no name. */
async function names(db: Db, changes: Change[]): Promise<{ org: (id: unknown) => string; contact: (id: unknown) => string }> {
  const orgIds = [...new Set(changes.map(c => String(c.orgId)))]
  const contactIds = [...new Map(changes.flatMap(c => [c.from, c.to]).filter(Boolean).map(id => [String(id), id])).values()]
  const orgs = new Map<string, string>()
  const contacts = new Map<string, string>()
  if (orgIds.length) {
    for (const o of await db.collection('orgs').find({}, { projection: { slug: 1 } }).toArray()) orgs.set(String(o._id), String(o.slug ?? o._id))
  }
  if (contactIds.length) {
    const rows = await db.collection('contacts').find({ _id: { $in: contactIds } }, { projection: { companyName: 1, firstName: 1, lastName: 1 } }).toArray()
    for (const c of rows) contacts.set(String(c._id), String(c.companyName || [c.firstName, c.lastName].filter(Boolean).join(' ') || c._id))
  }
  return {
    org: id => orgs.get(String(id)) ?? String(id),
    contact: id => (id ? `„${contacts.get(String(id)) ?? String(id)}"` : 'nobody'),
  }
}

/** A line per org, then a line per movement, up to {@link NAMED_PER_ORG} of an org's. */
function listChanges(changes: Change[], n: Awaited<ReturnType<typeof names>>): string[] {
  const byOrg = new Map<string, Change[]>()
  for (const c of changes) byOrg.set(String(c.orgId), [...(byOrg.get(String(c.orgId)) ?? []), c])
  const lines: string[] = []
  for (const [orgId, list] of byOrg) {
    const moved = list.filter(c => c.from).length
    lines.push(`${n.org(orgId)}: ${list.length} movement(s) take their document's party (${moved} named another, ${list.length - moved} nobody)`)
    for (const c of list.slice(0, NAMED_PER_ORG)) {
      lines.push(`  ${c.movementNumber ?? c._id} of ${c.invoiceNumber ?? c.invoiceId}: ${n.contact(c.from)} → ${n.contact(c.to)}`)
    }
    if (list.length > NAMED_PER_ORG) lines.push(`  … and ${list.length - NAMED_PER_ORG} more`)
  }
  return lines
}

export const movementPartyFollowsDocument: Migration = {
  id: '0026-movement-party-follows-document',
  description: "A stock movement names its document's party: the movements an invoice or bill moved to another contact left naming the old one (or none) take the document's",
  async preview({ db, orgFilter }: MigrationContext) {
    const changes = await plan(db, orgFilter)
    return changes.length ? listChanges(changes, await names(db, changes)) : ['nothing to change']
  },
  async up({ db, log, orgFilter }) {
    const changes = await plan(db, orgFilter)
    let written = 0
    for (let i = 0; i < changes.length; i += 500) {
      const r = await db.collection('stockmovements').bulkWrite(
        changes.slice(i, i + 500).map(c => ({
          updateOne: {
            filter: { _id: c._id, orgId: c.orgId, invoiceId: c.invoiceId, contactId: c.from },
            update: { $set: { contactId: c.to } },
          },
        })),
        { ordered: false },
      )
      written += r.modifiedCount
    }
    if (changes.length) for (const line of listChanges(changes, await names(db, changes))) log(line)
    log(`movements that took their document's party: ${written} of ${changes.length}`)
  },
}
