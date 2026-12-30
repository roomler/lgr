import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Types } from 'mongoose'
import { config } from 'config'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { BackupRun, Contact, RestoreRun } from 'db/models'
import { bundleDir } from 'services/biz/backup/backup-bundle.service'
import * as filesOf from 'services/biz/backup/backup-files.service'
import { nightsAmong, takeAway } from 'services/biz/backup/backup-retention'
import { roomForBackup } from 'services/biz/backup/backup-room'
import { applyRestore, inspectBundle } from 'services/biz/backup/backup-restore.service'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { readOrgBackupRun, roomTold } from 'services/biz/backup/backup-status.service'
import { backupBeforeUpdate, roomForUpdate } from 'services/biz/backup/pre-update-backup.service'
import { leftForDatabase, toFree, uploadsDisk } from 'services/biz/backup/upload-disk'
import { ROOM, roomText } from 'services/biz/digest/daily-digest.room'
import { renderDigestHtml } from 'services/biz/digest/daily-digest.render'
import { buildDailyDigest } from 'services/biz/digest/daily-digest.service'
import { serverStatus } from 'services/biz/node/server-status'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { createTestContact, createTestOrg, createTestUser } from '../helpers/factories'
import { toFree as toFreeOnThePage } from '../../../web/src/modules/portal/views/admin/backup-room-line'

/**
 * #1790: a shop's server whose disk has not the room for all the nights that are set. The disk here is a number: its size, less what the
 * uploads folder holds and what something else took. The backups, the files and what goes are real.
 */
/** The disk's unit: a quarter of a MB, so that sixty nights are made in seconds. */
const U = 256 * 1024
const UPLOADS_WERE = config.upload.dir
const saved = { role: config.node.role, id: (config.node as any).id, keep: config.backup.keepPerOrg, manual: config.backup.keepManualPerOrg }
let TMP = ''
const spies: Array<{ mockRestore(): void }> = []

beforeAll(async () => {
  await setupTestDB()
  TMP = mkdtempSync(join(tmpdir(), 'lgr-room-'))
}, 60_000)
afterAll(async () => {
  config.upload.dir = UPLOADS_WERE
  await teardownTestDB()
  if (TMP) rmSync(TMP, { recursive: true, force: true })
}, 60_000)
afterEach(async () => {
  for (const s of spies.splice(0)) s.mockRestore()
  Object.assign(config.node as any, { role: saved.role, id: saved.id })
  Object.assign(config.backup, { keepPerOrg: saved.keep, keepManualPerOrg: saved.manual })
  forgetAllHomes()
  await clearCollections()
}, 30_000)

function asMaster() {
  Object.assign(config.node as any, { role: 'master', id: 'node_room' })
  forgetAllHomes()
}

const used = (dir: string): number => readdirSync(dir, { withFileTypes: true }).reduce((n, e) => {
  try {
    return n + (e.isDirectory() ? used(join(dir, e.name)) : statSync(join(dir, e.name)).size)
  } catch { return n /* it went meanwhile */ }
}, 0)

/** A disk of so many units. `other`: what is on it that is not ours, in units. `least`: the least that was free when anybody asked. */
function disk(size: number, other = 0) {
  config.upload.dir = mkdtempSync(join(TMP, 'disk-'))
  const it = { other, least: Infinity, free: () => size * U - it.other * U - used(config.upload.dir) }
  spies.push(
    spyOn(uploadsDisk, 'size').mockImplementation(async () => size * U),
    spyOn(uploadsDisk, 'free').mockImplementation(async () => { const f = it.free(); it.least = Math.min(it.least, f); return Math.max(f, 0) }),
  )
  return it
}

/** An organisation whose files take so many units. */
async function shop(slug: string, files: number) {
  const org = await createTestOrg({ slug } as any)
  const id = String(org._id as Types.ObjectId)
  if (config.node.role === 'master') await homeNewOrg(id)
  await createTestContact(org._id as Types.ObjectId, { companyName: 'Купувач ЕООД' })
  const docs = join(config.upload.dir, id, 'docs')
  mkdirSync(docs, { recursive: true })
  if (files) writeFileSync(join(docs, 'scans.bin'), randomBytes(files * U))
  const names = () => (existsSync(bundleDir(id)) ? readdirSync(bundleDir(id)).filter(n => n.endsWith('.zst') || n.startsWith('.')).sort() : [])
  const nights = () => names().filter(n => /-\d\d\.files\.ndjson\.zst$/.test(n) && names().includes(n.replace('.files', ''))).map(n => n.slice(-27, -17))
  return { id, slug, docs, names, nights, oid: org._id as Types.ObjectId }
}
const day = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString().slice(0, 10)
const night = (s: { id: string }, n: number, opts: Parameters<typeof runBackupForOrg>[2] = {}) => runBackupForOrg(s.id, day(n), { mail: false, offsite: false, ...opts })
const runOf = async (s: { id: string }, n: number): Promise<any> => BackupRun.findOne({ orgId: s.id, date: day(n) }).lean()

describe('a disk with room for fewer nights than are kept', () => {
  for (const [room, least] of [[12, 9], [5, 3]] as const) {
    it(`room for ${room}: thirty nights, each of them good, and the database keeps its room`, async () => {
      asMaster()
      const size = Math.round((6 * (room + 1)) / 0.9) + 4
      const d = disk(size)
      const s = await shop('small', 6)
      const floor = await leftForDatabase()
      for (let n = 1; n <= 30; n++) {
        d.other = n * 0.02 // the shop goes on selling
        expect([n, (await night(s, n))?.status]).toEqual([n, 'completed'])
        expect(d.free()).toBeGreaterThanOrEqual(floor)
        // The newest ones, no day between them missing, each whole.
        const kept = s.nights()
        expect(kept).toEqual(Array.from({ length: kept.length }, (_, i) => day(n - kept.length + 1 + i)))
        expect(kept.length).toBeGreaterThanOrEqual(Math.min(n, least))
        expect(s.names().length).toBe(kept.length * 2)
      }
      expect(d.least).toBeGreaterThanOrEqual(floor - 4 * U)
      const { room: said } = await runOf(s, 30)
      expect(said).toMatchObject({ nights: s.nights().length, keep: 14, floorBytes: floor })
      expect(said.fits).toBe(said.nights)
      // Said from the first night on, while the disk is still empty.
      const first = (await runOf(s, 1)).room
      expect(first.fits).toBeLessThan(14)
      expect(Math.abs(first.fits - said.nights)).toBeLessThanOrEqual(1)
      // No page offers what gave way.
      expect(await BackupRun.countDocuments({ orgId: s.id, artifactPruned: { $ne: true } })).toBe(s.nights().length)
    }, 120_000)
  }

  it('what is still on its way to the disk when it is asked: an older night goes, and none fails', async () => {
    asMaster()
    const d = disk(44), s = await shop('small', 6)
    for (let n = 1; n <= 5; n++) await night(s, n)
    const floor = await leftForDatabase(), piece = U / 2
    // By the first reading there is just the room that is asked for (an eighth of the floor, and a little); then the piece before this one lands.
    for (const landsAfter of [1, 2]) {
      const room = (await roomForBackup(s.id, { kind: 'full', files: 'org', olderGiveWay: true, making: { day: day(6), suffix: '' } }))!
      const nights = s.nights().length
      d.other += (d.free() - floor - floor / 8 - 4096) / U
      let asked = 0
      const free = spyOn(uploadsDisk, 'free').mockImplementation(async () => { if (++asked === landsAfter) queueMicrotask(() => { d.other += piece / U }); return Math.max(d.free(), 0) })
      expect(await room.beforeWriting(piece).then(() => 'written', e => e.message)).toBe('written')
      free.mockRestore()
      expect(nights - s.nights().length).toBeLessThanOrEqual(1)
      expect(s.nights().length).toBeGreaterThanOrEqual(3)
      d.other = 0
    }
  }, 60_000)

  it('that is full already heals by itself, and a smaller setting works on it', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('full', 6)
    for (let n = 1; n <= 8; n++) await night(s, n)
    d.other = d.free() / U - 1 // one unit free, where 10 are the database's
    expect((await night(s, 9))?.status).toBe('completed')
    expect(d.free()).toBeGreaterThanOrEqual(await leftForDatabase())
    expect(s.nights().at(-1)).toBe(day(9))
    expect(s.nights().length).toBeGreaterThanOrEqual(3)
    config.backup.keepPerOrg = 4
    expect((await night(s, 10))?.status).toBe('completed')
    expect(s.nights().length).toBeLessThanOrEqual(4)
  })
})

describe('a disk with room', () => {
  it('sixty nights: what goes is what the setting lets go of, and nothing is told', async () => {
    const d = disk(50_000)
    for (const role of ['global', 'master'] as const) {
      if (role === 'master') asMaster()
      const s = await shop(`roomy-${role}`, 0)
      for (let n = 1; n <= 60; n++) {
        expect((await night(s, n))?.status).toBe('completed')
        if (n % 7 === 0) await night(s, n, { force: true, variant: 'data', claimKey: `manual-data-1000${n}`, filenameSuffix: `manual-data-1000${String(n % 60).padStart(2, '0')}` })
        const nights = s.names().filter(f => /-full-\d{4}-\d\d-\d\d\.ndjson\.zst$/.test(f)).map(f => f.slice(-21, -11))
        expect(nights).toEqual(Array.from({ length: Math.min(n, 14) }, (_, i) => day(n - Math.min(n, 14) + 1 + i)))
        expect(s.names().filter(f => f.includes('-manual-')).length).toBe(Math.min(Math.floor(n / 7), 5))
      }
      const { room } = await runOf(s, 60)
      expect(role === 'global' ? room : [room.nights, room.fits]).toEqual(role === 'global' ? undefined : [14, 14])
    }
    expect(d.least).toBeGreaterThan(49_000 * U)
  }, 120_000)
})

describe('a backup that does not fit whatever goes', () => {
  it('fails in words before anything is written or removed, and is tried again until there is room', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('crowded', 6)
    for (let n = 1; n <= 5; n++) await night(s, n)
    const was = s.names()
    d.other = d.free() / U + 5 // a film somebody copied there: nothing is free, and two nights are not enough
    for (let i = 0; i < 5; i++) expect(await night(s, 6)).toMatchObject({ status: 'failed', reason: expect.stringMatching(/^this backup needs 2 MB, and less than 1 MB are free on this server's disk, where 3 MB have to stay free for the database: at least [45] MB have to be freed$/) })
    expect(s.names()).toEqual(was)
    const run = await runOf(s, 6)
    expect(run).toMatchObject({ status: 'failed', reasonCode: 'no_room', completedAt: null, attempts: 0, room: { nights: 5, keep: 14, freeBytes: 0, floorBytes: 10 * U } })
    expect(run.room.needBytes).toBeGreaterThan(6 * U)
    d.other = 0
    expect((await night(s, 6))?.status).toBe('completed')
    expect(await runOf(s, 6)).toMatchObject({ status: 'completed', attempts: 1 })
    expect((await runOf(s, 6)).reasonCode).toBeUndefined()
  })

  it('the newest three stay, and a night that no other can make room for fails', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('three', 6)
    for (let n = 1; n <= 3; n++) await night(s, n)
    d.other = d.free() / U - 12
    expect(await night(s, 4)).toMatchObject({ status: 'failed' })
    expect(s.nights()).toEqual([day(1), day(2), day(3)])
  })

  it('and the disk filled while it was made: nothing half stays, nor the rows alone', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('late', 20)
    const real = filesOf.buildFilesSidecar
    spies.push(spyOn(filesOf, 'buildFilesSidecar').mockImplementation(async (...a) => { d.other = d.free() / U - 15; return real(...a) }))
    expect(await night(s, 1)).toMatchObject({ status: 'failed', reason: expect.stringContaining('have to stay free for the database') })
    expect(s.names()).toEqual([])
    expect(await runOf(s, 1)).toMatchObject({ reasonCode: 'no_room', attempts: 1 })
    expect(d.least).toBeGreaterThanOrEqual(await leftForDatabase() - 4 * U)
  })
})

describe('a night that fails for another reason', () => {
  it('costs no older one while its rows are made, and leaves nothing that is no backup', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('unlucky', 6)
    for (let n = 1; n <= 6; n++) await night(s, n)
    d.other = d.free() / U - 15 // the seventh needs one of them to go
    const was = s.names()
    const find = spyOn(Contact.collection, 'find').mockImplementation((() => { throw new Error('connection closed') }) as any)
    const failed = await night(s, 7)
    find.mockRestore()
    expect(failed).toMatchObject({ status: 'failed', reason: expect.stringContaining('connection closed') })
    expect(s.names()).toEqual(was)
    expect((await night(s, 7))?.status).toBe('completed')
    expect(s.nights()[0]).not.toBe(day(1))
  })

  it('keeps its rows, which take no night\'s place', async () => {
    asMaster()
    disk(50_000)
    config.backup.keepPerOrg = 3
    const s = await shop('rows-alone', 1)
    for (let n = 1; n <= 3; n++) await night(s, n)
    const broken = spyOn(filesOf, 'verifyFilesSidecar').mockImplementation(async () => ({ ok: false, problems: ['it does not read back'] }) as any)
    for (let n = 4; n <= 5; n++) expect((await night(s, n))?.status).toBe('failed')
    broken.mockRestore()
    expect(s.names().filter(n => n.includes(day(5)))).toEqual([`lgr-rows-alone-full-${day(5)}.ndjson.zst`])
    expect((await night(s, 6))?.status).toBe('completed')
    // Three whole nights are set, and three there are.
    expect(s.nights()).toEqual([day(2), day(3), day(6)])
    expect(nightsAmong(s.names(), 'full')).toBe(3)
  })
})

describe('several organisations on one disk', () => {
  it('the one whose backups take the most gives way, and each keeps three', async () => {
    asMaster()
    const d = disk(150)
    const [large, middle, tiny] = [await shop('large', 8), await shop('middle', 4), await shop('tiny', 0)]
    for (let n = 1; n <= 14; n++) {
      for (const s of [large, middle, tiny]) expect([n, s.slug, (await night(s, n))?.status]).toEqual([n, s.slug, 'completed'])
      expect(d.free()).toBeGreaterThanOrEqual(await leftForDatabase())
    }
    const held = (s: { id: string }) => used(bundleDir(s.id)) / U
    expect(large.nights().length).toBeGreaterThanOrEqual(3)
    expect(middle.nights().length).toBeGreaterThan(large.nights().length)
    expect(Math.abs(held(large) - held(middle))).toBeLessThan(13)
    // Its nights would have made no room.
    expect(nightsAmong(tiny.names(), 'full')).toBe(14)
  }, 120_000)

  it('on lgrai.app none gives way for another', async () => {
    const d = disk(100)
    const [one, other] = [await shop('one', 0), await shop('other', 6)]
    for (let n = 1; n <= 6; n++) await night(other, n, { variant: 'full' })
    const was = other.names()
    await night(one, 1)
    d.other = d.free() / U - 8
    // Nor does it say how much room lgrai.app has.
    expect(await night(one, 2)).toMatchObject({ status: 'failed', reason: 'this server has not enough free disk space for this backup' })
    expect((await runOf(one, 2)).room).toBeUndefined()
    expect(other.names()).toEqual(was)
  })
})

describe('what is no night', () => {
  it('a backup by hand is refused in words and costs nobody a night; one before an update has its room made', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('hands', 6)
    for (let n = 1; n <= 6; n++) await night(s, n)
    const was = s.names()
    d.other = d.free() / U - 9
    const byHand = { force: true, claimKey: 'manual-data-101010', filenameSuffix: 'manual-data-101010', variant: 'data' } as const
    expect(await night(s, 6, byHand)).toMatchObject({ status: 'failed', reason: expect.stringContaining('have to stay free for the database') })
    expect(s.names()).toEqual(was)

    // Nor where the disk had room when it began, and something filled it meanwhile.
    d.other += d.free() / U - 60
    const real = filesOf.buildFilesSidecar
    const late = spyOn(filesOf, 'buildFilesSidecar').mockImplementation(async (...a) => { d.other += d.free() / U - 12; return real(...a) })
    expect(await night(s, 6, { force: true, claimKey: 'manual-full-111111', filenameSuffix: 'manual-full-111111', variant: 'full' })).toMatchObject({ status: 'failed', reason: expect.stringContaining('have to stay free for the database') })
    late.mockRestore()
    expect(s.names()).toEqual(was)

    d.other += d.free() / U - 5
    const update = await backupBeforeUpdate(new Date(Date.UTC(2026, 9, 7, 1)))
    expect(update).toMatchObject({ ok: true, runs: [{ status: 'completed' }] })
    expect(s.nights()).toEqual([2, 3, 4, 5, 6].map(day))
  })

  it('an update without its backup is not made, and says why', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('no-update', 6)
    for (let n = 1; n <= 3; n++) await night(s, n)
    d.other = d.free() / U - 5 // half of what stays free for the database, which an update may go down to
    expect(await backupBeforeUpdate(new Date(Date.UTC(2026, 9, 4, 1)))).toMatchObject({ ok: false, runs: [{ slug: 'no-update', status: 'failed', reason: expect.stringContaining('have to stay free for the database') }] })
    expect(s.nights().length).toBe(3)
  })
})

/**
 * #1799: a night goes only for a need it can meet. The backups here are empty files of a size and the new one a file that grows, so that the
 * margin (the room of one more backup of the rows) can be larger than all that may go.
 */
describe('no night goes for nothing', () => {
  /** Fourteen nights of `nightly` units each, the last backup's rows as given, and a disk with so much free above the floor. */
  async function settled(slug: string, nightly: number, rows: number, above: number) {
    asMaster()
    const d = disk(1000)
    const s = await shop(slug, 0)
    mkdirSync(bundleDir(s.id), { recursive: true })
    for (let n = 1; n <= 14; n++) for (const end of ['', '.files']) writeFileSync(join(bundleDir(s.id), `lgr-${slug}-full-${day(n)}${end}.ndjson.zst`), Buffer.alloc(nightly / 2 * U))
    await BackupRun.create({ orgId: s.id, date: day(14), kind: 'full', claimKey: 'scheduled', status: 'completed', startedAt: new Date(), bytes: rows * U, collections: [{ name: 'contacts', model: 'Contact', count: 1, bytes: rows * 8 * U, sha256: 'x' }] } as any)
    d.other = d.free() / U - 100 - above
    /** Writes so many units, piece by piece, as a backup does. */
    const write = async (units: number, piece = 0.5) => {
      const room = (await roomForBackup(s.id, { kind: 'full', olderGiveWay: true, making: { day: day(15), suffix: '' } }))!
      for (let at = 0; at < units; at += piece) {
        await room.beforeWriting(piece * U)
        d.other += piece
      }
    }
    return { s, d, write }
  }

  it('within a few MB of the floor a small night is made, and takes none', async () => {
    const { s, d, write } = await settled('few-mb', 0.5, 0.2, 2)
    await write(0.5)
    expect(s.nights().length).toBe(14)
    expect(d.least).toBeGreaterThanOrEqual(await leftForDatabase())
  })

  it('and at the floor itself one night of its size goes for it, not eleven', async () => {
    const { s, d, write } = await settled('at-floor', 0.5, 0.2, 0)
    await write(0.5)
    expect(s.nights().length).toBeGreaterThanOrEqual(12)
    expect(d.free()).toBeGreaterThanOrEqual(await leftForDatabase())
  })

  it('the margin costs none where all of them together cannot give it', async () => {
    // A night of 60 fits in 65; the margin of 42 more is past what eleven nights of 1 can give.
    const { s, write } = await settled('margin', 1, 20, 65)
    await write(60)
    expect(s.nights().length).toBe(14)
  })

  it('and where they can give it, as many go as it takes', async () => {
    const { s, d, write } = await settled('margin-made', 4, 10, 25)
    await write(20)
    expect(s.nights().length).toBeLessThan(14)
    expect(s.nights().length).toBeGreaterThanOrEqual(8)
    expect(d.free() / U).toBeGreaterThanOrEqual(100 + 21)
  })

  it('between two looks at the margin a night goes for what is written, never for the margin', async () => {
    const { s, write } = await settled('off-step', 1, 1, 4.3)
    await write(5)
    expect(s.nights().length).toBe(13)
  })

  it('what fills the disk meanwhile past what they can give costs none, and the night fails', async () => {
    const { s, d } = await settled('filled', 1, 20, 50)
    const room = (await roomForBackup(s.id, { kind: 'full', olderGiveWay: true, making: { day: day(15), suffix: '' } }))!
    d.other += 60
    expect(await captureRejection(room.beforeWriting(U))).toMatchObject({ code: 'backup_no_room', before: false })
    expect(s.nights().length).toBe(14)
  })

  for (const [what, above, ends] of [['a night that fits without', 45, 'made'], ['one that does not', 35, 'fails']] as const) {
    it(`where removed room does not come free, ${what}: one goes, and no other in that run`, async () => {
      const { s, d, write } = await settled(`snapshot-${above}`, 6, 20, above)
      // A snapshot of the disk holds what is removed: only what is written changes what is free.
      const [free, other] = [d.free(), d.other]
      d.free = () => free - (d.other - other) * U
      const e = await write(40).then(() => undefined, (x: any) => x)
      expect([e?.code, s.nights().length]).toEqual([ends === 'made' ? undefined : 'backup_no_room', 13])
    })
  }

  it('nor does a small one whose room does not come free cost the next', async () => {
    const { s, d, write } = await settled('snapshot-small', 0.5, 0.2, 0)
    const free = d.free()
    d.free = () => free
    expect(await captureRejection(write(0.5))).toMatchObject({ code: 'backup_no_room' })
    expect(s.nights().length).toBe(13)
  })
})

/** #1799: in the order an update goes. The version is on the disk before its backup, and lies there beside those that are kept. */
describe('an update on a disk that has settled', () => {
  const at = new Date()
  /** Room for what a version of 3 units takes while it is unpacked and after, on a disk whose floor is 10: 217 MB of a floor of 2 GiB are about one of 10. */
  const version = { peakBytes: 4 * U, staysBytes: 3 * U }

  it('goes through where only the newest three nights are left, and costs none', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('settled', 6)
    for (let n = 1; n <= 3; n++) await night(s, n)
    d.other = d.free() / U - 10
    expect(await roomForUpdate(version, at)).toEqual({ ok: true })
    d.other += 3
    expect(await backupBeforeUpdate(at)).toMatchObject({ ok: true, runs: [{ status: 'completed' }] })
    expect(s.nights()).toEqual([1, 2, 3].map(day))
    expect(d.free()).toBeGreaterThanOrEqual(5 * U)
  })

  it('older nights give way for both, no more than it takes, and before anything is downloaded', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('gives', 6)
    for (let n = 1; n <= 8; n++) await night(s, n)
    d.other = d.free() / U - 2
    expect(await roomForUpdate(version, at)).toEqual({ ok: true })
    expect(s.nights()).toEqual([3, 4, 5, 6, 7, 8].map(day))
    d.other += 3
    expect((await backupBeforeUpdate(at)).ok).toBe(true)
    expect(s.nights().length).toBe(6)
  })

  it('where they cannot give it none goes, and every organisation hears how much to free, once a day', async () => {
    asMaster()
    const d = disk(100)
    const [s, other] = [await shop('short', 6), await shop('beside', 0)]
    for (let n = 1; n <= 4; n++) await night(s, n)
    const was = s.names()
    d.other = d.free() / U
    const asked = new Date() // After the nights, and one moment for both: midnight may fall between them.
    const none = await roomForUpdate({ peakBytes: 12 * U, staysBytes: 9 * U }, asked)
    expect(none).toEqual({ ok: false, reason: "the new version and the backup before it need 3 MB, and less than 1 MB are free on this server's disk, where 1 MB have to stay free for the database: at least 5 MB have to be freed" })
    expect(await roomForUpdate({ peakBytes: 12 * U, staysBytes: 9 * U }, asked)).toEqual(none)
    expect(s.names()).toEqual(was)
    for (const x of [s, other]) {
      expect(await BackupRun.countDocuments({ orgId: x.id, claimKey: /^pre-update-/ })).toBe(1)
      expect(await roomTold(x.id)).toMatchObject({ state: 'none', of: 'update', needBytes: 12 * U, freeBytes: 0, floorBytes: 5 * U })
    }
    for (const [locale, free, way] of [['bg', 'Освободете поне 5.0 MB', 'Без архив се обновява само на ръка'], ['en', 'Free at least 5.0 MB', 'updated only by hand'], ['de', 'Geben Sie mindestens 5.0 MB', 'nur von Hand'], ['mk', 'Ослободете барем 5.0 MB', 'само рачно']] as const) {
      const said = roomText((await roomTold(s.id))!, ROOM[locale])
      expect([said.includes(free), said.includes(way), said.includes('--no-backup'), said.includes('{')]).toEqual([true, true, true, false])
    }
    // Room came: the update goes, and the page says so by its backup.
    d.other = d.free() / U - 20 + d.other
    expect(await roomForUpdate(version, at)).toEqual({ ok: true })
    expect((await backupBeforeUpdate(new Date())).ok).toBe(true)
    expect((await roomTold(s.id))?.state).not.toBe('none')
  })

  it('a version that goes to another disk asks for its backup alone; a disk that does not say is not asked', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('elsewhere', 0)
    await night(s, 1)
    d.other = d.free() / U - 6
    expect(await roomForUpdate({ peakBytes: 0, staysBytes: 0 }, at)).toEqual({ ok: true })
    expect((await roomForUpdate(version, at)).ok).toBe(false)
    spies.push(spyOn(uploadsDisk, 'free').mockImplementation(async () => Infinity))
    expect(await roomForUpdate(version, at)).toEqual({ ok: true })
  })
})

describe('the numbers', () => {
  const GB = 1024 ** 3, MB = 1024 ** 2
  it('how much to free is never told as less than it is, and the same on the page and in the mail', () => {
    for (const [needBytes, freeBytes, floorBytes, more] of [
      [3 * MB, 1.5 * GB, 2 * GB, 515 * MB], [0.51 * GB, 1 * GB, 2 * GB, 1.6 * GB], [10, 0, 0, MB], [0, 9 * GB, 2 * GB, MB], [1023.5 * MB, 0, 0, 1 * GB],
    ] as const) {
      const r = { needBytes, freeBytes, floorBytes }
      expect(Math.round(toFree(r))).toBe(Math.round(more))
      expect(toFreeOnThePage(r)).toBe(toFree(r))
      expect(toFree(r)).toBeGreaterThanOrEqual(needBytes + floorBytes - freeBytes)
    }
  })

  it('a night that failed while it was written says what is free once it is gone; behind a quota that is nothing', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('quota', 6)
    await night(s, 1)
    for (const code of ['ENOSPC', 'EDQUOT']) {
      const full = spyOn(filesOf, 'buildFilesSidecar').mockImplementation(async () => { throw Object.assign(new Error('full'), { code }) })
      expect(await night(s, 2)).toMatchObject({ status: 'failed', reason: expect.stringContaining('have to be freed') })
      full.mockRestore()
      const { room, reasonCode } = await runOf(s, 2)
      expect([reasonCode, room.freeBytes]).toEqual(['no_room', code === 'EDQUOT' ? 0 : d.free()])
      expect(s.nights()).toEqual([day(1)])
    }
  })

  it('room is never told for fewer nights than stay', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('told-three', 6)
    for (let n = 1; n <= 3; n++) await night(s, n)
    d.other = d.free() / U - 2
    await night(s, 4)
    expect((await runOf(s, 4)).room).toMatchObject({ nights: 3, fits: 3 })
  })
})

describe('what does not make room', () => {
  it('files that cannot be removed: the rows they belong to stay with them', async () => {
    disk(1000)
    const s = await shop('held', 0)
    for (let n = 1; n <= 2; n++) await night(s, n, { variant: 'full' })
    const names = [`lgr-held-full-${day(1)}.ndjson.zst`, `lgr-held-full-${day(1)}.files.ndjson.zst`]
    // A folder of that name is not removed as a file is.
    rmSync(join(bundleDir(s.id), names[1]!))
    mkdirSync(join(bundleDir(s.id), names[1]!))
    expect(await takeAway(s.id, [...names, `lgr-held-full-${day(2)}.ndjson.zst`, `lgr-held-full-${day(2)}.files.ndjson.zst`])).toEqual([`lgr-held-full-${day(2)}.files.ndjson.zst`, `lgr-held-full-${day(2)}.ndjson.zst`])
    expect(s.names()).toEqual([names[1]!, names[0]!].sort())
    expect([(await runOf(s, 1)).artifactPruned, (await runOf(s, 2)).artifactPruned]).toEqual([undefined, true])
  })

  it('a removal whose room does not come free is the only one', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('snapshots', 6)
    for (let n = 1; n <= 7; n++) await night(s, n)
    // A snapshot of the disk holds what is removed.
    const left = d.free()
    d.free = () => Math.min(left, 10.01 * U)
    expect((await night(s, 8))?.status).toBe('failed')
    expect(s.nights()).toEqual([2, 3, 4, 5, 6, 7].map(day))
  })

  it('a night that is being restored from stays', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('reading', 6)
    for (let n = 1; n <= 6; n++) await night(s, n)
    await RestoreRun.create({ orgId: s.id, mode: 'merge', status: 'running', source: { type: 'run', filename: `lgr-reading-full-${day(1)}.ndjson.zst` }, startedAt: new Date(), aliveAt: new Date() } as any)
    d.other = d.free() / U - 12
    expect((await night(s, 7))?.status).toBe('completed')
    expect(s.nights()).toContain(day(1))
    expect(s.nights()).not.toContain(day(2))
  })
})

describe('what the person hears', () => {
  const digest = async (id: string, locale: string) => renderDigestHtml({ ...(await buildDailyDigest(id, day(1), { locale })), locale } as any)
  const line = (html: string, label: string) => html.split('\n').find(l => l.includes(`>${label}: `)) ?? ''

  it('while there is room: for how many nights, how many are set and why; on the page, the server\'s page and in the morning\'s mail', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('told', 6)
    await night(s, 1)
    const said = await roomTold(s.id)
    expect(said).toMatchObject({ state: 'short', of: 'night', nights: 1, keep: 14, floorBytes: 10 * U })
    expect(said!.fits).toBeGreaterThan(10)
    expect(said!.fits).toBeLessThan(14)
    expect((await serverStatus(s.id) as any).org.backupRoom).toMatchObject({ state: 'short', fits: said!.fits })
    expect(line(await digest(s.id, 'bg'), 'Място за архиви')).toMatch(/на диска има място за около 1\d нощи, а са зададени 14; сега се пазят 1\. Свободни са [\d.]+ MB, а 2\.5 MB трябва да останат свободни за базата данни; една нощ заема 1\.\d MB\./)

    // As many as there is room for: nothing to say.
    config.backup.keepPerOrg = 5
    await night(s, 2)
    expect(await roomTold(s.id)).toBeNull()
    expect(line(await digest(s.id, 'en'), 'Room for backups')).toBe('')

    // A press of the button that found no room is told where it was pressed.
    d.other = d.free() / U - 9
    await night(s, 2, { force: true, claimKey: 'manual-data-101010', filenameSuffix: 'manual-data-101010', variant: 'data' })
    expect(await roomTold(s.id)).toBeNull()
  })

  it('and when a night or the backup before an update found none, in four languages', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('none', 6)
    for (let n = 1; n <= 3; n++) await night(s, n)
    d.other = d.free() / U - 8
    await night(s, 4)
    expect(await roomTold(s.id)).toMatchObject({ state: 'none', of: 'night', freeBytes: 8 * U, nights: 3 })
    for (const [locale, label, words] of [
      ['bg', 'Място за архиви', 'НОЩНИЯТ АРХИВ НЕ Е НАПРАВЕН'], ['en', 'Room for backups', 'THE NIGHTLY BACKUP WAS NOT MADE'],
      ['de', 'Platz für Sicherungen', 'DIE NÄCHTLICHE SICHERUNG WURDE NICHT ERSTELLT'], ['mk', 'Место за бекапи', 'НОЌНИОТ БЕКАП НЕ Е НАПРАВЕН'],
    ] as const) {
      const said = line(await digest(s.id, locale), label)
      expect(said).toContain(words)
      expect(said).toMatch(/2\.0 MB.+2\.5 MB.+[23]\.0 MB/)
      expect(said).not.toContain('{')
    }
    d.other += 3
    await backupBeforeUpdate(new Date())
    expect(await roomTold(s.id)).toMatchObject({ state: 'none', of: 'update', floorBytes: 5 * U })
    expect(line(await digest(s.id, 'bg'), 'Място за архиви')).toContain('СЪРВЪРЪТ НЕ Е ОБНОВЕН')
    // The section of the backups says it too, not in the server's English.
    expect(await readOrgBackupRun(s.id)).toMatchObject({ status: 'failed', noRoom: { floorBytes: 5 * U } })
  })
})

describe('a restore', () => {
  async function restore(s: Awaited<ReturnType<typeof shop>>, n: number, restoreFiles: boolean) {
    const user = await createTestUser(s.oid, { email: `${s.slug}-${restoreFiles}@room.test`, role: 'admin' } as any)
    const actor = { userId: String(user._id), email: 'x@room.test' }
    const source = { type: 'run' as const, runId: String((await runOf(s, n))._id) }
    const inspection: any = await inspectBundle(s.id, source, actor)
    return applyRestore(s.id, source, { mode: 'merge', confirmSlug: s.slug, restoreFiles, inspectionId: String(inspection._id), actor })
  }

  it('whose safety copy has no room is refused before anything is changed, and takes no night', async () => {
    const d = disk(100)
    const s = await shop('safety', 0)
    for (let n = 1; n <= 5; n++) await night(s, n)
    await Contact.deleteMany({ orgId: s.id })
    d.other = d.free() / U - 9
    const e = await captureRejection(restore(s, 5, false))
    expect([e.code, e.message, await Contact.countDocuments({ orgId: s.id })]).toEqual(['restore_safety_no_room', expect.stringMatching(/^the safety copy that a restore takes first needs less than 1 MB, and 2 MB are free .+: at least 1 MB have to be freed\. Nothing was changed$/), 0])
    expect([s.names().length, existsSync(join(bundleDir(s.id), 'safety')) ? readdirSync(join(bundleDir(s.id), 'safety')) : []]).toEqual([5, []])
  })

  it('takes away what a killed one left, though it is no hour old, and leaves a file that is being written', async () => {
    disk(1000)
    const s = await shop('halves', 0)
    await night(s, 1)
    const [dead, alive, backups] = ['.restore-dead.part', '.restore-alive.part', '.of-a-backup.part'].map(n => join(bundleDir(s.id), n)) as [string, string, string]
    for (const f of [dead, alive, backups]) writeFileSync(f, 'x')
    for (const f of [dead, backups]) utimesSync(f, new Date(), new Date(Date.now() - 3 * 60_000))
    expect(((await restore(s, 1, false)) as any).status).toBe('completed')
    expect([dead, alive, backups].map(existsSync)).toEqual([false, true, true])
  })

  it('a folder that stands where a file belongs costs that file alone, and it is named', async () => {
    disk(1000)
    const s = await shop('in-the-way', 0)
    for (const n of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(s.docs, n), n)
    mkdirSync(join(s.docs, 'd'))
    writeFileSync(join(s.docs, 'd', 'e.txt'), 'e')
    writeFileSync(join(s.docs, 'f.txt'), 'f')
    await night(s, 1, { variant: 'full' })
    rmSync(s.docs, { recursive: true })
    mkdirSync(join(s.docs, 'a.txt'), { recursive: true })
    writeFileSync(join(s.docs, 'd'), 'a file where a folder was')
    const run: any = await restore(s, 1, true)
    expect(run.status).toBe('completed')
    expect(run.warnings).toContain('2 files did not come, because a folder stands where they belong: a.txt, d/e.txt')
    expect(['b.txt', 'c.txt', 'f.txt'].map(n => readFileSync(join(s.docs, n), 'utf8'))).toEqual(['b.txt', 'c.txt', 'f'])
  })
})
