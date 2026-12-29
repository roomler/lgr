import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Types } from 'mongoose'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { BackupRun, Contact, Identity, RestoreRun, User } from 'db/models'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { applyRestore, inspectBundle } from 'services/biz/backup/backup-restore.service'
import { bundleDir } from 'services/biz/backup/backup-bundle.service'
import { pruneSafety, SAFETY_KEPT } from 'services/biz/backup/backup-uploads'
import { personOf } from 'services/biz/backup/restore-queue'
import { shownRuns } from 'services/biz/backup/restore-report'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestContact, createTestOrg, createTestUser } from '../helpers/factories'

/** #1729: which safety copies are kept, and what the history of restores shows. */
setDefaultTimeout(60_000)
let TMP = ''
const UPLOADS_WERE = config.upload.dir
beforeAll(async () => {
  await setupTestDB()
  TMP = mkdtempSync(join(tmpdir(), 'lgr-bounded-'))
  config.upload.dir = TMP
}, 60_000)
afterAll(async () => {
  config.upload.dir = UPLOADS_WERE
  await teardownTestDB()
  if (TMP) rmSync(TMP, { recursive: true, force: true })
}, 60_000)

const safetyDir = (orgId: string) => join(bundleDir(orgId), 'safety')
const nameOf = (i: number) => `lgr-shop-full-2026-12-01-pre-restore-2026-12-01T00-00-${String(i).padStart(2, '0')}-000Z.ndjson.zst`

describe('safety copies (#1729)', () => {
  it('each restore takes one, and the newest are kept; nothing else is left beside them', async () => {
    const org = await createTestOrg({ slug: 'keeps-five' } as any)
    const orgId = String(org._id as Types.ObjectId)
    const admin = await createTestUser(org._id as Types.ObjectId, { email: 'keeps@five.test', role: 'admin' } as any)
    const contact = await createTestContact(org._id as Types.ObjectId, { companyName: 'Първи' } as any)
    await runBackupForOrg(orgId, '2026-12-01', { kind: 'full' })
    const run: any = await BackupRun.findOne({ orgId }).lean().exec()
    const source = { type: 'run' as const, runId: String(run._id) }
    const actor = { userId: String(admin._id), email: 'keeps@five.test' }
    const taken: string[] = []
    for (let i = 0; i < SAFETY_KEPT + 2; i++) {
      await Contact.deleteOne({ _id: contact._id }).exec()
      const inspection: any = await inspectBundle(orgId, source, actor)
      const done: any = await applyRestore(orgId, source, { mode: 'merge', inspectionId: String(inspection._id), actor })
      expect([done.status, done.documentsInserted]).toEqual(['completed', 1])
      taken.push(done.safetyFilename)
    }
    expect(readdirSync(safetyDir(orgId)).sort()).toEqual(taken.slice(2).sort())
    expect(readdirSync(bundleDir(orgId)).filter(f => f.startsWith('.'))).toEqual([])
  })

  it('one that a restore still needs, because it failed or stopped, stays longer, up to as many again', async () => {
    const org = await createTestOrg({ slug: 'needs-it' } as any)
    const orgId = String(org._id as Types.ObjectId)
    mkdirSync(safetyDir(orgId), { recursive: true })
    for (let i = 0; i < 20; i++) writeFileSync(join(safetyDir(orgId), nameOf(i)), 'x')
    const row = (i: number, status: string) => ({ orgId: org._id, mode: 'merge', status, source: { type: 'run' }, startedAt: new Date(), safetyFilename: nameOf(i) })
    await RestoreRun.collection.insertMany([row(0, 'failed'), row(1, 'running'), row(2, 'completed'), row(3, 'rolled_back')] as any)
    await pruneSafety(orgId)
    const left = () => readdirSync(safetyDir(orgId)).sort()
    expect(left()).toEqual([0, 1, 15, 16, 17, 18, 19].map(nameOf))
    for (let i = 4; i < 15; i++) writeFileSync(join(safetyDir(orgId), nameOf(i)), 'x')
    await RestoreRun.collection.insertMany(Array.from({ length: 11 }, (_, i) => row(i + 4, 'failed')) as any)
    await pruneSafety(orgId)
    expect(left()).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19].map(nameOf))
  })
})

describe('the history of restores (#1729)', () => {
  it('shows a run with a very long report in short, by what tells which it was, and every other whole', async () => {
    const org = await createTestOrg({ slug: 'history' } as any)
    const base = { orgId: org._id, mode: 'inspect', status: 'completed', source: { type: 'upload', filename: 'b.zst' } }
    const long = Array.from({ length: 4 }, (_, i) => ({ ...base, startedAt: new Date(2026, 1, i + 1), warnings: ['x'.repeat(14_000_000)], bundleAppImageTag: 'y'.repeat(1_000_000) }))
    const usual = { ...base, startedAt: new Date(2026, 5, 1), warnings: ['ред'], collections: [{ name: 'Contact', inBundle: 1 }], bundleAppImageTag: 'v1' }
    for (const r of [...long, usual]) await RestoreRun.collection.insertOne(r as any)
    const ids = (await RestoreRun.find({ orgId: org._id }, { _id: 1 }).lean().exec()).map(r => r._id)
    const shown: any[] = await shownRuns(String(org._id), ids)
    expect(shown[0]).toEqual({ ...usual, _id: expect.anything() })
    expect(shown.slice(1).map(r => [r.warnings, r.bundleAppImageTag, r.source.filename, r.status])).toEqual(Array(4).fill([['the report of this run is too long to be shown'], undefined, 'b.zst', 'completed']))
    // Another organisation's id shows nothing.
    expect(await shownRuns(String(new mongoose.Types.ObjectId()), ids)).toEqual([])
  })
})

describe('whose place in line it is (#1729)', () => {
  it('is the person\'s, in whichever of their organisations they ask', async () => {
    const [a, b] = [await createTestOrg({ slug: 'one' } as any), await createTestOrg({ slug: 'two' } as any)]
    const person = await Identity.collection.insertOne({ email: 'both@place.test', isActive: true } as any)
    const members = await Promise.all([a, b].map(o => createTestUser(o._id as Types.ObjectId, { email: 'both@place.test', role: 'admin' } as any)))
    await User.updateMany({ _id: { $in: members.map(m => m._id) } }, { $set: { identityId: person.insertedId } }).exec()
    const [one, two] = await Promise.all(members.map((m, i) => personOf(String([a, b][i]!._id), { userId: String(m._id) })))
    expect([one, two]).toEqual([String(person.insertedId), String(person.insertedId)])
    expect(await personOf('x', undefined)).toBe('org:x')
  })
})
