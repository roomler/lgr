import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import type { Types } from 'mongoose'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { orgYearNow, createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { config } from 'config'
import { AuditLog, OrgHome, ReplOrg, Sequence } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { journalHwmTick, lockLegalSeries } from 'services/biz/home/series-lock.service'
import { asides, driveLimits, legalMarkFile, legalMarkOf, legalMarkTick, thisStart } from 'services/biz/home/legal-mark.service'
import { logger } from 'services/logger'
import { recordLastNumbers, legalSeriesOf } from 'services/biz/move/promote.service'
import { generateUNP, getNextNumber, legalCounterKey } from 'services/biz/sequence.service'
import { localDisk } from 'services/biz/backup/backup-destinations.service'
import { atTheBackupFolder } from 'services/biz/backup/backup-folder'
import { captureOn } from 'services/biz/replication/engine'
import { numberingController } from '../../../api/src/controllers/numbering.controller'

/**
 * A mark of the legal counters kept OUTSIDE the database (#549, FR-20.51, plan A.7.5): beside the
 * node token and copied to the backup drive. A database put back from outside the app locks legal
 * numbering, on an Air-gapped master too, whose journal mark sees nothing; a whole system disk put
 * back is caught by the drive's copy; the unlock resumes above the mark; and a person can lock it by
 * hand, the runbook's step for a revert nothing can see.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const NODE = 'master-legalmarktest0000'
const saved = {
  role: config.node.role,
  id: (config.node as any).id,
  tokenFile: config.outbox.tokenFile,
  upload: config.upload.dir,
  localPath: config.backup.localPath,
  sameAsData: localDisk.sameAsData,
  limits: { ...driveLimits },
  list: asides.list,
  start: thisStart.at,
}
let root = ''
let drive = ''
let n = 0
const year = orgYearNow()
const SALES = `SALES_DOC|${year}`

beforeAll(async () => {
  await setupTestDB()
}, 60_000)
afterAll(async () => {
  await teardownTestDB()
}, 60_000)
beforeEach(() => {
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = NODE
  root = mkdtempSync(join(tmpdir(), 'lgr-lm-'))
  ;(config.upload as any).dir = join(root, 'uploads')
  mkdirSync(join(root, 'uploads'), { recursive: true })
  mkdirSync(join(root, 'state'), { recursive: true })
  ;(config.outbox as any).tokenFile = join(root, 'state', 'node-token.json')
  // No backup location unless a test plugs one in.
  ;(config.backup as any).localPath = ''
  drive = join(root, 'drive')
})
afterEach(async () => {
  asides.list = saved.list
  await asides.swept
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  ;(config.outbox as any).tokenFile = saved.tokenFile
  ;(config.upload as any).dir = saved.upload
  ;(config.backup as any).localPath = saved.localPath
  localDisk.sameAsData = saved.sameAsData
  Object.assign(driveLimits, saved.limits)
  thisStart.at = saved.start
  forgetAllHomes()
  if (root) rmSync(root, { recursive: true, force: true })
  await clearCollections()
}, 60_000)

/** A backup drive, plugged in: a folder the tests' `localDisk` says is another disk. */
function plugDrive() {
  mkdirSync(drive, { recursive: true })
  ;(config.backup as any).localPath = drive
  localDisk.sameAsData = async () => false
}
/** The drive is gone, its folder with it. ⚠ Never an empty path: `rmSync('')` deletes the checkout. */
const unplug = () => { if (drive) rmSync(drive, { recursive: true, force: true }) }
/** The server stopped and starts again: what was written before is before this start, what comes is after it. */
async function startAgain() {
  await Bun.sleep(5)
  thisStart.at = Date.now()
  await Bun.sleep(5)
}
const driveCopy = () => join(drive, 'LGR', 'State', `legal-mark-${NODE}.json`)
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const markOf = (file: string, orgId: string, key = SALES) => read(file).orgs?.[orgId]?.[key]?.last

/** An org written on this master (active), its sales series at 120, and nothing captured: Air-gapped. */
async function homeHere(state = 'active') {
  const org = await createTestOrg({ slug: `legal-mark-${++n}` } as any)
  // Home here first: on a master, the write guard refuses an org's writes anywhere else.
  await OrgHome.collection.insertOne({ orgId: org._id, home: NODE, epoch: 1, state, since: new Date() } as any)
  forgetAllHomes()
  const admin = await createTestUser(org._id as any, { role: 'admin' } as any)
  await ReplOrg.collection.insertOne({ orgId: org._id, enabled: true, seq: 50, pages: [] } as any)
  await Sequence.collection.insertOne({ orgId: org._id, prefix: 'SALES_DOC', year, lastNumber: 120 } as any)
  forgetAllHomes()
  return { orgId: String(org._id), oid: org._id as any, admin, by: { id: String(admin._id) } }
}
/** The database put back from outside the app (raw, past every hook): the sales counter where a backup had it. */
const putBack = (oid: unknown, last: number) => Sequence.collection.updateOne({ orgId: oid, prefix: 'SALES_DOC', year } as any, { $set: { lastNumber: last } })
/** Waits for what another call brings about. */
async function until(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(10)
  expect(done()).toBe(true)
}
const frozen = async (oid: unknown) => ((await OrgHome.findOne({ orgId: oid }).lean()) as any)?.seriesFrozen
const all = async (orgId: string, last: number) => (await legalSeriesOf(orgId)).map(s => ({ ...s, last: s.prefix === 'SALES_DOC' ? last : s.last }))
async function issue(orgId: string, count: number) {
  for (let i = 0; i < count; i++) await getNextNumber(orgId, 'SALES_DOC')
}

describe('the legal counters\' mark, outside the database (#549)', () => {
  it('is written from the counters, rises as numbers are issued (sales documents, cash sales, УНП), and locks nothing', async () => {
    const s = await homeHere()
    const file = legalMarkFile()!
    expect(existsSync(file)).toBe(false)
    expect(await legalMarkTick()).toBe(0)
    expect(markOf(file, s.orgId)).toBe(120)
    expect(read(file).node).toBe(NODE)

    await issue(s.orgId, 3)
    await getNextNumber(s.orgId, 'CASH_SALE')
    expect(await generateUNP(s.orgId, 'AB123456', '0001')).toBe('AB123456-0001-0000001')
    expect(await legalMarkTick()).toBe(0)
    expect(markOf(file, s.orgId)).toBe(123)
    expect(markOf(file, s.orgId, `CASH_SALE|${year}`)).toBe(1)
    expect(markOf(file, s.orgId, 'UNP-AB123456|0')).toBe(1)
    expect(await frozen(s.oid)).toBeUndefined()
    expect(await legalMarkOf(s.orgId)).toEqual([
      { prefix: 'CASH_SALE', year, last: 1, at: expect.any(String), from: 'local' },
      { prefix: 'SALES_DOC', year, last: 123, at: expect.any(String), from: 'local' },
      { prefix: 'UNP-AB123456', year: 0, last: 1, at: expect.any(String), from: 'local' },
    ])
  }, 60_000)

  it('an Air-gapped master whose database alone went back: the journal\'s mark sees nothing, the legal mark locks', async () => {
    const s = await homeHere()
    // Air-gapped: nothing captures, so the journal's `seq` never moves with the sales.
    expect(captureOn()).toBe(false)
    expect(await journalHwmTick()).toBe(0)
    expect(await legalMarkTick()).toBe(0)
    await issue(s.orgId, 5)
    expect(await legalMarkTick()).toBe(0)
    expect(markOf(legalMarkFile()!, s.orgId)).toBe(125)

    // The database is put back from outside the app (a copied data folder, a dump): sales at 120.
    await putBack(s.oid, 120)
    // Fail-first: the journal's own mark, the only check before #549, finds nothing to see.
    expect(await journalHwmTick()).toBe(0)
    expect(await frozen(s.oid)).toBeUndefined()
    expect(await legalMarkTick()).toBe(1)
    expect(await frozen(s.oid)).toMatchObject({
      reason: 'restored',
      detail: expect.stringMatching(new RegExp(`SALES_DOC ${year} is at 120 here, and this server had issued up to 125 \\(its mark beside the database\\)`)),
    })
    expect((await captureRejection(getNextNumber(s.orgId, 'SALES_DOC')))?.code).toBe('series_frozen')
    // The mark stays as the evidence: never lowered, and a second tick locks nothing more.
    expect(markOf(legalMarkFile()!, s.orgId)).toBe(125)
    expect(await legalMarkTick()).toBe(0)
    expect(markOf(legalMarkFile()!, s.orgId)).toBe(125)
  }, 60_000)

  it('a whole system disk put back: the mark beside the database went back with it, the backup drive\'s copy did not', async () => {
    plugDrive()
    const s = await homeHere()
    const file = legalMarkFile()!
    expect(await legalMarkTick()).toBe(0)
    const atImage = readFileSync(file, 'utf8')
    // The copy on the drive is the mark itself.
    expect(read(driveCopy())).toMatchObject(JSON.parse(atImage))
    await issue(s.orgId, 10)
    expect(await legalMarkTick()).toBe(0)
    expect(markOf(driveCopy(), s.orgId)).toBe(130)

    // The disk image goes back on: database AND the mark beside it, as they were at 120.
    writeFileSync(file, atImage)
    await putBack(s.oid, 120)
    expect(await legalMarkTick()).toBe(1)
    expect(await frozen(s.oid)).toMatchObject({ reason: 'restored', detail: expect.stringContaining('up to 130 (its mark on the backup drive)') })
    // The mark beside the database learns the drive's: never lower again.
    expect(markOf(file, s.orgId)).toBe(130)
    expect(await legalMarkOf(s.orgId)).toContainEqual({ prefix: 'SALES_DOC', year, last: 130, at: expect.any(String), from: 'local' })
  }, 60_000)

  it('no drive, a drive that is not there, or one on the data\'s own disk: no copy and no error, and the mark beside the database still locks', async () => {
    const s = await homeHere()
    // Configured, but unplugged: the location is never created.
    ;(config.backup as any).localPath = join(root, 'unplugged')
    expect(await legalMarkTick()).toBe(0)
    expect(existsSync(join(root, 'unplugged'))).toBe(false)
    // There, but on the disk the data is on (an empty mount point left behind): no copy goes there.
    mkdirSync(drive, { recursive: true })
    ;(config.backup as any).localPath = drive
    localDisk.sameAsData = async () => true
    await issue(s.orgId, 2)
    expect(await legalMarkTick()).toBe(0)
    expect(existsSync(join(drive, 'LGR'))).toBe(false)
    expect(markOf(legalMarkFile()!, s.orgId)).toBe(122)
    // The mark beside the database still sees the database go back.
    await putBack(s.oid, 121)
    expect(await legalMarkTick()).toBe(1)
    expect(await frozen(s.oid)).toMatchObject({ reason: 'restored' })
  }, 60_000)

  it('an older copy on the drive (a rotated drive brought back) locks nothing and is brought up to date; another server\'s copy is no evidence', async () => {
    plugDrive()
    const s = await homeHere()
    await issue(s.orgId, 5)
    expect(await legalMarkTick()).toBe(0)
    // Last month's drive: its copy says 100.
    const copy = read(driveCopy())
    copy.orgs[s.orgId][SALES].last = 100
    writeFileSync(driveCopy(), JSON.stringify(copy))
    expect(await legalMarkTick()).toBe(0)
    expect(await frozen(s.oid)).toBeUndefined()
    expect(markOf(driveCopy(), s.orgId)).toBe(125)
    // A copy that names another server, however high, says nothing of this one, and is replaced.
    writeFileSync(driveCopy(), JSON.stringify({ v: 1, node: 'master-someoneelse00000', orgs: { [s.orgId]: { [SALES]: { last: 999, at: new Date().toISOString() } } } }))
    expect(await legalMarkTick()).toBe(0)
    expect(await frozen(s.oid)).toBeUndefined()
    expect(read(driveCopy()).node).toBe(NODE)
    expect(markOf(driveCopy(), s.orgId)).toBe(125)
  }, 60_000)

  it('the unlock resumes above the mark, even under a lower reading, says so in the audit, and the next tick is quiet', async () => {
    const s = await homeHere()
    await issue(s.orgId, 5)
    expect(await legalMarkTick()).toBe(0)
    await putBack(s.oid, 120)
    expect(await legalMarkTick()).toBe(1)
    // The person reads 122 off the paper: the mark knows this server issued up to 125.
    await recordLastNumbers(s.orgId, s.by, await all(s.orgId, 122))
    expect(await frozen(s.oid)).toBeUndefined()
    expect(await getNextNumber(s.orgId, 'SALES_DOC')).toBe(`SALES_DOC-${year}-00126`)
    expect(await legalMarkTick()).toBe(0)
    expect(await frozen(s.oid)).toBeUndefined()
    let audit: any = null
    for (let i = 0; i < 100 && !audit; i++) {
      audit = await AuditLog.findOne({ orgId: s.oid, entityType: 'sequence', entityName: 'last numbers issued at the site' }).lean()
      if (!audit) await Bun.sleep(20)
    }
    expect(audit.changes).toContainEqual(expect.objectContaining({ field: `SALES_DOC ${year}: this server's mark (beside the database)`, oldValue: 122, newValue: 125 }))
  }, 60_000)

  it('off a master, for an org written elsewhere, or for one a move is still bringing in (frozen): nothing', async () => {
    const s = await homeHere()
    await issue(s.orgId, 5)
    expect(await legalMarkTick()).toBe(0)
    const file = legalMarkFile()!
    // lgrai.app keeps no mark.
    ;(config.node as any).role = 'global'
    await putBack(s.oid, 100)
    expect(await legalMarkTick()).toBe(0)
    expect(await frozen(s.oid)).toBeUndefined()
    ;(config.node as any).role = 'master'
    // The org left: not this server's to lock, and its mark stays as it was.
    await OrgHome.updateOne({ orgId: s.oid }, { $set: { home: 'global' } })
    forgetAllHomes()
    expect(await legalMarkTick()).toBe(0)
    expect(await frozen(s.oid)).toBeUndefined()
    expect(markOf(file, s.orgId)).toBe(125)
    // It comes back by a move: frozen while its copy is imported, every counter empty meanwhile.
    await OrgHome.updateOne({ orgId: s.oid }, { $set: { home: NODE, state: 'frozen', epoch: 3 } })
    forgetAllHomes()
    await Sequence.collection.deleteMany({ orgId: s.oid } as any)
    expect(await legalMarkTick()).toBe(0)
    expect(await frozen(s.oid)).toBeUndefined()
    // Imported whole, lgrai.app's counters above this server's old mark; active: the mark follows.
    await Sequence.collection.insertOne({ orgId: s.oid, prefix: 'SALES_DOC', year, lastNumber: 140 } as any)
    await OrgHome.updateOne({ orgId: s.oid }, { $set: { state: 'active' } })
    forgetAllHomes()
    expect(await legalMarkTick()).toBe(0)
    expect(await frozen(s.oid)).toBeUndefined()
    expect(markOf(file, s.orgId)).toBe(140)
  }, 60_000)

  it('legacy per-operator УНП rows, display overrides and other series are no legal counter; a damaged mark is no floor', async () => {
    expect(legalCounterKey('SALES_DOC', year)).toBe(SALES)
    expect(legalCounterKey('CASH_SALE', year)).toBe(`CASH_SALE|${year}`)
    expect(legalCounterKey('UNP-AB123456', 0)).toBe('UNP-AB123456|0')
    expect(legalCounterKey('SALES_DOC', 0)).toBeNull()
    expect(legalCounterKey('UNP-AB123456-0001', 0)).toBeNull()
    expect(legalCounterKey('BILL', year)).toBeNull()
    const s = await homeHere()
    await Sequence.collection.insertMany([
      { orgId: s.oid, prefix: 'UNP-AB123456-0001', year: 0, lastNumber: 50 },
      { orgId: s.oid, prefix: 'SALES_DOC', year: 0, lastNumber: 0, displayPrefix: 'ФАК' },
      { orgId: s.oid, prefix: 'BILL', year, lastNumber: 9 },
    ] as any)
    expect(await legalMarkTick()).toBe(0)
    expect(Object.keys(read(legalMarkFile()!).orgs[s.orgId])).toEqual([SALES])
    // A mark file carrying what no counter could hold (damage, or a hand edit) is read without it.
    const file = legalMarkFile()!
    const damaged = read(file)
    damaged.orgs[s.orgId][SALES].last = 10 ** 12
    damaged.orgs[s.orgId]['UNP-AB123456-0001|0'] = { last: 999, at: new Date().toISOString() }
    writeFileSync(file, JSON.stringify(damaged))
    expect(await legalMarkTick()).toBe(0)
    expect(await frozen(s.oid)).toBeUndefined()
    expect(read(file).orgs[s.orgId]).toEqual({ [SALES]: { last: 120, at: expect.any(String) } })
    // One that is not JSON is kept aside under a dated name, never lost (a second one too), and a new mark starts.
    writeFileSync(file, '{ not json')
    expect(await legalMarkTick(new Date('2026-11-08T10:00:00Z'))).toBe(0)
    writeFileSync(file, 'damaged again')
    expect(await legalMarkTick(new Date('2026-11-08T10:01:00Z'))).toBe(0)
    const aside = readdirSync(dirname(file)).filter(f => f.startsWith('legal-mark.json.unreadable-')).sort()
    expect(aside.map(f => readFileSync(join(dirname(file), f), 'utf8'))).toEqual(['{ not json', 'damaged again'])
    expect(markOf(file, s.orgId)).toBe(120)
  }, 60_000)

  it('a ten-digit counter keeps its mark: a series that goes on from another system\'s numbers is watched like any other', async () => {
    const s = await homeHere()
    // Where a series stands that continues the ten-digit numbers of the system it replaced.
    await Sequence.collection.updateOne({ orgId: s.oid, prefix: 'SALES_DOC', year } as any, { $set: { lastNumber: 3_000_004_106 } })
    expect(await legalMarkTick()).toBe(0)
    await issue(s.orgId, 2)
    expect(await legalMarkTick()).toBe(0)
    expect(markOf(legalMarkFile()!, s.orgId)).toBe(3_000_004_108)
    // The database put back: the mark is read as the floor it is. Under a nine-digit ceiling it was
    // dropped as damage at every read, and this locked nothing.
    await putBack(s.oid, 3_000_004_106)
    expect(await legalMarkTick()).toBe(1)
    expect(await frozen(s.oid)).toMatchObject({ reason: 'restored' })
    expect((await captureRejection(getNextNumber(s.orgId, 'SALES_DOC')))?.code).toBe('series_frozen')
    expect(markOf(legalMarkFile()!, s.orgId)).toBe(3_000_004_108)
  }, 60_000)

  it('a backup share that does not answer: the tick ends within its bound, the database is still checked, and the hung share is not asked again', async () => {
    const s = await homeHere()
    await issue(s.orgId, 5)
    expect(await legalMarkTick()).toBe(0)
    // A share whose server went away: the check of its disk never answers.
    mkdirSync(drive, { recursive: true })
    ;(config.backup as any).localPath = drive
    let calls = 0
    let release!: (same: boolean) => void
    localDisk.sameAsData = () => {
      calls++
      return new Promise<boolean>(resolve => { release = resolve })
    }
    await putBack(s.oid, 120)
    const t0 = Date.now()
    expect(await legalMarkTick()).toBe(1)
    expect(Date.now() - t0).toBeLessThan(12_000)
    expect(await frozen(s.oid)).toMatchObject({ reason: 'restored', detail: expect.stringContaining('up to 125 (its mark beside the database)') })
    expect(calls).toBe(1)
    // A minute later the earlier request still hangs: the share is not asked again, and the tick is quick.
    const t1 = Date.now()
    expect(await legalMarkTick()).toBe(0)
    expect(Date.now() - t1).toBeLessThan(2_000)
    expect(calls).toBe(1)
    // The share answers again: its request ends, and the copy there is kept again.
    localDisk.sameAsData = async () => false
    release(false)
    for (let i = 0; i < 50 && !existsSync(driveCopy()); i++) {
      await legalMarkTick()
      await Bun.sleep(20)
    }
    expect(markOf(driveCopy(), s.orgId)).toBe(125)
  }, 60_000)

  it('a mark that cannot be READ is no damage: left as it is, not replaced, and the unlock waits for it; the rollback is caught once it reads', async () => {
    const s = await homeHere()
    await issue(s.orgId, 5)
    expect(await legalMarkTick()).toBe(0)
    const file = legalMarkFile()!
    const held = readFileSync(file, 'utf8')
    // Something holds it this minute: a folder in its place reads as an I/O error, as a lock does.
    const hold = () => { rmSync(file, { recursive: true, force: true }); mkdirSync(file) }
    const letGo = () => { rmSync(file, { recursive: true, force: true }); writeFileSync(file, held) }
    hold()
    await putBack(s.oid, 120)
    expect(await legalMarkTick()).toBe(0)
    // Left as it is: never set aside as damage, never replaced by a mark made of the counters.
    expect(statSync(file).isDirectory()).toBe(true)
    expect(readdirSync(dirname(file)).filter(f => f.includes('unreadable'))).toEqual([])
    expect(await frozen(s.oid)).toBeUndefined()
    // It reads again: the mark it held still stands, and the rollback is caught.
    letGo()
    expect(await legalMarkTick()).toBe(1)
    expect(await frozen(s.oid)).toMatchObject({ reason: 'restored' })
    // An unlock while it cannot be read is refused, with nothing written.
    hold()
    const refused: any = await captureRejection(recordLastNumbers(s.orgId, s.by, await all(s.orgId, 121)))
    expect([refused?.statusCode, refused?.code]).toEqual([503, 'mark_unreadable'])
    expect(await frozen(s.oid)).toMatchObject({ reason: 'restored' })
    expect(((await Sequence.collection.findOne({ orgId: s.oid, prefix: 'SALES_DOC', year } as any)) as any)?.lastNumber).toBe(120)
    letGo()
    await recordLastNumbers(s.orgId, s.by, await all(s.orgId, 121))
    expect(await getNextNumber(s.orgId, 'SALES_DOC')).toBe(`SALES_DOC-${year}-00126`)
  }, 60_000)

  it('an unlock that lands while a tick holds the backup drive still resumes above the drive\'s copy', async () => {
    plugDrive()
    const s = await homeHere()
    const file = legalMarkFile()!
    expect(await legalMarkTick()).toBe(0)
    const atImage = readFileSync(file, 'utf8')
    await issue(s.orgId, 5)
    expect(await legalMarkTick()).toBe(0)
    expect(markOf(driveCopy(), s.orgId)).toBe(125)
    // The system disk goes back to its image (the database and the mark beside it at 120), and a person
    // locks numbering before any tick has read the drive's copy.
    writeFileSync(file, atImage)
    await putBack(s.oid, 120)
    await startAgain()
    expect(await lockLegalSeries(s.orgId, 'restored', 'locked by hand')).toBe(true)
    // The minute's tick is on the drive (a slow USB disk) as the person records 121 off the paper.
    let calls = 0
    localDisk.sameAsData = () => {
      calls++
      return new Promise<boolean>(resolve => setTimeout(() => resolve(false), 300))
    }
    const tick = legalMarkTick()
    while (calls === 0) await Bun.sleep(5)
    await recordLastNumbers(s.orgId, s.by, await all(s.orgId, 121))
    await tick
    // Above the drive's 125, never from 122: 122 to 125 were given before the disk went back.
    expect(await getNextNumber(s.orgId, 'SALES_DOC')).toBe(`SALES_DOC-${year}-00126`)
  }, 60_000)

  it('with the mark beside the database unreadable, the backup drive\'s copy still catches a rollback', async () => {
    plugDrive()
    const s = await homeHere()
    await issue(s.orgId, 5)
    expect(await legalMarkTick()).toBe(0)
    const file = legalMarkFile()!
    rmSync(file)
    mkdirSync(file)
    await putBack(s.oid, 120)
    expect(await legalMarkTick()).toBe(1)
    expect(await frozen(s.oid)).toMatchObject({ reason: 'restored', detail: expect.stringContaining('up to 125 (its mark on the backup drive)') })
    expect(statSync(file).isDirectory()).toBe(true)
    expect(markOf(driveCopy(), s.orgId)).toBe(125)
  }, 60_000)

  it('a mark that cannot be written is logged, never thrown, and the database is still checked', async () => {
    const s = await homeHere()
    await issue(s.orgId, 1)
    // The state folder is a file: nothing can be read or written there.
    writeFileSync(join(root, 'blocked'), 'x')
    ;(config.outbox as any).tokenFile = join(root, 'blocked', 'node-token.json')
    expect(await legalMarkTick()).toBe(0)
    expect(await frozen(s.oid)).toBeUndefined()
  }, 60_000)
})

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const app = new Elysia().use(numberingController)
const token = (u: any, orgId: string, role: string) => (signer as any).decorator.jwt.sign({ id: String(u._id), orgId, role, email: `${role}@lock.test`, username: role, firstName: 'Ана', lastName: 'Петрова', permissions: [] })
async function call(method: string, path: string, bearer: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost${path}`, {
    method,
    headers: { authorization: `Bearer ${bearer}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
  let json: any = null
  try { json = await res.json() } catch { /* empty */ }
  return { status: res.status, json }
}

describe('numbering locked by hand (#549, the runbook)', () => {
  it('an admin locks it on the org\'s server, once; a member may not; the series and the mark are shown', async () => {
    const s = await homeHere()
    await issue(s.orgId, 4)
    expect(await legalMarkTick()).toBe(0)
    const member = await createTestUser(s.oid as Types.ObjectId, { role: 'member' } as any)
    const admin = await token(s.admin, s.orgId, 'admin')

    const shown = await call('GET', `/org/${s.orgId}/numbering/last-numbers`, admin)
    expect(shown.status).toBe(200)
    expect(shown.json).toMatchObject({ frozen: false, mark: [{ prefix: 'SALES_DOC', year, last: 124, at: expect.any(String), from: 'local' }] })

    expect((await call('POST', `/org/${s.orgId}/numbering/lock`, await token(member, s.orgId, 'member'), { note: 'x' })).status).toBe(403)
    expect(await frozen(s.oid)).toBeUndefined()

    const locked = await call('POST', `/org/${s.orgId}/numbering/lock`, admin, { note: 'restored from the Friday image' })
    expect(locked.status).toBe(200)
    expect(locked.json).toMatchObject({ locked: true, already: false, reason: 'restored', detail: 'locked by Ана Петрова: restored from the Friday image' })
    expect((await captureRejection(getNextNumber(s.orgId, 'SALES_DOC')))?.code).toBe('series_frozen')
    let audit: any = null
    for (let i = 0; i < 100 && !audit; i++) {
      audit = await AuditLog.findOne({ orgId: s.oid, entityName: 'legal numbering locked by hand' }).lean()
      if (!audit) await Bun.sleep(20)
    }
    expect(audit.changes).toContainEqual(expect.objectContaining({ field: 'note', oldValue: null, newValue: 'restored from the Friday image' }))

    // Again: nothing changes, and it says so.
    const again = await call('POST', `/org/${s.orgId}/numbering/lock`, admin, {})
    expect(again.json).toMatchObject({ locked: true, already: true, detail: 'locked by Ана Петрова: restored from the Friday image' })
    expect(await AuditLog.countDocuments({ orgId: s.oid, entityName: 'legal numbering locked by hand' })).toBe(1)

    // The card shows why, and the unlock resumes above the person's reading and the mark.
    const waiting = await call('GET', `/org/${s.orgId}/numbering/last-numbers`, admin)
    expect(waiting.json).toMatchObject({ frozen: true, reason: 'restored', detail: expect.stringContaining('Friday image') })
    const series = waiting.json.series.map((x: any) => ({ prefix: x.prefix, year: x.year, last: x.prefix === 'SALES_DOC' ? 126 : x.last }))
    expect((await call('POST', `/org/${s.orgId}/numbering/last-numbers`, admin, { series })).status).toBe(200)
    expect(await getNextNumber(s.orgId, 'SALES_DOC')).toBe(`SALES_DOC-${year}-00127`)
  }, 60_000)

  it('409 for an org not written here, and 404 on lgrai.app', async () => {
    const s = await homeHere()
    const admin = await token(s.admin, s.orgId, 'admin')
    await OrgHome.updateOne({ orgId: s.oid }, { $set: { home: 'master-elsewhere0000000' } })
    forgetAllHomes()
    expect((await call('POST', `/org/${s.orgId}/numbering/lock`, admin, {})).status).toBe(409)
    expect(await frozen(s.oid)).toBeUndefined()
    ;(config.node as any).role = 'global'
    await OrgHome.deleteOne({ orgId: s.oid })
    forgetAllHomes()
    expect((await call('POST', `/org/${s.orgId}/numbering/lock`, admin, {})).status).toBe(404)
  }, 60_000)
})

describe('an unlock without the backup drive\'s numbers (#1891, FR-20.154)', () => {
  /** The drive's copy knows 125; the system disk went back to 120, the mark beside the database with it, and a person locked numbering. */
  async function wentBack() {
    plugDrive()
    const s = await homeHere()
    // A second series that stands still, as most of a shop's do: it is equal on the drive and in the database, and says nothing.
    await Sequence.collection.insertOne({ orgId: s.oid, prefix: 'CASH_SALE', year, lastNumber: 40 } as any)
    expect(await legalMarkTick()).toBe(0)
    const atImage = readFileSync(legalMarkFile()!, 'utf8')
    await issue(s.orgId, 5)
    expect(await legalMarkTick()).toBe(0)
    expect(markOf(driveCopy(), s.orgId)).toBe(125)
    writeFileSync(legalMarkFile()!, atImage)
    await putBack(s.oid, 120)
    await startAgain()
    expect(await lockLegalSeries(s.orgId, 'restored', 'locked by hand')).toBe(true)
    const series = await all(s.orgId, 121)
    const by = async (who: any) => {
      const bearer = await token(who, s.orgId, 'admin')
      return (more: object = {}) => call('POST', `/org/${s.orgId}/numbering/last-numbers`, bearer, { series, ...more })
    }
    return { ...s, by, unlock: await by(s.admin) }
  }
  type Case = Awaited<ReturnType<typeof wentBack>>
  const YES = { withoutDrive: true }
  const next = async (s: Case) => Number((await getNextNumber(s.orgId, 'SALES_DOC')).split('-').at(-1))
  const entries = async (s: Case) => (await AuditLog.find({ orgId: s.oid, entityName: 'last numbers issued at the site' }).lean()) as any[]
  const saidYes = (e: any) => e.changes.filter((c: any) => c.field === 'resumed without the last numbers kept on the backup drive')
  /** The unlock's entry, which is written behind the answer. */
  async function entry(s: Case) {
    for (let i = 0; i < 100 && !(await entries(s)).length; i++) await Bun.sleep(20)
    return (await entries(s))[0]
  }
  /** Refused, and nothing of the try is left. */
  async function refused(s: Case, answer: { status: number; json: any }, code: string, goOn: boolean) {
    expect([answer.status, answer.json?.code, answer.json?.goOn, answer.json?.folder]).toEqual([code === 'drive_silent' ? 503 : 409, code, goOn, config.backup.localPath])
    expect([(await frozen(s.oid))?.reason, (await Sequence.findOne({ orgId: s.oid, prefix: 'SALES_DOC', year }).lean() as any).lastNumber, (await entries(s)).length]).toEqual(['restored', 120, 0])
  }

  it('a drive that does not answer: refused, a yes too until a minute has passed; still silent then, it goes on by a yes, which the audit keeps', async () => {
    const s = await wentBack()
    Object.assign(driveLimits, { wholeMs: 200, stillMs: 600 })
    let release!: (same: boolean) => void
    localDisk.sameAsData = () => new Promise<boolean>(resolve => { release = resolve })
    const first = await s.unlock()
    await refused(s, first, 'drive_silent', false)
    expect(first.json.reason).toBe('no_answer')
    expect(first.json.message).toMatch(/did not answer.*Try again in a minute/s)
    await refused(s, await s.unlock(YES), 'drive_silent', false)
    await Bun.sleep(700)
    // The yes is never taken as given: it is asked for, and then said.
    await refused(s, await s.unlock(), 'drive_silent', true)
    await refused(s, await s.unlock({ withoutDrive: false }), 'drive_silent', true)
    expect((await s.unlock(YES)).status).toBe(200)
    expect(await frozen(s.oid)).toBeUndefined()
    const kept = await entry(s)
    expect([String(kept.userId), saidYes(kept).map((c: any) => c.newValue)]).toEqual([String(s.admin._id), [`the backup drive did not answer (${drive})`]])
    release(false)
  }, 60_000)

  it('a drive that answered in between has to be silent for a minute again', async () => {
    const s = await wentBack()
    Object.assign(driveLimits, { wholeMs: 200, stillMs: 600 })
    let release!: (same: boolean) => void
    const hang = () => { localDisk.sameAsData = () => new Promise<boolean>(resolve => { release = resolve }) }
    hang()
    await refused(s, await s.unlock(), 'drive_silent', false)
    await Bun.sleep(700)
    localDisk.sameAsData = async () => false
    release(false)
    await Bun.sleep(20)
    await legalMarkOf(s.orgId)
    hang()
    await refused(s, await s.unlock(YES), 'drive_silent', false)
    release(false)
  }, 60_000)

  it('a drive busy with a copy: refused, and the same request goes above the drive\'s numbers once the copy lets it', async () => {
    const s = await wentBack()
    Object.assign(driveLimits, { wholeMs: 200 })
    let piece!: () => void
    const copy = atTheBackupFolder(drive, there => there(() => new Promise<void>(resolve => { piece = resolve })))
    await Bun.sleep(20)
    await refused(s, await s.unlock(), 'drive_silent', false)
    piece()
    await copy
    expect((await s.unlock()).status).toBe(200)
    expect(await next(s)).toBe(126)
  }, 60_000)

  it('a drive that is not there, one that left its empty folder on the system disk, a new one, one whose copy is damaged: refused, and gone on only by a yes', async () => {
    for (const [gone, why, reason] of [
      [unplug, 'is not there', 'not_found'],
      [() => { localDisk.sameAsData = async () => true }, 'own disk', 'not_found'],
      [() => rmSync(join(drive, 'LGR'), { recursive: true }), 'no numbers of this server', 'no_numbers'],
      // What a power cut leaves: nothing in it, or half of it.
      [() => writeFileSync(driveCopy(), ''), 'no numbers of this server', 'no_numbers'],
      [() => writeFileSync(driveCopy(), readFileSync(driveCopy(), 'utf8').slice(0, 60)), 'no numbers of this server', 'no_numbers'],
    ] as const) {
      const s = await wentBack()
      gone()
      const answer = await s.unlock()
      await refused(s, answer, 'drive_missing', true)
      expect(answer.json.message).toContain('are missing')
      expect(answer.json.detail).toContain(why)
      expect(answer.json.reason).toBe(reason)
      expect((await s.unlock(YES)).status).toBe(200)
      expect(saidYes(await entry(s))[0].newValue).toBe(`the numbers were not there (${drive})`)
      expect(await next(s)).toBe(122)
      unplug()
    }
  }, 60_000)

  it('a share that answers with an error, and a copy that cannot be read, did not answer: neither is called gone', async () => {
    const s = await wentBack()
    // Measured on Windows: a share that is down is EUNKNOWN, an absent drive letter ENOENT.
    ;(config.backup as any).localPath = process.platform === 'win32' ? '\\\\127.0.0.1\\lgr-no-such-share' : `/${'x'.repeat(300)}`
    await refused(s, await s.unlock(), 'drive_silent', false)
    ;(config.backup as any).localPath = drive
    rmSync(driveCopy())
    mkdirSync(driveCopy())
    await refused(s, await s.unlock(), 'drive_silent', false)
  }, 60_000)

  it('a folder that this server may not read: silent, and the reason says so', async () => {
    const s = await wentBack()
    localDisk.sameAsData = async () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }) }
    const answer = await s.unlock()
    await refused(s, answer, 'drive_silent', false)
    expect(answer.json.reason).toBe('no_rights')
  }, 60_000)

  it('the yes sent once the drive answers again: its numbers count, and the audit says no yes', async () => {
    const s = await wentBack()
    const away = `${drive}-away`
    renameSync(drive, away)
    await refused(s, await s.unlock(), 'drive_missing', true)
    renameSync(away, drive)
    expect((await s.unlock(YES)).status).toBe(200)
    expect(await next(s)).toBe(126)
    expect(saidYes(await entry(s))).toEqual([])
  }, 60_000)

  it('two administrators at once: one of them unlocks, with one entry, and the other is told that nothing waits', async () => {
    const s = await wentBack()
    unplug()
    const other = await createTestUser(s.oid as Types.ObjectId, { role: 'admin' } as any)
    const both = [s.unlock, await s.by(other)]
    const answers = await Promise.all(both.map(unlock => unlock(YES)))
    expect(answers.map(a => a.json?.code ?? a.status).sort()).toEqual([200, 'not_frozen'])
    const kept = await entry(s)
    await Bun.sleep(100)
    expect((await entries(s)).length).toBe(1)
    expect(String(kept.userId)).toBe(String([s.admin, other][answers.findIndex(a => a.status === 200)]!._id))
    expect(saidYes(kept).length).toBe(1)
  }, 60_000)

  it('no backup drive is set: nothing is asked, and a yes says nothing', async () => {
    const s = await wentBack()
    ;(config.backup as any).localPath = ''
    expect((await s.unlock(YES)).status).toBe(200)
    expect(saidYes(await entry(s))).toEqual([])
    expect(await next(s)).toBe(122)
  }, 60_000)

  // ── #1907, FR-20.155: the check at every start and each minute writes the put-back numbers onto a drive that holds none ──
  const told = (copy: any) => writeFileSync(driveCopy(), JSON.stringify(copy))
  const keptOf = (s: { orgId: string }) => read(driveCopy()).kept?.[s.orgId]
  /** What a drive may hold once the disk went back, where it does not know the 125. */
  const DRIVES: Array<[name: string, before: { code: string; reason?: string }, make: (s: Case) => void]> = [
    ['its copy is empty', { code: 'drive_missing', reason: 'no_numbers' }, () => writeFileSync(driveCopy(), '')],
    ['its copy is half-written', { code: 'drive_missing', reason: 'no_numbers' }, () => writeFileSync(driveCopy(), readFileSync(driveCopy(), 'utf8').slice(0, 60))],
    ['a new drive', { code: 'drive_missing', reason: 'no_numbers' }, () => rmSync(join(drive, 'LGR'), { recursive: true })],
    ['its copy names another server', { code: 'drive_missing', reason: 'no_numbers' }, () => told({ ...read(driveCopy()), node: 'master-someoneelse00000' })],
    ['an older copy', { code: 'drive_unsure' }, s => { const c = read(driveCopy()); c.orgs[s.orgId][SALES] = { last: 110, at: '2026-11-01T08:00:00.000Z' }; told(c) }],
    ['a copy without this organization', { code: 'drive_missing', reason: 'no_org' }, s => { const c = read(driveCopy()); delete c.orgs[s.orgId]; told(c) }],
  ]
  for (const [name, before, make] of DRIVES) {
    it(`${name}: a yes is asked before a check, after one, and after two starts in a row; the drive's numbers count all the same`, async () => {
      for (const starts of [0, 1, 2]) {
        const s = await wentBack()
        make(s)
        for (let i = 0; i < starts; i++) {
          if (i) await startAgain()
          expect(await legalMarkTick()).toBe(0)
        }
        const answer = await s.unlock()
        await refused(s, answer, starts ? 'drive_unsure' : before.code, true)
        if (starts) expect(answer.json.begun).toBe(keptOf(s).begun)
        else if (before.reason) expect(answer.json.reason).toBe(before.reason as any)
        expect((await s.unlock(YES)).status).toBe(200)
        expect(saidYes(await entry(s))).toHaveLength(1)
        expect(await next(s)).toBe(122)
        unplug()
      }
    }, 60_000)
  }

  it('a copy that knew more than the disk that went back answers for itself, a check and two starts later too', async () => {
    for (const starts of [0, 1, 2]) {
      const s = await wentBack()
      const { begun } = keptOf(s)
      for (let i = 0; i < starts; i++) {
        if (i) await startAgain()
        await legalMarkTick()
      }
      expect((await s.unlock()).status).toBe(200)
      expect(saidYes(await entry(s))).toEqual([])
      expect([await next(s), keptOf(s)]).toEqual([126, { begun }])
      unplug()
    }
  }, 60_000)

  it('a copy begun since this start does not answer for the time before it, however high; its numbers count with the yes', async () => {
    const s = await wentBack()
    rmSync(join(drive, 'LGR'), { recursive: true })
    await Sequence.collection.updateOne({ orgId: s.oid, prefix: 'SALES_DOC', year } as any, { $set: { lastNumber: 130 } })
    expect(await legalMarkTick()).toBe(0)
    // #1918: nor a minute later: the start never moves forward with the checks.
    expect(await legalMarkTick(new Date(Date.now() + 60_000))).toBe(0)
    await putBack(s.oid, 120)
    await refused(s, await s.unlock(), 'drive_unsure', true)
    expect((await s.unlock(YES)).status).toBe(200)
    expect(await next(s)).toBe(131)
  }, 60_000)

  it('nor does an older copy that this start brought up, once the database is put back below it', async () => {
    const s = await wentBack()
    const c = read(driveCopy())
    c.orgs[s.orgId] = { [SALES]: { last: 110, at: '2026-11-01T08:00:00.000Z' }, [`CASH_SALE|${year}`]: { last: 40, at: '2026-10-20T08:00:00.000Z' } }
    told(c)
    expect(await legalMarkTick()).toBe(0)
    await putBack(s.oid, 118)
    const answer = await s.unlock()
    expect([answer.status, answer.json]).toMatchObject([409, { code: 'drive_unsure', goOn: true, begun: c.kept[s.orgId].begun, until: '2026-11-01T08:00:00.000Z', again: keptOf(s).again }])
    expect((await s.unlock(YES)).status).toBe(200)
    expect(await next(s)).toBe(122)
  }, 60_000)

  it('a damaged copy on the drive is kept aside; one that cannot be put aside is not written over', async () => {
    const s = await wentBack()
    writeFileSync(driveCopy(), '{ half')
    expect(await legalMarkTick(new Date('2026-12-31T10:00:00Z'))).toBe(0)
    const aside = `${driveCopy()}.unreadable-2026-12-31T10-00-00-000Z`
    expect([readFileSync(aside, 'utf8'), markOf(driveCopy(), s.orgId)]).toEqual(['{ half', 120])
    // The name is taken by a folder: the rename fails, and what is there is still somebody's evidence.
    writeFileSync(driveCopy(), '{ again')
    mkdirSync(`${driveCopy()}.unreadable-2026-12-31T10-01-00-000Z`)
    expect(await legalMarkTick(new Date('2026-12-31T10:01:00Z'))).toBe(0)
    expect(readFileSync(driveCopy(), 'utf8')).toBe('{ again')
    await refused(s, await s.unlock(), 'drive_missing', true)
  }, 60_000)

  it('the copy says when it was begun: the first moment, whatever starts, minutes and days without the drive come after', async () => {
    plugDrive()
    const s = await homeHere()
    const day = (n: number) => new Date(`2026-12-${String(n).padStart(2, '0')}T08:00:00.000Z`)
    await legalMarkTick(day(1))
    const begun = day(1).toISOString()
    expect(keptOf(s)).toEqual({ begun })
    await issue(s.orgId, 2)
    await legalMarkTick(day(2))
    for (const d of [3, 4]) { await startAgain(); await legalMarkTick(day(d)) }
    expect([keptOf(s), markOf(driveCopy(), s.orgId)]).toEqual([{ begun }, 122])
    // A start without the drive, and nothing was issued meanwhile: it lost nothing.
    renameSync(drive, `${drive}-away`)
    await startAgain()
    await legalMarkTick(day(5))
    renameSync(`${drive}-away`, drive)
    await legalMarkTick(day(6))
    expect(keptOf(s)).toEqual({ begun })
    // Issued while it was away: still begun then, and since when it is whole again, and what it had until then.
    renameSync(drive, `${drive}-away`)
    await issue(s.orgId, 3)
    await legalMarkTick(day(7))
    renameSync(`${drive}-away`, drive)
    await legalMarkTick(day(8))
    expect([keptOf(s), markOf(driveCopy(), s.orgId)]).toEqual([{ begun, until: day(2).toISOString(), again: day(8).toISOString() }, 125])
    // A healthy server is asked nothing, a new drive in it either.
    rmSync(join(drive, 'LGR'), { recursive: true })
    await legalMarkTick(day(9))
    expect([keptOf(s), await frozen(s.oid), await getNextNumber(s.orgId, 'SALES_DOC')]).toEqual([{ begun: day(9).toISOString() }, undefined, `SALES_DOC-${year}-00126`])
  }, 60_000)

  it('a series that began while the drive was away was missed by it, as a higher number is', async () => {
    plugDrive()
    const s = await homeHere()
    const day = (n: number) => new Date(`2026-12-0${n}T08:00:00.000Z`)
    await legalMarkTick(day(1))
    renameSync(drive, `${drive}-away`)
    await getNextNumber(s.orgId, 'CASH_SALE')
    await legalMarkTick(day(2))
    renameSync(`${drive}-away`, drive)
    await legalMarkTick(day(3))
    expect([keptOf(s), markOf(driveCopy(), s.orgId, `CASH_SALE|${year}`)]).toEqual([{ begun: day(1).toISOString(), until: day(1).toISOString(), again: day(3).toISOString() }, 1])
  }, 60_000)

  it('a copy that an older server wrote says nothing of when: its numbers count, and it is begun as this one first sees it', async () => {
    const s = await wentBack()
    const { kept, ...older } = read(driveCopy())
    expect(kept).toBeDefined()
    told(older)
    await refused(s, await s.unlock(), 'drive_unsure', true)
    expect(await legalMarkTick()).toBe(0)
    expect([Date.parse(keptOf(s).begun) >= thisStart.at, markOf(driveCopy(), s.orgId)]).toEqual([true, 125])
    expect((await s.unlock(YES)).status).toBe(200)
    expect(await next(s)).toBe(126)
  }, 60_000)

  // ── #1918: a clock that was wrong ────────────────────────────────────────────────────────────────
  const HOUR = 3_600_000
  const YEAR = 365 * 24 * HOUR
  const later = (ms: number) => new Date(Date.now() + ms)

  it('a copy begun, or brought up, while the clock was ahead: once the clock is right it is of now, and answers for itself after the next start', async () => {
    for (const again of [false, true]) {
      plugDrive()
      const s = await homeHere()
      if (again) {
        await legalMarkTick()
        renameSync(drive, `${drive}-away`)
        await issue(s.orgId, 1)
        await legalMarkTick()
        renameSync(`${drive}-away`, drive)
      }
      thisStart.at = Date.now() + YEAR
      await legalMarkTick(later(YEAR + 1000))
      const wrong = keptOf(s)
      expect(Date.parse(again ? wrong.again : wrong.begun) > Date.now() + YEAR / 2).toBe(true)
      // The clock is put right while the server runs: the next minute.
      const right = new Date()
      await legalMarkTick(right)
      expect(keptOf(s)).toEqual(again ? { ...wrong, again: right.toISOString() } : { begun: right.toISOString() })
      const atImage = readFileSync(legalMarkFile()!, 'utf8')
      await issue(s.orgId, 5)
      await legalMarkTick()
      // The date is not moved again by a minute that finds it right.
      expect(keptOf(s)[again ? 'again' : 'begun']).toBe(right.toISOString())
      writeFileSync(legalMarkFile()!, atImage)
      await putBack(s.oid, 120)
      await startAgain()
      expect(await legalMarkTick()).toBe(1)
      const bearer = await token(s.admin, s.orgId, 'admin')
      const series = await all(s.orgId, 121)
      expect((await call('POST', `/org/${s.orgId}/numbering/last-numbers`, bearer, { series })).status).toBe(200)
      unplug()
    }
  }, 60_000)

  it('the clock put back while the server runs: a copy begun since this start still asks, begun before the clock moved or after it', async () => {
    for (const afterIt of [false, true]) {
      const s = await wentBack()
      const fresh = async (now: Date) => {
        rmSync(join(drive, 'LGR'), { recursive: true })
        await Sequence.collection.updateOne({ orgId: s.oid, prefix: 'SALES_DOC', year } as any, { $set: { lastNumber: 130 } })
        await legalMarkTick(now)
        await putBack(s.oid, 120)
      }
      if (!afterIt) await fresh(new Date())
      const back = later(-HOUR)
      await legalMarkTick(back)
      if (afterIt) await fresh(later(-HOUR + 60_000))
      else expect(keptOf(s)).toEqual({ begun: back.toISOString() })
      await refused(s, await s.unlock(), 'drive_unsure', true)
      // And a second time back, by less than the server has run.
      await legalMarkTick(later(-2 * HOUR))
      await refused(s, await s.unlock(), 'drive_unsure', true)
      unplug()
    }
  }, 60_000)

  it('the page never says a day that is still to come, on a drive that cannot be written either', async () => {
    const s = await wentBack()
    const c = read(driveCopy())
    c.kept[s.orgId] = { begun: later(YEAR).toISOString(), until: later(YEAR).toISOString(), again: later(YEAR).toISOString() }
    told(c)
    const { json } = await s.unlock()
    expect(json.code).toBe('drive_unsure')
    for (const at of [json.begun, json.until, json.again]) expect(Date.parse(at) <= Date.now()).toBe(true)
    // What an unknown hand wrote there is no date: it is begun anew, not asked about for good.
    c.kept[s.orgId] = { begun: 'last week' }
    told(c)
    await legalMarkTick()
    expect(Date.parse(keptOf(s).begun) <= Date.now()).toBe(true)
  }, 60_000)

  // ── #1918: the damaged copies that are set aside ─────────────────────────────────────────────────
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 30, 10, minute))
  const stampOf = (minute: number) => at(minute).toISOString().replace(/[:.]/g, '-')

  it('of the damaged copies the first three and the newest stay, which says how many there were; no other file is touched, on the drive or beside the database', async () => {
    plugDrive()
    await homeHere()
    await legalMarkTick(at(0))
    for (const file of [driveCopy(), legalMarkFile()!]) {
      // A person's own files, another server's damaged copy, and a folder by such a name.
      const others = ['.unreadable-2026-12-30T10-03-30-000Z.bak', '.unreadable-2026-12-30T10-03-30-000Z - Copy', '.unreadable-notes', '.unreadable-2026-12-30', '.old'].map(e => `${file}${e}`)
      others.push(join(dirname(file), 'legal-mark-another.json.unreadable-2026-12-30T10-04-30-000Z'), join(dirname(file), `copy of legal-mark.json.unreadable-2026-12-30T10-04-30-000Z`))
      for (const o of others) writeFileSync(o, 'mine')
      const folder = `${file}.unreadable-2026-12-30T10-04-45-000Z`
      mkdirSync(folder)
      const set = () => readdirSync(dirname(file)).map(f => join(dirname(file), f)).filter(f => f.startsWith(`${file}.unreadable-`) && !others.includes(f) && f !== folder).sort()
      const damage = async (minute: number) => {
        writeFileSync(file, `{ damaged ${minute}`)
        await legalMarkTick(at(minute))
        await asides.swept
      }
      const names = (...more: string[]) => [1, 2, 3].map(m => `${file}.unreadable-${stampOf(m)}`).concat(more)
      for (const m of [1, 2, 3, 4]) await damage(m)
      expect(set()).toEqual(names(`${file}.unreadable-${stampOf(4)}`))
      await damage(5)
      expect(set()).toEqual(names(`${file}.unreadable-${stampOf(5)}-nr5`))
      for (const m of [6, 7, 8, 9, 10, 11]) await damage(m)
      expect(set()).toEqual(names(`${file}.unreadable-${stampOf(11)}-nr11`))
      expect(set().map(f => readFileSync(f, 'utf8'))).toEqual([1, 2, 3, 11].map(m => `{ damaged ${m}`))
      // The clock put back: the one just made stays whatever its date, and is counted.
      await damage(0)
      expect(set()).toContain(`${file}.unreadable-${stampOf(0)}-nr12`)
      expect(set().map(f => readFileSync(f, 'utf8'))).toEqual(expect.arrayContaining(['{ damaged 0', '{ damaged 1', '{ damaged 2', '{ damaged 3']))
      expect([others.every(o => readFileSync(o, 'utf8') === 'mine'), statSync(folder).isDirectory()]).toEqual([true, true])
    }
  }, 60_000)

  it('a drive that does not answer while they are looked through does not hold the minute\'s check, and is given up within its bound', async () => {
    const s = await wentBack()
    driveLimits.wholeMs = 1500
    let answer!: (v: never[]) => void
    asides.list = () => new Promise(done => { answer = done })
    writeFileSync(driveCopy(), '{ half')
    const began = performance.now()
    expect(await legalMarkTick()).toBe(0)
    expect([performance.now() - began < 1000, markOf(driveCopy(), s.orgId)]).toEqual([true, 120])
    await until(() => !!answer)
    // It is given up within its bound, and the drive is not waited for behind it.
    await asides.swept
    expect(performance.now() - began < 5000).toBe(true)
    answer([])
  }, 60_000)

  it('the log says what was done with a damaged copy: kept aside, or not and why, once for as long as it stays so', async () => {
    plugDrive()
    const s = await homeHere()
    await legalMarkTick(at(0))
    const error = spyOn(logger, 'error')
    try {
      const said = () => { const calls = error.mock.calls.map(c => [String(c[1]), JSON.stringify(c[0])] as const); error.mockClear(); return calls }
      for (const [file, drives] of [[driveCopy(), true], [legalMarkFile()!, false]] as const) {
        writeFileSync(file, '{ half')
        for (const m of [1, 2]) mkdirSync(`${file}.unreadable-${stampOf(m)}`)
        await legalMarkTick(at(1))
        const [[words, fields], ...more] = said()
        expect(more).toEqual([])
        expect(words).toContain('could not be kept aside')
        expect(words).toContain(drives ? 'left as it is' : 'a new one is written over it')
        expect(words).not.toContain('it is kept aside')
        // The reason: the system's own word for it.
        expect(fields).toMatch(/E[A-Z]{3,}/)
        if (!drives) writeFileSync(file, '{ half')
        await legalMarkTick(at(2))
        expect(said()).toEqual([])
        // Once it can be put aside, that is said.
        if (!drives) writeFileSync(file, '{ half')
        await legalMarkTick(at(3))
        const [[then], ...rest] = said()
        expect([then.includes('it is kept aside'), rest]).toEqual([true, []])
        expect(markOf(file, s.orgId)).toBe(120)
        await legalMarkTick(at(4))
      }
    } finally {
      error.mockRestore()
    }
  }, 60_000)
})
