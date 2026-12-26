import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { mongoose } from 'db/connection'
import { movementReversalNamesItsOriginal } from 'migrations/migrations/0035-movement-reversal-names-its-original'

/**
 * 0035 — a reverted movement's reversal entry made before #1467 names the entry it reverses (`reverses`).
 *
 * The link is read from the movements: the reversal movement's `journalEntryId` is the reversal entry (made for it,
 * `sourceId`), and its `reversalOf` movement's `journalEntryId`, or the entry keyed `stock.movement.confirmed:<id>`, is
 * the original. What it must NOT touch: an entry already linked, a voided one, one made for another movement, one whose
 * totals differ from the original's, and an org outside the node's `orgFilter`. A second run is a no-op.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() })

const db = () => mongoose.connection.db!
const entries = () => db().collection('journalentries')
const movements = () => db().collection('stockmovements')
const ctx = (orgFilter: Record<string, unknown> = {}, log: (m: string) => void = () => {}) => ({ db: db(), log, orgFilter })
const entry = (id: unknown) => entries().findOne({ _id: id as any }) as Promise<any>
const oid = () => new mongoose.Types.ObjectId()

let numbers = 0
async function je(orgId: unknown, over: Record<string, unknown> = {}) {
  numbers++
  return (await entries().insertOne({
    orgId, entryNumber: `JE-${String(numbers).padStart(4, '0')}`, date: new Date('2026-11-20T10:00:00.000Z'), status: 'posted',
    totalDebit: 10, totalCredit: 10, lines: [], sourceModule: 'warehouse', ...over,
  })).insertedId
}

/** A movement reverted before #1467: the original's entry, the reversal movement and its entry, which names nothing. */
async function reverted(orgId: unknown, opts: { keyed?: boolean; reversal?: Record<string, unknown>; madeFor?: unknown } = {}) {
  const originalMovement = oid()
  const reversalMovement = oid()
  const original = await je(orgId, opts.keyed ? { postingKey: `stock.movement.confirmed:${originalMovement}` } : {})
  const reversal = await je(orgId, { sourceId: opts.madeFor ?? reversalMovement, postingKey: `stock.movement.confirmed:${reversalMovement}`, ...opts.reversal })
  await movements().insertOne({ _id: originalMovement, orgId, movementNumber: `MV-${originalMovement}`, status: 'completed', reversedBy: reversalMovement, ...(opts.keyed ? {} : { journalEntryId: original }) })
  await movements().insertOne({ _id: reversalMovement, orgId, movementNumber: `MV-${reversalMovement}`, status: 'completed', reversalOf: originalMovement, journalEntryId: reversal })
  return { original, reversal }
}

async function seed() {
  const org = await createTestOrg()
  const other = await createTestOrg()
  const byId = await reverted(org._id)
  const byKey = await reverted(org._id, { keyed: true })
  const draft = await reverted(org._id, { reversal: { status: 'draft' } })
  const named = oid()
  const linked = await reverted(org._id, { reversal: { reverses: named } })
  const voided = await reverted(org._id, { reversal: { status: 'voided' } })
  const differs = await reverted(org._id, { reversal: { totalDebit: 7, totalCredit: 7 } })
  const elsewhere = await reverted(org._id, { madeFor: oid() })
  const theirs = await reverted(other._id)
  return { org, other, byId, byKey, draft, named, linked, voided, differs, elsewhere, theirs }
}

describe('0035-movement-reversal-names-its-original', () => {
  it("links each reversal entry of the node's orgs to its original, by the movements, and touches nothing else", async () => {
    const s = await seed()
    const mine = { orgId: { $in: [s.org._id] } }
    const preview = await movementReversalNamesItsOriginal.preview!(ctx(mine))
    expect(preview[0]).toBe('reversal entries to link: 3; left as they are (no entry of the original found, or totals that differ): 1')
    expect(preview).toHaveLength(4)

    const logged: string[] = []
    await movementReversalNamesItsOriginal.up(ctx(mine, m => logged.push(m)))
    expect(logged.at(-1)).toBe('reversal entries linked to their originals: 3 of 3; left as they are: 1')

    for (const pair of [s.byId, s.byKey, s.draft]) expect(String((await entry(pair.reversal)).reverses)).toBe(String(pair.original))
    // One that names an entry already keeps it.
    expect(String((await entry(s.linked.reversal)).reverses)).toBe(String(s.named))
    for (const pair of [s.voided, s.differs, s.elsewhere, s.theirs]) expect('reverses' in (await entry(pair.reversal))).toBe(false)
    // Only `reverses` was written: the original is as it was.
    expect('reverses' in (await entry(s.byId.original))).toBe(false)
  })

  it('a second run changes nothing, and a run over every org takes the rest', async () => {
    const s = await seed()
    const mine = { orgId: { $in: [s.org._id] } }
    await movementReversalNamesItsOriginal.up(ctx(mine))
    const after = await entries().find({ orgId: s.org._id }).sort({ _id: 1 }).toArray()

    expect((await movementReversalNamesItsOriginal.preview!(ctx(mine)))[0]).toBe('reversal entries to link: 0; left as they are (no entry of the original found, or totals that differ): 1')
    const logged: string[] = []
    await movementReversalNamesItsOriginal.up(ctx(mine, m => logged.push(m)))
    expect(logged).toEqual(['reversal entries linked to their originals: 0 of 0; left as they are: 1'])
    expect(await entries().find({ orgId: s.org._id }).sort({ _id: 1 }).toArray()).toEqual(after)

    await movementReversalNamesItsOriginal.up(ctx())
    expect(String((await entry(s.theirs.reversal)).reverses)).toBe(String(s.theirs.original))
  })
})
