import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import type { Types } from 'mongoose'
import { config } from 'config'
import { BackupRun, Contact, RestoreRun } from 'db/models'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { applyRestore, inspectBundle } from 'services/biz/backup/backup-restore.service'
import { assertOnlyRestore, asTold, breather, keepAlive, STOPPED_AFTER_MS } from 'services/biz/backup/restore-alive'
import { backupController } from '../../../api/src/controllers/backup.controller'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { createTestContact, createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'

/**
 * #1729: a server that ends in the middle of a restore leaves its row `running`. The person is told that it stopped, and to
 * restore again; one that works is left alone, and no second one of the same organisation begins beside it.
 */

let dir = ''
const uploadDir = config.upload.dir
const sysAdmins = config.backup.sysAdmins
let app: Elysia
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

beforeAll(async () => {
  await setupTestDB()
  dir = mkdtempSync(join(tmpdir(), 'lgr-restore-alive-'))
  config.upload.dir = dir
  app = new Elysia().use(backupController)
}, 60_000)
afterAll(async () => {
  config.upload.dir = uploadDir
  await teardownTestDB()
  if (dir) rmSync(dir, { recursive: true, force: true })
}, 60_000)
afterEach(async () => {
  config.backup.sysAdmins = sysAdmins
  await clearCollections()
}, 30_000)

async function world(slug: string) {
  const org = await createTestOrg({ slug, settings: { timezone: 'Europe/Sofia' } } as any)
  const orgId = String(org._id)
  const email = `${slug}@restore.test`
  const user = await createTestUser(org._id as Types.ObjectId, { email, role: 'admin' } as any)
  config.backup.sysAdmins = [email]
  const token = await (signer as any).decorator.jwt.sign({ id: String(user._id), orgId, role: 'admin', email, username: 'admin', permissions: [] })
  const get = async (path: string) => (await app.handle(new Request(`http://localhost/org/${orgId}/backup${path}`, { headers: { authorization: `Bearer ${token}` } }))).json()
  await createTestContact(org._id as Types.ObjectId, { companyName: 'Остава' } as any)
  await runBackupForOrg(orgId, '2026-09-10', { kind: 'full' })
  const run: any = await BackupRun.findOne({ orgId }).lean().exec()
  return { orgId, slug, get, source: { type: 'run' as const, runId: String(run._id) } }
}

/** A row as a server that is gone, or one that works, has left it. */
const left = (orgId: string, over: Record<string, unknown>) =>
  RestoreRun.create({ orgId, mode: 'replace', status: 'running', source: { type: 'upload', filename: 'a.zst' }, startedAt: new Date(Date.now() - 10 * 60_000), ...over })
const secondsAgo = (s: number) => new Date(Date.now() - s * 1000)

describe('a restore whose server ended (#1729)', () => {
  it('is told as stopped, with its safety copy, once it is silent; the row is not written', async () => {
    const w = await world('silent-co')
    const row = await left(w.orgId, { aliveAt: secondsAgo(STOPPED_AFTER_MS / 1000 + 10), safetyFilename: 'before.zst' })
    const listed = (await w.get('/restores')).runs.find((r: any) => r._id === String(row._id))
    expect([listed.status, listed.safetyFilename]).toEqual(['stopped', 'before.zst'])
    expect((await w.get(`/restore/${row._id}`)).status).toBe('stopped')
    expect((await RestoreRun.findById(row._id).lean())!.status).toBe('running')

    // It was only cut off from the database, and says that it lives.
    const alive = keepAlive(row._id)
    await Bun.sleep(300)
    alive.stop()
    expect((await w.get(`/restore/${row._id}`)).status).toBe('running')
  })

  it('is running while it speaks, and one of an older release for an hour', async () => {
    const w = await world('speaks-co')
    const told = async (over: Record<string, unknown>) => (await asTold([(await left(w.orgId, over)).toObject()]))[0].status as string
    expect(await told({ aliveAt: secondsAgo(STOPPED_AFTER_MS / 1000 - 30) })).toBe('running')
    expect(await told({})).toBe('running')
    expect(await told({ startedAt: secondsAgo(2 * 3600) })).toBe('stopped')
    expect(await told({ startedAt: secondsAgo(2 * 3600), aliveAt: new Date() })).toBe('running')
    for (const status of ['completed', 'failed', 'rolled_back']) expect(await told({ status, aliveAt: secondsAgo(9999) })).toBe(status)
  })
})

describe('a second restore of the same organisation (#1729)', () => {
  it('is refused in words while the first is alive, and nothing is changed; it goes on once that has stopped', async () => {
    const w = await world('twice-co')
    const inspection = await inspectBundle(w.orgId, w.source)
    const again = () => applyRestore(w.orgId, w.source, { mode: 'replace', confirmSlug: w.slug, inspectionId: String(inspection._id) })
    const first = await left(w.orgId, { aliveAt: new Date() })
    await Contact.updateMany({ orgId: w.orgId }, { $set: { companyName: 'Сега' } })

    const refused = await captureRejection(again()) as any
    expect([refused.code, refused.message]).toEqual(['restore_running', expect.stringMatching(/^another restore of this organisation is working right now\. Nothing was changed\./)])
    expect(refused.rolledBack).toBe(false)
    expect(await Contact.countDocuments({ orgId: w.orgId, companyName: 'Сега' })).toBe(1)

    await RestoreRun.updateOne({ _id: first._id }, { $set: { aliveAt: secondsAgo(9999) } })
    expect((await again()).status).toBe('completed')
    expect(await Contact.countDocuments({ orgId: w.orgId, companyName: 'Остава' })).toBe(1)
  })

  it('an inspection, or another organisation, does not hold it', async () => {
    const other = await world('other-co')
    const w = await world('free-co')
    await left(other.orgId, { aliveAt: new Date() })
    await left(w.orgId, { mode: 'inspect', aliveAt: new Date() })
    const inspection = await inspectBundle(w.orgId, w.source)
    expect((await applyRestore(w.orgId, w.source, { mode: 'merge', inspectionId: String(inspection._id) })).status).toBe('completed')
  })

  it('of two that start together, at most one restores', async () => {
    const w = await world('together-co')
    const inspection = await inspectBundle(w.orgId, w.source)
    const one = () => applyRestore(w.orgId, w.source, { mode: 'replace', confirmSlug: w.slug, inspectionId: String(inspection._id) }).then(r => r.status as string, e => e.code)
    // Neither goes on before both have their row: they do start together, however slow the machine is (#1787).
    const create = RestoreRun.create.bind(RestoreRun) as (row: unknown) => Promise<unknown>
    const both = Promise.withResolvers<void>()
    let rows = 0
    const spy = spyOn(RestoreRun, 'create').mockImplementation((async (row: unknown) => {
      const made = await create(row)
      if (++rows === 2) both.resolve()
      await both.promise
      return made
    }) as any)
    const ended = await Promise.all([one(), one()]).finally(() => spy.mockRestore())
    // One finds the other in this server's line. The other restores, or is refused too, when it still reads the first one's row.
    const other = ended.filter(e => e !== 'restore_in_line')
    expect({ ended, others: other.length }).toEqual({ ended, others: 1 })
    expect(['completed', 'restore_running']).toContain(other[0]!)
    expect(await Contact.countDocuments({ orgId: w.orgId })).toBe(1)
  })

  it('of two that start together on two servers, which share no line, at least one is refused', async () => {
    const w = await world('servers-co')
    const one = async () => assertOnlyRestore(w.orgId, (await left(w.orgId, { startedAt: new Date() }))._id).then(() => 'goes on', e => e.code)
    expect(await Promise.all([one(), one()])).toContain('restore_running')
  })
})

describe('what a run writes of itself (#1729)', () => {
  it('every inspection and restore says that it is alive', async () => {
    const w = await world('beats-co')
    const inspection = await inspectBundle(w.orgId, w.source)
    await applyRestore(w.orgId, w.source, { mode: 'merge', inspectionId: String(inspection._id) })
    const rows = await RestoreRun.find({ orgId: w.orgId }).lean()
    expect(rows.map(r => [r.mode, r.aliveAt instanceof Date]).sort()).toEqual([['inspect', true], ['merge', true]])
  })

  it('a loop that awaits the breather lets a timer run', async () => {
    let beats = 0
    const timer = setInterval(() => { beats++ }, 20)
    const breathe = breather(10)
    const end = performance.now() + 300
    while (performance.now() < end) await breathe()
    clearInterval(timer)
    expect(beats).toBeGreaterThan(3)
  })
})
