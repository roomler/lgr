import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestContact, createTestInvoice } from '../helpers/factories'
import { mongoose } from 'db/connection'
import { movementPartyFollowsDocument } from 'migrations/migrations/0026-movement-party-follows-document'
import type { Types } from 'mongoose'

/**
 * 0026 — a stock movement names its document's party (owner, 2026-12-08).
 *
 * An invoice moved to another contact left its movements naming the old one (regal-pz's SM-2026-03148 named a deleted
 * contact), and a script's movements named nobody. What matters is what it must NOT touch: a correction the document
 * was made from that names nobody, a movement of a document that names no party, a movement with no document, a
 * movement whose `invoiceId` points into another org, an org outside the node's `orgFilter`. And a second run is a
 * no-op.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() })

const db = () => mongoose.connection.db!
const run = (orgFilter: Record<string, unknown> = {}, log: (m: string) => void = () => {}) =>
  movementPartyFollowsDocument.up({ db: db(), log, orgFilter })
const partyOf = async (id: unknown) => {
  const m: any = await db().collection('stockmovements').findOne({ _id: id as any })
  return m?.contactId ? String(m.contactId) : null
}

async function seed() {
  const org = await createTestOrg()
  const other = await createTestOrg()
  const orgId = org._id as Types.ObjectId
  const old = await createTestContact(orgId, { companyName: 'САМСАРА ООД', type: 'customer' } as any)
  const party = await createTestContact(orgId, { companyName: 'САМСАРА - ООД', type: 'customer' } as any)
  const doc = await createTestInvoice(orgId, party._id as Types.ObjectId, { status: 'sent' } as any)
  // A document that names nobody.
  const anonymous = await createTestInvoice(orgId, party._id as Types.ObjectId, { status: 'sent' } as any)
  await db().collection('invoices').updateOne({ _id: anonymous._id as any }, { $unset: { contactId: 1 } })

  let n = 0
  const movement = async (over: Record<string, any>) => (await db().collection('stockmovements').insertOne({
    orgId, movementNumber: `SM-2026-${String(++n).padStart(5, '0')}`, type: 'dispatch', status: 'completed',
    date: new Date('2026-12-01'), lines: [], totalAmount: 0, ...over,
  })).insertedId

  const moved = await movement({ invoiceId: doc._id, contactId: old._id })
  const scripted = await movement({ invoiceId: doc._id })
  const correction = await movement({ invoiceId: doc._id, type: 'adjustment' })
  const claimedNamed = await movement({ invoiceId: doc._id, contactId: old._id })
  const already = await movement({ invoiceId: doc._id, contactId: party._id })
  const ofAnonymous = await movement({ invoiceId: anonymous._id, contactId: old._id })
  const noDocument = await movement({ contactId: old._id })
  const foreign = await movement({ orgId: other._id, invoiceId: doc._id, contactId: old._id })
  await db().collection('invoices').updateOne(
    { _id: doc._id as any },
    { $set: { 'stockSource.marker': `dispatch:${claimedNamed}`, 'stockSource.movementIds': [correction, claimedNamed] } },
  )
  return { org, other, old, party, doc, moved, scripted, correction, claimedNamed, already, ofAnonymous, noDocument, foreign }
}

describe('0026-movement-party-follows-document', () => {
  it('gives each movement its document\'s party, and nothing else', async () => {
    const s = await seed()
    const logged: string[] = []
    await run({}, m => logged.push(m))

    const party = String(s.party._id)
    expect(await partyOf(s.moved)).toBe(party)
    expect(await partyOf(s.scripted)).toBe(party)
    expect(await partyOf(s.claimedNamed)).toBe(party)
    expect(await partyOf(s.already)).toBe(party)
    // A correction the document was made from, naming nobody, stays nobody's.
    expect(await partyOf(s.correction)).toBeNull()
    // No party on the document, no document, or a document of another org: left as they are.
    expect(await partyOf(s.ofAnonymous)).toBe(String(s.old._id))
    expect(await partyOf(s.noDocument)).toBe(String(s.old._id))
    expect(await partyOf(s.foreign)).toBe(String(s.old._id))

    expect(logged[0]).toBe(`${s.org.slug}: 3 movement(s) take their document's party (2 named another, 1 nobody)`)
    expect(logged).toContain(`  SM-2026-00001 of ${s.doc.invoiceNumber}: „САМСАРА ООД" → „САМСАРА - ООД"`)
    expect(logged).toContain(`  SM-2026-00002 of ${s.doc.invoiceNumber}: nobody → „САМСАРА - ООД"`)
    expect(logged.at(-1)).toBe('movements that took their document\'s party: 3 of 3')

    // A second run finds nothing.
    const again: string[] = []
    await run({}, m => again.push(m))
    expect(again).toEqual(['movements that took their document\'s party: 0 of 0'])
  }, 60_000)

  it('the dry run says what it would change, and changes nothing', async () => {
    const s = await seed()
    const lines = await movementPartyFollowsDocument.preview!({ db: db(), log: () => {}, orgFilter: {} })
    expect(lines[0]).toBe(`${s.org.slug}: 3 movement(s) take their document's party (2 named another, 1 nobody)`)
    expect(lines).toHaveLength(4)
    expect(await partyOf(s.moved)).toBe(String(s.old._id))
    expect(await partyOf(s.scripted)).toBeNull()
  }, 60_000)

  it('touches only the orgs of this node', async () => {
    const s = await seed()
    await run({ orgId: s.other._id })
    expect(await partyOf(s.moved)).toBe(String(s.old._id))
    expect(await partyOf(s.foreign)).toBe(String(s.old._id))
    await run({ orgId: s.org._id })
    expect(await partyOf(s.moved)).toBe(String(s.party._id))
  }, 60_000)

  it('a movement whose party changed since the plan read it is left alone', async () => {
    const s = await seed()
    const third = await createTestContact(s.org._id as Types.ObjectId, { companyName: 'Трети ООД', type: 'customer' } as any)
    const { up } = movementPartyFollowsDocument
    // Between the read and the write, someone else moved the movement: the conditional write must not overrule it.
    const coll = db().collection('stockmovements')
    const real = coll.bulkWrite.bind(coll)
    const spy = (db() as any).collection
    let fired = false
    ;(db() as any).collection = (name: string, ...rest: any[]) => {
      const c = spy.call(db(), name, ...rest)
      if (name !== 'stockmovements' || fired) return c
      const bulk = c.bulkWrite.bind(c)
      c.bulkWrite = async (ops: any[], o: any) => {
        fired = true
        await real([{ updateOne: { filter: { _id: s.moved }, update: { $set: { contactId: third._id } } } }])
        return bulk(ops, o)
      }
      return c
    }
    try {
      await up({ db: db(), log: () => {}, orgFilter: {} })
    } finally {
      ;(db() as any).collection = spy
    }
    expect(fired).toBe(true)
    expect(await partyOf(s.moved)).toBe(String(third._id))
    expect(await partyOf(s.scripted)).toBe(String(s.party._id))
  }, 60_000)
})
