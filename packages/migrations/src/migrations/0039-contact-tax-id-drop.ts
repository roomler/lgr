import type { Migration, MigrationContext } from '../types.js'

type Db = MigrationContext['db']

/**
 * `taxId` leaves the contacts, with its search mirror `taxIdLower` and its index (#1588). `0038-contact-tax-number` put
 * the number in `taxNumber`, and nothing reads `taxId` since.
 *
 * On this node's orgs (`orgFilter`). First, a contact that holds only `taxId`, made by the release before after 0038
 * ran, gets it as its `taxNumber`. ⚠ Only where `taxNumber` is empty: a person may have corrected the number since, and
 * the old field does not outvote them. A `taxId` that names another number than the `taxNumber` kept is said in the log.
 * The index is the collection's, whatever the org.
 *
 * ⚠ A contract step: the release before prints the ЕИК from `taxId`, so this runs only once that release is gone. Undo,
 * for going back to it: set `taxId` and `taxIdLower` from `taxNumber` on every contact; that release's start builds the
 * index again.
 *
 * Idempotent: a second run finds no such field and no such index.
 */

const INDEX = 'orgId_1_taxId_1'
const FIELDS = { $or: [{ taxId: { $exists: true } }, { taxIdLower: { $exists: true } }] }
const EMPTY = { $in: [null, ''] }
const only = (orgFilter: Record<string, unknown>) => ({ ...orgFilter, taxId: { $exists: true, $nin: [null, ''] }, taxNumber: EMPTY })
const bare = (v: unknown) => String(v ?? '').toUpperCase().replace(/[^\p{L}\p{N}]/gu, '').replace(/^BG(?=\d+$)/, '')

async function hasIndex(db: Db): Promise<boolean> {
  const there = await db.listCollections({ name: 'contacts' }, { nameOnly: true }).toArray()
  if (!there.length) return false
  return (await db.collection('contacts').indexes()).some((i: { name?: string }) => i.name === INDEX)
}

/** What a dropped `taxId` said that the kept `taxNumber` does not. */
async function otherNumbers(db: Db, orgFilter: Record<string, unknown>): Promise<string[]> {
  const out: string[] = []
  const rows = db.collection('contacts').find(
    { ...orgFilter, taxId: { $exists: true, $nin: [null, ''] }, taxNumber: { $exists: true, $nin: [null, ''] }, $expr: { $ne: ['$taxId', '$taxNumber'] } },
    { projection: { orgId: 1, taxId: 1, taxNumber: 1 } },
  )
  for await (const c of rows) {
    if (bare(c.taxId) !== bare(c.taxNumber)) out.push(`${String(c._id)} (org ${String(c.orgId)}): taxId „${c.taxId}" goes, taxNumber „${c.taxNumber}" stays`)
  }
  return out
}

export const contactTaxIdDrop: Migration = {
  id: '0039-contact-tax-id-drop',
  description: 'The contacts\' taxId, its search mirror and its index go: the number is taxNumber (#1588)',
  async preview({ db, orgFilter }: MigrationContext) {
    const contacts = db.collection('contacts')
    return [
      `contacts that lose taxId: ${await contacts.countDocuments({ $and: [orgFilter, FIELDS] })}; first filled from it: ${await contacts.countDocuments(only(orgFilter))}`,
      ...await otherNumbers(db, orgFilter),
      `the index ${INDEX}: ${await hasIndex(db) ? 'would be dropped' : 'not there'}`,
    ]
  },
  async up({ db, log, orgFilter }) {
    const contacts = db.collection('contacts')
    const filled = await contacts.updateMany(only(orgFilter), [{ $set: { taxNumber: { $trim: { input: { $toString: '$taxId' } } } } }])
    for (const line of await otherNumbers(db, orgFilter)) log(line)
    const dropped = await contacts.updateMany({ $and: [orgFilter, FIELDS] }, { $unset: { taxId: '', taxIdLower: '' } })
    log(`contacts that lost taxId: ${dropped.modifiedCount}; filled from it first: ${filled.modifiedCount}`)
    if (await hasIndex(db)) {
      await contacts.dropIndex(INDEX)
      log(`contacts: the index ${INDEX} dropped`)
    }
  },
}
