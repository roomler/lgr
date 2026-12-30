import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { config } from 'config'
import { BackupRun } from 'db/models'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { backupBegins, backupsInWorkSecs } from 'services/biz/backup/backups-in-work'
import { backupTick, runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { backupBeforeUpdate, backupByHand } from 'services/biz/backup/pre-update-backup.service'
import { applyRestore, inspectBundle } from 'services/biz/backup/backup-restore.service'
import { admitUpload } from 'services/biz/backup/backup-uploads'

/**
 * FR-20.150: the backups at work, as the API says them to its supervisor: an update waits for each, but for the one that is taken
 * before that update. A restore, an upload and `lgr-server backup now` are among them.
 */
const backupsInWork = () => backupsInWorkSecs().length
let TMP = ''
const saved = { role: config.node.role, id: (config.node as any).id, dir: config.upload.dir, hour: config.backup.hour }

beforeAll(async () => {
  await setupTestDB()
  TMP = mkdtempSync(join(tmpdir(), 'lgr-backups-in-work-'))
  config.upload.dir = join(TMP, 'uploads')
  mkdirSync(config.upload.dir, { recursive: true })
}, 60_000)

afterAll(async () => {
  config.upload.dir = saved.dir
  await teardownTestDB()
  if (TMP) rmSync(TMP, { recursive: true, force: true })
}, 60_000)

afterEach(async () => {
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  config.backup.hour = saved.hour
  forgetAllHomes()
  await clearCollections()
}, 30_000)

/** Two shops of one master. */
async function shops() {
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = 'node-backups-in-work'
  config.backup.hour = 0
  const ids: string[] = []
  for (const slug of ['shop-one', 'shop-two']) {
    const org = await createTestOrg({ slug, settings: { timezone: 'Europe/Sofia' } } as any)
    await homeNewOrg(String(org._id))
    ids.push(String(org._id))
  }
  return ids
}

/** How often the count left zero and came back to it while `run` ran, looked at in each turn of the loop; and what `run` came to. */
async function counted<T>(run: () => Promise<T>): Promise<{ times: number; after: number; came: T }> {
  let [times, on, over] = [0, false, false]
  const look = () => {
    const now = backupsInWork() > 0
    if (now && !on) times++
    on = now
    if (!over) setImmediate(look)
  }
  const running = run()
  look()
  const came = await running
  over = true
  return { times, after: backupsInWork(), came }
}

describe('the backups at work (FR-20.150)', () => {
  it('the night of two shops is one, from the first to the last; a night with nothing due is none', async () => {
    await shops()
    const night = await counted(() => backupTick())
    expect(night).toEqual({ times: 1, after: 0, came: { checked: 2, ran: 2 } })
    expect(await BackupRun.countDocuments({ status: 'completed' })).toBe(2)
    expect(await counted(() => backupTick())).toEqual({ times: 0, after: 0, came: { checked: 2, ran: 0 } })
  }, 60_000)

  it('one that a person asked for is one; the one before an update is none, or the update would wait for itself', async () => {
    const [orgId] = await shops()
    const asked = await counted(() => runBackupForOrg(orgId!, '2026-12-07', { source: 'manual', force: true, claimKey: 'mine', filenameSuffix: 'mine', variant: 'data' }))
    expect([asked.times, asked.after, asked.came?.status]).toEqual([1, 0, 'completed'])
    const before = await counted(() => backupBeforeUpdate())
    expect([before.times, before.after, before.came.ok, before.came.runs.length]).toEqual([0, 0, true, 2])
  }, 60_000)

  it('a restore, its inspection, an upload and `lgr-server backup now` are each one, however it ends', async () => {
    const [orgId] = await shops()
    const run = await runBackupForOrg(orgId!, '2026-12-07', { source: 'manual', force: true, claimKey: 'mine', filenameSuffix: 'mine', variant: 'data' })
    const source = { type: 'run' as const, runId: String((await BackupRun.findOne({ orgId, claimKey: 'mine' }).lean() as any)._id) }
    expect(run?.status).toBe('completed')
    const inspected = await counted(() => inspectBundle(orgId!, source, { userId: orgId! }))
    expect([inspected.times, inspected.after]).toEqual([1, 0])
    const restored = await counted(() => applyRestore(orgId!, source, { mode: 'merge', inspectionId: String(inspected.came._id), actor: { userId: orgId! } } as any).then(r => r.mode, () => 'refused'))
    expect([restored.times, restored.after]).toEqual([1, 0])
    const refused = await counted(() => applyRestore(orgId!, source, { mode: 'merge', inspectionId: '' } as any).then(() => 'made', () => 'refused'))
    expect(refused).toEqual({ times: 1, after: 0, came: 'refused' })

    const ended = await admitUpload(orgId!, 1)
    expect(backupsInWork()).toBe(1)
    await admitUpload(orgId!, 1).then(() => 'admitted', () => 'refused')
    expect(backupsInWork()).toBe(1)
    ended()
    expect(backupsInWork()).toBe(0)

    const byHand = await counted(() => backupByHand())
    expect([byHand.times, byHand.after, byHand.came.ok]).toEqual([1, 0, true])
  }, 60_000)

  it('each says for how long it has run, the oldest first', () => {
    const now = performance.now()
    const [one, two] = [backupBegins(), backupBegins()]
    expect(backupsInWorkSecs(now + 90_500)).toEqual([90, 90])
    one()
    expect(backupsInWorkSecs(now + 90_500)).toEqual([90])
    two()
  })

  it('one that fails is over, and none is ended twice', async () => {
    const failed = await counted(() => runBackupForOrg('not an id', '2026-12-07').then(() => 'made', () => 'failed'))
    expect([failed.times, failed.after]).toEqual([1, 0])
    const [one, two] = [backupBegins(), backupBegins()]
    one()
    one()
    expect(backupsInWork()).toBe(1)
    two()
    expect(backupsInWork()).toBe(0)
  })
})
