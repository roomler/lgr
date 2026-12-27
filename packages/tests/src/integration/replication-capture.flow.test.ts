import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestContact } from '../helpers/factories'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { Contact, EmailLog, ExchangeRate, ReplJournal, ReplOrg, ReplEngine } from 'db/models'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { captureTick, stopCapture } from 'services/biz/replication/engine'
import { capturedCollections, ensureCapturable, isHistoryLost, route, takeLease, LEASE_TTL_MS } from 'services/biz/replication/capture'
import { REPLICATION_META } from 'db/replication/meta.generated'
import type { Types } from 'mongoose'

/**
 * FR-20.61 (plan step P3-1b, AC 29): a master journals every write of the orgs it is home of, from a
 * change stream, so the mirror (P3-2) can be sent what changed. Against the test replica set: a real
 * change stream, real pre- and post-images, real transactions.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const saved = { role: config.node.role, id: (config.node as any).id, capture: config.replication.capture }

beforeAll(async () => {
  await setupTestDB()
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

afterEach(async () => {
  await stopCapture()
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  ;(config.replication as any).capture = saved.capture
  forgetAllHomes()
  await clearCollections()
}, 60_000)

function asCapturingMaster() {
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = 'master-capturetest00000'
  ;(config.replication as any).capture = true
}

/** Poll until `check` holds (the stream batches within about a second). */
async function until<T>(what: string, check: () => Promise<T | false | null | undefined>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await check()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out: ${what}`)
    await Bun.sleep(100)
  }
}

const row = (orgId: unknown, coll: string, docId: unknown) => ReplJournal.findOne({ orgId, coll, docId }).lean().exec()

async function homedOrg(slug: string) {
  const org = await createTestOrg({ slug } as any)
  await homeNewOrg(String(org._id))
  return org._id as Types.ObjectId
}

describe('the capture (FR-20.61)', () => {
  it('seeds what an org has, then journals every write: insert, update, delete', async () => {
    asCapturingMaster()
    const orgId = await homedOrg('cap-co')
    const existing = await createTestContact(orgId, { companyName: 'Before Ltd' })

    expect(await captureTick()).toMatchObject({ tailing: true, enabled: 1 })
    // Seeded: the org's own row, and the contact it already had.
    const seeded: any = await row(orgId, 'contacts', existing._id)
    expect(seeded).toMatchObject({ op: 'upsert', journalEpoch: 1 })
    expect(await row(orgId, 'orgs', orgId)).toBeTruthy()

    const added = await createTestContact(orgId, { companyName: 'After Ltd' })
    const inserted: any = await until('the insert', () => row(orgId, 'contacts', added._id))
    expect(inserted.seq).toBeGreaterThan(seeded.seq)

    await Contact.updateOne({ _id: added._id }, { $set: { email: 'after@example.com' } })
    const updated: any = await until('the update', async () => {
      const r: any = await row(orgId, 'contacts', added._id)
      return r && r.seq > inserted.seq && r
    })
    expect(updated.op).toBe('upsert')
    expect(updated.changedFields).toContain('email')

    await Contact.deleteOne({ _id: added._id })
    const deleted: any = await until('the delete', async () => {
      const r: any = await row(orgId, 'contacts', added._id)
      return r?.op === 'delete' && r
    })
    expect(deleted.seq).toBeGreaterThan(updated.seq)
    // The resume token was saved with the batch.
    expect((await ReplEngine.findById('engine').lean() as any).resumeToken).toBeTruthy()
  }, 60_000)

  it('journals what any writer did, a raw driver write included, and only for orgs homed here', async () => {
    asCapturingMaster()
    const mine = await homedOrg('mine-co')
    await captureTick()
    // A write past Mongoose, as a script or a mongosh fix would make.
    const raw = await mongoose.connection.db!.collection('contacts').insertOne({ orgId: mine, companyName: 'Raw Ltd', type: 'customer', isActive: true })
    await until('the raw insert', () => row(mine, 'contacts', raw.insertedId))

    // An org this master is not home of, a document with no org, and a node-local collection.
    const elsewhere = new mongoose.Types.ObjectId()
    await mongoose.connection.db!.collection('contacts').insertOne({ orgId: elsewhere, companyName: 'Not Mine', type: 'customer' })
    await ExchangeRate.collection.insertOne({ orgId: null, fromCurrency: 'EUR', toCurrency: 'BGN', rate: 1.95583, date: new Date() } as any)
    await EmailLog.collection.insertOne({ orgId: mine, to: 'x@example.com', subject: 's', status: 'sent' } as any)
    // A write after them, so the batch holding them has surely been journaled.
    const marker = await createTestContact(mine, { companyName: 'Marker Ltd' })
    await until('the marker', () => row(mine, 'contacts', marker._id))
    expect(await ReplJournal.countDocuments({ orgId: elsewhere })).toBe(0)
    expect(await ReplJournal.countDocuments({ coll: 'exchangerates' })).toBe(0)
    expect(await ReplJournal.countDocuments({ coll: 'emaillogs' })).toBe(0)
  }, 60_000)

  it('a transaction is journaled whole, in one batch', async () => {
    asCapturingMaster()
    const orgId = await homedOrg('txn-co')
    await captureTick()
    const session = await mongoose.startSession()
    const ids: unknown[] = []
    try {
      await session.withTransaction(async () => {
        for (let i = 0; i < 5; i++) {
          const [c] = await Contact.create([{ orgId, companyName: `Txn ${i}`, type: 'customer' }], { session })
          ids.push(c._id)
        }
      })
    } finally {
      await session.endSession()
    }
    const rows: any[] = await until('the transaction', async () => {
      const rs = await ReplJournal.find({ orgId, coll: 'contacts', docId: { $in: ids } }).lean().exec()
      return rs.length === 5 && rs
    })
    // One batch: contiguous seqs, and one batch time for all five.
    const seqs = rows.map(r => r.seq).sort((a, b) => a - b)
    expect(seqs[4] - seqs[0]).toBe(4)
    expect(new Set(rows.map(r => String(r.updatedAt))).size).toBe(1)
  }, 60_000)

  it('lost history raises the journal epoch and journals everything again by upsert', async () => {
    asCapturingMaster()
    const orgId = await homedOrg('lost-co')
    const c = await createTestContact(orgId, { companyName: 'Survivor Ltd' })
    await captureTick()
    const before: any = await row(orgId, 'contacts', c._id)
    expect(before.journalEpoch).toBe(1)
    await stopCapture()
    // A saved token the server cannot resume from. (A truncated oplog, code 286, needs gigabytes of
    // writes to produce; an unreadable token takes the same path, which is what is tested here.)
    await ReplEngine.updateOne({ _id: 'engine' }, { $set: { resumeToken: { _data: 'deadbeef' } } })
    const after: any = await until('the re-journal', async () => {
      // The job's tick, every 5 s: the tailer finds the loss, and the tick after it journals again (#1681).
      await captureTick()
      const r: any = await row(orgId, 'contacts', c._id)
      return r?.journalEpoch === 2 && r
    })
    expect(after.seq).toBeGreaterThan(before.seq)
    const engine: any = await ReplEngine.findById('engine').lean()
    expect(engine.journalEpoch).toBe(2)
    expect(engine.epochReason).toBeTruthy()
    // And it captures again from there.
    const later = await createTestContact(orgId, { companyName: 'Later Ltd' })
    expect(await until('a write after the loss', () => row(orgId, 'contacts', later._id))).toMatchObject({ journalEpoch: 2 })
  }, 90_000)

  it('one tailer per master: the lease is held until it lapses', async () => {
    const db = mongoose.connection.db!
    expect(await takeLease(db as any, 'a')).toBe(true)
    expect(await takeLease(db as any, 'b')).toBe(false)
    expect(await takeLease(db as any, 'a')).toBe(true)
    expect(await takeLease(db as any, 'b', new Date(Date.now() + LEASE_TTL_MS + 1000))).toBe(true)
  })

  it('off a master, or without LGR_REPLICATION, nothing is captured', async () => {
    ;(config.node as any).role = 'master'
    ;(config.replication as any).capture = false
    expect(await captureTick()).toEqual({ tailing: false, enabled: 0 })
    ;(config.node as any).role = 'global'
    ;(config.replication as any).capture = true
    expect(await captureTick()).toEqual({ tailing: false, enabled: 0 })
    expect(await ReplOrg.countDocuments({})).toBe(0)
  })
})

/**
 * FR-20.61: a batch is cut by its age while the writes keep coming, not only once the stream goes
 * quiet, so a master that is written to all day (several tills, an import, a device that reports
 * every second) does not hold its own journal back for as long as it is busy.
 *
 * Each write here is one raw insert: exactly one change event and one journal row. A write's wait
 * runs from the moment the write returned to the moment its batch was journaled (the row's
 * `updatedAt`, one per batch), both on this process's clock, so a write that was slow on a loaded
 * machine does not count against the capture.
 */
describe('a batch is cut by its age while writes keep arriving', () => {
  /** One write every 100 ms: far less than the second a read of the stream waits by default. */
  const EVERY_MS = 100
  /**
   * The longest a write of a steady stream may wait for its batch. A batch is due for its cut 200 ms
   * after it started, and the cut is taken at the next event (100 ms later at most here) or at the next
   * read of the stream that comes back empty; a journal transaction comes on top. Two seconds is
   * several times that, for a loaded machine. A capture that cut a batch by its age only on a quiet
   * stream made the first write of this four-second run wait the whole run and a second more.
   */
  const MAX_WAIT_MS = 2_000

  interface Write { id: unknown; at: number }
  const batchAt = (r: any): number => new Date(r.updatedAt).getTime()

  /** `count` single raw inserts, `EVERY_MS` apart on the clock (a slow one does not push the rest later), each with the moment it returned. */
  async function steadyWrites(orgId: unknown, tag: string, count: number, out: Write[] = []): Promise<Write[]> {
    const start = Date.now()
    for (let i = 0; i < count; i++) {
      const due = start + i * EVERY_MS - Date.now()
      if (due > 0) await Bun.sleep(due)
      const r = await mongoose.connection.db!.collection('contacts').insertOne({ orgId, companyName: `${tag} ${i}`, type: 'customer', isActive: true })
      out.push({ id: r.insertedId, at: Date.now() })
    }
    return out
  }

  /** The journal rows of `writes`, once every one of them is there. */
  function journaledAll(orgId: unknown, writes: Write[]): Promise<any[]> {
    return until(`${writes.length} writes journaled`, async () => {
      const rs = await ReplJournal.find({ orgId, coll: 'contacts', docId: { $in: writes.map(w => w.id) } }).lean().exec()
      return rs.length === writes.length && rs
    })
  }

  it('a steady stream is journaled while it runs, and no write waits long for its batch', async () => {
    asCapturingMaster()
    const orgId = await homedOrg('steady-co')
    await captureTick()
    const writes = await steadyWrites(orgId, 'Steady', 40)
    const lastAt = writes[writes.length - 1].at
    const rows = await journaledAll(orgId, writes)
    const at = new Map(rows.map(r => [String(r.docId), batchAt(r)]))
    const waits = writes.map(w => at.get(String(w.id))! - w.at)
    const during = new Set(rows.map(batchAt).filter(t => t < lastAt)).size
    const seen = `batches journaled while the writes ran: ${during}; the longest wait: ${Math.max(...waits)} ms`
    // The margin a timing test keeps, for whoever reads a run of it on a loaded machine.
    console.info(`the capture, a steady stream: ${seen}`)
    // Several batches reached the journal while the writes still ran (a cut is due every 200 ms of a four-second run).
    expect(during, seen).toBeGreaterThanOrEqual(3)
    expect(Math.max(...waits), seen).toBeLessThanOrEqual(MAX_WAIT_MS)
  }, 60_000)

  it('a transaction that commits in the middle of a steady stream is journaled whole, in one batch, while the stream runs', async () => {
    asCapturingMaster()
    const orgId = await homedOrg('txn-stream-co')
    await captureTick()
    const writes = await steadyWrites(orgId, 'Before', 15)
    const ids: unknown[] = []
    const session = await mongoose.startSession()
    try {
      await session.withTransaction(async () => {
        const docs = Array.from({ length: 50 }, (_, i) => ({ orgId, companyName: `Txn ${i}`, type: 'customer', isActive: true }))
        const r = await mongoose.connection.db!.collection('contacts').insertMany(docs, { session })
        ids.splice(0, ids.length, ...Object.values(r.insertedIds))
      })
    } finally {
      await session.endSession()
    }
    await steadyWrites(orgId, 'After', 15, writes)
    const lastAt = writes[writes.length - 1].at
    const rows: any[] = await until('the transaction', async () => {
      const rs = await ReplJournal.find({ orgId, coll: 'contacts', docId: { $in: ids } }).lean().exec()
      return rs.length === ids.length && rs
    })
    // One batch: contiguous seqs, and one batch time for all fifty...
    const seqs = rows.map(r => r.seq).sort((a, b) => a - b)
    expect(seqs[seqs.length - 1] - seqs[0]).toBe(ids.length - 1)
    const batches = [...new Set(rows.map(batchAt))]
    expect(batches.length).toBe(1)
    // ...journaled while the writes around it still ran, not once they had stopped.
    expect(batches[0]).toBeLessThan(lastAt)
    await journaledAll(orgId, writes)
  }, 60_000)

  it('across the cuts nothing is journaled twice or lost, and a tail stopped in the middle goes on from its last batch', async () => {
    asCapturingMaster()
    const orgId = await homedOrg('cuts-co')
    await captureTick()
    const seq0 = ((await ReplOrg.findOne({ orgId }).lean()) as any).seq as number
    const writes = await steadyWrites(orgId, 'First', 15)
    await stopCapture()
    // The stopped tail had journaled batches while the writes ran: the first of them, in order.
    const atStop: any[] = await ReplJournal.find({ orgId, coll: 'contacts', docId: { $in: writes.map(w => w.id) } }).sort({ seq: 1 }).lean().exec()
    expect(atStop.length).toBeGreaterThan(0)
    expect(atStop.map(r => String(r.docId))).toEqual(writes.slice(0, atStop.length).map(w => String(w.id)))
    // Written while nothing tails, then more once it tails again: the stream holds them all.
    await steadyWrites(orgId, 'Stopped', 5, writes)
    await captureTick()
    await steadyWrites(orgId, 'Second', 15, writes)
    const rows = (await journaledAll(orgId, writes)).sort((a, b) => a.seq - b.seq)
    // Exactly the writes, in their order, one seq each: nothing journaled twice, nothing lost.
    expect(rows.map(r => String(r.docId))).toEqual(writes.map(w => String(w.id)))
    expect(rows.map(r => r.seq)).toEqual(writes.map((_, i) => seq0 + 1 + i))
    expect(((await ReplOrg.findOne({ orgId }).lean()) as any).seq).toBe(seq0 + writes.length)
    // The rows journaled before the stop are as they were: the tail went on after its last batch.
    expect(rows.slice(0, atStop.length).map(r => [r.seq, batchAt(r)])).toEqual(atStop.map(r => [r.seq, batchAt(r)]))
  }, 60_000)

  /**
   * The longest the last write of a burst may wait, at the median of five bursts: one read of the
   * stream that comes back empty (`MAX_AWAIT_MS` in the capture, 250 ms) and a journal transaction,
   * with room for a loaded machine. A read that waited the server's default second made every such
   * write wait at least that.
   */
  const QUIET_WAIT_MS = 700

  it('the last write of a burst is journaled soon after the stream goes quiet', async () => {
    asCapturingMaster()
    const orgId = await homedOrg('quiet-co')
    await captureTick()
    const waits: number[] = []
    for (let i = 0; i < 5; i++) {
      const burst = await steadyWrites(orgId, `Burst ${i}`, 3)
      const last = burst[burst.length - 1]
      waits.push(batchAt(await until(`burst ${i}`, () => row(orgId, 'contacts', last.id))) - last.at)
      await Bun.sleep(200)
    }
    const median = [...waits].sort((a, b) => a - b)[2]
    const seen = `the last write's waits: ${waits.join(', ')} ms; the median: ${median} ms`
    console.info(`the capture, a quiet stream: ${seen}`)
    expect(median, seen).toBeLessThanOrEqual(QUIET_WAIT_MS)
  }, 60_000)
})

/**
 * FR-20.15 (plan step P1-2): every replicated collection is created explicitly, with pre- and
 * post-images, from the metadata, before the stream opens. A collection left to its first write
 * would carry no pre-image, and a delete in it could not be routed to its org.
 *
 * In a database of its own on the suite's server: the suite's database has every collection
 * already (the models made them), so only an empty one shows the create.
 */
describe('every replicated collection keeps pre- and post-images (FR-20.15)', () => {
  const images = async (db: any) => new Map<string, unknown>((await db.listCollections().toArray()).map((c: any) => [c.name, c.options?.changeStreamPreAndPostImages]))

  it('is made with them on a new database, from the metadata, and switched on where a write got there first', async () => {
    const scratch: any = mongoose.connection.getClient().db(`lgr_capturable_${process.pid}`)
    try {
      expect((await scratch.listCollections().toArray()).length).toBe(0)
      await ensureCapturable(scratch)
      // Every model the metadata replicates or splits by org, and nothing else.
      const replicated = Object.values(REPLICATION_META).filter(e => (e.class === 'R' || e.class === 'S') && e.orgPath).map(e => e.collection).sort()
      expect(replicated.length).toBeGreaterThan(50)
      expect([...capturedCollections().keys()].sort()).toEqual(replicated)
      const made = await images(scratch)
      expect([...made.keys()].sort()).toEqual(replicated)
      for (const coll of replicated) expect([coll, made.get(coll)]).toEqual([coll, { enabled: true }])

      // One that a write created first, the lazy way: it has none, until the capture starts again.
      await scratch.collection('contacts').drop()
      await scratch.collection('contacts').insertOne({ name: 'made by a write' })
      expect((await images(scratch)).get('contacts')).toBeUndefined()
      await ensureCapturable(scratch)
      const again = await images(scratch)
      for (const coll of replicated) expect([coll, again.get(coll)]).toEqual([coll, { enabled: true }])
      // Switched on in place: what was written is still there.
      expect(await scratch.collection('contacts').countDocuments()).toBe(1)
    } finally {
      await scratch.dropDatabase()
    }
  }, 120_000)

  it('the suite\'s own database keeps them too, once the capture has started', async () => {
    await ensureCapturable(mongoose.connection.db as any)
    const here = await images(mongoose.connection.db)
    for (const coll of capturedCollections().keys()) expect([coll, here.get(coll)]).toEqual([coll, { enabled: true }])
  }, 120_000)
})

describe('what counts as lost history', () => {
  it('the server codes for a point the stream cannot resume from', () => {
    for (const code of [286, 280, 260, 50811]) expect(isHistoryLost({ code }), String(code)).toBe(true)
    expect(isHistoryLost({ code: 11600 })).toBe(false)
    expect(isHistoryLost(new Error('ChangeStream is closed'))).toBe(false)
  })
})

describe('routing a change to its org', () => {
  const captured = capturedCollections()
  const id = new mongoose.Types.ObjectId()
  const org = new mongoose.Types.ObjectId()

  it('an org is the document itself; every other document carries its org', () => {
    expect(route({ operationType: 'update', ns: { coll: 'orgs' }, documentKey: { _id: org }, fullDocument: { _id: org, name: 'x' }, updateDescription: { updatedFields: { name: 'x' } } } as any, captured, new Map())).toMatchObject({ orgId: org, coll: 'orgs', op: 'upsert', changedFields: ['name'] })
    expect(route({ operationType: 'insert', ns: { coll: 'contacts' }, documentKey: { _id: id }, fullDocument: { _id: id, orgId: org } } as any, captured, new Map())).toMatchObject({ orgId: org })
  })

  it('a delete is routed by its pre-image, or by the row it already has', () => {
    expect(route({ operationType: 'delete', ns: { coll: 'contacts' }, documentKey: { _id: id }, fullDocumentBeforeChange: { _id: id, orgId: org } } as any, captured, new Map())).toMatchObject({ orgId: org, op: 'delete' })
    const known = new Map([[`contacts|${String(id)}`, org as unknown]])
    expect(route({ operationType: 'delete', ns: { coll: 'contacts' }, documentKey: { _id: id } } as any, captured, known)).toMatchObject({ orgId: org, op: 'delete' })
    expect(route({ operationType: 'delete', ns: { coll: 'contacts' }, documentKey: { _id: id } } as any, captured, new Map())).toBeNull()
  })

  it('no org, or a collection that does not replicate, is never journaled', () => {
    expect(route({ operationType: 'insert', ns: { coll: 'exchangerates' }, documentKey: { _id: id }, fullDocument: { _id: id, orgId: null } } as any, captured, new Map())).toBeNull()
    expect(route({ operationType: 'insert', ns: { coll: 'emaillogs' }, documentKey: { _id: id }, fullDocument: { _id: id, orgId: org } } as any, captured, new Map())).toBeNull()
    expect(route({ operationType: 'insert', ns: { coll: 'repl_journal' }, documentKey: { _id: id }, fullDocument: { _id: id, orgId: org } } as any, captured, new Map())).toBeNull()
  })
})
