import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { setupTestDB, teardownTestDB } from '../setup'
import { mongoose } from 'db/connection'
import { verifyIndexes } from 'db/indexes/verify'
import { waitsForSettled, type NewUniqueIndex } from 'db/indexes/unique-indexes'

/**
 * B46 (FR-20.123) against a real mongod: a unique index that waits for the version to be settled is not built before
 * the API is told so, by `autoIndex` or by the verification, and is said apart from what failed; once the API is told
 * the version is settled, the verification builds it.
 *
 * ⚠ As built the API is told so at a start (`LGR_MIGRATIONS_CONTRACT=try`): a start held for the confirmation and
 * released later in the same process builds it at its next start told settled, and the call at the release is B51's
 * (`migrations/start.ts#releaseHeld`). That gap is safe because no code relies on an index that waits: the version that
 * runs refuses nothing by it, and the version before, which may run on the data until settled, never knew it. The
 * second test pins that: with the index waiting, both versions' writes that it would refuse go in.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const KEY = { orgId: 1, saleKey: 1 } as const
const declared = (model: string): NewUniqueIndex[] => [{ model, key: { ...KEY }, release: 'waits', why: 'the version before writes two rows under one key' }]

/** A probe model of its own collection, with a unique index that waits and a plain one. */
function probeModel(model: string) {
  if (mongoose.models[model]) return mongoose.models[model]
  const schema = new mongoose.Schema({ orgId: String, saleKey: String }, { collection: model.toLowerCase() })
  schema.index({ ...KEY }, waitsForSettled({ unique: true }))
  schema.index({ orgId: 1 })
  return mongoose.model(model, schema)
}

const keys = async (model: string) => (await mongoose.connection.db!.collection(model.toLowerCase()).indexes()).map(ix => JSON.stringify(ix.key))
const unique = JSON.stringify(KEY)
const MODELS = ['WaitingIxProbe', 'WaitingIxClash']

beforeAll(async () => { await setupTestDB() })
afterAll(async () => {
  for (const m of MODELS) await mongoose.connection.db!.collection(m.toLowerCase()).drop().catch(() => undefined)
  // The probes leave the registry too: a later file of the process reads every model there (#1443).
  for (const m of MODELS) if (mongoose.models[m]) mongoose.deleteModel(m)
  await teardownTestDB()
})

describe('B46: a unique index that waits for settled', () => {
  it('is not built before the API is told the version is settled, and is built once it is', async () => {
    const Probe = probeModel('WaitingIxProbe')
    const DECLARED = declared('WaitingIxProbe')
    // autoIndex: the plain index, never the one that waits.
    await Probe.init()
    await Probe.create({ orgId: 'o', saleKey: 'k' })
    expect(await keys('WaitingIxProbe')).not.toContain(unique)
    expect(await keys('WaitingIxProbe')).toContain(JSON.stringify({ orgId: 1 }))
    // The verification of a start told it is not settled: not built, said apart, and no failure.
    const held = await verifyIndexes({ models: ['WaitingIxProbe'], settled: false, declared: DECLARED })
    expect(held.failures).toEqual([])
    expect(held.waiting).toEqual([{ model: 'WaitingIxProbe', index: 'orgId_1_saleKey_1' }])
    expect(await keys('WaitingIxProbe')).not.toContain(unique)
    // Told settled: built, and nothing waits any more.
    const settled = await verifyIndexes({ models: ['WaitingIxProbe'], settled: true, declared: DECLARED })
    expect(settled.failures).toEqual([])
    expect(settled.waiting).toEqual([])
    expect(await keys('WaitingIxProbe')).toContain(unique)
    const built = (await mongoose.connection.db!.collection('waitingixprobe').indexes()).find(ix => JSON.stringify(ix.key) === unique)
    expect(built?.unique).toBe(true)
  })

  it('nothing relies on it while it waits: the writes it would refuse go in, and its build then says why it cannot', async () => {
    const coll = mongoose.connection.db!.collection('waitingixclash')
    const Probe = probeModel('WaitingIxClash')
    const DECLARED = declared('WaitingIxClash')
    await Probe.init()
    // The version before, back on the data while the way back is open, writes two rows under one key.
    await Probe.create({ orgId: 'o', saleKey: 'same' })
    await coll.insertOne({ orgId: 'o', saleKey: 'same' })
    expect(await coll.countDocuments({ saleKey: 'same' })).toBe(2)
    const held = await verifyIndexes({ models: ['WaitingIxClash'], settled: false, declared: DECLARED })
    expect(held.failures).toEqual([])
    // Settled with the clash in the data: the build fails and the verification says so, as for any unique index.
    const settled = await verifyIndexes({ models: ['WaitingIxClash'], settled: true, declared: DECLARED })
    expect(settled.failures.map(f => f.index)).toEqual(['orgId_1_saleKey_1'])
    expect(settled.failures[0].reason).toMatch(/duplicate|E11000/i)
  })
})
