import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import type { Types } from 'mongoose'
import { config } from 'config'
import { BackupRun, Contact, User } from 'db/models'
import { bundleDir } from 'services/biz/backup/backup-bundle.service'
import * as filesOf from 'services/biz/backup/backup-files.service'
import { applyRestore, inspectBundle } from 'services/biz/backup/backup-restore.service'
import { STALE_CLAIM_MS, runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { readOrgBackupRun } from 'services/biz/backup/backup-status.service'
import { uploadsDisk } from 'services/biz/backup/upload-disk'
import { pruneUploads, uploadName, uploadStagingDir } from 'services/biz/backup/backup-uploads'
import * as whole from 'services/biz/backup/whole-file'
import { setupTestDB, teardownTestDB, clearCollections, testDbUri } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { createTestContact, createTestOrg, createTestUser } from '../helpers/factories'

/** #1744: a restore holds no file whole, leaves none that looks whole and is not, and says before it writes that the disk has no room. */
const MB = 1024 * 1024
const DAY = '2026-12-02'
const UPLOADS_WERE = config.upload.dir
let TMP = ''
beforeAll(async () => {
  await setupTestDB()
  TMP = mkdtempSync(join(tmpdir(), 'lgr-back-'))
  config.upload.dir = TMP
}, 60_000)
afterAll(async () => {
  config.upload.dir = UPLOADS_WERE
  await teardownTestDB()
  if (TMP) rmSync(TMP, { recursive: true, force: true })
}, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
async function shop(slug: string) {
  const org = await createTestOrg({ slug } as any)
  const orgId = String(org._id as Types.ObjectId)
  const user = await createTestUser(org._id as Types.ObjectId, { email: `${slug}@back.test`, role: 'admin' } as any)
  await createTestContact(org._id as Types.ObjectId, { companyName: 'Купувач ЕООД' })
  const at = (name: string) => join(TMP, orgId, 'docs', '2026-12-01', name)
  const put = (name: string, content: Buffer | string) => { mkdirSync(join(at(name), '..'), { recursive: true }); writeFileSync(at(name), content) }
  const read = (name: string) => (existsSync(at(name)) ? readFileSync(at(name)) : null)
  const parts = () => (existsSync(bundleDir(orgId)) ? readdirSync(bundleDir(orgId)).filter(f => f.endsWith('.part')) : [])
  return { orgId, slug, at, put, read, parts, actor: { userId: String(user._id), email: `${slug}@back.test` } }
}
type Shop = Awaited<ReturnType<typeof shop>>
async function restore(s: Shop, source: Parameters<typeof applyRestore>[1], opts: { mode?: 'merge' | 'replace'; bounded?: boolean; restoreFiles?: boolean } = {}): Promise<any> {
  const inspection: any = await inspectBundle(s.orgId, source, s.actor, { bounded: opts.bounded })
  return applyRestore(s.orgId, source, { mode: 'merge', confirmSlug: s.slug, restoreFiles: true, ...opts, inspectionId: String(inspection._id), actor: s.actor })
}
/** A files bundle of these bytes, as `buildFilesSidecar` writes one. */
async function packed(s: Shop, files: Record<string, Buffer | string>) {
  for (const [name, content] of Object.entries(files)) s.put(name, content)
  const { absolutePath } = await filesOf.buildFilesSidecar(s.orgId, 'made')
  rmSync(join(TMP, s.orgId, 'docs'), { recursive: true })
  return absolutePath
}
function child(code: string) {
  return Bun.spawn([process.execPath, '-e', code], {
    cwd: join(import.meta.dir, '..', '..'), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, UPLOAD_DIR: TMP, MONGODB_URI: testDbUri(), LOG_LEVEL: 'error' },
  })
}
const RESTORE = `const { restoreFilesSidecar } = await import('services/biz/backup/backup-files.service')`

describe('the files, put back in pieces', () => {
  it('a large file takes no more memory than a small one', async () => {
    const s = await shop('export')
    const content = Buffer.alloc(200 * MB, randomBytes(1000))
    const path = await packed(s, { 'export.bin': content })
    const p = child(`${RESTORE}
      Bun.gc(true); const had = process.memoryUsage.rss(); let most = had
      setInterval(() => { most = Math.max(most, process.memoryUsage.rss()) }, 10)
      const r = await restoreFilesSidecar(${JSON.stringify(path)}, '${s.orgId}')
      console.log('MOST ' + Math.round((Math.max(most, process.memoryUsage.rss()) - had) / 1048576) + ' ' + JSON.stringify(r)); process.exit(0)`)
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
    const said = /MOST (\d+) (.*)/.exec(out)
    if (!said) throw new Error(`the process said no memory: ${out}${err}`)
    expect(JSON.parse(said[2]!)).toMatchObject({ written: 1, bytes: content.length, checksumFailures: [], refused: [], unreadable: 0, cut: false })
    expect(sha(s.read('export.bin')!)).toBe(sha(content))
    expect(Number(said[1])).toBeLessThan(250)
  }, 60_000)

  it('cut by the end of its process, a file is as it was or not there, and a second try ends it', async () => {
    const s = await shop('killed')
    const [large, old] = [randomBytes(60 * MB), Buffer.from('what was here')]
    // Packed quickly: at a backup's own level this much takes a minute.
    const path = join(TMP, 'quick.files.ndjson.zst')
    writeFileSync(path, zstdCompressSync(Buffer.from([JSON.stringify({ format: 'lgr-backup-files-1', orgId: s.orgId }), ...Object.entries({ 'a.txt': Buffer.from('the first'), 'large.bin': large, 'large2.bin': large, 'z.txt': Buffer.from('the last') })
      .map(([name, b]) => JSON.stringify({ path: `2026-12-01/${name}`, size: b.length, sha256: sha(b), b64: b.toString('base64') })), ''].join('\n'))))
    s.put('large.bin', old)
    const p = child(`${RESTORE}; await restoreFilesSidecar(${JSON.stringify(path)}, '${s.orgId}'); console.log('ended')`)
    for (let i = 0; i < 3000 && !s.parts().some(f => (statSync(join(bundleDir(s.orgId), f), { throwIfNoEntry: false })?.size ?? 0) > MB); i++) await Bun.sleep(5)
    p.kill('SIGKILL')
    await p.exited
    expect([await new Response(p.stdout).text(), s.parts().length]).toEqual(['', 1])
    expect([s.read('a.txt')?.toString(), s.read('large.bin')?.toString(), s.read('large2.bin'), s.read('z.txt')]).toEqual(['the first', old.toString(), null, null])
    // What it left is no file of the organisation's: a backup made now does not pack it.
    expect((await filesOf.buildFilesSidecar(s.orgId, 'since', { root: 'org' })).count).toBe(2)

    expect(await filesOf.restoreFilesSidecar(path, s.orgId)).toMatchObject({ written: 4, checksumFailures: [], cut: false })
    expect([s.read('a.txt')?.toString(), s.read('large.bin')!.equals(large), s.read('large2.bin')!.equals(large), s.read('z.txt')?.toString()]).toEqual(['the first', true, true, 'the last'])
    for (const f of s.parts()) utimesSync(join(bundleDir(s.orgId), f), new Date(), new Date(Date.now() - 2 * 3_600_000))
    expect((await pruneUploads(s.orgId)).length).toBe(1)
    expect(s.parts()).toEqual([])
  }, 60_000)

  it('a large entry is judged as a small one is: kept, left, refused, damaged', async () => {
    const s = await shop('judged')
    const large = randomBytes(9 * MB)
    const path = await packed(s, { 'a.bin': large, 'b.txt': 'after it' })
    const text = zstdDecompressSync(readFileSync(path)).toString('latin1')
    const bent = (as: string) => { const to = join(TMP, 'bent.zst'); writeFileSync(to, zstdCompressSync(Buffer.from(as, 'latin1'))); return to }

    // A move keeps the other bytes that were here, and not the same ones again.
    const keep = join(TMP, s.orgId, 'kept')
    s.put('a.bin', large)
    await filesOf.restoreFilesSidecar(path, s.orgId, { keepDiffering: keep })
    expect(existsSync(keep)).toBe(false)
    const other = randomBytes(9 * MB)
    s.put('a.bin', other)
    await filesOf.restoreFilesSidecar(path, s.orgId, { keepDiffering: keep })
    expect([readFileSync(join(keep, 'docs', '2026-12-01', 'a.bin')).equals(other), s.read('a.bin')!.equals(large)]).toEqual([true, true])

    // A role-holder's upload adds what is missing.
    s.put('a.bin', 'changed since')
    rmSync(s.at('b.txt'))
    expect(await filesOf.restoreFilesSidecar(path, s.orgId, { onlyMissing: true })).toMatchObject({ written: 1, left: 1 })
    expect([s.read('a.bin')?.toString(), s.read('b.txt')?.toString()]).toEqual(['changed since', 'after it'])

    // Outside the organisation.
    expect(await filesOf.restoreFilesSidecar(bent(text.replace('2026-12-01/a.bin', '../../../a.bin')), s.orgId)).toMatchObject({ written: 1, refused: ['../../../a.bin'] })
    expect(existsSync(join(TMP, 'a.bin'))).toBe(false)

    // Damaged is named, and written where nothing is (#1812); one with no end is no file.
    const middle = text.indexOf('"b64":"') + 11 * MB
    rmSync(s.at('a.bin'))
    const damaged = await filesOf.restoreFilesSidecar(bent(text.slice(0, middle) + (text[middle] === 'A' ? 'B' : 'A') + text.slice(middle + 1)), s.orgId)
    expect([damaged.written, damaged.checksumFailures, s.read('a.bin')!.length]).toEqual([2, ['2026-12-01/a.bin'], large.length])
    rmSync(s.at('a.bin'))
    expect(await filesOf.restoreFilesSidecar(bent(text.replace('"}\n{"path":"2026-12-01/b.txt"', '"\n{"path":"2026-12-01/b.txt"')), s.orgId)).toMatchObject({ written: 1, refused: [], unreadable: 1, cut: false })
    expect([s.read('a.bin'), s.parts()]).toEqual([null, []])
  }, 60_000)
})

describe('a disk with no room for the files', () => {
  it('is said before anything is written, the rows too', async () => {
    const s = await shop('full-disk')
    s.put('a.bin', randomBytes(3 * MB))
    s.put('b.bin', randomBytes(2 * MB))
    expect((await runBackupForOrg(s.orgId, DAY, { variant: 'full' }))?.status).toBe('completed')
    const source = { type: 'run' as const, runId: String((await BackupRun.findOne({ orgId: s.orgId }).lean())!._id) }
    await Contact.deleteMany({ orgId: s.orgId })
    rmSync(s.at('a.bin'))
    rmSync(s.at('b.bin'))
    // Both, and the larger one a second time for a moment; a tenth of this disk is the database's (#1790).
    const size = spyOn(uploadsDisk, 'size').mockImplementation(async () => 100 * MB)
    const free = (mib: number) => spyOn(uploadsDisk, 'free').mockImplementation(async () => mib * MB)
    const little = free(17.9)
    try {
      const e = await captureRejection(restore(s, source))
      expect([e.code, e.message, e.rolledBack]).toEqual(['restore_files_no_room', 'the files of this backup need 8 MB, and 18 MB are free on this server\'s disk, where 10 MB have to stay free for the database: at least 1 MB have to be freed. Nothing was changed', false])
      expect([await Contact.countDocuments({ orgId: s.orgId }), s.read('a.bin'), existsSync(join(bundleDir(s.orgId), 'safety'))]).toEqual([0, null, false])
      // Without its files it goes on.
      expect((await restore(s, source, { restoreFiles: false })).status).toBe('completed')
    } finally {
      little.mockRestore()
    }
    const enough = free(18.1)
    try {
      expect((await restore(s, source)).status).toBe('completed')
    } finally {
      enough.mockRestore()
    }
    expect(s.read('a.bin')!.length).toBe(3 * MB)
    // What is there takes no more room but for a moment.
    const again = free(13.1)
    try {
      expect((await restore(s, source)).status).toBe('completed')
      s.put('b.bin', 'x')
      expect((await captureRejection(restore(s, source))).code).toBe('restore_files_no_room')
      // Where files are only added, those that stay take none; one with another file in its place can need all of it (#1804).
      const path = join(bundleDir(s.orgId), `lgr-full-disk-full-${DAY}.files.ndjson.zst`)
      expect((await captureRejection(filesOf.assertRoomForFiles(path, s.orgId, { onlyMissing: true }))).code).toBe('restore_files_no_room')
      s.put('b.bin', randomBytes(2 * MB))
      await filesOf.assertRoomForFiles(path, s.orgId, { onlyMissing: true })
      // A Replace keeps what it writes over, and says so before it begins.
      expect((await captureRejection(filesOf.assertRoomForFiles(path, s.orgId, { keepsReplaced: true }))).code).toBe('restore_files_no_room')
    } finally {
      again.mockRestore()
      size.mockRestore()
    }
  }, 60_000)
})

describe('a files bundle that was cut', () => {
  it('is known by its missing end, wherever it was cut', async () => {
    const path = join(TMP, 'cut.zst')
    const file = zstdCompressSync(Buffer.concat([randomBytes(300_000), Buffer.alloc(300_000, 'a')]))
    const ends = async (b: Buffer) => { writeFileSync(path, b); return whole.hasItsEnd(path) }
    expect([await ends(file), await ends(Buffer.concat([file, file]))]).toEqual([true, true])
    const cuts = [0, 1, 3, 4, 5, 6, 8, 9, 12, file.length >> 1, ...Array.from({ length: 24 }, (_, i) => file.length - 1 - i)]
    for (const n of cuts) expect([n, await ends(file.subarray(0, n))]).toEqual([n, false])
    expect(await ends(Buffer.concat([file, file.subarray(0, file.length >> 1)]))).toBe(false)
    expect(await ends(Buffer.from('no such file'))).toBe(false)
    // As the server itself writes one.
    const s = await shop('ends')
    const made = readFileSync(await packed(s, { 'a.bin': randomBytes(MB), 'b.txt': 'b' }))
    expect([await ends(made), await ends(made.subarray(0, made.length - 1))]).toEqual([true, false])
  })

  it('brings back what stands before the cut, and is told as cut and nothing else', async () => {
    const s = await shop('cut-co')
    for (const n of [1, 2, 3]) s.put(`${n}.bin`, randomBytes(400_000))
    expect((await runBackupForOrg(s.orgId, DAY, { variant: 'full' }))?.status).toBe('completed')
    const run: any = await BackupRun.findOne({ orgId: s.orgId }).lean()
    mkdirSync(uploadStagingDir(s.orgId), { recursive: true })
    const bundle = uploadName(run.filename, 1000)
    copyFileSync(join(bundleDir(s.orgId), run.filename), join(uploadStagingDir(s.orgId), bundle))
    const packedFiles = readFileSync(join(bundleDir(s.orgId), run.filesFilename))
    // In the middle of the second, and in its last letter only.
    for (const [part, back] of [[0.5, 1], [1 - 1 / packedFiles.length, 2]] as const) {
      rmSync(join(TMP, s.orgId, 'docs'), { recursive: true, force: true })
      writeFileSync(join(uploadStagingDir(s.orgId), uploadName(run.filesFilename, 2000 + back)), packedFiles.subarray(0, Math.floor(packedFiles.length * part)))
      const done = await restore(s, { type: 'upload', path: `uploads/${bundle}` })
      expect([done.status, done.filesCut]).toEqual(['incomplete', back === 1 ? 1 : expect.any(Number)])
      expect(done.warnings.filter((w: string) => /sidecar|outside/.test(w))).toEqual([])
      expect([1, 2, 3].filter(n => s.read(`${n}.bin`)).length).toBe(done.filesCut)
    }
    // A whole one says nothing of it.
    writeFileSync(join(uploadStagingDir(s.orgId), uploadName(run.filesFilename, 3000)), packedFiles)
    expect((await restore(s, { type: 'upload', path: `uploads/${bundle}` })).filesCut).toBeUndefined()
    expect([1, 2, 3].every(n => s.read(`${n}.bin`))).toBe(true)
  }, 60_000)

  it('an upload with a file of more than 96 MiB is read too, now that none is held', async () => {
    const s = await shop('no-line-limit')
    const path = await packed(s, { 'a.bin': Buffer.alloc(130 * MB) })
    await filesOf.assertUploadedSidecar(path, s.orgId)
    expect((await filesOf.restoreFilesSidecar(path, s.orgId)).written).toBe(1)
    expect(statSync(s.at('a.bin')).size).toBe(130 * MB)
  }, 60_000)
})

describe('a backup whose server ended', () => {
  it('what it left on the disk goes with the next run, one that fails too', async () => {
    const s = await shop('left')
    mkdirSync(bundleDir(s.orgId), { recursive: true })
    const left = join(bundleDir(s.orgId), '.dead.part')
    writeFileSync(left, 'x')
    utimesSync(left, new Date(), new Date(Date.now() - 2 * 3_600_000))
    const find = spyOn(User, 'distinct').mockImplementation((() => ({ exec: async () => { throw new Error('no space left on device') } })) as any)
    try {
      expect((await runBackupForOrg(s.orgId, DAY))?.status).toBe('failed')
    } finally {
      find.mockRestore()
    }
    expect(existsSync(left)).toBe(false)
  })

  it('is told by the digest as the page tells it: an hour later as failed, and not before', async () => {
    const s = await shop('dead')
    const run = await BackupRun.create({ orgId: s.orgId, kind: 'full', date: DAY, claimKey: 'scheduled', status: 'running', startedAt: new Date(Date.now() - STALE_CLAIM_MS - 60_000), attempts: 3 })
    expect(await readOrgBackupRun(s.orgId)).toMatchObject({ status: 'failed', serverEnded: true })
    // Told so, never written.
    expect((await BackupRun.findById(run._id).lean())!.status).toBe('running')
    await BackupRun.updateOne({ _id: run._id }, { $set: { startedAt: new Date(Date.now() - STALE_CLAIM_MS + 60_000) } })
    const alive = await readOrgBackupRun(s.orgId)
    expect([alive?.status, alive?.serverEnded]).toEqual(['running', undefined])
  })
})
