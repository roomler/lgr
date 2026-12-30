import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import zlib, { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import type { Types } from 'mongoose'
import { config } from 'config'
import { BackupRun, Contact, DocFile, EmailLog, Identity, Invite, Org, User } from 'db/models'
import {
  buildBundle, bundleDir, bundledRow, bundledRows, readBundleManifest, readBundlePlain, tenantCollections, verifyBundle,
} from 'services/biz/backup/backup-bundle.service'
import { buildFilesSidecar, restoreFilesSidecar, verifyFilesSidecar } from 'services/biz/backup/backup-files.service'
import { STALE_CLAIM_MS, runBackupForOrg, toldRuns } from 'services/biz/backup/backup-runner.service'
import { pruneUploads } from 'services/biz/backup/backup-uploads'
import { setupTestDB, teardownTestDB, clearCollections, testDbUri } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { createTestContact, createTestOrg, createTestProduct, createTestUser } from '../helpers/factories'

/** #1744: a backup is written in pieces, is what it always was, and has its name only once it is whole. */
const MB = 1024 * 1024
const DAY = '2026-12-02'
const UPLOADS_WERE = config.upload.dir
let TMP = ''
beforeAll(async () => {
  await setupTestDB()
  TMP = mkdtempSync(join(tmpdir(), 'lgr-pieces-'))
  config.upload.dir = TMP
}, 60_000)
afterAll(async () => {
  config.upload.dir = UPLOADS_WERE
  await teardownTestDB()
  if (TMP) rmSync(TMP, { recursive: true, force: true })
}, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const docs = (orgId: string) => join(TMP, orgId, 'docs')
function put(orgId: string, name: string, content: Buffer) {
  mkdirSync(join(docs(orgId), '2026-12-01'), { recursive: true })
  writeFileSync(join(docs(orgId), '2026-12-01', name), content)
}
async function shop(slug: string) {
  const org = await createTestOrg({ slug } as any)
  const orgId = String(org._id as Types.ObjectId)
  await createTestUser(org._id as Types.ObjectId, { email: `${slug}@pieces.test`, role: 'admin' } as any)
  await createTestProduct(org._id as Types.ObjectId, { sku: 'BOLT-1', name: 'Болт М8Х25' })
  await createTestContact(org._id as Types.ObjectId, { companyName: 'Купувач ЕООД' })
  return orgId
}

/** Runs a piece of code in a process of its own, with this test's files and database. */
function child(code: string) {
  return Bun.spawn([process.execPath, '-e', code], {
    cwd: join(import.meta.dir, '..', '..'), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, UPLOAD_DIR: TMP, MONGODB_URI: testDbUri(), LOG_LEVEL: 'error' },
  })
}
/** The most memory the code held beyond what the process had before it, in MiB. */
async function memoryOf(before: string, code: string): Promise<number> {
  const p = child(`${before}
    Bun.gc(true); const had = process.memoryUsage.rss(); let most = had
    const look = setInterval(() => { most = Math.max(most, process.memoryUsage.rss()) }, 10)
    ${code}
    clearInterval(look); console.log('MOST ' + Math.round((Math.max(most, process.memoryUsage.rss()) - had) / 1048576)); process.exit(0)`)
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  const most = /MOST (\d+)/.exec(out)
  if (!most) throw new Error(`the process said no memory: ${out}${err}`)
  return Number(most[1])
}

describe('the bundle, written in pieces', () => {
  it('is the one it always was: its lines, their order, each checksum, and its size at its head', async () => {
    const orgId = await shop('as-ever')
    await Contact.insertMany(Array.from({ length: 1200 }, (_, i) => ({ orgId, type: 'customer', companyName: `Клиент ${i}`, notes: 'я'.repeat(i) })) as never[])
    await Invite.collection.insertOne({ orgId: (await Org.findOne({ slug: 'as-ever' }).lean())!._id, code: 'a-code-of-an-invitation', status: 'active' } as any)
    await EmailLog.collection.insertOne({ orgId: (await Org.findOne({ slug: 'as-ever' }).lean())!._id, body: 'see /invite/abcdef now' } as any)
    const built = await buildBundle(orgId, { date: DAY, coversTo: new Date('2026-12-02T01:00:00.000Z') })

    // Put together as it was before: every row in memory, one text of it all.
    const sections: any[] = []
    let body = ''
    const add = async (name: string, rows: AsyncIterable<any>, collection: string) => {
      let text = ''
      let count = 0
      for await (const row of rows) { text += JSON.stringify(bundledRow(name, row)) + '\n'; count++ }
      if (!count) return
      sections.push({ name, collection, count, bytes: Buffer.byteLength(text), sha256: sha(text) })
      body += JSON.stringify({ $collection: name, count, sha256: sha(text) }) + '\n' + text
    }
    const { mongoose } = await import('db/connection')
    for (const name of tenantCollections()) await add(name, bundledRows(name, orgId), mongoose.models[name].collection.name)
    const people = (await User.distinct('identityId', { orgId })).filter(Boolean)
    if (people.length) await add('Identity', Identity.find({ _id: { $in: people } }).select('+password').sort({ _id: 1 }).lean().cursor(), 'identities')
    const { startedAt, createdAt } = built.manifest
    const manifest = {
      format: 'lgr-backup-1', orgId, orgSlug: 'as-ever', orgName: built.manifest.orgName, kind: 'full', date: DAY, startedAt, createdAt,
      coversTo: '2026-12-02T01:00:00.000Z', schemaVersion: 'lgr-backup-1', appImageTag: built.manifest.appImageTag,
      documentCount: sections.reduce((n, s) => n + s.count, 0), collections: sections,
    }
    const expected = JSON.stringify({ format: 'lgr-backup-1', manifest }) + '\n' + body

    const file = readFileSync(built.absolutePath)
    expect(sections.map(s => s.name)).toEqual(expect.arrayContaining(['Contact', 'EmailLog', 'Invite', 'Product', 'User']))
    expect(zstdDecompressSync(file).toString('utf8') === expected).toBe(true)
    expect([built.sha256, built.bytes]).toEqual([sha(file), file.length])
    // The frame says how much it unpacks to, as one written whole does (two bits of its descriptor).
    expect(file[4]! >> 6).toBe(zstdCompressSync(Buffer.from(expected))[4]! >> 6)
    expect(await verifyBundle(built.absolutePath, built.sha256)).toMatchObject({ ok: true, documentCount: manifest.documentCount })
    expect(JSON.stringify(await readBundleManifest(built.absolutePath))).toBe(JSON.stringify(manifest))
    expect(readdirSync(bundleDir(orgId))).toEqual([built.filename])
  })

  it('takes no more memory for a larger organisation', async () => {
    const orgId = await shop('large')
    // Of 320 MiB, in rows of half a megabyte. What is held is of the engine's own making and does not grow: 540 MiB at 320 and at 640.
    const { _id } = (await Org.findOne({ slug: 'large' }).lean())!
    for (let i = 0; i < 16; i++) {
      await DocFile.collection.insertMany(Array.from({ length: 40 }, (_, k) => ({ orgId: _id, docNumber: `${i}-${k}`, currentPath: `${orgId}/docs/${i}-${k}.pdf`, extractedText: randomBytes(4096).toString('hex').repeat(64) })) as any)
    }
    const most = await memoryOf(`
      const { mongoose } = await import('db/connection'); await import('db/models')
      const { buildBundle } = await import('services/biz/backup/backup-bundle.service')
      await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false })
      await buildBundle('${orgId}', { date: '2026-12-01', kind: 'delta' })`,
    `const built = await buildBundle('${orgId}', { date: '${DAY}', kind: 'delta' }); if (built.manifest.collections.reduce((n, c) => n + c.bytes, 0) < 300e6) throw new Error('too small')`)
    expect(most).toBeLessThan(850)
  })
})

describe('the files, packed in pieces', () => {
  it('are packed as they always were, a large one too, and come back as they were', async () => {
    const orgId = await shop('papers')
    const files: Record<string, Buffer> = {
      'доставка „1".pdf': randomBytes(3000), 'empty.txt': Buffer.alloc(0), 'large.zst': randomBytes(20 * MB + 1), 'most.bin': randomBytes(8 * MB), 'over.bin': randomBytes(8 * MB + 2),
    }
    if (process.platform === 'win32') { files['доставка 1.pdf'] = files['доставка „1".pdf']!; delete files['доставка „1".pdf'] }
    for (const [name, content] of Object.entries(files)) put(orgId, name, content)
    const built = await buildFilesSidecar(orgId, 'papers')

    const [head, ...lines] = zstdDecompressSync(readFileSync(built.absolutePath)).toString('utf8').split('\n')
    expect(JSON.parse(head!)).toMatchObject({ format: 'lgr-backup-files-1', orgId })
    const names = Object.keys(files).sort((a, b) => a.localeCompare(b))
    const before = names.map(name => JSON.stringify({ path: `2026-12-01/${name}`, size: files[name]!.length, sha256: sha(files[name]!), b64: files[name]!.toString('base64') }))
    expect(lines.length).toBe(names.length + 1)
    expect(lines.every((line, i) => line === (before[i] ?? ''))).toBe(true)
    const contentBytes = Object.values(files).reduce((n, f) => n + f.length, 0)
    expect(built).toMatchObject({ count: names.length, contentBytes, sha256: sha(readFileSync(built.absolutePath)), bytes: statSync(built.absolutePath).size })
    expect(await verifyFilesSidecar(built.absolutePath, built)).toEqual({ ok: true, sha256Ok: true, count: names.length, contentBytes, problems: [] })

    rmSync(docs(orgId), { recursive: true })
    expect(await restoreFilesSidecar(built.absolutePath, orgId)).toMatchObject({ written: names.length, checksumFailures: [], refused: [] })
    for (const name of names) expect(readFileSync(join(docs(orgId), '2026-12-01', name)).equals(files[name]!)).toBe(true)
  })

  it('one large entry that is not what it says is found, whatever is wrong with it', async () => {
    const orgId = await shop('bent')
    put(orgId, 'a.bin', randomBytes(9 * MB))
    put(orgId, 'b.txt', Buffer.from('after it'))
    const text = zstdDecompressSync(readFileSync((await buildFilesSidecar(orgId, 'bent')).absolutePath)).toString('latin1')
    const middle = text.indexOf('"b64":"') + 11 * MB
    const read = async (bent: string) => {
      const path = join(TMP, 'bent.zst')
      writeFileSync(path, zstdCompressSync(Buffer.from(bent, 'latin1')))
      const r = await verifyFilesSidecar(path, { count: 2 })
      return [r.ok, r.count, r.problems]
    }
    expect(await read(text)).toEqual([true, 2, []])
    expect(await read(text.slice(0, middle) + (text[middle] === 'A' ? 'B' : 'A') + text.slice(middle + 1))).toEqual([false, 2, ['2026-12-01/a.bin: does not match its checksum']])
    expect(await read(text.slice(0, middle) + text.slice(middle + 4))).toEqual([false, 2, ['2026-12-01/a.bin: does not match its checksum']])
    // Its end is missing: what follows is read, and the count says it too.
    expect(await read(text.replace('"}\n{"path":"2026-12-01/b.txt"', '"\n{"path":"2026-12-01/b.txt"'))).toEqual([false, 1, ['an unparseable line', '1 files read back, 2 written']])
    expect(await read(text.slice(0, middle))).toEqual([false, 0, ['an unparseable line', '0 files read back, 2 written']])
    expect(await read(text.replace('2026-12-01/a.bin', '../../../a.bin'))).toEqual([false, 1, ['../../../a.bin: a restore would refuse this path', '1 files read back, 2 written']])
  })

  it('a large file takes no more memory than a small one, packed and read back', async () => {
    const orgId = await shop('export')
    put(orgId, 'export.bin', Buffer.alloc(200 * MB, randomBytes(1000)))
    const most = await memoryOf(`const { buildFilesSidecar, verifyFilesSidecar } = await import('services/biz/backup/backup-files.service')`,
      `const built = await buildFilesSidecar('${orgId}', 'export'); const read = await verifyFilesSidecar(built.absolutePath, built); if (!read.ok) throw new Error(read.problems[0])`)
    expect(most).toBeLessThan(250)
  })

  it('a large file that changes while it is packed fails the backup, in words', async () => {
    const orgId = await shop('moving')
    put(orgId, 'moving.bin', randomBytes(9 * MB))
    const path = join(docs(orgId), '2026-12-01', 'moving.bin')
    const real = zlib.createZstdCompress
    const packer = spyOn(zlib, 'createZstdCompress').mockImplementation(((o: any) => {
      const z: any = real(o)
      const write = z.write.bind(z)
      let written = 0
      z.write = (piece: Buffer, ...rest: any[]) => { if ((written += piece.length) > 2 * MB) writeFileSync(path, Buffer.alloc(9 * MB)); return write(piece, ...rest) }
      return z
    }) as any)
    try {
      expect((await captureRejection(buildFilesSidecar(orgId, 'moving'))).message).toMatch(/^a file was changed while it was packed: .*moving\.bin$/)
    } finally {
      packer.mockRestore()
    }
    expect(readdirSync(bundleDir(orgId))).toEqual([])
  })
})

/** Each packer after `works` of them takes a megabyte, and then says what a full disk says. */
function diskFull(works: number) {
  const real = zlib.createZstdCompress
  return spyOn(zlib, 'createZstdCompress').mockImplementation(((o: any) => {
    if (works-- > 0) return real(o)
    let taken = 0
    return new Transform({ transform(piece, _e, done) { taken += piece.length; done(taken > 1000 ? Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }) : null, piece) } })
  }) as any)
}

describe('a backup that is cut', () => {
  it('leaves no file, is told as failed, and the one that was there stays as it was', async () => {
    const orgId = await shop('cut')
    put(orgId, 'a.bin', randomBytes(MB))
    expect((await runBackupForOrg(orgId, DAY, { variant: 'full' }))?.status).toBe('completed')
    const held = () => Object.fromEntries(readdirSync(bundleDir(orgId)).sort().map(f => [f, sha(readFileSync(join(bundleDir(orgId), f)))]))
    const good = held()
    expect(Object.keys(good)).toEqual([`lgr-cut-full-${DAY}.files.ndjson.zst`, `lgr-cut-full-${DAY}.ndjson.zst`])
    // The rows as they wait on the disk, then the bundle itself.
    for (const works of [0, 1]) {
      const full = diskFull(works)
      try {
        expect(await runBackupForOrg(orgId, DAY, { variant: 'full', force: true })).toMatchObject({ status: 'failed', reason: 'this server has not enough free disk space for this backup' })
      } finally {
        full.mockRestore()
      }
      expect(held()).toEqual(good)
      expect(await BackupRun.findOne({ orgId }).lean()).toMatchObject({ status: 'failed', completedAt: null, reasonCode: 'no_room' })
    }
    // The rows are there, and the files are not.
    const full = diskFull(2)
    try {
      expect((await runBackupForOrg(orgId, DAY, { variant: 'full', force: true }))?.status).toBe('failed')
    } finally {
      full.mockRestore()
    }
    expect(held()[`lgr-cut-full-${DAY}.files.ndjson.zst`]).toBe(good[`lgr-cut-full-${DAY}.files.ndjson.zst`]!)
    expect(readdirSync(bundleDir(orgId)).filter(f => f.startsWith('.'))).toEqual([])
  })

  it('by a database that goes away between two kinds of records, too', async () => {
    const orgId = await shop('gone')
    const find = spyOn(User, 'distinct').mockImplementation((() => ({ exec: async () => { throw new Error('connection closed') } })) as any)
    try {
      expect(await runBackupForOrg(orgId, DAY)).toMatchObject({ status: 'failed', reason: 'connection closed' })
    } finally {
      find.mockRestore()
    }
    expect(readdirSync(bundleDir(orgId))).toEqual([])
  })

  it('by the end of its process, has no name of a backup, and what it left goes with a later one', async () => {
    const orgId = await shop('killed')
    put(orgId, 'large.bin', randomBytes(60 * MB))
    const p = child(`const { buildFilesSidecar } = await import('services/biz/backup/backup-files.service'); await buildFilesSidecar('${orgId}', 'killed'); console.log('ended')`)
    const there = () => (existsSync(bundleDir(orgId)) ? readdirSync(bundleDir(orgId)) : [])
    for (let i = 0; i < 3000 && !there().some(f => statSync(join(bundleDir(orgId), f)).size > MB); i++) await Bun.sleep(5)
    p.kill('SIGKILL')
    await p.exited
    expect(await new Response(p.stdout).text()).toBe('')
    const left = there()
    expect([left.length, left.filter(f => !f.startsWith('.') || !f.endsWith('.part'))]).toEqual([1, []])

    mkdirSync(join(bundleDir(orgId), 'pre-drop'), { recursive: true })
    const old = [join(bundleDir(orgId), left[0]!), join(bundleDir(orgId), 'pre-drop', '.x.part')]
    writeFileSync(old[1]!, 'x')
    expect(await pruneUploads(orgId)).toEqual([])
    for (const f of old) utimesSync(f, new Date(), new Date(Date.now() - 2 * 3_600_000))
    expect((await pruneUploads(orgId)).sort()).toEqual([left[0]!, '.x.part'].sort())
  })

  it('by the end of its server, is told as failed an hour later, and not before', () => {
    const run = (status: string, ago: number) => ({ status, startedAt: new Date(Date.now() - ago) })
    const told = toldRuns([run('running', STALE_CLAIM_MS + 1000), run('running', STALE_CLAIM_MS - 60_000), run('completed', STALE_CLAIM_MS * 9)])
    expect(told.map(r => r.status)).toEqual(['failed', 'running', 'completed'])
  })

  it('in a folder of the caller, a bundle that is there already is not replaced (#1718)', async () => {
    const orgId = await shop('caller')
    const workDir = mkdtempSync(join(TMP, 'work-'))
    const first = await buildBundle(orgId, { date: DAY, workDir })
    expect((await captureRejection(buildBundle(orgId, { date: DAY, workDir }))).code).toBe('EEXIST')
    expect(sha(readFileSync(first.absolutePath))).toBe(first.sha256)
    expect(readdirSync(workDir)).toEqual([first.filename])
    expect((await readBundlePlain(first.absolutePath)).length).toBeGreaterThan(1000)
  })
})
