import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test'
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { config } from 'config'
import { BackupRun } from 'db/models'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { localDisk } from 'services/biz/backup/backup-destinations.service'
import { FOLDER_SILENT, folderLimits } from 'services/biz/backup/backup-folder'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { backupsInWorkSecs } from 'services/biz/backup/backups-in-work'
import { backupBeforeUpdate, beforeUpdate } from 'services/biz/backup/pre-update-backup.service'
import { uploadsDisk } from 'services/biz/backup/upload-disk'

/**
 * #1883: the backup folder is a share that no longer answers. A backup ends, the one before an update says which folder it is, and no
 * more than one call is left at it, however many nights go by.
 */
const saved = { role: config.node.role, id: (config.node as any).id, localPath: config.backup.localPath, sameAsData: localDisk.sameAsData, free: localDisk.free, uploads: uploadsDisk.free, answerMs: folderLimits.answerMs, limitMs: beforeUpdate.limitMs }
let TMP = ''
let share = ''
let n = 0

beforeAll(async () => {
  await setupTestDB()
  TMP = mkdtempSync(join(tmpdir(), 'lgr-folder-hangs-'))
}, 60_000)
afterAll(async () => {
  await teardownTestDB()
  if (TMP) rmSync(TMP, { recursive: true, force: true })
}, 60_000)
beforeEach(() => {
  const dir = join(TMP, String(++n))
  share = join(dir, 'share')
  mkdirSync(share, { recursive: true })
  config.upload.dir = join(dir, 'uploads')
  mkdirSync(config.upload.dir)
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = 'master-folderhangs00'
  config.backup.localPath = share
  localDisk.sameAsData = async () => false
})
afterEach(async () => {
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  config.backup.localPath = saved.localPath
  Object.assign(localDisk, { sameAsData: saved.sameAsData, free: saved.free })
  uploadsDisk.free = saved.uploads
  folderLimits.answerMs = saved.answerMs
  beforeUpdate.limitMs = saved.limitMs
  forgetAllHomes()
  await clearCollections()
}, 30_000)

async function home(slug: string): Promise<string> {
  const org = await createTestOrg({ slug, settings: { timezone: 'Europe/Sofia' } } as any)
  await homeNewOrg(String(org._id))
  return String(org._id)
}
const until = async (what: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 400; i++) {
    if (await what()) return
    await Bun.sleep(25)
  }
  throw new Error('it did not come')
}
/** The next calls of `free` hang until the answer is given. */
function hangs(of: { free: () => Promise<number> }) {
  const asked: Array<(free: number) => void> = []
  of.free = () => new Promise<number>(resolve => { asked.push(resolve) })
  return asked
}
const copies = () => readdirSync(share, { recursive: true }).map(String).filter(f => f.includes('.zst'))

describe('a backup folder that does not answer (#1883)', () => {
  it('ends the backup before an update, names the folder, and is asked no second time until it answers', async () => {
    const org = await home('shop-one')
    await home('shop-two')
    folderLimits.answerMs = 300
    const asked = hangs(localDisk)

    const first = await backupBeforeUpdate()
    expect(first.ok).toBe(false)
    expect(first.runs.map(r => [r.slug, r.status])).toEqual([['shop-one', 'failed']])
    expect(first.runs[0]!.reason).toBe(`${FOLDER_SILENT}${share}. Turn on the device it is on, or connect it again`)
    // The bundle is on this server's own disk, and its row says that the copy is not.
    const row: any = await BackupRun.findOne({ orgId: org }).lean().exec()
    expect([row.status, row.destinations[0].status, row.destinations[0].reason]).toEqual(['completed', 'failed', first.runs[0]!.reason])

    // The next nights: at once, and no call more is left there.
    folderLimits.answerMs = 60_000
    for (let night = 0; night < 3; night++) expect((await backupBeforeUpdate()).runs[0]!.reason).toStartWith(`${FOLDER_SILENT}${share}`)
    // A night's own is no update's: completed, with the copy it has not. Nothing stays at work for an update to wait for.
    const night = await runBackupForOrg(org, '2026-12-29')
    expect([night!.status, night!.destinations![0]!.status]).toEqual(['completed', 'failed'])
    expect(backupsInWorkSecs()).toEqual([])
    expect(asked.length).toBe(1)

    // It answers again: what was left ends without a trace, and the next backup is whole.
    localDisk.free = saved.free
    asked[0]!(Infinity)
    await until(async () => (await backupBeforeUpdate()).ok)
    expect(copies().filter(f => f.endsWith('.partial'))).toEqual([])
    expect(copies().length).toBeGreaterThanOrEqual(2)
  }, 60_000)

  it('a folder that answers, too slowly to be done in time, is named too', async () => {
    await home('shop-slow')
    beforeUpdate.limitMs = 1_500
    const asked = hangs(localDisk)
    const slow = await backupBeforeUpdate()
    expect(slow.runs.map(r => [r.slug, r.status, r.reason])).toEqual([['shop-slow', 'failed', `${FOLDER_SILENT}${share} in time. Turn on the device it is on, or connect it again`]])
    expect(asked.length).toBe(1)
    asked[0]!(Infinity)
    localDisk.free = saved.free
    beforeUpdate.limitMs = saved.limitMs
    await until(async () => (await backupBeforeUpdate()).ok)
  }, 60_000)

  it('one that hangs elsewhere is given up as well, and not joined by another', async () => {
    await home('shop-stuck')
    beforeUpdate.limitMs = 300
    const asked = hangs(uploadsDisk)
    const now = new Date('2026-12-29T22:05:00.000Z')
    expect((await backupBeforeUpdate(now)).runs[0]!.reason).toBe('the backup has not ended after 0 minutes')
    const stuck = asked.length
    const second = await backupBeforeUpdate()
    expect([second.ok, second.runs[0]!.reason]).toEqual([false, 'the backup before an update that began at 2026-12-29T22:05:00.000Z has not ended: restart the server at a quiet moment'])
    expect(asked.length).toBe(stuck)
    uploadsDisk.free = saved.uploads
    for (const answer of asked) answer(Infinity)
    beforeUpdate.limitMs = saved.limitMs
    await until(async () => (await backupBeforeUpdate()).ok)
  }, 60_000)

  // The call blocks in the kernel, as one on a dead share does: a pipe that nobody reads is opened for writing.
  it.skipIf(process.platform === 'win32')('a call that hangs in the kernel holds no backup, and ends by itself once it is answered', async () => {
    const org = await home('shop-pipe')
    const whole = await runBackupForOrg(org, '2026-12-29')
    expect(whole!.destinations![0]!.status).toBe('reached')
    const pipe = `${join(share, copies()[0]!)}.partial`
    expect(Bun.spawnSync(['mkfifo', pipe]).exitCode).toBe(0)
    folderLimits.answerMs = 500
    const cut = await runBackupForOrg(org, '2026-12-29', { force: true })
    expect([cut!.status, cut!.destinations![0]!.reason?.startsWith(FOLDER_SILENT)]).toEqual(['completed', true])
    const before = await backupBeforeUpdate()
    expect([before.ok, before.runs[0]!.reason?.startsWith(`${FOLDER_SILENT}${share}`)]).toEqual([false, true])
    expect(existsSync(pipe)).toBe(true)
    // Somebody reads it: the open comes back, and the half copy goes.
    const reader = openSync(pipe, constants.O_RDONLY | constants.O_NONBLOCK)
    await until(() => !existsSync(pipe))
    closeSync(reader)
    folderLimits.answerMs = saved.answerMs
    await until(async () => (await backupBeforeUpdate()).ok)
  }, 60_000)
})
