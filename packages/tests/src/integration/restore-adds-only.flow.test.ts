import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { basename, dirname, join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import type { Types } from 'mongoose'
import { config } from 'config'
import { ArchiveUnit, BackupRun, DocFile, File, FiscalYear, RestoreRun, Role } from 'db/models'
import { backupController } from '../../../api/src/controllers/backup.controller'
import { archiveFiscalYear, unarchiveUnit } from 'services/biz/archive/archive.service'
import { bundleDir } from 'services/biz/backup/backup-bundle.service'
import { buildFilesSidecar } from 'services/biz/backup/backup-files.service'
import { applyRestore, inspectBundle } from 'services/biz/backup/backup-restore.service'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { pruneSafety, uploadStagingDir } from 'services/biz/backup/backup-uploads'
import { uploadFile } from 'services/biz/file.service'
import { assignDateAfterOcr, resolveDownload, storeDocument } from 'services/biz/files/doc-store.service'
import { removeDocument } from 'services/biz/files/doc-trash'
import * as placing from 'services/biz/files/place-file'
import { resolveStored, toStored } from 'services/biz/files/stored-path'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'

/**
 * #1804: a merge only adds. A file that stands is never written over, whatever the backup has; each document's row opens its own paper;
 * and a Replace puts the files it replaces with its safety copy, from which they come back.
 */
const DAY = '2026-12-20'
const NIGHT = '2026-12-28'
const UPLOADS_WERE = config.upload.dir
let TMP = ''
let app: Elysia
beforeAll(async () => {
  await setupTestDB()
  TMP = mkdtempSync(join(tmpdir(), 'lgr-adds-'))
  config.upload.dir = TMP
  app = new Elysia().use(backupController)
}, 60_000)
afterAll(async () => {
  config.upload.dir = UPLOADS_WERE
  await teardownTestDB()
  if (TMP) rmSync(TMP, { recursive: true, force: true })
}, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const paper = (name: string, content: string) => {
  const b = new TextEncoder().encode(content)
  return { name, type: 'application/pdf', size: b.length, arrayBuffer: async () => b.buffer as ArrayBuffer }
}

/** A shop, and its administrator, whose role may restore. */
async function shop(slug: string, may: { all?: boolean; caps: string[] } = { caps: ['sales-docs.view', 'backup.restore'] }) {
  const org = await createTestOrg({ slug, settings: { timezone: 'Europe/Sofia' } } as any)
  const orgId = String(org._id as Types.ObjectId)
  const role = await Role.create({ orgId: org._id, name: 'Administrator who restores', isBuiltin: false, all: false, ...may, version: 1 })
  const email = `ana@${slug}.test`
  const user = await createTestUser(org._id as Types.ObjectId, { email, roleId: role._id } as any)
  const userId = String(user._id)
  const token = await (signer as any).decorator.jwt.sign({ id: userId, orgId, email, username: 'ana', permissions: [] })
  const root = join(TMP, orgId)

  /** What the page asks, by this person. */
  const ask = async (path: string, body: unknown): Promise<any> => {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}/backup${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) }))
    return { status: res.status, json: await res.json() }
  }
  const files = () => (existsSync(root) ? (readdirSync(root, { recursive: true, withFileTypes: true })) : [])
    .filter(e => e.isFile()).map(e => join(e.parentPath, e.name)).filter(p => !p.startsWith(join(root, 'backups')))
  return {
    orgId, slug, root, actor: { userId, email },
    async read(path: string, of = orgId): Promise<any> {
      const res = await app.handle(new Request(`http://localhost/org/${of}/backup${path}`, { headers: { authorization: `Bearer ${token}` } }))
      return { status: res.status, json: await res.json() }
    },
    at: (rel: string) => join(root, 'docs', rel),
    store: async (name: string, content: string, docDate = DAY) => String((await storeDocument(orgId, userId, paper(name, content), { docDate })).docFile._id),
    attach: async (name: string, content: string) => String((await uploadFile(orgId, userId, 'invoicing', paper(name, content)))._id),
    /** As a person removes a document in Files. */
    async remove(id: string) {
      await removeDocument(orgId, (await DocFile.findOne({ orgId, _id: id }).lean())!)
    },
    /** Last night's backup, with every file of the shop, as its own server makes one. */
    async backup(night = NIGHT) {
      expect((await runBackupForOrg(orgId, night, { variant: 'full', force: true }))?.status).toBe('completed')
      const run = (await BackupRun.findOne({ orgId, date: night }).lean())!
      await buildFilesSidecar(orgId, run.filename!.replace(/\.ndjson\.zst$/, ''), { root: 'org' })
      return { type: 'run', runId: String(run._id) }
    },
    async restore(source: unknown, mode: 'merge' | 'replace' = 'merge') {
      const seen = await ask('/restore/inspect', { source })
      expect(seen.status).toBe(200)
      return ask('/restore/apply', { source, inspectionId: seen.json._id, mode, confirmSlug: slug, restoreFiles: true })
    },
    async merged(source: unknown, ends = 'completed') {
      const had = new Map(files().map(f => [f, sha(readFileSync(f))]))
      const { status, json } = await this.restore(source)
      expect([status, json.status]).toEqual([200, ends])
      // ⚠ In every merge of this file: what stood before it stands after it.
      for (const [f, was] of had) expect([f, existsSync(f) ? sha(readFileSync(f)) : null]).toEqual([f, was])
      return { left: json.filesLeft ?? 0, own: json.filesOwnName ?? 0, without: json.danglingFileCount, warnings: json.warnings.filter((w: string) => /file/i.test(w) && !w.includes('DocFile rows point at')) }
    },
    /** What each document opens: its paper by the checksum of its row, or what is wrong with it. */
    async opens(id: string) {
      const doc = await DocFile.findOne({ orgId, _id: id }).lean()
      if (!doc) return 'no row'
      const got = await resolveDownload(orgId, id)
      if (!got?.path || !existsSync(got.path)) return 'no file'
      const b = readFileSync(got.path)
      return sha(b) === doc.currentChecksum ? b.toString() : `not its own: ${b}`
    },
    attached: async (id: string) => {
      const f = await File.findOne({ orgId, _id: id }).lean()
      const abs = f && resolveStored(f.storagePath, orgId)
      return abs ? (existsSync(abs) ? readFileSync(abs, 'utf8') : 'no file') : 'no row'
    },
    names: () => files().map(f => f.slice(root.length + 1).replace(/\\/g, '/')).sort(),
    pathOf: async (id: string) => (await DocFile.findOne({ orgId, _id: id }).lean())!.currentPath.split('/docs/')[1],
  }
}
const NONE = { left: 0, own: 0, without: 0, warnings: [] }

/** The file of a year's archive, as the server names it. */
const unitOf = (year: { name: string; _id: unknown }) => `archives/lgr-archive-${year.name}-${String(year._id)}.ndjson.zst`

describe('a merge, as the page asks for it, by the shop\'s administrator', () => {
  it('leaves a document corrected today as it is, and brings back what was removed', async () => {
    const s = await shop('corrected')
    const id = await s.store('invoicem_3000703691.pdf', 'as it was last night')
    const gone = await s.store('invoicem_3000703692.pdf', 'removed by mistake')
    const source = await s.backup()
    await s.store('invoicem_3000703691.pdf', 'corrected today')
    await s.remove(gone)

    expect(await s.merged(source)).toEqual({ ...NONE, left: 1 })
    expect([await s.opens(id), await s.opens(gone)]).toEqual(['corrected today', 'removed by mistake'])
    expect((await DocFile.findOne({ orgId: s.orgId, _id: id }).lean())!.version).toBe(2)
    // The earlier version stays the one that it is.
    expect(await s.attached(String((await File.findOne({ orgId: s.orgId, sha256: sha('as it was last night') }).lean())!._id))).toBe('as it was last night')
    // Again: nothing is left to add.
    const names = s.names()
    expect(await s.merged(source)).toEqual({ ...NONE, left: 1 })
    expect(s.names()).toEqual(names)
  })

  it('a document that comes back, whose name another one has by now, gets a name of its own', async () => {
    const s = await shop('taken')
    const first = await s.store('scan.pdf', 'the first scan')
    const source = await s.backup()
    await s.remove(first)
    const second = await s.store('scan.pdf', 'another scan')
    await assignDateAfterOcr(s.orgId, second, DAY, 'invoice')

    expect(await s.merged(source)).toEqual({ ...NONE, own: 1 })
    expect([await s.opens(first), await s.opens(second)]).toEqual(['the first scan', 'another scan'])
    expect([await s.pathOf(first), await s.pathOf(second)]).toEqual([`${DAY}/scan-2.pdf`, `${DAY}/scan.pdf`])
    expect((await resolveDownload(s.orgId, first))!.name).toBe('scan.pdf')
    expect(await s.merged(source)).toEqual({ ...NONE, left: 1 })
    expect(await s.opens(first)).toBe('the first scan')
  })

  it('that name also when the file of the one that has it is gone', async () => {
    const s = await shop('taken-gone')
    const first = await s.store('scan.pdf', 'the first scan')
    const source = await s.backup()
    await s.remove(first)
    const second = await s.store('scan.pdf', 'another scan')
    await assignDateAfterOcr(s.orgId, second, DAY, 'invoice')
    rmSync(s.at(`${DAY}/scan.pdf`))

    expect(await s.merged(source)).toEqual({ ...NONE, own: 1, without: 1 })
    expect([await s.opens(first), await s.opens(second)]).toEqual(['the first scan', 'no file'])
  })

  it('puts back the file of a document that lost it, where the document is now', async () => {
    const s = await shop('lost')
    const stays = await s.store('invoicem_1.pdf', 'one')
    const read = await s.store('invoicem_2.pdf', 'two', 'inbox')
    const lost = await s.store('invoicem_3.pdf', 'three', 'inbox')
    const source = await s.backup()
    rmSync(s.at(`${DAY}/invoicem_1.pdf`))
    await assignDateAfterOcr(s.orgId, read, DAY)
    await assignDateAfterOcr(s.orgId, lost, DAY)
    rmSync(s.at(`${DAY}/invoicem_3.pdf`))

    expect(await s.merged(source)).toEqual(NONE)
    expect(await Promise.all([stays, read, lost].map(s.opens))).toEqual(['one', 'two', 'three'])
    // Nothing is put where they were before they were read.
    expect(s.names()).toEqual([1, 2, 3].map(n => `docs/${DAY}/invoicem_${n}.pdf`))
  })

  it('never puts an older paper under a document whose newer one is gone', async () => {
    const s = await shop('older')
    const id = await s.store('invoicem_1.pdf', 'as it was')
    const source = await s.backup()
    await s.store('invoicem_1.pdf', 'corrected')
    rmSync(s.at(`${DAY}/invoicem_1.pdf`))
    expect(await s.merged(source)).toEqual({ ...NONE, left: 1, without: 1 })
    expect(await s.opens(id)).toBe('no file')
  })

  it('a file that stands and is not the one its row names: the document gets the right one beside it', async () => {
    const s = await shop('damaged')
    const id = await s.store('invoicem_1.pdf', 'the paper')
    const other = await s.store('invoicem_2.pdf', 'one moved, then damaged', 'inbox')
    const source = await s.backup()
    writeFileSync(s.at(`${DAY}/invoicem_1.pdf`), 'the pap')
    await assignDateAfterOcr(s.orgId, other, DAY)
    // As long as the right one: only its content tells.
    writeFileSync(s.at(`${DAY}/invoicem_2.pdf`), 'one moved, then DAMAGED')
    expect(await s.merged(source)).toEqual({ ...NONE, own: 2 })
    expect([await s.opens(id), await s.opens(other)]).toEqual(['the paper', 'one moved, then damaged'])
    expect(await s.pathOf(id)).toBe(`${DAY}/invoicem_1-2.pdf`)
  })

  it('attachments: a removed one, a lost one, and one from before their checksums were kept', async () => {
    const s = await shop('attached')
    const [removed, lost, plain, stays] = [await s.attach('снимка.jpg', 'a photo'), await s.attach('b.pdf', 'lost'), await s.attach('c.pdf', 'plain'), await s.attach('d.pdf', 'stays')]
    await File.updateMany({ orgId: s.orgId, _id: { $in: [plain, stays] } }, { $unset: { sha256: '' } })
    const source = await s.backup()
    const at = async (id: string) => resolveStored((await File.findOne({ orgId: s.orgId, _id: id }).lean())!.storagePath, s.orgId)
    rmSync(await at(removed))
    await File.deleteOne({ orgId: s.orgId, _id: removed })
    rmSync(await at(lost))
    rmSync(await at(plain))
    writeFileSync(await at(stays), 'changed since')
    expect(await s.merged(source)).toEqual({ ...NONE, left: 1 })
    expect(await Promise.all([removed, lost, plain, stays].map(s.attached))).toEqual(['a photo', 'lost', 'plain', 'changed since'])
  })

  it('earlier versions, and files that no row names', async () => {
    const s = await shop('versions')
    const id = await s.store('invoicem_1.pdf', 'version one')
    await s.store('invoicem_1.pdf', 'version two')
    writeFileSync(s.at(`${DAY}/compare-1.txt`), 'a comparison')
    writeFileSync(s.at(`${DAY}/compare-2.txt`), 'another')
    const source = await s.backup()
    await s.store('invoicem_1.pdf', 'version three')
    rmSync(s.at(`${DAY}/versions`), { recursive: true })
    rmSync(s.at(`${DAY}/compare-1.txt`))
    writeFileSync(s.at(`${DAY}/compare-2.txt`), 'made again')
    // Both earlier ones come back, each where its own row says; what no row names comes where it was, if nothing is there.
    expect(await s.merged(source)).toEqual({ ...NONE, left: 1 })
    expect(await s.opens(id)).toBe('version three')
    const rows = await File.find({ orgId: s.orgId }).lean()
    expect((await Promise.all(rows.map(r => s.attached(String(r._id))))).sort()).toEqual(['version one', 'version three', 'version two'])
    expect([readFileSync(s.at(`${DAY}/compare-1.txt`), 'utf8'), readFileSync(s.at(`${DAY}/compare-2.txt`), 'utf8')]).toEqual(['a comparison', 'made again'])
  })

  it('an archived year: nothing is unpacked beside it, and a lost unit comes back', async () => {
    const s = await shop('year')
    const old = '2023-04-11'
    const [a, b] = [await s.store('invoicem_1.pdf', 'of an old year', old), await s.store('invoicem_2.pdf', 'and another', old)]
    const year = await FiscalYear.create({ orgId: s.orgId, name: '2023', startDate: new Date('2023-01-01'), endDate: new Date('2023-12-31'), status: 'locked' } as any)
    const before = await s.backup('2026-12-27')
    const pack = async () => expect((await archiveFiscalYear(s.orgId, String(year._id))).status).toBe('packed')
    await pack()
    const unit = unitOf(year)
    // Archived since the backup.
    expect(await s.merged(before)).toEqual(NONE)
    expect(s.names()).toEqual([unit])
    // Archived in the backup, and its unit lost since.
    const packed = await s.backup()
    rmSync(join(s.root, unit))
    expect(await s.merged(before)).toEqual(NONE)
    expect(await s.opens(a)).toBe('of an old year')
    rmSync(join(s.root, 'docs'), { recursive: true })
    expect(await s.merged(packed)).toEqual(NONE)
    expect([await s.opens(a), await s.opens(b)]).toEqual(['of an old year', 'and another'])
    // Taken out and packed again since, with one paper more: the unit that stands is the one its row names.
    await unarchiveUnit(s.orgId, String((await ArchiveUnit.findOne({ orgId: s.orgId }).lean())!._id))
    const c = await s.store('invoicem_3.pdf', 'a third', old)
    await pack()
    expect(await s.merged(packed)).toEqual({ ...NONE, left: 1 })
    expect(await Promise.all([a, b, c].map(s.opens))).toEqual(['of an old year', 'and another', 'a third'])
  })

  it('a backup of an older release, whose rows name the whole path', async () => {
    const s = await shop('legacy')
    const [a, b] = [await s.store('scan.pdf', 'the first scan'), await s.store('invoicem_2.pdf', 'two')]
    for (const id of [a, b]) {
      const doc = (await DocFile.findOne({ orgId: s.orgId, _id: id }).lean())!
      await DocFile.updateOne({ orgId: s.orgId, _id: id }, { $set: { currentPath: `/app/uploads/${doc.currentPath}` } })
      await File.updateOne({ orgId: s.orgId, _id: doc.fileId }, { $set: { storagePath: `/app/uploads/${doc.currentPath}` } })
    }
    const source = await s.backup()
    // The one row is still here as it was, damaged; the other comes back to a name that is taken.
    writeFileSync(s.at(`${DAY}/invoicem_2.pdf`), 'xx')
    rmSync(s.at(`${DAY}/scan.pdf`))
    await DocFile.deleteOne({ orgId: s.orgId, _id: a })
    const second = await s.store('scan.pdf', 'another scan')
    await assignDateAfterOcr(s.orgId, second, DAY, 'invoice')
    expect(await s.merged(source)).toEqual({ ...NONE, own: 2 })
    expect(await Promise.all([a, b, second].map(s.opens))).toEqual(['the first scan', 'two', 'another scan'])
  })

  it('ended between a file and its row: the next one takes the file that is there, and makes no other', async () => {
    const s = await shop('between')
    const first = await s.store('scan.pdf', 'the first scan')
    const source = await s.backup()
    await s.remove(first)
    const second = await s.store('scan.pdf', 'another scan')
    await assignDateAfterOcr(s.orgId, second, DAY, 'invoice')
    // The upload's own row went with the removed document, so both rows come back.
    const doc = (await DocFile.findOne({ orgId: s.orgId, currentPath: `${s.orgId}/docs/${DAY}/scan.pdf` }).lean())!
    expect(String(doc._id)).toBe(second)
    await File.deleteOne({ orgId: s.orgId, sha256: sha('the first scan') })
    // Before the document's row, and then between it and the row of its upload.
    for (const [ends, opens] of [[DocFile, 'not its own: another scan'], [File, 'the first scan']] as const) {
      const update = spyOn(ends as typeof DocFile, 'updateOne').mockImplementation((() => { throw new Error('the server ended here') }) as any)
      try {
        expect((await s.merged(source, 'incomplete')).warnings).toEqual([expect.stringContaining('the server ended here')])
      } finally {
        update.mockRestore()
      }
      expect(await s.opens(first)).toBe(opens)
      expect(s.names().filter(n => n.startsWith(`docs/${DAY}/`))).toEqual([`docs/${DAY}/scan-2.pdf`, `docs/${DAY}/scan.pdf`])
    }
    expect(await s.merged(source)).toEqual({ ...NONE, own: 1 })
    expect([await s.opens(first), await s.opens(second)]).toEqual(['the first scan', 'another scan'])
    expect(s.names().filter(n => n.startsWith(`docs/${DAY}/`))).toEqual([`docs/${DAY}/scan-2.pdf`, `docs/${DAY}/scan.pdf`])
    const uploads = await File.find({ orgId: s.orgId }).lean()
    expect(uploads.map(f => [f.storagePath.split('/').pop(), f.sha256]).sort()).toEqual([['scan-2.pdf', sha('the first scan')], ['scan.pdf', sha('another scan')]])
  })

  it('two papers of the same bytes never come to share one file', async () => {
    const s = await shop('equal')
    const [a, b] = [await s.store('scan.pdf', 'a blank page'), await s.store('scan.pdf', 'a blank page', '2026-12-21')]
    expect(a).toBe(b)
    // The second paper as another kind of document, under a name the first one's own name leads to.
    const c = await s.store('invoicem_7.pdf', 'a blank page')
    await DocFile.updateOne({ orgId: s.orgId, _id: c }, { $set: { currentPath: `${s.orgId}/docs/${DAY}/scan-2.pdf` } })
    await File.deleteMany({ orgId: s.orgId })
    writeFileSync(s.at(`${DAY}/scan-2.pdf`), 'a blank page')
    const source = await s.backup()
    writeFileSync(s.at(`${DAY}/scan.pdf`), 'damaged')
    expect(await s.merged(source)).toMatchObject({ own: 1 })
    expect([await s.opens(a), await s.opens(c), await s.pathOf(a), await s.pathOf(c)]).toEqual(['a blank page', 'a blank page', `${DAY}/scan-3.pdf`, `${DAY}/scan-2.pdf`])
  })

  it('a paper that is damaged in the backup takes no document from the file it has', async () => {
    const s = await shop('bad-backup')
    const [lost, stands] = [await s.store('invoicem_1.pdf', 'the first'), await s.store('invoicem_2.pdf', 'the second')]
    const source = await s.backup()
    const packed = join(bundleDir(s.orgId), readdirSync(bundleDir(s.orgId)).find(f => f.endsWith('.files.ndjson.zst'))!)
    const text = zstdDecompressSync(readFileSync(packed)).toString()
    const bent = (was: string, is: string) => [Buffer.from(was).toString('base64'), Buffer.from(is).toString('base64')] as const
    writeFileSync(packed, zstdCompressSync(Buffer.from(text.replace(...bent('the first', 'the f?rst')).replace(...bent('the second', 'the s?cond')))))
    rmSync(s.at(`${DAY}/invoicem_1.pdf`))
    writeFileSync(s.at(`${DAY}/invoicem_2.pdf`), 'damaged here')
    expect(await s.merged(source)).toEqual({ ...NONE, warnings: [expect.stringContaining('1 restored files failed their checksum')] })
    // The one with nothing here comes as it is, and is named; the other document keeps what it has.
    expect([await s.opens(lost), await s.opens(stands)]).toEqual(['not its own: the f?rst', 'not its own: damaged here'])
    expect(s.names()).toEqual([1, 2].map(n => `docs/${DAY}/invoicem_${n}.pdf`))
  })

  it('a file where the folder of a document\'s day should be stops no other file', async () => {
    const s = await shop('blocked')
    const [moved, other] = [await s.store('invoicem_1.pdf', 'one', 'inbox'), await s.store('invoicem_2.pdf', 'two', 'inbox')]
    const source = await s.backup()
    await assignDateAfterOcr(s.orgId, moved, DAY)
    rmSync(s.at(DAY), { recursive: true })
    rmSync(s.at('inbox'), { recursive: true })
    writeFileSync(s.at(DAY), 'no folder')
    expect(await s.merged(source)).toEqual({ ...NONE, without: 1, warnings: [expect.stringContaining('1 files did not come, because a folder stands where they belong')] })
    expect([await s.opens(moved), await s.opens(other)]).toEqual(['no file', 'two'])
  })

  it('an upload that takes the name in the same moment keeps it', async () => {
    const s = await shop('moment')
    const first = await s.store('scan.pdf', 'the first scan')
    const source = await s.backup()
    await s.remove(first)
    const { nameToo } = placing
    let come = false
    const link = spyOn(placing, 'nameToo').mockImplementation(async (from, id, to) => {
      if (!come) { come = true; mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, 'uploaded meanwhile') }
      return nameToo(from, id, to)
    })
    try {
      expect(await s.merged(source)).toEqual({ ...NONE, own: 1 })
    } finally {
      link.mockRestore()
    }
    expect([await s.opens(first), readFileSync(s.at(`${DAY}/scan.pdf`), 'utf8')]).toEqual(['the first scan', 'uploaded meanwhile'])
  })

  it('a document corrected while its paper comes back keeps the correction', async () => {
    const s = await shop('meanwhile')
    const id = await s.store('invoicem_1.pdf', 'as it was')
    const source = await s.backup()
    writeFileSync(s.at(`${DAY}/invoicem_1.pdf`), 'xx')
    const { nameToo } = placing
    let come = false
    const link = spyOn(placing, 'nameToo').mockImplementation(async (from, to, at) => {
      if (!come) { come = true; await s.store('invoicem_1.pdf', 'corrected') }
      return nameToo(from, to, at)
    })
    try {
      const { status, json } = await s.restore(source)
      expect([status, json.status]).toEqual([200, 'completed'])
    } finally {
      link.mockRestore()
    }
    expect([await s.opens(id), await s.pathOf(id)]).toEqual(['corrected', `${DAY}/invoicem_1.pdf`])
    // The good copy from the backup is the earlier version's: its upload names it. The damaged one went among the earlier versions.
    const uploads = await File.find({ orgId: s.orgId }).sort({ _id: 1 }).lean()
    expect(uploads.map(f => [f.storagePath, sha(readFileSync(join(TMP, f.storagePath), 'utf8')) === f.sha256])).toEqual([[`${s.orgId}/docs/${DAY}/invoicem_1-2.pdf`, true], [`${s.orgId}/docs/${DAY}/invoicem_1.pdf`, true]])
    expect(s.names().map(n => n.replace(/_1_.*/, '_1_…'))).toEqual([`docs/${DAY}/invoicem_1-2.pdf`, `docs/${DAY}/invoicem_1.pdf`, `docs/${DAY}/versions/invoicem_1_…`])
  })

  it('a document removed while its paper comes back: no copy stays that no row names', async () => {
    const s = await shop('removed-meanwhile')
    await s.store('invoicem_1.pdf', 'as it was')
    const source = await s.backup()
    writeFileSync(s.at(`${DAY}/invoicem_1.pdf`), 'xx')
    const { nameToo } = placing
    let gone = false
    const link = spyOn(placing, 'nameToo').mockImplementation(async (from, to, at) => {
      if (!gone) { gone = true; await DocFile.deleteMany({ orgId: s.orgId }); await File.deleteMany({ orgId: s.orgId }) }
      return nameToo(from, to, at)
    })
    try {
      const { status, json } = await s.restore(source)
      expect([status, json.status, gone]).toEqual([200, 'completed', true])
    } finally {
      link.mockRestore()
    }
    expect(s.names()).toEqual([`docs/${DAY}/invoicem_1.pdf`])
  })

  it('a row never leads a file into the backups, or out of the organisation', async () => {
    const s = await shop('outside')
    const [a, b] = [await s.store('invoicem_1.pdf', 'one'), await s.store('invoicem_2.pdf', 'two')]
    const source = await s.backup()
    rmSync(s.at(DAY), { recursive: true })
    await DocFile.updateOne({ orgId: s.orgId, _id: a }, { $set: { currentPath: `${s.orgId}/backups/one.zst` } })
    await DocFile.updateOne({ orgId: s.orgId, _id: b }, { $set: { currentPath: `${'a'.repeat(24)}/docs/two.pdf` } })
    for (const [content, to] of [['one', `${s.orgId}/backups/one.zst`], ['two', `${'a'.repeat(24)}/docs/two.pdf`]] as const) await File.updateOne({ orgId: s.orgId, sha256: sha(content) }, { $set: { storagePath: to } })
    expect(await s.merged(source)).toEqual({ ...NONE, without: 2 })
    expect([existsSync(join(bundleDir(s.orgId), 'one.zst')), existsSync(join(TMP, 'a'.repeat(24)))]).toEqual([false, false])
    expect(s.names()).toEqual([`docs/${DAY}/invoicem_1.pdf`, `docs/${DAY}/invoicem_2.pdf`])
  })

  it('another organisation\'s backup, merged into one that has such names already', async () => {
    const from = await shop('from-co')
    await from.store('scan.pdf', 'of the other shop')
    await from.backup()
    const s = await shop('into-co')
    const own = await s.store('scan.pdf', 'of this shop')
    await assignDateAfterOcr(s.orgId, own, DAY, 'invoice')
    mkdirSync(uploadStagingDir(s.orgId), { recursive: true })
    for (const f of readdirSync(bundleDir(from.orgId)).filter(n => n.endsWith('.zst'))) writeFileSync(join(uploadStagingDir(s.orgId), `1-${f}`), readFileSync(join(bundleDir(from.orgId), f)))
    const bundle = readdirSync(uploadStagingDir(s.orgId)).find(n => !n.includes('.files.'))!
    const source = { type: 'upload' as const, path: `uploads/${bundle}` }
    const inspection: any = await inspectBundle(s.orgId, source, s.actor)
    const done: any = await applyRestore(s.orgId, source, { mode: 'merge', remap: true, restoreFiles: true, inspectionId: String(inspection._id), actor: s.actor })
    expect([done.status, done.filesOwnName]).toEqual(['completed', 1])
    const docs = await DocFile.find({ orgId: s.orgId }).sort({ _id: 1 }).lean()
    expect((await Promise.all(docs.map(d => s.opens(String(d._id))))).sort()).toEqual(['of the other shop', 'of this shop'])
  })
})

describe('a Replace', () => {
  const safeties = (orgId: string) => readdirSync(join(bundleDir(orgId), 'safety')).sort()
  /** A document corrected since the backup, one as it was, and one that came since. */
  async function changed(slug: string) {
    const s = await shop(slug)
    const [id, same] = [await s.store('invoicem_1.pdf', 'as it was'), await s.store('invoicem_2.pdf', 'the same')]
    const source = await s.backup()
    await s.store('invoicem_1.pdf', 'corrected')
    const since = await s.store('invoicem_3.pdf', 'came since')
    return { s, id, same, since, source }
  }

  it('puts back what the backup has, and what it replaces goes with its safety copy and comes back from it', async () => {
    const { s, id, same, since, source } = await changed('replaced')
    const { json } = await s.restore(source, 'replace')
    expect([json.status, json.filesReplaced]).toEqual(['completed', 1])
    expect(await Promise.all([id, same, since].map(s.opens))).toEqual(['as it was', 'the same', 'no row'])
    // Only what was replaced is in it.
    const [files, rows] = safeties(s.orgId)
    expect([files, rows]).toEqual([json.safetyFilename.replace(/\.ndjson\.zst$/, '.files.ndjson.zst'), json.safetyFilename])

    const back = await s.restore({ type: 'path', path: `safety/${json.safetyFilename}` }, 'replace')
    expect([back.json.status, back.json.filesReplaced]).toEqual(['completed', 1])
    expect(await Promise.all([id, same, since].map(s.opens))).toEqual(['corrected', 'the same', 'came since'])
  })

  it('that fails at its end gives the files back with the rows', async () => {
    const { s, id, same, since, source } = await changed('fails')
    const find = DocFile.find.bind(DocFile)
    // The count of the documents without a file is the first thing after the files.
    const count = spyOn(DocFile, 'find').mockImplementation(((q: any, fields: any, ...rest: any[]) => {
      if (fields?.originalName && fields?.docDate && Object.keys(fields).length <= 6) throw new Error('the database went away')
      return (find as any)(q, fields, ...rest)
    }) as any)
    try {
      const { status, json } = await s.restore(source, 'replace')
      expect([status, json.rolledBack]).toEqual([422, true])
    } finally {
      count.mockRestore()
    }
    expect(await Promise.all([id, same, since].map(s.opens))).toEqual(['corrected', 'the same', 'came since'])
  })

  it('does not begin when the files it would replace cannot be kept', async () => {
    const { s, id, source } = await changed('unkept')
    const failing = join(bundleDir(s.orgId), 'safety')
    const read = Bun.file(s.at(`${DAY}/invoicem_1.pdf`))
    expect(await read.text()).toBe('corrected')
    const filesOf = await import('services/biz/backup/backup-files.service')
    const verify = spyOn(filesOf, 'verifyFilesSidecar').mockImplementation(async () => ({ ok: false, sha256Ok: false, count: 0, contentBytes: 0, problems: ['it does not read back'] }))
    try {
      const { status, json } = await s.restore(source, 'replace')
      expect([status, json.detail]).toEqual([422, expect.stringContaining('failed its own verification (it does not read back)')])
    } finally {
      verify.mockRestore()
    }
    expect([await s.opens(id), readdirSync(failing)]).toEqual(['corrected', []])
  })

  it('the files of a safety copy go when it goes', async () => {
    const s = await shop('pruned')
    const dir = join(bundleDir(s.orgId), 'safety')
    mkdirSync(dir, { recursive: true })
    const name = (n: number) => `x-pre-restore-2026-12-0${n}T00-00-00-000Z`
    for (let n = 1; n <= 7; n++) for (const end of ['.ndjson.zst', '.files.ndjson.zst']) writeFileSync(join(dir, name(n) + end), 'x')
    await RestoreRun.create({ orgId: s.orgId, mode: 'replace', status: 'failed', source: { type: 'run' }, safetyFilename: `${name(1)}.ndjson.zst` } as any)
    await pruneSafety(s.orgId)
    expect(safeties(s.orgId)).toEqual([1, 3, 4, 5, 6, 7].flatMap(n => [`${name(n)}.files.ndjson.zst`, `${name(n)}.ndjson.zst`]))
  })
})

/** The files bundle of the shop's one backup, with some of its contents bent: each entry still says the checksum of the good one. */
function bend(orgId: string, ...bent: Array<[was: string, is: string]>) {
  const packed = join(bundleDir(orgId), readdirSync(bundleDir(orgId)).find(f => f.endsWith('.files.ndjson.zst'))!)
  let text = zstdDecompressSync(readFileSync(packed)).toString()
  for (const [was, is] of bent) text = text.replace(Buffer.from(was).toString('base64'), Buffer.from(is).toString('base64'))
  writeFileSync(packed, zstdCompressSync(Buffer.from(text)))
}

describe('the archive of a year that lacks a paper (#1812)', () => {
  const OLD = '2023-04-11'
  /** Three papers of an old year, a backup that has them loose, and the year archived since. */
  async function archived(slug: string) {
    const s = await shop(slug)
    const ids = [await s.store('invoicem_1.pdf', 'the first', OLD), await s.store('invoicem_2.pdf', 'the second', OLD), await s.store('invoicem_3.pdf', 'the third', OLD)]
    const year = await FiscalYear.create({ orgId: s.orgId, name: '2023', startDate: new Date('2023-01-01'), endDate: new Date('2023-12-31'), status: 'locked' } as any)
    const loose = await s.backup('2026-12-27')
    const pack = async () => expect((await archiveFiscalYear(s.orgId, String(year._id))).status).toBe('packed')
    await pack()
    const UNIT = unitOf(year), unit = join(s.root, UNIT)
    return { s, ids, loose, pack, unit, UNIT, all: () => Promise.all(ids.map(id => s.opens(id).catch((e: Error) => `refused: ${e.message}`))) }
  }

  it('damaged on the disk: the papers come back loose and open, and a backup that has none of them is told', async () => {
    const { s, ids, loose, unit, UNIT, all } = await archived('broken-unit')
    const packed = await s.backup()
    writeFileSync(unit, readFileSync(unit).fill(0x41, 30, 60))
    // A backup of the rows alone brings no file, and says how many documents are without one.
    rmSync(join(bundleDir(s.orgId), readdirSync(bundleDir(s.orgId)).find(f => f.includes(NIGHT) && f.endsWith('.files.ndjson.zst'))!))
    expect((await s.merged(packed)).without).toBe(3)
    expect(await s.merged(loose)).toEqual(NONE)
    expect(await all()).toEqual(['the first', 'the second', 'the third'])
    expect(await s.merged(loose)).toEqual(NONE)
    expect(s.names()).toEqual([UNIT, ...[1, 2, 3].map(n => `docs/${OLD}/invoicem_${n}.pdf`)])
    // Another paper at the place of one is not its file.
    writeFileSync(s.at(`${OLD}/invoicem_2.pdf`), 'another')
    expect((await s.merged(packed)).without).toBe(1)
    expect(await s.merged(loose)).toEqual({ ...NONE, own: 1 })
    expect([await s.opens(ids[1]!), await s.pathOf(ids[1]!)]).toEqual(['the second', `${OLD}/invoicem_2-2.pdf`])
  })

  it('one paper in it damaged: that one comes, the others stay where they are', async () => {
    const { s, loose, unit, UNIT, all } = await archived('broken-paper')
    const text = zstdDecompressSync(readFileSync(unit)).toString()
    writeFileSync(unit, zstdCompressSync(Buffer.from(text.replace(Buffer.from('the second').toString('base64'), Buffer.from('the s?cond').toString('base64')))))
    expect(await s.merged(loose)).toEqual(NONE)
    expect(s.names()).toEqual([UNIT, `docs/${OLD}/invoicem_2.pdf`])
    expect(await all()).toEqual(['the first', 'the second', 'the third'])
    // One that the archive names otherwise is not found in it, though its content is good.
    writeFileSync(unit, zstdCompressSync(Buffer.from(text.replace(sha('the third'), sha('x')))))
    const packed = await s.backup()
    rmSync(join(s.root, 'docs'), { recursive: true })
    rmSync(join(bundleDir(s.orgId), readdirSync(bundleDir(s.orgId)).find(f => f.includes(NIGHT) && f.endsWith('.files.ndjson.zst'))!))
    expect((await s.merged(packed)).without).toBe(1)
    expect(await s.merged(loose)).toEqual(NONE)
    expect(s.names()).toEqual([UNIT, `docs/${OLD}/invoicem_3.pdf`])
  })

  it('damaged after its first papers: none of it counts, so all of them come', async () => {
    const { s, loose, unit, all } = await archived('broken-end')
    const more = zstdCompressSync(randomBytes(4 * 1024 * 1024))
    writeFileSync(unit, Buffer.concat([readFileSync(unit), more.subarray(0, 1024 * 1024), Buffer.alloc(1024 * 1024, 0xff), more.subarray(2 * 1024 * 1024)]))
    expect(await s.merged(loose)).toEqual(NONE)
    expect(s.names().length).toBe(4)
    expect(await all()).toEqual(['the first', 'the second', 'the third'])
  })

  it('a paper that is in it twice, once damaged, is opened from the good one', async () => {
    const s = await shop('twice')
    const ids = [await s.store('scan.pdf', 'the same paper', OLD), await s.store('other.pdf', 'the same paper', OLD)]
    const year = await FiscalYear.create({ orgId: s.orgId, name: '2023', startDate: new Date('2023-01-01'), endDate: new Date('2023-12-31'), status: 'locked' } as any)
    expect((await archiveFiscalYear(s.orgId, String(year._id))).fileCount).toBe(2)
    const unit = join(s.root, unitOf(year))
    const text = zstdDecompressSync(readFileSync(unit)).toString()
    writeFileSync(unit, zstdCompressSync(Buffer.from(text.replace(Buffer.from('the same paper').toString('base64'), Buffer.from('the s?me paper').toString('base64')))))
    expect(await Promise.all(ids.map(s.opens))).toEqual(['the same paper', 'the same paper'])
  })

  it('packed again without a paper that was removed: it comes back loose with its row', async () => {
    const { s, ids, loose, pack, all } = await archived('packed-again')
    await unarchiveUnit(s.orgId, String((await ArchiveUnit.findOne({ orgId: s.orgId }).lean())!._id))
    const packed = await DocFile.findOne({ orgId: s.orgId, _id: ids[0] }).lean()
    await s.remove(ids[0]!)
    await pack()
    // The row as a backup of the archived year has it: it says that its paper is in the archive.
    const { archiveRef } = (await DocFile.findOne({ orgId: s.orgId, _id: ids[1] }).lean()) as any
    await DocFile.collection.insertOne({ ...packed, archived: true, archiveRef } as any)
    expect(await s.merged(loose)).toEqual(NONE)
    expect(await all()).toEqual(['the first', 'the second', 'the third'])
  })

  it('damaged, and a backup that has the archive: the good one comes beside it, and the documents open from it', async () => {
    const { s, unit, all } = await archived('unit-back')
    const packed = await s.backup()
    writeFileSync(unit, readFileSync(unit).fill(0x41, 30, 60))
    expect(await s.merged(packed)).toEqual({ ...NONE, own: 1 })
    expect(await all()).toEqual(['the first', 'the second', 'the third'])
  })

  it('is read once in a restore, however many documents it has', async () => {
    const { s, loose, unit } = await archived('read-once')
    const fs = await import('node:fs')
    const streams = spyOn(fs, 'createReadStream')
    try {
      expect(await s.merged(loose)).toEqual(NONE)
      expect(streams.mock.calls.filter(([p]) => String(p).replace(/\\/g, '/') === unit.replace(/\\/g, '/')).length).toBe(1)
    } finally {
      streams.mockRestore()
    }
  })
})

describe('a Replace whose files are not all good, or do not all come (#1812)', () => {
  it('never writes a damaged file over the one that stands, and names it', async () => {
    const s = await shop('bent')
    const [good, corrected, lost] = [await s.store('invoicem_1.pdf', 'the good paper'), await s.store('invoicem_2.pdf', 'as it was'), await s.store('invoicem_3.pdf', 'lost since')]
    const large = 'L'.repeat(9 * 1024 * 1024)
    const big = await s.store('invoicem_4.pdf', large)
    const source = await s.backup()
    bend(s.orgId, ['the good paper', 'the g??d paper'], ['as it was', 'as ?t was'], ['lost since', 'l?st since'], [large, `?${large.slice(1)}`])
    await s.store('invoicem_2.pdf', 'corrected')
    rmSync(s.at(`${DAY}/invoicem_3.pdf`))
    const { json } = await s.restore(source, 'replace')
    expect([json.status, json.filesDamaged, json.filesDamagedNames, json.filesReplaced]).toEqual(['completed', 3, [1, 2, 4].map(n => `docs/${DAY}/invoicem_${n}.pdf`), undefined])
    // The one with nothing here comes as it is, and is named as before.
    expect(json.warnings.filter((w: string) => w.includes('checksum'))).toEqual([expect.stringMatching(/^1 restored files failed their checksum: .*invoicem_3/)])
    expect(await s.opens(good)).toBe('the good paper')
    expect(await s.opens(big)).toBe(large)
    expect(await s.opens(corrected)).toBe('not its own: corrected')
    expect(await s.opens(lost)).toBe('not its own: l?st since')
    expect(readdirSync(bundleDir(s.orgId)).filter(f => f.endsWith('.part'))).toEqual([])
    const back = await s.restore({ type: 'path', path: `safety/${json.safetyFilename}` }, 'replace')
    expect([back.json.status, await s.opens(corrected)]).toEqual(['completed', 'corrected'])
  }, 60_000)

  /** Six documents corrected since the backup, and a restore whose disk takes no more after `after` files. */
  async function stopped(slug: string, mode: 'merge' | 'replace', after: number) {
    const s = await shop(slug)
    const ids: string[] = []
    for (let n = 1; n <= 6; n++) ids.push(await s.store(`invoicem_${n}.pdf`, `night ${n}`))
    const source = await s.backup()
    for (let n = 1; n <= 6; n++) mode === 'replace' ? await s.store(`invoicem_${n}.pdf`, `today ${n}`) : rmSync(s.at(`${DAY}/invoicem_${n}.pdf`))
    const whole = await import('services/biz/backup/whole-file')
    const open = whole.openPart
    let opened = 0
    const full = spyOn(whole, 'openPart').mockImplementation(async dir => {
      if (++opened > after) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
      return open(dir)
    })
    try {
      return { s, ids, source, json: (await s.restore(source, mode)).json }
    } finally {
      full.mockRestore()
    }
  }

  it('that stops half way does not say that it is complete, says how many came, and its safety copy gives all back', async () => {
    for (const after of [0, 4]) {
      const { s, ids, json } = await stopped(`half-${after}`, 'replace', after)
      expect([json.status, json.filesStopped, json.filesReplaced]).toEqual(['incomplete', { done: after, of: 6 }, after || undefined])
      expect((await Promise.all(ids.map(s.opens))).filter(o => o.startsWith('night')).length).toBe(after)
      const back = await s.restore({ type: 'path', path: `safety/${json.safetyFilename}` }, 'replace')
      expect([back.json.status, await Promise.all(ids.map(s.opens))]).toEqual(['completed', [1, 2, 3, 4, 5, 6].map(n => `today ${n}`)])
    }
  }, 60_000)

  it('a merge that stops says it too, and the next one brings the rest', async () => {
    const { s, ids, source, json } = await stopped('half-merge', 'merge', 2)
    expect([json.status, json.filesStopped, json.danglingFileCount]).toEqual(['incomplete', { done: 2, of: 6 }, 4])
    expect(await s.merged(source)).toEqual(NONE)
    expect(await Promise.all(ids.map(s.opens))).toEqual([1, 2, 3, 4, 5, 6].map(n => `night ${n}`))
  })

  it('a files bundle that does not read is told as none that came', async () => {
    const s = await shop('no-read')
    await s.store('invoicem_1.pdf', 'as it was')
    const source = await s.backup()
    writeFileSync(join(bundleDir(s.orgId), readdirSync(bundleDir(s.orgId)).find(f => f.endsWith('.files.ndjson.zst'))!), 'no such file')
    const { json } = await s.restore(source, 'replace')
    expect([json.status, json.filesStopped]).toEqual(['incomplete', { done: 0 }])
  })
})

describe('a move\'s files (#1812)', () => {
  it('ask for the room of those it keeps, but of none that an earlier round kept', async () => {
    const s = await shop('keeps')
    await s.store('invoicem_1.pdf', 'n'.repeat(1024 * 1024))
    await s.backup()
    const packed = join(bundleDir(s.orgId), readdirSync(bundleDir(s.orgId)).find(f => f.endsWith('.files.ndjson.zst'))!)
    const at = s.at(`${DAY}/invoicem_1.pdf`)
    const mine = 'm'.repeat(6 * 1024 * 1024)
    writeFileSync(at, mine)
    const keepDiffering = join(s.root, 'backups', 'moves', 'move-x.kept')
    const { restoreFilesSidecar } = await import('services/biz/backup/backup-files.service')
    const { uploadsDisk } = await import('services/biz/backup/upload-disk')
    const size = spyOn(uploadsDisk, 'size').mockImplementation(async () => 100 * 1024 * 1024)
    // 4 MiB beside the database's part.
    const free = spyOn(uploadsDisk, 'free').mockImplementation(async () => 14 * 1024 * 1024)
    try {
      expect((await captureRejection(restoreFilesSidecar(packed, s.orgId, { keepDiffering }))).code).toBe('restore_files_no_room')
      expect([readFileSync(at, 'utf8') === mine, existsSync(keepDiffering)]).toEqual([true, false])
      const kept = join(keepDiffering, 'docs', DAY, 'invoicem_1.pdf')
      mkdirSync(dirname(kept), { recursive: true })
      writeFileSync(kept, mine)
      expect((await restoreFilesSidecar(packed, s.orgId, { keepDiffering })).written).toBe(1)
    } finally {
      size.mockRestore()
      free.mockRestore()
    }
  })
})

describe('the safety copies that can be restored (#1812)', () => {
  it('are listed for who may restore, and for nobody else', async () => {
    const s = await shop('listed')
    const id = await s.store('invoicem_1.pdf', 'as it was')
    const source = await s.backup()
    expect(await s.read('/safety-copies')).toEqual({ status: 200, json: { copies: [] } })
    await s.store('invoicem_1.pdf', 'corrected')
    const first = (await s.restore(source, 'replace')).json
    const second = (await s.restore(source)).json
    const { json } = await s.read('/safety-copies')
    expect(json.copies.map((c: any) => [c.filename, c.mode, c.files, c.by])).toEqual([[second.safetyFilename, 'merge', false, s.actor.email], [first.safetyFilename, 'replace', true, s.actor.email]])
    expect((await s.restore({ type: 'path', path: json.copies[1].path }, 'replace')).json.status).toBe('completed')
    expect(await s.opens(id)).toBe('corrected')
    // One that is gone is not offered, nor one that no restore of this organisation recorded.
    rmSync(join(bundleDir(s.orgId), 'safety', first.safetyFilename))
    writeFileSync(join(bundleDir(s.orgId), 'safety', 'x-pre-restore-2026-12-01T00-00-00-000Z.ndjson.zst'), 'x')
    expect((await s.read('/safety-copies')).json.copies.map((c: any) => c.filename)).not.toContain(first.safetyFilename)
    expect((await s.read('/safety-copies')).json.copies.length).toBe(2)

    const other = await shop('listed-other')
    expect((await other.read('/safety-copies', s.orgId)).status).toBe(403)
    // The Administrator without the owner's grant makes backups, and restores none.
    for (const may of [{ caps: ['sales-docs.view'] }, { all: true, caps: [] }]) {
      const one = await shop(`listed-${may.caps.length}`, may)
      expect([(await one.read('/safety-copies')).status, (await one.read('/restores')).status]).toEqual([403, 403])
    }
  })

  it('the copy that a restore did not end from stays, though five newer ones are there', async () => {
    const s = await shop('source-stays')
    const dir = join(bundleDir(s.orgId), 'safety')
    mkdirSync(dir, { recursive: true })
    const name = (n: number) => `x-pre-restore-2026-12-0${n}T00-00-00-000Z.ndjson.zst`
    for (let n = 1; n <= 9; n++) writeFileSync(join(dir, name(n)), 'x')
    await RestoreRun.create({ orgId: s.orgId, mode: 'replace', status: 'incomplete', source: { type: 'run' }, safetyFilename: name(4) } as any)
    for (const [n, status] of [[1, 'completed'], [2, 'running'], [3, 'rolled_back']] as const) await RestoreRun.create({ orgId: s.orgId, mode: 'replace', status, source: { type: 'path', filename: name(n) } } as any)
    await pruneSafety(s.orgId)
    expect(readdirSync(dir).sort()).toEqual([2, 3, 4, 5, 6, 7, 8, 9].map(name))
  })
})

describe('a name of its own', () => {
  it('fits the disk, however long the name was', () => {
    const [first, second] = placing.namesFrom(join(TMP, `${'ф'.repeat(125)}.pdf`))
    expect(basename(first!)).toBe(`${'ф'.repeat(125)}.pdf`)
    expect(basename(second!)).toBe(`${'ф'.repeat(124)}-2.pdf`)
  })
})
