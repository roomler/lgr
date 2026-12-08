import type { Migration, MigrationContext } from '../types.js'

type Db = MigrationContext['db']

/**
 * A register receipt names its document's party (owner, 2026-12-08).
 *
 * The fiscal receipt of a payment on an invoice or a debit note (`payment_receipt`, `register.paidInvoiceId`) and the
 * storno of a refund on a credit note (`payment_storno`, `register.refundOf`) copy their document's contact when they
 * are made, and nothing wrote it again. The slip handed over names nobody: whom it was for lives only in this record.
 * So an invoice moved to another contact left its receipts naming the old one. On regal-pz that was a deleted contact,
 * and the receipt alone kept it from being deleted for good. From this release every save of a document carries its
 * party onto its receipts as well (`services/biz/document/movement-party.ts#carryPartyToReceipts`); this puts right
 * what is already there, by the same rule. It is 0026 for receipts.
 *
 * In every org of this node (`orgFilter`), each receipt whose document is a document of its org that names a contact,
 * and which names another contact or none, takes the document's. Every receipt, voided ones too: a voided one still
 * names a contact.
 *
 * Each write is conditional on the receipt's link and party as the plan read them. Idempotent and convergent: a second
 * run finds nothing, and a receipt the release before leaves behind meanwhile is taken like the rest. Not a contract
 * step: it removes nothing, and the release before reads `contactId` as it always did. Rollback: the dry run and the
 * run's log name every receipt with its party before and after.
 */

interface Change {
  _id: unknown
  orgId: unknown
  type: string
  /** The document it pays or refunds. */
  docId: unknown
  receiptNumber?: string
  docNumber?: string
  /** What the receipt names now: another contact, or nothing. */
  from: unknown
  /** The document's party. */
  to: unknown
}

/** A receipt's type and the field that names its document (`payment-receipt.service.ts#ofDocument`). */
const LINKS: Record<string, string> = { payment_receipt: 'paidInvoiceId', payment_storno: 'refundOf' }

const NAMED_PER_ORG = 50

async function plan(db: Db, orgFilter: Record<string, unknown>): Promise<Change[]> {
  const rows: Change[] = await db.collection('invoices').aggregate([
    { $match: { ...orgFilter, type: { $in: Object.keys(LINKS) } } },
    {
      $addFields: {
        docId: { $cond: [{ $eq: ['$type', 'payment_storno'] }, '$register.refundOf', '$register.paidInvoiceId'] },
      },
    },
    { $match: { docId: { $type: 'objectId' } } },
    {
      $lookup: {
        from: 'invoices', localField: 'docId', foreignField: '_id', as: 'doc',
        pipeline: [{ $project: { orgId: 1, contactId: 1, invoiceNumber: 1 } }],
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
        _id: 1, orgId: 1, type: 1, docId: 1, receiptNumber: '$invoiceNumber', docNumber: '$doc.invoiceNumber',
        from: { $ifNull: ['$contactId', null] }, to: '$doc.contactId',
      },
    },
    { $sort: { orgId: 1, receiptNumber: 1 } },
  ]).toArray()
  return rows
}

/** The orgs' slugs and the contacts' names, for the log: an id where there is no name. */
async function names(db: Db, changes: Change[]): Promise<{ org: (id: unknown) => string; contact: (id: unknown) => string }> {
  const contactIds = [...new Map(changes.flatMap(c => [c.from, c.to]).filter(Boolean).map(id => [String(id), id])).values()]
  const orgs = new Map<string, string>()
  const contacts = new Map<string, string>()
  if (changes.length) {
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

/** A line per org, then a line per receipt, up to {@link NAMED_PER_ORG} of an org's. */
function listChanges(changes: Change[], n: Awaited<ReturnType<typeof names>>): string[] {
  const byOrg = new Map<string, Change[]>()
  for (const c of changes) byOrg.set(String(c.orgId), [...(byOrg.get(String(c.orgId)) ?? []), c])
  const lines: string[] = []
  for (const [orgId, list] of byOrg) {
    const moved = list.filter(c => c.from).length
    lines.push(`${n.org(orgId)}: ${list.length} receipt(s) take their document's party (${moved} named another, ${list.length - moved} nobody)`)
    for (const c of list.slice(0, NAMED_PER_ORG)) {
      lines.push(`  ${c.receiptNumber ?? c._id} of ${c.docNumber ?? c.docId}: ${n.contact(c.from)} → ${n.contact(c.to)}`)
    }
    if (list.length > NAMED_PER_ORG) lines.push(`  … and ${list.length - NAMED_PER_ORG} more`)
  }
  return lines
}

export const receiptPartyFollowsDocument: Migration = {
  id: '0027-receipt-party-follows-document',
  description: "A register receipt names its document's party: the payment receipts and stornos of an invoice or note moved to another contact take the document's",
  async preview({ db, orgFilter }: MigrationContext) {
    const changes = await plan(db, orgFilter)
    return changes.length ? listChanges(changes, await names(db, changes)) : ['nothing to change']
  },
  async up({ db, log, orgFilter }) {
    const changes = await plan(db, orgFilter)
    let written = 0
    for (let i = 0; i < changes.length; i += 500) {
      const r = await db.collection('invoices').bulkWrite(
        changes.slice(i, i + 500).map(c => ({
          updateOne: {
            filter: { _id: c._id, orgId: c.orgId, type: c.type, [`register.${LINKS[c.type]}`]: c.docId, contactId: c.from },
            update: { $set: { contactId: c.to } },
          },
        })),
        { ordered: false },
      )
      written += r.modifiedCount
    }
    if (changes.length) for (const line of listChanges(changes, await names(db, changes))) log(line)
    log(`receipts that took their document's party: ${written} of ${changes.length}`)
  },
}
