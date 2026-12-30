import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test'
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { captureRejection } from '../helpers/capture-rejection'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { config } from 'config'
import { BackupRun } from 'db/models'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { localDisk, pushBundleToLocalPath } from 'services/biz/backup/backup-destinations.service'
import { atTheBackupFolder, FOLDER_SILENT, folderLimits, mountIn, mounts, type AtFolder } from 'services/biz/backup/backup-folder'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { backupsInWorkSecs } from 'services/biz/backup/backups-in-work'
import { backupBeforeUpdate, beforeUpdate } from 'services/biz/backup/pre-update-backup.service'
import { uploadsDisk } from 'services/biz/backup/upload-disk'
import { legalMarkFile, legalMarkTick } from 'services/biz/home/legal-mark.service'

/**
 * #1883: the backup folder is a share that no longer answers. A backup ends, the one before an update says which folder it is, and no
 * more than one call is left at it, however many nights go by.
 */
const saved = { role: config.node.role, id: (config.node as any).id, localPath: config.backup.localPath, sameAsData: localDisk.sameAsData, free: localDisk.free, uploads: uploadsDisk.free, answerMs: folderLimits.answerMs, limitMs: beforeUpdate.limitMs, mounts: { ...mounts }, tokenFile: config.outbox.tokenFile }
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
  Object.assign(mounts, saved.mounts)
  config.outbox.tokenFile = saved.tokenFile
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
    const visits = performance.now()
    for (let night = 0; night < 3; night++) expect((await backupBeforeUpdate()).runs[0]!.reason).toEndWith('; if it answers and this stays, restart the server at a quiet moment')
    // A night's own is no update's: completed, with the copy it has not. Nothing stays at work for an update to wait for.
    const night = await runBackupForOrg(org, '2026-12-29')
    expect([night!.status, night!.destinations![0]!.status]).toEqual(['completed', 'failed'])
    expect(backupsInWorkSecs()).toEqual([])
    expect(asked.length).toBe(1)
    expect(performance.now() - visits).toBeLessThan(4 * 300 + 5_000)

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

  // A share: what is written waits in this server's memory, and a flush or the close waits until it is over there, at 100 MB/s.
  it('a healthy copy to a slow share is not given up: what the share took is a step, and the close has little left', async () => {
    const file = join(TMP, `night-${n}`)
    writeFileSync(file, Buffer.alloc(100 << 20, 7))
    const handle = await open(file, 'r')
    const of = Object.getPrototypeOf(handle)
    await handle.close()
    const real = { write: of.write, close: of.close, datasync: of.datasync }
    let inMemory = 0
    let longest = 0
    const arrives = async () => {
      const ms = (inMemory / (100 << 20)) * 1000
      inMemory = 0
      longest = Math.max(longest, ms)
      await Bun.sleep(ms)
    }
    of.write = async function (this: unknown, ...a: unknown[]) { const w = await real.write.apply(this, a); inMemory += w.bytesWritten; return w }
    of.datasync = async function (this: unknown) { await arrives(); return real.datasync.call(this) }
    of.close = async function (this: unknown) { await arrives(); return real.close.call(this) }
    folderLimits.answerMs = 700
    const copy = () => pushBundleToLocalPath({ orgId: 'x', manifest: { orgSlug: 'shop', kind: 'full' } as any, absolutePath: file, filename: 'lgr-shop-full-2026-12-30.ndjson.zst', sha256: 'x' })
    try {
      expect(await copy()).toMatchObject({ status: 'reached', bytes: 100 << 20 })
      expect(longest).toBeLessThan(folderLimits.answerMs / 2)
      // A folder that knows no flush is copied to as before; one that says that the write failed has no copy.
      folderLimits.answerMs = saved.answerMs
      of.datasync = async () => { throw Object.assign(new Error('invalid argument'), { code: 'EINVAL' }) }
      expect((await copy())!.status).toBe('reached')
      of.datasync = async () => { throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }) }
      expect(await copy()).toMatchObject({ status: 'failed', reason: 'no space left' })
      expect(copies()).toHaveLength(1)
    } finally {
      Object.assign(of, real)
    }
  }, 60_000)

  it('a visit is as long as its steps need, one step is not, and one given up makes no other call but to clean up', async () => {
    folderLimits.answerMs = 400
    const slow = await atTheBackupFolder(share, async there => { for (let i = 0; i < 12; i++) await there(() => Bun.sleep(60)); return 'whole' })
    expect(slow).toBe('whole')
    // What it does on the server's own disk between two calls is not the folder's.
    expect(await atTheBackupFolder(share, async there => { await there(async () => {}); await Bun.sleep(600); return there(async () => 'whole') })).toBe('whole')
    let back!: () => void
    const made: string[] = []
    let over = false
    const visit = async (there: AtFolder) => {
      try {
        await there(() => new Promise<void>(resolve => { made.push('hangs'); back = resolve }))
        await there(async () => { made.push('goes on') })
      } finally {
        await there(async () => { made.push('cleans up') }, 'cleanup')
        over = true
      }
    }
    expect((await captureRejection(atTheBackupFolder(share, visit)))?.message).toStartWith(FOLDER_SILENT)
    back()
    await until(() => over)
    expect(made).toEqual(['hangs', 'cleans up'])
    expect(await atTheBackupFolder(share, there => there(async () => 'again'))).toBe('again')
  }, 60_000)

  it('one call at a time, whoever is there: the mark of the legal numbers leaves none beside a backup\'s, nor a backup beside the mark\'s', async () => {
    let now = 0
    let most = 0
    const visit = async (there: AtFolder) => { for (let i = 0; i < 5; i++) await there(async () => { most = Math.max(most, ++now); await Bun.sleep(5); now-- }) }
    await Promise.all([atTheBackupFolder(share, visit), atTheBackupFolder(share, visit, { wholeMs: 10_000 }), atTheBackupFolder(share, visit)])
    expect(most).toBe(1)

    await home('shop-mark')
    config.outbox.tokenFile = join(config.upload.dir, 'node-token')
    folderLimits.answerMs = 300
    let looks = 0
    localDisk.sameAsData = async () => { looks++; return false }
    // The backup's call hangs: the mark's visit waits its ten seconds once, and then no more. It asks nothing there.
    const asked = hangs(localDisk)
    expect((await backupBeforeUpdate()).ok).toBe(false)
    looks = 0
    await legalMarkTick()
    const second = performance.now()
    await legalMarkTick()
    expect([looks, performance.now() - second < 3_000, existsSync(legalMarkFile()!)]).toEqual([0, true, true])
    // It is back: the mark has its copy there.
    localDisk.free = saved.free
    asked[0]!(Infinity)
    await until(async () => { await legalMarkTick(); return existsSync(join(share, 'LGR', 'State')) })

    // The mark's call hangs: the backup leaves none beside it.
    let answers!: (same: boolean) => void
    localDisk.sameAsData = () => new Promise<boolean>(resolve => { looks++; answers = resolve })
    looks = 0
    await legalMarkTick()
    expect((await backupBeforeUpdate()).runs[0]!.reason).toStartWith(FOLDER_SILENT)
    expect(looks).toBe(1)
    answers(false)
  }, 60_000)

  it('a folder mounted anew is taken again while the old call still hangs, but never on the last thread', async () => {
    await home('shop-anew')
    folderLimits.answerMs = 300
    let mount = 'one'
    let threads = 8
    Object.assign(mounts, { of: () => mount, threads: () => threads })
    const asked = hangs(localDisk)
    expect((await backupBeforeUpdate()).ok).toBe(false)
    localDisk.free = saved.free
    expect((await backupBeforeUpdate()).ok).toBe(false)
    // Unmounted lazily, and mounted again under the same path.
    renameSync(share, `${share}-old`)
    mkdirSync(share)
    mount = 'two'
    folderLimits.answerMs = saved.answerMs
    threads = 2
    expect((await backupBeforeUpdate()).runs[0]!.reason).toEndWith('restart the server at a quiet moment')
    threads = 3
    expect((await backupBeforeUpdate()).ok).toBe(true)
    expect([asked.length, copies().length]).toEqual([1, 1])
    asked[0]!(Infinity)
  }, 60_000)

  it('the mount of a folder is the deepest above it, the last of those at one place', () => {
    const list = ['21 1 8:1 / / rw - ext4 /dev/sda1 rw', '40 21 0:50 / /mnt/nas rw - nfs a:/x rw', '41 21 0:51 / /mnt/my\\040disk rw - ext4 /dev/sdb1 rw', '57 21 0:60 / /mnt/nas rw - nfs a:/x rw', ''].join('\n')
    expect(['/mnt/nas', '/mnt/nas/lgr', '/mnt/nas2', '/mnt/my disk/lgr', '/'].map(p => mountIn(list, p))).toEqual(['57 0:60', '57 0:60', '21 8:1', '41 0:51', '21 8:1'])
    expect(mountIn('', '/mnt/nas')).toBe('')
    if (process.platform === 'linux') expect(mounts.of('/proc/self')).not.toBe(mounts.of('/'))
  })
})
