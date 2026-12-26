import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { mongoose } from 'db/connection'
import { regalShopsRoundLines } from 'migrations/migrations/0037-regal-shops-round-lines'
import { MIGRATIONS } from 'migrations/registry'

/**
 * 0037 — the two shops and their test copies round each line to the cent (#1537). `settings.invoicing.roundLines` goes
 * to `true` on regal-pz, regal-sf, test-regal-pz and test-regal-sf where it is unset, by its dotted path alone, with an
 * audit row. Any other org keeps it absent, a value somebody chose is kept, an org outside the node's `orgFilter` is
 * left alone, a node without those orgs writes nothing, and a second run is a no-op.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() })

const db = () => mongoose.connection.db!
const ctx = (orgFilter: Record<string, unknown> = {}) => ({ db: db(), log: () => {}, orgFilter })
const orgRow = async (id: unknown) => (await db().collection('orgs').findOne({ _id: id as any })) as any
const KEY = 'settings.invoicing.roundLines'

async function seed() {
  const ids: Record<string, unknown> = {}
  for (const slug of ['regal-pz', 'regal-sf', 'test-regal-pz', 'test-regal-sf', 'regal-pz-old', 'demo', 'chosen-elsewhere']) {
    ids[slug] = (await createTestOrg({ slug } as any))._id
  }
  // The deliveries list of the shop: a sibling key of the same block that the write must keep.
  await db().collection('orgs').updateOne({ _id: ids['regal-sf'] as any }, { $set: { 'settings.invoicing.deliveryRequiredPaymentMethods': ['card'] } })
  return ids
}

describe('0037-regal-shops-round-lines', () => {
  it('turns the switch on on the four orgs only, by its own path; the rest keep it absent', async () => {
    const ids = await seed()
    expect((await regalShopsRoundLines.preview!(ctx() as any)).length).toBe(4)
    await regalShopsRoundLines.up(ctx() as any)
    for (const slug of ['regal-pz', 'regal-sf', 'test-regal-pz', 'test-regal-sf']) {
      expect({ slug, value: (await orgRow(ids[slug])).settings?.invoicing?.roundLines }).toEqual({ slug, value: true })
    }
    for (const slug of ['regal-pz-old', 'demo', 'chosen-elsewhere']) {
      expect({ slug, has: 'roundLines' in ((await orgRow(ids[slug])).settings?.invoicing ?? {}) }).toEqual({ slug, has: false })
    }
    // Only the key: the block's other setting and the org's other settings stay.
    const sf = await orgRow(ids['regal-sf'])
    expect(sf.settings.invoicing.deliveryRequiredPaymentMethods).toEqual(['card'])
    expect(sf.settings.timezone).toBeTruthy()
    // Each change has its audit row, the system's.
    const audit = await db().collection('auditlogs').find({ 'actor.name': 'migration 0037-regal-shops-round-lines' }).toArray()
    expect(audit.map((a: any) => a.entityName).sort()).toEqual(['regal-pz', 'regal-sf', 'test-regal-pz', 'test-regal-sf'])
    expect(audit[0].changes).toEqual([{ field: KEY, oldValue: null, newValue: true }])
  })

  it('is a no-op the second time, and keeps a value somebody chose', async () => {
    const ids = await seed()
    await db().collection('orgs').updateOne({ _id: ids['test-regal-pz'] as any }, { $set: { [KEY]: false } })
    await regalShopsRoundLines.up(ctx() as any)
    expect((await orgRow(ids['test-regal-pz'])).settings.invoicing.roundLines).toBe(false)
    const before = await db().collection('orgs').find({}).sort({ _id: 1 }).toArray()
    const audits = await db().collection('auditlogs').countDocuments({})
    expect(await regalShopsRoundLines.preview!(ctx() as any)).toEqual(['nothing to change'])
    await regalShopsRoundLines.up(ctx() as any)
    expect(await db().collection('orgs').find({}).sort({ _id: 1 }).toArray()).toEqual(before)
    expect(await db().collection('auditlogs').countDocuments({})).toBe(audits)
  })

  it('writes only the orgs homed on this node, and nothing on a node without them', async () => {
    const ids = await seed()
    await regalShopsRoundLines.up(ctx({ orgId: { $in: [ids['regal-sf']] } }) as any)
    expect((await orgRow(ids['regal-sf'])).settings.invoicing.roundLines).toBe(true)
    expect('roundLines' in ((await orgRow(ids['regal-pz'])).settings?.invoicing ?? {})).toBe(false)

    await clearCollections()
    const other = (await createTestOrg({ slug: 'a-master-org' } as any))._id
    await regalShopsRoundLines.up(ctx() as any)
    expect('roundLines' in ((await orgRow(other)).settings?.invoicing ?? {})).toBe(false)
    expect(await db().collection('auditlogs').countDocuments({})).toBe(0)
  })

  it('is registered, with its fingerprint', () => {
    const step = MIGRATIONS.find(m => m.id === '0037-regal-shops-round-lines')
    expect(step?.fingerprint).toMatch(/^[0-9a-f]{64}$/)
  })
})
