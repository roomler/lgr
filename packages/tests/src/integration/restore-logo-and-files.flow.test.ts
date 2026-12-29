import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import type { Types } from 'mongoose'
import { config } from 'config'
import { BackupRun, OrgLogo } from 'db/models'
import { bundleDir } from 'services/biz/backup/backup-bundle.service'
import { assertUploadedSidecar } from 'services/biz/backup/backup-files.service'
import { applyRestore, inspectBundle } from 'services/biz/backup/backup-restore.service'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { filesBundlesOf, uploadName, uploadStagingDir } from 'services/biz/backup/backup-uploads'
import { getOrgLogoBytes, saveOrgLogo } from 'services/biz/org-logo.service'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { createTestOrg, createTestUser } from '../helpers/factories'

/** #1744: a restore brings back the organisation's logo byte for byte, and finds the files bundle uploaded beside its backup. */
const DAY = '2026-12-02'
const UPLOADS_WERE = config.upload.dir
let TMP = ''
beforeAll(async () => {
  await setupTestDB()
  TMP = mkdtempSync(join(tmpdir(), 'lgr-logo-'))
  config.upload.dir = TMP
}, 60_000)
afterAll(async () => {
  config.upload.dir = UPLOADS_WERE
  await teardownTestDB()
  if (TMP) rmSync(TMP, { recursive: true, force: true })
}, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

/** A PNG of one pixel. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

async function shop(slug: string) {
  const org = await createTestOrg({ slug } as any)
  const orgId = String(org._id as Types.ObjectId)
  const user = await createTestUser(org._id as Types.ObjectId, { email: `${slug}@logo.test`, role: 'admin' } as any)
  return { orgId, slug, actor: { userId: String(user._id), email: `${slug}@logo.test` } }
}
type Shop = Awaited<ReturnType<typeof shop>>
type Source = Parameters<typeof applyRestore>[1]
async function restore(s: Shop, source: Source, opts: { mode?: 'merge' | 'replace'; remap?: boolean; bounded?: boolean; restoreFiles?: boolean } = {}): Promise<any> {
  const inspection: any = await inspectBundle(s.orgId, source, s.actor, { bounded: opts.bounded })
  return applyRestore(s.orgId, source, { mode: 'merge', confirmSlug: s.slug, ...opts, inspectionId: String(inspection._id), actor: s.actor })
}

describe('the logo', () => {
  it('comes back with the same bytes, by Replace, by Merge, and onto another organisation', async () => {
    const s = await shop('logo-co')
    await saveOrgLogo(s.orgId, PNG, 'image/png', s.actor.userId)
    expect((await runBackupForOrg(s.orgId, DAY))?.status).toBe('completed')
    const run: any = await BackupRun.findOne({ orgId: s.orgId }).lean()
    const source = { type: 'run' as const, runId: String(run._id) }
    const logo = async (orgId: string) => Buffer.from((await getOrgLogoBytes(orgId))!.data)

    expect((await restore(s, source, { mode: 'replace' })).status).toBe('completed')
    expect((await logo(s.orgId)).equals(PNG)).toBe(true)
    await OrgLogo.deleteMany({ orgId: s.orgId })
    expect((await restore(s, source)).status).toBe('completed')
    expect((await logo(s.orgId)).equals(PNG)).toBe(true)
    // The row is the one that was backed up: an inspection finds no other.
    const again: any = await inspectBundle(s.orgId, source, s.actor)
    expect(again.collections.find((c: any) => c.name === 'OrgLogo')).toMatchObject({ inBundle: 1, inLive: 1, missing: 0, differing: 0 })

    const other = await shop('other-co')
    mkdirSync(uploadStagingDir(other.orgId), { recursive: true })
    copyFileSync(join(bundleDir(s.orgId), run.filename), join(uploadStagingDir(other.orgId), '1-x.ndjson.zst'))
    expect((await restore(other, { type: 'upload', path: 'uploads/1-x.ndjson.zst' }, { remap: true })).status).toBe('completed')
    expect((await logo(other.orgId)).equals(PNG)).toBe(true)
  })
})

/** A backup with its files, taken away to a person's own disk, and the shop's files lost. */
async function downloaded(slug: string) {
  const s = await shop(slug)
  const docs = join(TMP, s.orgId, 'docs', DAY)
  mkdirSync(docs, { recursive: true })
  writeFileSync(join(docs, 'фактура-1.pdf'), 'the first')
  writeFileSync(join(docs, 'фактура-2.pdf'), 'the second')
  expect((await runBackupForOrg(s.orgId, DAY, { variant: 'full' }))?.status).toBe('completed')
  const run: any = await BackupRun.findOne({ orgId: s.orgId }).lean()
  const mine = mkdtempSync(join(TMP, 'mine-'))
  for (const f of [run.filename, run.filesFilename]) copyFileSync(join(bundleDir(s.orgId), f), join(mine, f))
  rmSync(join(TMP, s.orgId), { recursive: true })
  let at = Date.now()
  const upload = (name: string, from = join(mine, name)) => {
    mkdirSync(uploadStagingDir(s.orgId), { recursive: true })
    const file = uploadName(name, at++)
    copyFileSync(from, join(uploadStagingDir(s.orgId), file))
    return `uploads/${file}`
  }
  const read = (i: number) => (existsSync(join(docs, `фактура-${i}.pdf`)) ? readFileSync(join(docs, `фактура-${i}.pdf`), 'utf8') : null)
  const about = (r: any) => r.warnings.filter((w: string) => w.includes('files'))
  return { ...s, docs, bundle: run.filename as string, files: run.filesFilename as string, upload, read, about }
}

describe('a files bundle uploaded beside its backup', () => {
  it('is found, whichever of the two came first', async () => {
    for (const first of ['bundle', 'files'] as const) {
      const s = await downloaded(`pair-${first}`)
      const paths = Object.fromEntries((first === 'bundle' ? [s.bundle, s.files] : [s.files, s.bundle]).map(name => [name, s.upload(name)]))
      const done = await restore(s, { type: 'upload', path: paths[s.bundle]! }, { restoreFiles: true })
      expect([done.status, s.about(done)]).toEqual(['completed', []])
      expect([s.read(1), s.read(2)]).toEqual(['the first', 'the second'])
    }
  })

  it('is not another one: of another name, of another organisation, or none', async () => {
    const s = await downloaded('alone')
    const other = await downloaded('else')
    const path = s.upload(s.bundle)
    s.upload(other.files, join(uploadStagingDir(other.orgId), other.upload(other.files).slice('uploads/'.length)))
    const none = await restore(s, { type: 'upload', path }, { restoreFiles: true })
    expect([none.status, s.about(none)]).toEqual(['completed', ['this bundle has no files sidecar — the document rows were restored without their files']])
    // Another organisation's under this one's name.
    s.upload(s.files, join(uploadStagingDir(other.orgId), other.upload(other.files).slice('uploads/'.length)))
    const foreign = await restore(s, { type: 'upload', path }, { restoreFiles: true })
    expect([foreign.status, s.about(foreign)]).toEqual(['completed', [expect.stringContaining('it is of another organisation than the backup')]])
    expect(s.read(1)).toBeNull()
  })

  it('the newest of two is read, and one for a restore of this server\'s own backup is the one beside it', async () => {
    const s = await downloaded('twice')
    const path = s.upload(s.bundle)
    s.upload(s.files)
    const newest = s.upload(s.files)
    const upload = join(bundleDir(s.orgId), path)
    expect((await filesBundlesOf(s.orgId, upload)).map(f => f.uploaded)).toEqual([true, true])
    expect((await filesBundlesOf(s.orgId, upload))[0]!.path).toBe(join(bundleDir(s.orgId), newest))
    expect(await filesBundlesOf(s.orgId, join(bundleDir(s.orgId), s.bundle))).toEqual([{ path: join(bundleDir(s.orgId), s.files), uploaded: false }])
  })

  it('a role-holder\'s adds the files that are missing and changes none', async () => {
    const s = await downloaded('bounded')
    const path = s.upload(s.bundle)
    s.upload(s.files)
    mkdirSync(s.docs, { recursive: true })
    writeFileSync(join(s.docs, 'фактура-1.pdf'), 'changed since')
    const done = await restore(s, { type: 'upload', path }, { restoreFiles: true, bounded: true })
    expect([done.status, s.about(done)]).toEqual(['completed', ['1 files of the uploaded files bundle are here already and were left as they are']])
    expect([s.read(1), s.read(2)]).toEqual(['changed since', 'the second'])
    // An operator's puts back what was backed up, as from this server's own backup.
    await restore(s, { type: 'upload', path }, { restoreFiles: true })
    expect(s.read(1)).toBe('the first')
  })

  it('is refused in words when the server cannot read it', async () => {
    const path = join(TMP, 'made.files.ndjson.zst')
    const said = async (text: string, room?: number) => {
      writeFileSync(path, zstdCompressSync(Buffer.from(text)))
      return (await captureRejection(assertUploadedSidecar(path, 'o1', 2_000_000, room)))?.message
    }
    const head = '{"format":"lgr-backup-files-1","orgId":"o1"}\n'
    writeFileSync(path, zstdCompressSync(Buffer.from(`${head}${'x'.repeat(1_900_000)}\n${'y'.repeat(1_900_000)}\n`)))
    await assertUploadedSidecar(path, 'o1', 2_000_000)
    expect(await said(`${head}short\n${'x'.repeat(2_500_000)}\n`)).toBe('it has a file larger than this server restores from an upload')
    expect(await said(`${head}short\n${'x'.repeat(2_500_000)}`)).toBe('it has a file larger than this server restores from an upload')
    expect(await said('{"format":"lgr-backup-files-1","orgId":"o1"}')).toBe('it is no files bundle')
    expect(await said(`${head}short\n`, head.length + 5)).toBe('its files need more room than this server has free')
    expect(await said(`${head}short\n`, head.length + 6)).toBeUndefined()
    expect(await said('a letter\n')).toBe('it is no files bundle')
    expect(await said('{"format":"lgr-backup-files-1","orgId":"o2"}\n')).toBe('it is of another organisation than the backup')
  })
})
