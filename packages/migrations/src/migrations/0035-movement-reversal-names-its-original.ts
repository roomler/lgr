import type { Migration, MigrationContext } from '../types.js'

type Db = MigrationContext['db']

/**
 * A reverted movement's reversal entry names the entry it reverses (#1467).
 *
 * From #1467 every reversal `createReversalEntry` makes carries `reverses`, the entry it undoes: its original's void
 * takes it with it, it is posted only after its original, and its lines are not edited. A movement's reversal entry made
 * before carries no such field, and a held one lost its only link (`heldBack.originalId`) when it was posted. So its
 * original could be voided, or deleted as a draft, with the reversal left standing, undoing in the books what is in
 * none (a receipt reverted: inventory 0, then −10).
 *
 * The link is read from the movements, never from a description (`postings/post-entries.ts#postMovementReversal`): a
 * reversal movement `M` (`reversalOf` the original movement `O`) holds its entry in `journalEntryId`, and that entry `R`
 * was made by `createMovementReversalEntry` from `O`'s entry `E`: `O.journalEntryId`, or the entry keyed
 * `stock.movement.confirmed:<O>` when `O` holds none. `R` is taken only when all of these hold:
 * - `R` is in `M`'s org, made for `M` (`sourceId` is `M`), not voided, and names nothing yet (`reverses` missing);
 * - `E` is in the same org and is not `R`;
 * - their totals are equal (a reversal is its original's lines, swapped).
 * Anything else is left as it is, and counted as such in the log.
 *
 * On this node's orgs only (`orgFilter`, on the movements and on every entry read or written). It only sets
 * `reverses`, conditional on its still being missing: idempotent, and expand only, as the release before reads no such
 * field. Undo: unset `reverses` on the entries the log line names.
 */

const ACTOR = 'migration 0035-movement-reversal-names-its-original'
const VALUATION_KEY = 'stock.movement.confirmed:'

interface Link {
  orgId: unknown
  reversalId: unknown
  reversalNumber: string
  originalId: unknown
  originalNumber: string
}

/** `filter` within this node's orgs: `orgFilter` names `orgId` too, so the two are joined, never merged. */
const homeOnly = (orgFilter: Record<string, unknown>, filter: Record<string, unknown>) => ({ $and: [orgFilter, filter] })

async function plan(db: Db, orgFilter: Record<string, unknown>): Promise<{ links: Link[]; skipped: number }> {
  const movements: any[] = await db.collection('stockmovements').find(
    { ...orgFilter, reversalOf: { $type: 'objectId' }, journalEntryId: { $type: 'objectId' } },
    { projection: { orgId: 1, reversalOf: 1, journalEntryId: 1 } },
  ).toArray()
  const links: Link[] = []
  let skipped = 0
  for (const m of movements) {
    const reversal: any = await db.collection('journalentries').findOne(
      homeOnly(orgFilter, { _id: m.journalEntryId, orgId: m.orgId, sourceId: m._id, status: { $ne: 'voided' }, reverses: { $exists: false } }),
      { projection: { entryNumber: 1, totalDebit: 1, totalCredit: 1 } },
    )
    if (!reversal) continue
    const original: any = await db.collection('stockmovements').findOne(homeOnly(orgFilter, { _id: m.reversalOf, orgId: m.orgId }), { projection: { journalEntryId: 1 } })
    const byId = original?.journalEntryId
      ? { _id: original.journalEntryId }
      : original ? { postingKey: `${VALUATION_KEY}${String(original._id)}` } : null
    const entry: any = byId && await db.collection('journalentries').findOne(
      homeOnly(orgFilter, { ...byId, orgId: m.orgId }),
      { projection: { entryNumber: 1, totalDebit: 1, totalCredit: 1 } },
    )
    const mirrors = entry && String(entry._id) !== String(reversal._id)
      && Math.abs(Number(entry.totalDebit) - Number(reversal.totalDebit)) < 0.005
      && Math.abs(Number(entry.totalCredit) - Number(reversal.totalCredit)) < 0.005
    if (!mirrors) {
      skipped++
      continue
    }
    links.push({ orgId: m.orgId, reversalId: reversal._id, reversalNumber: reversal.entryNumber, originalId: entry._id, originalNumber: entry.entryNumber })
  }
  return { links, skipped }
}

export const movementReversalNamesItsOriginal: Migration = {
  id: '0035-movement-reversal-names-its-original',
  description: 'A reverted movement\'s reversal entry made before #1467 names the entry it reverses (`reverses`), read from the movements: its original\'s void takes it with it, and it is posted only after it (#1467)',
  async preview({ db, orgFilter }: MigrationContext) {
    const { links, skipped } = await plan(db, orgFilter)
    return [
      `reversal entries to link: ${links.length}; left as they are (no entry of the original found, or totals that differ): ${skipped}`,
      ...links.map(l => `${l.reversalNumber} reverses ${l.originalNumber} (org ${String(l.orgId)})`),
    ]
  },
  async up({ db, log, orgFilter }) {
    const { links, skipped } = await plan(db, orgFilter)
    let linked = 0
    for (const l of links) {
      // The filter says it again: only what still names nothing, whatever was read above.
      const r = await db.collection('journalentries').updateOne(
        homeOnly(orgFilter, { _id: l.reversalId, orgId: l.orgId, reverses: { $exists: false } }),
        { $set: { reverses: l.originalId } },
      )
      if (!r.modifiedCount) continue
      linked++
      log(`${ACTOR}: ${l.reversalNumber} (${String(l.reversalId)}) reverses ${l.originalNumber} (${String(l.originalId)}); undo: unset reverses`)
    }
    log(`reversal entries linked to their originals: ${linked} of ${links.length}; left as they are: ${skipped}`)
  },
}
