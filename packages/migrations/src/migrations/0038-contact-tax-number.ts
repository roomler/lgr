import type { Migration, MigrationContext } from '../types.js'

type Db = MigrationContext['db']

/**
 * A contact's company number (the ЕИК) is one field, `taxNumber` (#1588; owner, 2026-12-23).
 *
 * Two fields held it: the importers filled `taxId` and `taxNumber`, the form's look-up only `taxNumber`, and the prints,
 * the exports, the registers and the search read only `taxId`. From #1588 everything reads and writes `taxNumber`.
 *
 * This puts the number there, on this node's orgs only (`orgFilter`):
 * - a contact that holds only `taxId` gets it as its `taxNumber`;
 * - of two spellings of one number („201 575 963", „BG822003761") the digits;
 * - of two different numbers, the one the VAT number names, else the only one with a company's or a person's number of
 *   digits, else `taxNumber` stays.
 * A `taxNumber` that is changed (not filled) gets an audit entry with both values, and a line in the log.
 *
 * Expand only: `taxId` stays as it is, so the release before reads what it read. A contract step of a later release removes it.
 * Idempotent: a settled number is what the same rule gives again.
 */

const ACTOR = 'migration 0038-contact-tax-number'

const text = (v: unknown) => String(v ?? '').trim()
const bare = (v: unknown) => text(v).toUpperCase().replace(/[^\p{L}\p{N}]/gu, '').replace(/^BG(?=\d+$)/, '')
/** 9 and 13 digits: a company and its branch. 10: a person. */
const whole = (n: string) => /^(\d{9,10}|\d{13})$/.test(n)

export function settledNumber(c: { taxId?: unknown; taxNumber?: unknown; vatNumber?: unknown }): string {
  const id = text(c.taxId)
  const number = text(c.taxNumber)
  if (!id || !number || id === number) return number || id
  const [a, b] = [bare(id), bare(number)]
  if (a === b) return whole(b) ? b : number
  const vat = bare(c.vatNumber)
  if (vat && vat === b) return number
  if (vat && vat === a) return whole(a) ? a : id
  return whole(a) && !whole(b) ? a : number
}

interface Change { _id: unknown; orgId: unknown; name: string; taxId: string; before: unknown; after: string }

async function plan(db: Db, orgFilter: Record<string, unknown>): Promise<{ fills: Change[]; settles: Change[] }> {
  const fills: Change[] = []
  const settles: Change[] = []
  const rows = db.collection('contacts').find(
    { ...orgFilter, taxId: { $exists: true, $nin: [null, ''] }, $expr: { $ne: ['$taxId', '$taxNumber'] } },
    { projection: { orgId: 1, companyName: 1, firstName: 1, lastName: 1, taxId: 1, taxNumber: 1, vatNumber: 1 } },
  )
  for await (const c of rows) {
    const after = settledNumber(c)
    if (!after || after === c.taxNumber) continue
    const name = c.companyName || [c.firstName, c.lastName].filter(Boolean).join(' ')
    const change = { _id: c._id, orgId: c.orgId, name, taxId: String(c.taxId), before: c.taxNumber, after }
    ;(text(c.taxNumber) ? settles : fills).push(change)
  }
  return { fills, settles }
}

const said = (c: Change) => `${String(c._id)} (org ${String(c.orgId)}): taxId „${c.taxId}", taxNumber „${text(c.before)}" → „${c.after}"`

export const contactTaxNumber: Migration = {
  id: '0038-contact-tax-number',
  description: 'A contact\'s company number is its taxNumber: filled from taxId where it is empty, and settled where the two differ (#1588)',
  async preview({ db, orgFilter }: MigrationContext) {
    const { fills, settles } = await plan(db, orgFilter)
    return [`contacts whose taxNumber is filled from taxId: ${fills.length}; settled, the two differ: ${settles.length}`, ...settles.map(said)]
  },
  async up({ db, log, orgFilter }) {
    const { fills, settles } = await plan(db, orgFilter)
    // The filter says it again: only a contact whose number is still what was read above.
    const write = async (c: Change) => {
      const still = c.before === undefined ? { taxNumber: { $exists: false } } : { taxNumber: c.before }
      return (await db.collection('contacts').updateOne({ _id: c._id, orgId: c.orgId, ...still }, { $set: { taxNumber: c.after } })).modifiedCount === 1
    }
    let filled = 0
    for (const c of fills) if (await write(c)) filled++
    let settled = 0
    for (const c of settles) {
      if (!await write(c)) continue
      settled++
      await db.collection('auditlogs').insertOne({
        orgId: c.orgId,
        actor: { kind: 'system', name: ACTOR },
        action: 'update',
        module: 'invoicing',
        entityType: 'contact',
        entityId: c._id,
        entityName: c.name,
        changes: [{ field: 'taxNumber', oldValue: c.before, newValue: c.after }],
        timestamp: new Date(),
      })
      log(`settled: ${said(c)}`)
    }
    log(`contacts whose taxNumber was filled from taxId: ${filled} of ${fills.length}; settled: ${settled} of ${settles.length}`)
  },
}
