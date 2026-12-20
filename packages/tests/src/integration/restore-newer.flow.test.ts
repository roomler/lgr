import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact, createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AuditLog, BackupRun, Contact, FencedImportItem } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { preUpdateStamp } from 'services/biz/backup/pre-update-backup.service'
import { applyRestore, inspectBundle } from 'services/biz/backup/backup-restore.service'
import { readBundleManifest } from 'services/biz/backup/backup-bundle.service'
import { newerThanTheBackup, refusedForNewer } from 'services/biz/backup/restore-newer'

/**
 * FR-20 B47 (FR-20.126): the backup a master takes before every switch is restored only when nothing was written
 * after it. Where the database still opens, a Replace from it counts what is newer than the backup and refuses when
 * that is more than nothing; a Merge, which only inserts, and a night's backup are not refused for it.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let TMP = ''
const DAY = '2026-12-20'

beforeAll(async () => {
  await setupTestDB()
  TMP = mkdtempSync(join(tmpdir(), 'lgr-restore-newer-'))
  config.upload.dir = TMP
}, 60_000)
afterAll(async () => {
  await teardownTestDB()
  if (TMP) rmSync(TMP, { recursive: true, force: true })
}, 60_000)
afterEach(async () => {
  config.backup.sysAdmins = []
  await clearCollections()
  forgetAllHomes()
}, 30_000)

async function seeded() {
  const org = await createTestOrg({ settings: { timezone: 'UTC' } } as never)
  const orgId = String(org._id)
  const user = await createTestUser(org._id as never, { role: 'admin', email: `a-${orgId}@b47.test` } as never)
  await createTestContact(org._id as never)
  config.backup.sysAdmins = [String((user as { email?: string }).email)]
  const actor = { userId: String(user._id), email: String((user as { email?: string }).email) }
  return { org, orgId, actor }
}

/** A backup as the update helper asks for one before a switch (`backupBeforeUpdate`), or a night's. */
async function bundle(orgId: string, preUpdate: boolean) {
  const stamp = preUpdateStamp(new Date())
  const outcome = await runBackupForOrg(orgId, DAY, preUpdate
    ? { kind: 'full', variant: 'data', source: 'manual', force: true, claimKey: stamp, filenameSuffix: stamp, mail: false, reason: 'pre-update' }
    : { kind: 'full' })
  expect(outcome?.status).toBe('completed')
  const run = await BackupRun.findOne({ orgId }).sort({ _id: -1 }).lean().exec() as { _id: unknown; filename: string; path: string } | null
  expect(run!.filename.includes('pre-update-')).toBe(preUpdate)
  // B47 mend: the manifest says when the backup began and, before an update, what it was taken for.
  const manifest = await readBundleManifest(join(TMP, run!.path))
  expect(manifest.reason).toBe(preUpdate ? 'pre-update' : undefined)
  expect(Date.parse(manifest.startedAt!)).toBeLessThanOrEqual(Date.parse(manifest.createdAt))
  return { type: 'run' as const, runId: String(run!._id), manifest }
}

describe('a backup taken before an update is restored only when nothing was written after it', () => {
  it('a Replace from it is refused while a document is newer, and says how many and where', async () => {
    const { org, orgId, actor } = await seeded()
    const source = await bundle(orgId, true)
    await new Promise(r => setTimeout(r, 20))
    await createTestContact(org._id as never)
    const inspection = await inspectBundle(orgId, source, actor) as { _id: unknown }
    const err = await captureRejection(applyRestore(orgId, source, { mode: 'replace', inspectionId: String(inspection._id), actor, confirmSlug: (org as { slug?: string }).slug }))
    expect(String(err?.message)).toContain('this backup was taken before an update')
    expect(String(err?.message)).toContain('1 document(s) were written after it (Contact 1)')
    // Nothing was written: both contacts are there.
    expect(await Contact.countDocuments({ orgId })).toBe(2)
  })

  it('with nothing newer it is restored; a Merge and a night\'s backup are never refused for it', async () => {
    const { org, orgId, actor } = await seeded()
    const source = await bundle(orgId, true)
    let inspection = await inspectBundle(orgId, source, actor) as { _id: unknown }
    const done = await applyRestore(orgId, source, { mode: 'replace', inspectionId: String(inspection._id), actor, confirmSlug: (org as { slug?: string }).slug }) as { status?: string }
    expect(done.status).toBe('completed')

    await new Promise(r => setTimeout(r, 20))
    await createTestContact(org._id as never)
    inspection = await inspectBundle(orgId, source, actor) as { _id: unknown }
    const merged = await applyRestore(orgId, source, { mode: 'merge', inspectionId: String(inspection._id), actor }) as { status?: string }
    expect(merged.status).toBe('completed')

    const night = await bundle(orgId, false)
    await new Promise(r => setTimeout(r, 20))
    await createTestContact(org._id as never)
    expect(await refusedForNewer(orgId, 'backup-2026-12-20.json.gz', ['Contact'], { startedAt: new Date(0).toISOString() })).toBeNull()
    inspection = await inspectBundle(orgId, night, actor) as { _id: unknown }
    const replaced = await applyRestore(orgId, night, { mode: 'replace', inspectionId: String(inspection._id), actor, confirmSlug: (org as { slug?: string }).slug }) as { status?: string }
    expect(replaced.status).toBe('completed')
  })

  it('counts by section what was created or changed after the backup, and refuses a backup that says not when', async () => {
    const { org, orgId } = await seeded()
    const since = new Date()
    await new Promise(r => setTimeout(r, 20))
    expect(await newerThanTheBackup(orgId, ['Contact', 'AuditLog', 'NoSuchModel'], since)).toEqual([])
    await createTestContact(org._id as never)
    await Contact.updateOne({ orgId }, { $set: { name: 'changed after the backup' } }).exec()
    expect(await newerThanTheBackup(orgId, ['Contact'], since)).toEqual([{ name: 'Contact', count: 2 }])
    // B47 mend: a bundle from before the manifest said when it began, named as one taken before an update: refused.
    expect(await refusedForNewer(orgId, 'x-pre-update-20261220-000000-000-abc.json.gz', ['Contact'], {})).toContain('says not when it began')
  })

  it('counts from when the backup began: a document written while it ran is counted, and refuses', async () => {
    const { org, orgId, actor } = await seeded()
    await new Promise(r => setTimeout(r, 20))
    const source = await bundle(orgId, true)
    // A sale booked while the sections were read: in no section, written after the start and before the end stamp.
    const during = new Date(source.manifest.startedAt!)
    const contact = await createTestContact(org._id as never)
    await Contact.collection.updateOne({ _id: contact._id }, { $set: { createdAt: during, updatedAt: during } })
    expect(during.getTime()).toBeLessThanOrEqual(Date.parse(source.manifest.createdAt))
    const inspection = await inspectBundle(orgId, source, actor) as { _id: unknown }
    const err = await captureRejection(applyRestore(orgId, source, { mode: 'replace', inspectionId: String(inspection._id), actor, confirmSlug: (org as { slug?: string }).slug }))
    expect(String(err?.message)).toContain('1 document(s) were written after it (Contact 1)')
    expect(await Contact.countDocuments({ orgId })).toBe(2)
  })

  it('knows a backup taken before an update by its manifest, not its name, and counts the audit trail but the restore\'s own, and an import\'s items by when', async () => {
    const { org, orgId } = await seeded()
    const since = new Date()
    await new Promise(r => setTimeout(r, 20))
    await createTestContact(org._id as never)
    // Named as one, and its manifest says not: not refused. Said by its manifest, whatever its name: refused.
    expect(await refusedForNewer(orgId, 'lgr-x-full-2026-12-20-pre-update-20261220-000000-000-abc.ndjson.zst', ['Contact'], { startedAt: since.toISOString() })).toBeNull()
    expect(await refusedForNewer(orgId, 'lgr-x-full-2026-12-20.ndjson.zst', ['Contact'], { startedAt: since.toISOString(), reason: 'pre-update' })).toContain('Contact 1')
    // The restore's own audit entry is not counted; any other is, by its `timestamp`.
    const userId = new mongoose.Types.ObjectId()
    await AuditLog.create({ orgId: org._id, userId, action: 'view', module: 'admin', entityType: 'restore', entityId: 'r1', timestamp: new Date() })
    expect(await newerThanTheBackup(orgId, ['AuditLog'], since)).toEqual([])
    await AuditLog.create({ orgId: org._id, userId, action: 'create', module: 'invoicing', entityType: 'invoice', entityId: 'i1', timestamp: new Date() })
    expect(await newerThanTheBackup(orgId, ['AuditLog'], since)).toEqual([{ name: 'AuditLog', count: 1 }])
    // A fenced import's item, by its `at`.
    const item = { exportId: new mongoose.Types.ObjectId(), orgId: org._id, coll: 'invoices', outcome: 'imported' as const }
    await FencedImportItem.create({ ...item, docKey: 'before', at: new Date(since.getTime() - 60_000) })
    expect(await newerThanTheBackup(orgId, ['FencedImportItem'], since)).toEqual([])
    await FencedImportItem.create({ ...item, docKey: 'after', at: new Date() })
    expect(await newerThanTheBackup(orgId, ['FencedImportItem'], since)).toEqual([{ name: 'FencedImportItem', count: 1 }])
  })
})
