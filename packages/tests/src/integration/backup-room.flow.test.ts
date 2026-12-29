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
import { applyRestore, inspectBundle } from 'services/biz/backup/backup-restore.service'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { readOrgBackupRun, roomTold } from 'services/biz/backup/backup-status.service'
import { backupBeforeUpdate } from 'services/biz/backup/pre-update-backup.service'
import { leftForDatabase, uploadsDisk } from 'services/biz/backup/upload-disk'
import { renderDigestHtml } from 'services/biz/digest/daily-digest.render'
import { buildDailyDigest } from 'services/biz/digest/daily-digest.service'
import { serverStatus } from 'services/biz/node/server-status'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { createTestContact, createTestOrg, createTestUser } from '../helpers/factories'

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
    for (let i = 0; i < 5; i++) expect(await night(s, 6)).toMatchObject({ status: 'failed', reason: expect.stringMatching(/^this backup needs \d+ MB, and less than 1 MB are free on this server's disk, of which 3 MB stay for the database$/) })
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
    expect(await night(s, 1)).toMatchObject({ status: 'failed', reason: expect.stringContaining('stay for the database') })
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
    expect(await night(s, 6, byHand)).toMatchObject({ status: 'failed', reason: expect.stringContaining('stay for the database') })
    expect(s.names()).toEqual(was)

    // Nor where the disk had room when it began, and something filled it meanwhile.
    d.other += d.free() / U - 60
    const real = filesOf.buildFilesSidecar
    const late = spyOn(filesOf, 'buildFilesSidecar').mockImplementation(async (...a) => { d.other += d.free() / U - 12; return real(...a) })
    expect(await night(s, 6, { force: true, claimKey: 'manual-full-111111', filenameSuffix: 'manual-full-111111', variant: 'full' })).toMatchObject({ status: 'failed', reason: expect.stringContaining('stay for the database') })
    late.mockRestore()
    expect(s.names()).toEqual(was)

    d.other += d.free() / U - 9
    const update = await backupBeforeUpdate(new Date(Date.UTC(2026, 9, 7, 1)))
    expect(update).toMatchObject({ ok: true, runs: [{ status: 'completed' }] })
    expect(s.nights()).toEqual([2, 3, 4, 5, 6].map(day))
  })

  it('an update without its backup is not made, and says why', async () => {
    asMaster()
    const d = disk(100)
    const s = await shop('no-update', 6)
    for (let n = 1; n <= 3; n++) await night(s, n)
    d.other = d.free() / U - 9
    expect(await backupBeforeUpdate(new Date(Date.UTC(2026, 9, 4, 1)))).toMatchObject({ ok: false, runs: [{ slug: 'no-update', status: 'failed', reason: expect.stringContaining('stay for the database') }] })
    expect(s.nights().length).toBe(3)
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
    d.free = () => Math.min(left, 11 * U)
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
  const line = (html: string, label: string) => html.split('\n').find(l => l.includes(`>${label}: `))?.replace(/<[^>]*>/g, '') ?? ''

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
    expect(line(await digest(s.id, 'bg'), 'Място за архиви')).toMatch(/на диска има място за около 1\d нощи, а са зададени 14; сега се пазят 1\. Свободни са [\d.]+ MB, от които 2\.5 MB остават за базата данни, а една нощ заема 1\.\d MB\./)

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
      expect(said).toMatch(/2\.0 MB.+2\.5 MB/)
      expect(said).not.toContain('{')
    }
    await backupBeforeUpdate(new Date())
    expect(await roomTold(s.id)).toMatchObject({ state: 'none', of: 'update' })
    expect(line(await digest(s.id, 'bg'), 'Място за архиви')).toContain('СЪРВЪРЪТ НЕ Е ОБНОВЕН')
    // The section of the backups says it too, not in the server's English.
    expect(await readOrgBackupRun(s.id)).toMatchObject({ status: 'failed', noRoom: { floorBytes: 10 * U } })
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
    expect([e.code, e.message, await Contact.countDocuments({ orgId: s.id })]).toEqual(['restore_safety_no_room', expect.stringMatching(/^the safety copy that a restore takes first needs less than 1 MB, and 2 MB are free .+ Nothing was changed$/), 0])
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
