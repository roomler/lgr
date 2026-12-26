import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { BackupRun, MirrorBlob, MirrorDeadLetter, MirrorState, OrgHome, OrgMove, RestoreRun, ServerNode } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import * as blobs from 'services/biz/replication/mirror-blobs'
import { blobPath, partPath, wantBlobs } from 'services/biz/replication/mirror-blobs'
import * as fileNames from 'services/biz/replication/mirror-file-names'
import { SWEEP_GRACE_MS, mirrorSweepStatus, mirrorSweepTick, sweepOrgFiles } from 'services/biz/replication/mirror-sweep'

/**
 * B32 (#1101): the mirrored files no row of their org names any more. One pass counts them, one thirty days
 * later removes them, and only where the setting says so; what a row names, a move needs or a copy that is not
 * whole leaves open stays.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
const NODE = 'master-sweeptest00000000'
const saved = { role: config.node.role, upload: config.upload.dir }
const DAY = 24 * 3600_000
const T0 = new Date('2026-12-01T00:00:00Z')
const later = (ms: number) => new Date(T0.getTime() + ms)
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')
const oid = () => new mongoose.Types.ObjectId()
const coll = (name: string) => mongoose.connection.db!.collection<any>(name)
let root = ''
let n = 0

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
beforeEach(() => {
  ;(config.node as any).role = 'global'
  root = mkdtempSync(join(tmpdir(), 'lgr-sweep-'))
  ;(config.upload as any).dir = root
})
afterEach(async () => {
  ;(config.node as any).role = saved.role
  ;(config.upload as any).dir = saved.upload
  forgetAllHomes()
  if (root) rmSync(root, { recursive: true, force: true })
  await clearCollections()
}, 60_000)

/** An org homed on a server, its copy whole, with one file a row names (so the copy is not without rows). */
async function mirrored(home = NODE) {
  const org = await createTestOrg({ slug: `sweep-${++n}` } as any)
  const orgId = org._id as any
  if (home !== 'global') await OrgHome.collection.insertOne({ orgId, home, epoch: 1, state: 'active', since: new Date() } as any)
  forgetAllHomes()
  await MirrorState.collection.insertOne({ orgId, nodeId: home, epoch: 1, journalEpoch: 1, watermark: 5, chainHash: 'c'.repeat(64), refused: 0, alarms: [] } as any)
  await fileRow(orgId, await held(orgId, `kept-${n}`))
  return { orgId, id: String(orgId) }
}
/** A file the mirror holds; its hash. */
async function held(orgId: any, content: string) {
  const s = sha(content)
  const p = blobPath(String(orgId), s)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, content)
  await MirrorBlob.create({ orgId, sha256: s, size: content.length, state: 'ok', offset: content.length, source: 'master' })
  return s
}
async function fileRow(orgId: any, sha256: string | undefined, _id = oid()) {
  await coll('files').insertOne({ _id, orgId, uploadedBy: oid(), originalName: 'a.pdf', storagePath: `${String(orgId)}/files/${String(_id)}.pdf`, storageProvider: 'local', mimeType: 'application/pdf', size: 1, ...(sha256 ? { sha256 } : {}), module: 'files' })
  return _id
}
const on = (id: string, s: string) => existsSync(blobPath(id, s))
const REMOVE = true
const DUE = SWEEP_GRACE_MS + DAY

describe('the sweep of the mirror\'s files (B32)', () => {
  it('counts a file no row names in one pass, and removes it only after thirty days', async () => {
    const { orgId, id } = await mirrored()
    const s = await held(orgId, 'nobody names me')
    const first = (await sweepOrgFiles(id, T0, REMOVE))!
    expect(first).toMatchObject({ mode: 'remove', held: [], files: 2, unnamed: 1, unnamedBytes: 15, due: 0, removed: 0 })
    expect((await sweepOrgFiles(id, later(SWEEP_GRACE_MS - 1000), REMOVE))!.removed).toBe(0)
    expect(on(id, s)).toBe(true)
    const last = (await sweepOrgFiles(id, later(SWEEP_GRACE_MS), REMOVE))!
    expect(last).toMatchObject({ due: 1, removed: 1, removedBytes: 15 })
    expect(on(id, s)).toBe(false)
    expect(await MirrorBlob.countDocuments({ orgId })).toBe(1)
    expect((await mirrorSweepStatus(id))!.lastRemoved).toMatchObject({ files: 1, bytes: 15 })
    // What a row names is there still.
    expect(on(id, sha(`kept-${n}`))).toBe(true)
  })

  it('only reports until the setting says remove, and the setting is off unless it says so', async () => {
    const { orgId, id } = await mirrored()
    const s = await held(orgId, 'report me')
    expect(config.mirror.sweepRemoves).toBe(false)
    await mirrorSweepTick(T0)
    await mirrorSweepTick(later(DUE))
    expect(on(id, s)).toBe(true)
    expect(await mirrorSweepStatus(id)).toMatchObject({ mode: 'report', unnamed: 1, due: 1, dueBytes: 9, removed: 0, lastRemoved: null, graceDays: 30 })
  })

  it('every place that can name a file keeps it: each content field, and a row that holds only the id', async () => {
    const { orgId, id } = await mirrored()
    const places: Array<[string, (s: string) => Promise<unknown>]> = [
      ['File', s => fileRow(orgId, s)],
      ['File, in capitals', s => fileRow(orgId, s.toUpperCase())],
      ['File kept with another provider', async s => coll('files').updateOne({ _id: await fileRow(orgId, s) }, { $set: { storageProvider: 's3' } })],
      ['DocFile', s => coll('docfiles').insertOne({ orgId, docType: 'invoice', docNumber: String(++n), currentPath: `${id}/docs/a`, currentChecksum: s })],
      ['DocFile in an archive', s => coll('docfiles').insertOne({ orgId, docType: 'invoice', docNumber: String(++n), currentPath: `${id}/docs/b`, currentChecksum: s, archived: true })],
      ['what a DocFile last booked', s => coll('docfiles').insertOne({ orgId, docType: 'invoice', docNumber: String(++n), currentPath: `${id}/docs/c`, currentChecksum: sha('other'), committedChecksum: s })],
      ['ArchiveUnit', s => coll('archiveunits').insertOne({ orgId, fiscalYearId: oid(), path: `${id}/archives/u`, sha256: s })],
      ['ArchiveUnit\'s copy elsewhere', s => coll('archiveunits').insertOne({ orgId, fiscalYearId: oid(), destinations: [{ name: 'x' }, { sha256: s }] })],
      ['TaxReturn', s => coll('taxreturns').insertOne({ orgId, files: [{ name: 'a' }, { sha256: s }] })],
    ]
    const shas: string[] = []
    for (const [what] of places) shas.push(await held(orgId, what))
    for (const [i, [, put]] of places.entries()) await put(shas[i]!)
    // Named by a File row, which then goes, while an invoice still holds its id.
    const attached = await held(orgId, 'attached')
    const row = await fileRow(orgId, attached)
    await coll('invoices').insertOne({ orgId, attachments: [row] })
    const loose = await held(orgId, 'nobody')
    await sweepOrgFiles(id, T0, REMOVE)
    await coll('files').deleteOne({ _id: row })
    await sweepOrgFiles(id, later(DAY), REMOVE)
    const r = (await sweepOrgFiles(id, later(DUE + DAY), REMOVE))!
    expect(r.held).toEqual([])
    expect(places.map(([what], i) => [what, on(id, shas[i]!)])).toEqual(places.map(([what]) => [what, true]))
    expect(on(id, attached), 'an invoice holds the id of its row').toBe(true)
    // The unnamed one was never seen named, so the id the invoice holds may mean it: it stays until that is cleared.
    expect(on(id, loose)).toBe(true)
    await coll('invoices').deleteMany({ orgId })
    await sweepOrgFiles(id, later(2 * DUE), REMOVE)
    await sweepOrgFiles(id, later(3 * DUE), REMOVE)
    expect([on(id, loose), on(id, attached)]).toEqual([false, false])
    expect(shas.every(s => on(id, s))).toBe(true)
  })

  it('an id a row still holds keeps its file, though another row named the same bytes until it went too', async () => {
    const { orgId, id } = await mirrored()
    const s = await held(orgId, 'the same bytes, twice')
    const f = await fileRow(orgId, s)
    const d = await coll('docfiles').insertOne({ orgId, docType: 'invoice', docNumber: String(++n), currentPath: `${id}/docs/d`, currentChecksum: s })
    await coll('invoices').insertOne({ orgId, attachments: [f] })
    await sweepOrgFiles(id, T0, REMOVE)
    await coll('files').deleteOne({ _id: f })
    await sweepOrgFiles(id, later(DAY), REMOVE)
    await coll('docfiles').deleteOne({ _id: d.insertedId })
    await sweepOrgFiles(id, later(2 * DAY), REMOVE)
    const r = (await sweepOrgFiles(id, later(2 * DAY + DUE), REMOVE))!
    expect([r.held, r.unnamed, on(id, s)]).toEqual([[], 0, true])
    // The attachment gone too, nothing keeps it.
    await coll('invoices').deleteMany({ orgId })
    await sweepOrgFiles(id, later(3 * DUE), REMOVE)
    await sweepOrgFiles(id, later(4 * DUE), REMOVE)
    expect(on(id, s)).toBe(false)
  })

  it('an id is not forgotten while the row that gives it is set aside', async () => {
    const { orgId, id } = await mirrored()
    const s = await held(orgId, 'attached, set aside, repaired')
    const f = await fileRow(orgId, s)
    const d = await coll('docfiles').insertOne({ orgId, docType: 'invoice', docNumber: String(++n), currentPath: `${id}/docs/d`, currentChecksum: s })
    await sweepOrgFiles(id, T0, REMOVE)
    // The invoice that attaches it is set aside; the file's own row goes, and a pass sees neither.
    await MirrorDeadLetter.collection.insertOne({ orgId, nodeId: NODE, coll: 'invoices', docId: oid(), status: 'open', reason: 'write_error' } as any)
    await coll('files').deleteOne({ _id: f })
    expect((await sweepOrgFiles(id, later(DAY), REMOVE))!.held).toEqual(['documents_set_aside'])
    await MirrorDeadLetter.collection.deleteMany({ orgId })
    await coll('invoices').insertOne({ orgId, attachments: [f] })
    await coll('docfiles').deleteOne({ _id: d.insertedId })
    await sweepOrgFiles(id, later(2 * DAY), REMOVE)
    const r = (await sweepOrgFiles(id, later(2 * DAY + DUE), REMOVE))!
    expect([r.held, r.unnamed, r.unknownIds, on(id, s)]).toEqual([[], 0, 0, true])
  })

  it('an id no record knows is reported, with a few of them', async () => {
    const { orgId, id } = await mirrored()
    const s = await held(orgId, 'its row went before the record came')
    await coll('docfiles').insertOne({ orgId, docType: 'invoice', docNumber: String(++n), currentPath: `${id}/docs/d`, currentChecksum: s })
    const ids = Array.from({ length: 7 }, oid)
    await coll('invoices').insertOne({ orgId, attachments: ids })
    const r = (await sweepOrgFiles(id, T0))!
    expect([r.unknownIds, r.unknownSample.length, r.unknownSample.every(x => ids.some(i => String(i) === x)), r.held]).toEqual([7, 5, true, []])
    expect((await mirrorSweepStatus(id))!.unknownIds).toBe(7)
    await coll('invoices').deleteMany({ orgId })
    expect((await sweepOrgFiles(id, later(DAY)))!.unknownIds).toBe(0)
  })

  it('a page looks an id up among the files on their way out by an index, not through every file', async () => {
    const { orgId } = await mirrored()
    await MirrorBlob.createIndexes()
    const plan = JSON.stringify(await coll('mirror_blobs').find({ orgId, namedBy: { $in: [oid(), oid()] }, unnamedSince: { $exists: true } }).explain('queryPlanner'))
    expect(plan).toContain('orgId_1_namedBy_1')
  })

  it('a file the server is asked for keeps who named it, before any pass saw it', async () => {
    const { orgId, id } = await mirrored()
    await ServerNode.collection.insertOne({ _id: NODE, status: 'active', linkLevel: 'full', orgIds: [orgId] } as any)
    const asked = await fileRow(orgId, sha('still on the server'))
    const here = await fileRow(orgId, sha('here from before the move'))
    const old = join(root, id, 'files', `${String(here)}.pdf`)
    mkdirSync(dirname(old), { recursive: true })
    writeFileSync(old, 'here from before the move')
    expect(await wantBlobs(NODE, id)).toMatchObject({ t: 'blob-want', adopted: 1, want: [{ sha256: sha('still on the server') }] })
    for (const [s, row] of [['still on the server', asked], ['here from before the move', here]] as const) {
      expect((await MirrorBlob.findOne({ orgId, sha256: sha(s) }).lean())!.namedBy!.map(String), s).toEqual([String(row)])
    }
  })

  it('a file row that does not say its content is counted, and holds nothing', async () => {
    const { orgId, id } = await mirrored()
    const s = await held(orgId, 'nobody')
    const row = await fileRow(orgId, undefined)
    await coll('invoices').insertOne({ orgId, attachments: [row] })
    await sweepOrgFiles(id, T0, REMOVE)
    expect(await sweepOrgFiles(id, later(DUE), REMOVE)).toMatchObject({ held: [], hashless: 1, removed: 1 })
    expect(on(id, s)).toBe(false)
    expect((await mirrorSweepStatus(id))!.hashless).toBe(1)
    // The mirror neither asks for a file by such a row nor serves one.
    expect((await blobs.referencedBlobs(id)).size).toBe(1)
    expect(await blobs.mirroredBlobFile(id, undefined, [`${id}/files/${String(row)}.pdf`])).toBeNull()
  })

  /** Runs `between` after the pass counted, before the removal decides. */
  async function between(fn: () => Promise<unknown>, pass: () => Promise<unknown>) {
    const real = fileNames.readFileNames
    let once = false
    const spy = spyOn(fileNames, 'readFileNames').mockImplementation(async (db, org, session) => {
      const r = await real(db, org, session)
      if (!session && !once) {
        once = true
        await fn()
      }
      return r
    })
    try {
      await pass()
    } finally {
      spy.mockRestore()
    }
    expect(once).toBe(true)
  }

  it('a grace that starts over between the count and the delete stops the delete', async () => {
    const { orgId, id } = await mirrored()
    const s = await held(orgId, 'named and unnamed again')
    await sweepOrgFiles(id, T0, REMOVE)
    await between(() => MirrorBlob.updateOne({ orgId, sha256: s }, { $set: { unnamedSince: later(DUE) } }), () => sweepOrgFiles(id, later(DUE), REMOVE))
    expect(on(id, s)).toBe(true)
    expect(await MirrorBlob.countDocuments({ orgId, sha256: s })).toBe(1)
  })

  it('a file a page names and unnames while a pass reads is not marked by that pass', async () => {
    const { orgId, id } = await mirrored()
    const s = await held(orgId, 'in and out')
    await between(() => coll('mirror_blobs').updateOne({ orgId, sha256: s }, { $set: { updatedAt: new Date(Date.now() + 5000) } }), () => sweepOrgFiles(id, T0, REMOVE))
    expect((await MirrorBlob.findOne({ orgId, sha256: s }).lean())!.unnamedSince).toBeUndefined()
    await sweepOrgFiles(id, later(DAY), REMOVE)
    expect((await MirrorBlob.findOne({ orgId, sha256: s }).lean())!.unnamedSince).toEqual(later(DAY))
  })

  it('an org that comes home to lgrai.app between the count and the delete keeps its files', async () => {
    const { orgId, id } = await mirrored()
    const s = await held(orgId, 'home again')
    await sweepOrgFiles(id, T0, REMOVE)
    await between(() => OrgHome.collection.updateOne({ orgId }, { $set: { home: 'global' } }), async () => {
      expect(await sweepOrgFiles(id, later(DUE), REMOVE)).toMatchObject({ removed: 0, held: ['changed_meanwhile'], detail: 'not_mirrored' })
    })
    expect(on(id, s)).toBe(true)
  })

  it('what had arrived of an unfinished file goes with it', async () => {
    const { orgId, id } = await mirrored()
    const s = sha('half of it')
    writeFileSync(partPath(id, s), 'half')
    await MirrorBlob.create({ orgId, sha256: s, size: 10, state: 'partial', offset: 4, source: 'master' })
    await sweepOrgFiles(id, T0, REMOVE)
    expect(await sweepOrgFiles(id, later(DUE), REMOVE)).toMatchObject({ removed: 1, removedBytes: 4, strays: 0 })
    expect(existsSync(partPath(id, s))).toBe(false)
  })

  it('a file taken from lgrai.app\'s own copy while its removal runs is there when its record says so', async () => {
    // In this process the two take turns; another process (a deploy's old pod) has no turn to take.
    for (const sameProcess of [true, false]) {
      const { orgId, id } = await mirrored()
      await ServerNode.collection.updateOne({ _id: NODE } as any, { $set: { status: 'active', linkLevel: 'full', orgIds: [orgId] } }, { upsert: true })
      const s = await held(orgId, `taken ${sameProcess}`)
      await sweepOrgFiles(id, T0, REMOVE)
      const order: string[] = []
      const real = { serially: blobs.serially, updateOne: MirrorBlob.updateOne.bind(MirrorBlob) }
      let removal: Promise<unknown> = Promise.resolve()
      let copied = () => {}
      const copy = new Promise<void>(r => { copied = r })
      // The adoption stands between its copy and its record until the removal is done, or cannot begin.
      const upsert = spyOn(MirrorBlob, 'updateOne').mockImplementation(((f: any, u: any, o: any) => {
        if (u?.$set?.source !== 'local') return real.updateOne(f, u, o)
        return (async () => {
          copied()
          await Promise.race([removal, Bun.sleep(700)])
          const r = await real.updateOne(f, u, o)
          order.push('adopted')
          return r
        })()
      }) as any)
      let want: Promise<unknown> = Promise.resolve()
      let calls = 0
      // The first is the sweep's; the spy also stands before the adoption's own.
      const turn = spyOn(blobs, 'serially').mockImplementation((async (key: string, fn: () => Promise<unknown>) => {
        if (++calls > 1) return real.serially(key, fn)
        const row = await fileRow(orgId, s)
        const old = join(root, id, 'files', `${String(row)}.pdf`)
        mkdirSync(dirname(old), { recursive: true })
        writeFileSync(old, `taken ${sameProcess}`)
        removal = copy.then(() => (sameProcess ? real.serially(key, fn) : fn())).then(r => { order.push('removal'); return r })
        want = wantBlobs(NODE, id)
        return removal
      }) as any)
      try {
        await sweepOrgFiles(id, later(DUE), REMOVE)
        await want
      } finally {
        turn.mockRestore()
        upsert.mockRestore()
      }
      expect(order).toEqual(sameProcess ? ['adopted', 'removal'] : ['removal', 'adopted'])
      expect([(await MirrorBlob.findOne({ orgId, sha256: s }).lean())?.state, on(id, s)]).toEqual(['ok', true])
    }
  }, 30_000)

  it('only the exact word `remove` switches the removal on', () => {
    const says = (v: string) => {
      const r = Bun.spawnSync([process.execPath, '-e', "import { config } from 'config'; console.log('=' + config.mirror.sweepRemoves)"], { cwd: join(import.meta.dir, '../..'), env: { ...process.env, MIRROR_FILES_SWEEP: v } })
      return r.stdout.toString().match(/=(true|false)/)?.[1]
    }
    expect(['remove', 'report', 'REMOVE', 'true', '1', 'removed', 'remove '].map(v => [v, says(v)])).toEqual([['remove', 'true'], ['report', 'false'], ['REMOVE', 'false'], ['true', 'false'], ['1', 'false'], ['removed', 'false'], ['remove ', 'false']])
  }, 60_000)

  it('named again, by a pass or by the server\'s next ask, the grace starts over', async () => {
    const { orgId, id } = await mirrored()
    const s = await held(orgId, 'back and forth')
    await sweepOrgFiles(id, T0, REMOVE)
    const row = await fileRow(orgId, s)
    await sweepOrgFiles(id, later(10 * DAY), REMOVE)
    await coll('files').deleteOne({ _id: row })
    await sweepOrgFiles(id, later(20 * DAY), REMOVE)
    expect((await sweepOrgFiles(id, later(DUE), REMOVE))!.removed).toBe(0)
    // The server asks what to send, between two passes.
    await ServerNode.collection.insertOne({ _id: NODE, status: 'active', linkLevel: 'full', orgIds: [orgId] } as any)
    const again = await fileRow(orgId, s)
    expect((await wantBlobs(NODE, id)).t).toBe('blob-want')
    await coll('files').deleteOne({ _id: again })
    const r = (await sweepOrgFiles(id, later(20 * DAY + DUE), REMOVE))!
    expect([r.unnamed, r.due, on(id, s)]).toEqual([1, 0, true])
  })

  it('a row that names it between the count and the delete keeps it: asked again in the removal', async () => {
    const { orgId, id } = await mirrored()
    const s = await held(orgId, 'just in time')
    const gone = await held(orgId, 'truly gone')
    await sweepOrgFiles(id, T0, REMOVE)
    const real = fileNames.readFileNames
    let reads = 0
    const spy = spyOn(fileNames, 'readFileNames').mockImplementation(async (db, org, session) => {
      const r = await real(db, org, session)
      if (++reads === 1) await fileRow(orgId, s)
      return r
    })
    try {
      const r = (await sweepOrgFiles(id, later(DUE), REMOVE))!
      expect([r.due, r.removed]).toEqual([2, 1])
    } finally {
      spy.mockRestore()
    }
    expect([on(id, s), on(id, gone)]).toEqual([true, false])
  })

  it('a page cannot commit beside a removal that is deciding: the two write the same row', async () => {
    const { orgId, id } = await mirrored()
    const s = await held(orgId, 'unnamed all along')
    await sweepOrgFiles(id, T0, REMOVE)
    const real = fileNames.readFileNames
    let inTurn = 0
    const spy = spyOn(fileNames, 'readFileNames').mockImplementation(async (db, org, session) => {
      const r = await real(db, org, session)
      // As a page does (`apply.ts`), after the removal read the rows and before it commits.
      if (session && ++inTurn === 1) {
        const page = mongoose.connection.getClient().startSession()
        const e = await page.withTransaction(async () => {
          await coll('mirror_state').updateOne({ orgId }, { $inc: { watermark: 1 } }, { session: page, maxTimeMS: 500 } as any)
        }, { timeoutMS: 1500 } as any).then(() => null, x => x)
        await page.endSession()
        expect(e, 'a page cannot commit beside a removal that is deciding').not.toBeNull()
      }
      return r
    })
    try {
      await sweepOrgFiles(id, later(DUE), REMOVE)
    } finally {
      spy.mockRestore()
    }
    expect(inTurn).toBeGreaterThan(0)
    expect(on(id, s)).toBe(false)
  }, 30_000)

  it('nothing goes, and no grace starts, while the org is held', async () => {
    const holds: Array<[string, (o: { orgId: any }) => Promise<unknown>]> = [
      ['moving', ({ orgId }) => OrgMove.collection.insertOne({ orgId, kind: 'reseed', state: 'copying' } as any)],
      ['moving', ({ orgId }) => OrgHome.collection.updateOne({ orgId }, { $set: { state: 'frozen' } })],
      ['reconciling', ({ orgId }) => MirrorState.collection.updateOne({ orgId }, { $set: { reconcile: { journalEpoch: 1, since: T0, deleted: 0, kept: [] } } })],
      ['reconciling', ({ orgId }) => MirrorState.collection.updateOne({ orgId }, { $set: { reconcileRequired: { journalEpoch: 2, since: T0 } } })],
      ['reconciling', ({ orgId }) => MirrorState.collection.updateOne({ orgId }, { $set: { reconcileAsked: { id: 'x', by: oid(), at: new Date() } } })],
      ['went_back', ({ orgId }) => ServerNode.collection.updateOne({ _id: NODE } as any, { $set: { orgState: [{ orgId: oid(), at: T0 }, { orgId, at: T0, wentBack: { at: T0, reason: 'mirror_ahead' } }] } }, { upsert: true })],
      ['pages_refused', ({ orgId }) => MirrorState.collection.updateOne({ orgId }, { $set: { refused: 1 } })],
      ['no_copy', ({ orgId }) => MirrorState.collection.updateOne({ orgId }, { $set: { chainHash: '' } })],
      ['documents_set_aside', ({ orgId }) => MirrorDeadLetter.collection.insertOne({ orgId, nodeId: NODE, coll: 'files', docId: oid(), status: 'open', reason: 'write_error' } as any)],
      ['restoring', ({ orgId }) => RestoreRun.collection.insertOne({ orgId, status: 'running' } as any)],
      ['backing_up', ({ orgId }) => BackupRun.collection.insertOne({ orgId, status: 'running' } as any)],
      ['no_rows', ({ orgId }) => coll('files').deleteMany({ orgId })],
      ['unreadable', ({ orgId }) => fileRow(orgId, 'not a hash')],
    ]
    for (const [i, [why, hold]] of holds.entries()) {
      const o = await mirrored()
      const marked = await held(o.orgId, `marked-${i}`)
      await sweepOrgFiles(o.id, T0, REMOVE)
      const fresh = await held(o.orgId, `fresh-${i}`)
      await hold(o)
      forgetAllHomes()
      const r = (await sweepOrgFiles(o.id, later(DUE), REMOVE))!
      expect([i, r.held.includes(why), r.removed, on(o.id, marked)]).toEqual([i, true, 0, true])
      expect((await MirrorBlob.findOne({ orgId: o.orgId, sha256: fresh }).lean())!.unnamedSince, `${why}: no grace starts`).toBeUndefined()
    }
  }, 60_000)

  it('a hold that comes between the count and the delete stops the delete', async () => {
    const { orgId, id } = await mirrored()
    const s = await held(orgId, 'a move starts now')
    await sweepOrgFiles(id, T0, REMOVE)
    const real = fileNames.readFileNames
    const spy = spyOn(fileNames, 'readFileNames').mockImplementation(async (db, org, session) => {
      const r = await real(db, org, session)
      if (!session) await OrgMove.collection.insertOne({ orgId, kind: 'to_global', state: 'freezing' } as any)
      return r
    })
    try {
      expect(await sweepOrgFiles(id, later(DUE), REMOVE)).toMatchObject({ removed: 0, held: ['changed_meanwhile'] })
    } finally {
      spy.mockRestore()
    }
    expect(on(id, s)).toBe(true)
  })

  it('a file asked for again since its record went is put back, and one that cannot be removed keeps its record', async () => {
    const { orgId, id } = await mirrored()
    const s = await held(orgId, 'sent again meanwhile')
    await sweepOrgFiles(id, T0, REMOVE)
    const spy = spyOn(MirrorBlob, 'exists').mockImplementationOnce((() => Promise.resolve({ _id: oid() })) as any)
    try {
      expect((await sweepOrgFiles(id, later(DUE), REMOVE))!.removed).toBe(0)
    } finally {
      spy.mockRestore()
    }
    expect(on(id, s)).toBe(true)

    const stuck = sha('a folder cannot be unlinked')
    mkdirSync(join(blobPath(id, stuck), 'x'), { recursive: true })
    await MirrorBlob.create({ orgId, sha256: stuck, size: 3, state: 'ok', offset: 3, source: 'master' })
    await sweepOrgFiles(id, later(DUE), REMOVE)
    const r = (await sweepOrgFiles(id, later(2 * DUE), REMOVE))!
    expect([r.removed, r.held, on(id, stuck)]).toEqual([0, ['unreadable'], true])
    expect((await MirrorBlob.findOne({ orgId, sha256: stuck }).lean())!.unnamedSince).toEqual(later(DUE))
  })

  it('never looks at an org that lives on lgrai.app, nor at anything on a server', async () => {
    const cloud = await mirrored('global')
    const s = await held(cloud.orgId, 'the cloud\'s own')
    await mirrorSweepTick(T0)
    await mirrorSweepTick(later(DUE))
    expect(await sweepOrgFiles(cloud.id, later(DUE), REMOVE)).toBeNull()
    expect(await mirrorSweepStatus(cloud.id)).toBeNull()
    const there = await mirrored()
    ;(config.node as any).role = 'master'
    expect(await sweepOrgFiles(there.id, T0, REMOVE)).toBeNull()
    expect(on(cloud.id, s)).toBe(true)
  })

  it('one org\'s rows never keep another\'s file, and its pass never removes another\'s', async () => {
    const a = await mirrored()
    const b = await mirrored()
    const s = await held(a.orgId, 'the same bytes')
    await held(b.orgId, 'the same bytes')
    await fileRow(b.orgId, s)
    await mirrorSweepTick(T0)
    await sweepOrgFiles(a.id, later(DUE), REMOVE)
    await sweepOrgFiles(b.id, later(DUE), REMOVE)
    expect([on(a.id, s), on(b.id, s)]).toEqual([false, true])
  })
})
