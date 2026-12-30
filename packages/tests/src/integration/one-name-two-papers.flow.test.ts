import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { createTestFiscalYear, createTestOrg, createTestUser } from '../helpers/factories'
import { config } from 'config'
import { DocFile, File as FileModel } from 'db/models'
import { archiveFiscalYear, rehydrateDocFile, unarchiveUnit } from 'services/biz/archive/archive.service'
import { uploadFile } from 'services/biz/file.service'
import { apartFile, intoPlace } from 'services/biz/move/fenced-files'
import * as whole from 'services/biz/backup/whole-file'
import * as place from 'services/biz/files/place-file'
import { hold, letGo, settle } from 'services/biz/files/settle-file'
import { assignDateAfterOcr, getVersions, resolveDownload, storeDocument } from 'services/biz/files/doc-store.service'
import { deleteDocFiles } from 'services/biz/files/doc-delete.service'
import * as trashing from 'services/biz/files/doc-trash'
import { removeDocument } from 'services/biz/files/doc-trash'

/**
 * Two papers with one name (`scan.pdf`, as a scanner calls them), #1797: whatever is done with them, each row opens its own paper, and
 * no paper is gone from the disk.
 */
const DAY = '2026-10-27'
const TRIES = Number(process.env.TRIES ?? 25)
const was = config.upload.dir
let TMP = ''
beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { config.upload.dir = was; await teardownTestDB() }, 60_000)
beforeEach(() => { TMP = mkdtempSync(join(tmpdir(), 'lgr-one-name-')); config.upload.dir = TMP })
afterEach(async () => { if (TMP) rmSync(TMP, { recursive: true, force: true }); await clearCollections() }, 60_000)

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const later = (ms: number) => new Promise(r => setTimeout(r, ms))

async function shop() {
  const org = await createTestOrg()
  const [orgId, userId] = [String(org._id), String((await createTestUser(org._id))._id)]
  const at = (stored: string) => join(TMP, ...stored.split('/'))
  const up = async (content: string, opts: { docDate?: string } = {}, name = 'scan.pdf') => {
    const bytes = new TextEncoder().encode(content)
    return storeDocument(orgId, userId, { name, type: 'application/pdf', size: bytes.length, arrayBuffer: async () => bytes.buffer as ArrayBuffer }, opts)
  }
  const row = async (id: unknown): Promise<any> => DocFile.findOne({ orgId, _id: id } as any).lean()
  /** What a person who opens the document gets. */
  const opens = async (id: unknown) => { const got = await resolveDownload(orgId, String(id)); return existsSync(got!.path!) ? readFileSync(got!.path!, 'utf8') : 'nothing' }
  const read = (id: unknown, type: 'invoice' | 'goods_receipt' | 'unknown', day = DAY) => assignDateAfterOcr(orgId, String(id), day, type)
  /** A second `scan.pdf`, beside a first one that was read: ids of both. */
  const two = async (one = 'the first', other = 'the second') => {
    const a = (await up(one)).docFile
    await read(a._id, 'invoice')
    const b = (await up(other)).docFile
    return [String(a._id), String(b._id)] as const
  }
  const files = () => (readdirSync(join(TMP, orgId), { recursive: true, withFileTypes: true }) as any[]).filter(e => e.isFile()).map(e => join(e.parentPath, e.name).slice(join(TMP, orgId).length + 1).replaceAll('\\', '/')).sort()
  /** Each row opens the bytes it names, and so does the row of its upload; no two rows name one file. */
  const wrong = async () => {
    const docs: any[] = await DocFile.find({ orgId }).lean()
    const bad = []
    for (const d of docs) {
      const there = existsSync(at(d.currentPath)) ? readFileSync(at(d.currentPath), 'utf8') : 'nothing'
      const file: any = await FileModel.findOne({ orgId, _id: d.fileId }).lean()
      if (sha(there) !== d.currentChecksum || file?.storagePath !== d.currentPath) bad.push(`${d.currentPath}: ${there}, its upload ${file?.storagePath}`)
    }
    // An earlier version too: its upload's row names its own bytes.
    for (const f of await FileModel.find({ orgId }).lean() as any[]) {
      if (!existsSync(at(f.storagePath)) || sha(readFileSync(at(f.storagePath), 'utf8')) !== f.sha256) bad.push(`an upload does not open: ${f.storagePath}`)
    }
    if (new Set(docs.map(d => d.currentPath)).size !== docs.length) bad.push('two rows, one file')
    return bad
  }
  const remove = (id: string) => deleteDocFiles(orgId, userId, [id], { execute: true })
  /** What the row of an upload opens. */
  const upload = async (id: unknown) => { const f: any = await FileModel.findOne({ orgId, _id: id }).lean(); return existsSync(at(f.storagePath)) ? readFileSync(at(f.storagePath), 'utf8') : 'nothing' }
  const clear = async () => { await DocFile.deleteMany({ orgId }); await FileModel.deleteMany({ orgId }); rmSync(join(TMP, orgId), { recursive: true }) }
  return { orgId, userId, at, up, row, opens, read, two, files, wrong, clear, remove, upload }
}

describe('the move into the folder of its day', () => {
  it('the second one gets a name of its own, and its rows follow it', async () => {
    const s = await shop()
    const [a, b] = await s.two()
    const doc = (await s.read(b, 'goods_receipt'))!.toObject()
    expect(doc).toMatchObject({ docDate: DAY, docType: 'goods_receipt', status: 'extracted', currentPath: `${s.orgId}/docs/${DAY}/scan-2.pdf` })
    expect([await s.opens(a), await s.opens(b)]).toEqual(['the first', 'the second'])
    expect(await s.wrong()).toEqual([])
    // It is still called what the person called it.
    expect((await resolveDownload(s.orgId, b))!.name).toBe('scan.pdf')
    expect(s.files()).toEqual([`docs/${DAY}/scan-2.pdf`, `docs/${DAY}/scan.pdf`])
    // A third one too.
    const c = (await s.up('the third')).docFile
    await s.read(c._id, 'unknown')
    expect((await s.row(c._id)).currentPath).toEndWith('/scan-3.pdf')
    expect(await s.wrong()).toEqual([])
  })

  it('read a second time: on the same day nothing moves, on another one it takes the name that is free there', async () => {
    const s = await shop()
    const [a, b] = await s.two()
    await s.read(b, 'goods_receipt')
    await s.read(b, 'goods_receipt')
    expect((await s.row(b)).currentPath).toEndWith(`/${DAY}/scan-2.pdf`)
    await s.read(b, 'goods_receipt', '2026-10-28')
    expect((await s.row(b)).currentPath).toEndWith('/2026-10-28/scan.pdf')
    expect([await s.opens(a), await s.opens(b), await s.wrong()]).toEqual(['the first', 'the second', []])
    expect(s.files()).toHaveLength(2)
  })

  it('a day it was read into by hand of an upload: its file is there already, and stays', async () => {
    const s = await shop()
    const { docFile } = await s.up('one', { docDate: DAY })
    await DocFile.updateOne({ _id: docFile._id }, { $set: { docDate: 'inbox' } })
    await s.read(docFile._id, 'invoice')
    expect([await s.opens(docFile._id), await s.wrong(), s.files()]).toEqual(['one', [], [`docs/${DAY}/scan.pdf`]])
  })

  describe('a server that ends between the move and the save', () => {
    it('the row still opens its paper, and the next reading ends the move, with no copy left', async () => {
      const s = await shop()
      const [a, b] = await s.two()
      const dead = async () => { throw new Error('the server ended') }
      const spies = (['updateOne', 'findOneAndUpdate'] as const).map(m => spyOn(DocFile, m).mockImplementation(dead as any))
      const save = spyOn(DocFile.prototype, 'save').mockImplementation(dead as any)
      try { expect((await captureRejection(s.read(b, 'goods_receipt')))?.message).toBe('the server ended') } finally { for (const x of [...spies, save]) x.mockRestore() }
      expect([await s.opens(a), await s.opens(b)]).toEqual(['the first', 'the second'])
      await s.read(b, 'goods_receipt')
      expect([await s.opens(a), await s.opens(b), await s.wrong()]).toEqual(['the first', 'the second', []])
      expect(s.files()).toEqual([`docs/${DAY}/scan-2.pdf`, `docs/${DAY}/scan.pdf`])
    })

    it('it ends after the document\'s row is written: the row of its upload opens the paper too', async () => {
      const s = await shop()
      const { _id, fileId } = (await s.up('one')).docFile
      const spy = spyOn(FileModel, 'updateOne').mockImplementation((async () => { throw new Error('the server ended') }) as any)
      try { await s.read(_id, 'unknown') } finally { spy.mockRestore() }
      const upload: any = await FileModel.findOne({ _id: fileId }).lean()
      expect([await s.opens(_id), readFileSync(s.at(upload.storagePath), 'utf8')]).toEqual(['one', 'one'])
    })

    it('one of before this, which had moved it and named it nowhere: the retry finds its own, never the first one\'s', async () => {
      const s = await shop()
      const [a, b] = await s.two()
      const inbox = (await s.row(b)).currentPath
      renameSync(s.at(inbox), s.at(`${s.orgId}/docs/${DAY}/scan-2.pdf`))
      await s.read(b, 'goods_receipt')
      expect([await s.opens(a), await s.opens(b), await s.wrong()]).toEqual(['the first', 'the second', []])
    })

    it('a row whose place holds other bytes than its own is not moved with them', async () => {
      const s = await shop()
      const { _id, currentPath } = (await s.up('one')).docFile
      writeFileSync(s.at(currentPath), 'of another')
      await s.read(_id, 'unknown')
      expect((await s.row(_id)).currentPath).toBe(currentPath)
    })

    it('a paper that is lost takes nobody\'s file for its own, not one of the same bytes either', async () => {
      const s = await shop()
      for (const other of ['the second', 'the first']) {
        const [a, b] = await s.two('the first', other)
        const inbox = (await s.row(b)).currentPath
        rmSync(s.at(inbox))
        writeFileSync(join(TMP, s.orgId, 'docs', DAY, 'scan-2.pdf'), 'of no row')
        await s.read(b, 'goods_receipt')
        expect((await s.row(b)).currentPath).toBe(inbox)
        expect(await s.opens(a)).toBe('the first')
        await DocFile.deleteMany({ orgId: s.orgId })
        rmSync(join(TMP, s.orgId, 'docs', DAY), { recursive: true })
      }
    })
  })

  // `TRIES=800` is what the review ran.
  describe('at the same moment', () => {
    /** Runs `inner` whole before the first call of `method` that comes after this, then `outer` goes on. */
    async function before<T>(on: any, method: string, inner: () => Promise<unknown>, outer: () => Promise<T>): Promise<T> {
      const real = on[method]
      let ran = false
      const spy = spyOn(on, method).mockImplementation(function (this: unknown, ...a: unknown[]) {
        if (ran) return real.apply(this, a)
        ran = true
        return inner().then(() => real.apply(this, a))
      } as any)
      try { return await outer() } finally { spy.mockRestore(); expect(ran).toBe(true) }
    }

    it('another reading ends on another day before this one\'s row is written: one file, one name', async () => {
      const s = await shop()
      const { _id } = (await s.up('one')).docFile
      await before(DocFile, 'updateOne', () => s.read(_id, 'invoice', '2026-10-28'), () => s.read(_id, 'invoice'))
      expect([await s.opens(_id), await s.wrong(), s.files()]).toEqual(['one', [], [`docs/${DAY}/scan.pdf`]])
    })

    it('another reading has named it there and not yet taken the first name away: the new name stays', async () => {
      const s = await shop()
      const { _id, currentPath } = (await s.up('one', { docDate: DAY })).docFile
      mkdirSync(join(TMP, s.orgId, 'docs', 'inbox'), { recursive: true })
      linkSync(s.at(currentPath), join(TMP, s.orgId, 'docs', 'inbox', 'scan.pdf'))
      await DocFile.updateOne({ _id }, { $set: { docDate: 'inbox' } })
      await s.read(_id, 'invoice')
      expect([await s.opens(_id), await s.wrong()]).toEqual(['one', []])
    })

    it('another correction is stored whole before this one\'s row is: each row\'s bytes are its own', async () => {
      const s = await shop()
      const { _id } = (await s.up('old')).docFile
      await before(DocFile.prototype, 'save', () => s.up('one'), () => s.up('two'))
      expect([await s.opens(_id), await s.wrong()]).toEqual(['two', []])
      expect(s.files().map(f => readFileSync(join(TMP, s.orgId, f), 'utf8'))).toEqual(expect.arrayContaining(['old', 'one', 'two']))
    })

    it('another first upload is stored whole before this one\'s row is: this is its next version', async () => {
      const s = await shop()
      const two = await before(DocFile, 'create', () => s.up('one'), () => s.up('two'))
      expect(two).toMatchObject({ isNew: false, updated: true, replacedVersion: 1 })
      expect([await s.opens(two.docFile._id), await s.wrong()]).toEqual(['two', []])
      expect(s.files().map(f => readFileSync(join(TMP, s.orgId, f), 'utf8')).sort()).toEqual(['one', 'two'])
      expect(await FileModel.countDocuments({ orgId: s.orgId })).toBe(2)
    })

    // Each of these left a row that opened another paper, or named another file than its upload's row, every time (#1797, after its merge).
    it('a reading ends whole while an upload has set the paper there aside and not yet written the rows: they are not taken for that paper\'s', async () => {
      const s = await shop()
      const [c, a] = await s.two()
      await DocFile.updateOne({ _id: a }, { $set: { docType: 'goods_receipt' } }) // else the upload is its next version
      const b = await before(DocFile, 'updateMany', () => s.read(a, 'goods_receipt'), () => s.up('uploaded', { docDate: DAY }))
      // Again, as the upload meets the paper that was read into its place.
      expect([await s.opens(c), await s.opens(a), await s.opens(b.docFile._id), await s.wrong()]).toEqual(['the first', 'the second', 'uploaded', []])
    })

    it('a reading ends whole before an upload writes the row of the upload it set aside', async () => {
      const s = await shop()
      const [c, a] = await s.two()
      await DocFile.updateOne({ _id: a }, { $set: { docType: 'goods_receipt' } }) // else the upload is its next version
      const b = await before(FileModel, 'updateMany', () => s.read(a, 'goods_receipt'), () => s.up('uploaded', { docDate: DAY }))
      expect([await s.opens(c), await s.opens(a), await s.opens(b.docFile._id), await s.wrong()]).toEqual(['the first', 'the second', 'uploaded', []])
    })

    it('a third paper is stored whole in the place an upload is clearing, before that one writes the rows: its rows stay its own', async () => {
      for (const model of [DocFile, FileModel]) {
        const s = await shop()
        const { _id } = (await s.up('the first', { docDate: DAY })).docFile
        await DocFile.updateOne({ _id }, { $set: { docType: 'invoice' } })
        let third: unknown
        const b = await before(model, 'updateMany', async () => {
          third = (await s.up('the third', { docDate: DAY })).docFile._id
          await DocFile.updateOne({ _id: third }, { $set: { docType: 'goods_receipt' } })
        }, () => s.up('uploaded', { docDate: DAY }))
        expect([await s.opens(_id), await s.opens(third), await s.opens(b.docFile._id), await s.wrong()]).toEqual(['the first', 'the third', 'uploaded', []])
      }
    })

    it('…and where that upload needs the place no more, as its own is another day', async () => {
      const s = await shop()
      const { _id } = (await s.up('the first', { docDate: DAY })).docFile
      let third: unknown
      await before(DocFile, 'updateMany', async () => {
        await DocFile.updateOne({ _id }, { $set: { docType: 'invoice' } }) // else it would be a version of the same one
        third = (await s.up('the third', { docDate: DAY })).docFile._id
        await DocFile.updateOne({ _id: third }, { $set: { docType: 'goods_receipt' } })
        await DocFile.updateOne({ _id }, { $set: { docType: 'unknown' } })
      }, () => s.up('newer'))
      expect([await s.opens(_id), await s.opens(third), await s.wrong()]).toEqual(['newer', 'the third', []])
    })

    it('…or only the row of its upload is still to be written', async () => {
      const s = await shop()
      const { _id } = (await s.up('the first', { docDate: DAY })).docFile
      let third: unknown
      await before(FileModel, 'updateMany', async () => {
        await DocFile.updateOne({ _id }, { $set: { docType: 'invoice' } })
        third = (await s.up('the third', { docDate: DAY })).docFile._id
        await DocFile.updateOne({ _id: third }, { $set: { docType: 'goods_receipt' } })
        await DocFile.updateOne({ _id }, { $set: { docType: 'unknown' } })
      }, () => s.up('newer'))
      expect([await s.opens(_id), await s.opens(third), await s.wrong()]).toEqual(['newer', 'the third', []])
    })

    it('another reading brings it back to the day it is just leaving: the name stays', async () => {
      const s = await shop()
      const { _id } = (await s.up('one', { docDate: DAY })).docFile
      await DocFile.updateOne({ _id }, { $set: { docDate: 'inbox' } })
      await before(FileModel, 'updateOne', () => s.read(_id, 'unknown'), () => s.read(_id, 'unknown', '2026-10-28'))
      expect([await s.opens(_id), await s.wrong(), s.files().length]).toEqual(['one', [], 1])
    })

    it('a newer version is stored whole before a reading\'s row is written: the row opens the newer one', async () => {
      const s = await shop()
      const { _id } = (await s.up('old')).docFile
      await before(DocFile, 'updateOne', () => s.up('new'), () => s.read(_id, 'unknown'))
      expect([await s.opens(_id), await s.wrong()]).toEqual(['new', []])
      // The name the reading had made for the old one is free again.
      expect((await s.row(_id)).currentPath).toEndWith(`/${DAY}/scan.pdf`)
      expect(s.files().map(f => readFileSync(join(TMP, s.orgId, f), 'utf8')).sort()).toEqual(['new', 'old'])
    })

    it('two scans come where a read one of that name lies, one of them whole before the other has written the rows', async () => {
      const s = await shop()
      const { _id } = (await s.up('read')).docFile
      await DocFile.updateOne({ _id }, { $set: { docType: 'invoice' } })
      await before(DocFile, 'updateMany', () => s.up('one'), () => s.up('two'))
      expect([await s.opens(_id), await s.wrong()]).toEqual(['read', []])
      expect(new Set(s.files().map(f => readFileSync(join(TMP, s.orgId, f), 'utf8')))).toEqual(new Set(['read', 'one', 'two']))
    })

    it('two readings and an upload: no name is taken away that a row has come to name', async () => {
      const s = await shop()
      const { _id } = (await s.up('one')).docFile
      // The first reading has written its row; the upload and the other reading run whole before it goes on.
      await before(FileModel, 'updateOne', async () => { await s.up('uploaded', { docDate: DAY }); await s.read(_id, 'invoice', '2026-10-28') }, () => s.read(_id, 'invoice'))
      expect(await s.wrong()).toEqual([])
      expect(new Set(s.files().map(f => readFileSync(join(TMP, s.orgId, f), 'utf8')))).toEqual(new Set(['one', 'uploaded']))
    })

    it('another process puts its paper there between the look at a name and its removal: that paper keeps its name', async () => {
      const s = await shop()
      const { _id, currentPath } = (await s.up('one')).docFile
      const inbox = s.at(currentPath)
      const real = place.fileAt
      let looks = 0
      // The last look at the first name before it goes: an upload of another process has set the file aside, and stored its own.
      const spy = spyOn(place, 'fileAt').mockImplementation(async (path: string) => {
        const said = await real(path)
        if (path === inbox && (await s.row(_id)).currentPath !== currentPath && !looks++) {
          renameSync(inbox, join(dirname(inbox), 'aside.pdf'))
          writeFileSync(inbox, 'of another process')
        }
        return said
      })
      try { await s.read(_id, 'invoice') } finally { spy.mockRestore() }
      expect(looks).toBeGreaterThan(0)
      expect([readFileSync(inbox, 'utf8'), await s.opens(_id), await s.wrong()]).toEqual(['of another process', 'one', []])
      expect(s.files().filter(f => f.endsWith('.part'))).toEqual([])
    })

    it('two corrections: each earlier version is listed once', async () => {
      const s = await shop()
      const { _id } = (await s.up('old')).docFile
      await before(DocFile, 'updateMany', () => s.up('one'), () => s.up('two'))
      expect([await s.opens(_id), await s.wrong()]).toEqual(['two', []])
      expect(s.files().map(f => readFileSync(join(TMP, s.orgId, f), 'utf8')).sort()).toEqual(['old', 'one', 'two'])
    })

    it('one paper is read twice', async () => {
      const s = await shop()
      const [, b] = await s.two()
      for (let i = 0; i < TRIES; i++) {
        const day = `2026-11-${String((i % 28) + 1).padStart(2, '0')}`
        await Promise.all([s.read(b, 'goods_receipt', day), later(i % 3).then(() => s.read(b, 'goods_receipt', day))])
        expect([i, await s.opens(b), await s.wrong(), s.files().length]).toEqual([i, 'the second', [], 2])
      }
    }, 300_000)

    it('one is read into a day while another is uploaded into it, and one more comes to the inbox', async () => {
      const s = await shop()
      const bad: string[] = []
      for (let i = 0; i < TRIES; i++) {
        const a = (await s.up(`first ${i}`)).docFile
        await DocFile.updateOne({ _id: a._id }, { $set: { docType: 'invoice' } })
        const [x, y] = [i % 4, Math.floor(i / 4) % 4]
        const [, b] = await Promise.all([later(x).then(() => s.read(a._id, 'invoice')), later(y).then(() => s.up(`second ${i}`, i % 2 ? { docDate: DAY } : {}))])
        if (await s.opens(a._id) !== `first ${i}` || await s.opens(b.docFile._id) !== `second ${i}`) bad.push(`${i}: ${await s.opens(a._id)}, ${await s.opens(b.docFile._id)}`)
        bad.push(...await s.wrong())
        await s.clear()
      }
      expect(bad).toEqual([])
    }, 300_000)

    it('two different ones are uploaded: the second is the next version of the first, and nobody gets an error', async () => {
      const s = await shop()
      const bad: string[] = []
      for (let i = 0; i < TRIES; i++) {
        const [x, y] = [i % 3, Math.floor(i / 3) % 3]
        const said = await Promise.all([later(x).then(() => s.up(`one ${i}`)), later(y).then(() => s.up(`two ${i}`))].map(p => p.then(() => 'stored', e => `${i}: ${String(e.message).slice(0, 60)}`)))
        bad.push(...said.filter(t => t !== 'stored'), ...await s.wrong())
        const kept = s.files().map(f => readFileSync(join(TMP, s.orgId, f), 'utf8'))
        for (const text of [`one ${i}`, `two ${i}`]) if (!kept.includes(text)) bad.push(`${text} is gone`)
        await s.clear()
      }
      expect(bad).toEqual([])
    }, 300_000)

    it('two scans come where a read one of that name lies', async () => {
      const s = await shop()
      const bad: string[] = []
      for (let i = 0; i < TRIES; i++) {
        const a = (await s.up(`read ${i}`)).docFile
        await DocFile.updateOne({ _id: a._id }, { $set: { docType: 'invoice' } })
        const [x, y] = [i % 3, Math.floor(i / 3) % 3]
        await Promise.all([later(x).then(() => s.up(`one ${i}`)), later(y).then(() => s.up(`two ${i}`))])
        if (await s.opens(a._id) !== `read ${i}`) bad.push(`${i}: ${await s.opens(a._id)}`)
        bad.push(...await s.wrong())
        const kept = s.files().map(f => readFileSync(join(TMP, s.orgId, f), 'utf8'))
        for (const text of [`read ${i}`, `one ${i}`, `two ${i}`]) if (!kept.includes(text)) bad.push(`${text} is gone`)
        await s.clear()
      }
      expect(bad).toEqual([])
    }, 300_000)

    it('one is read while a newer version of it comes', async () => {
      const s = await shop()
      const bad: string[] = []
      for (let i = 0; i < TRIES; i++) {
        const a = (await s.up(`old ${i}`)).docFile
        const [x, y] = [i % 3, Math.floor(i / 3) % 3]
        await Promise.all([later(x).then(() => s.read(a._id, 'unknown')), later(y).then(() => s.up(`new ${i}`))])
        if (await s.opens(a._id) !== `new ${i}`) bad.push(`${i}: ${await s.opens(a._id)}`)
        bad.push(...await s.wrong())
        if (!s.files().some(f => readFileSync(join(TMP, s.orgId, f), 'utf8') === `old ${i}`)) bad.push(`old ${i} is gone`)
        await s.clear()
      }
      expect(bad).toEqual([])
    }, 300_000)

    it('two corrections of one document come: the bytes under its row are the row\'s', async () => {
      const s = await shop()
      const bad: string[] = []
      for (let i = 0; i < TRIES; i++) {
        await s.up(`old ${i}`)
        const [x, y] = [i % 3, Math.floor(i / 3) % 3]
        await Promise.all([later(x).then(() => s.up(`one ${i}`)), later(y).then(() => s.up(`two ${i}`))])
        bad.push(...await s.wrong())
        const kept = s.files().map(f => readFileSync(join(TMP, s.orgId, f), 'utf8'))
        for (const text of [`old ${i}`, `one ${i}`, `two ${i}`]) if (!kept.includes(text)) bad.push(`${text} is gone`)
        await s.clear()
      }
      expect(bad).toEqual([])
    }, 300_000)
  })
})

describe('the look at the end', () => {
  it('never puts a file under the row of other bytes, nor takes another document\'s file of equal bytes for its own', async () => {
    const s = await shop()
    const { _id, fileId, currentPath } = (await s.up('one')).docFile
    const own = join(TMP, s.orgId, 'own.pdf')
    writeFileSync(own, 'other bytes')
    rmSync(s.at(currentPath))
    const held = (await hold(own))!
    expect(await settle(s.orgId, { doc: _id, file: fileId }, held)).toBeNull()
    await letGo(held)
    expect(existsSync(s.at(currentPath))).toBe(false)

    // Two documents of equal bytes, and the row of one names the file of the other.
    writeFileSync(s.at(currentPath), 'one')
    const b: any = await DocFile.create({ orgId: s.orgId, docType: 'invoice', docNumber: '1', docDate: 'inbox', originalName: 'scan.pdf', currentPath, currentChecksum: sha('one'), mimeType: 'application/pdf', size: 3, uploadedBy: s.userId } as any)
    writeFileSync(own, 'one')
    const equal = (await hold(own))!
    expect(await settle(s.orgId, { doc: b._id }, equal)).toBe(currentPath.replace('scan.pdf', 'scan-2.pdf'))
    await letGo(equal)
    expect([(await s.row(_id)).currentPath, await s.wrong().then(w => w.filter(t => t.includes('two rows')))]).toEqual([currentPath, []])
  })

  it('a file that no row names is kept when an upload needs its place', async () => {
    const s = await shop()
    mkdirSync(join(TMP, s.orgId, 'docs', DAY), { recursive: true })
    writeFileSync(join(TMP, s.orgId, 'docs', DAY, 'scan.pdf'), 'of no row')
    const { _id } = (await s.up('one', { docDate: DAY })).docFile
    expect([await s.opens(_id), await s.wrong()]).toEqual(['one', []])
    expect(s.files().map(f => readFileSync(join(TMP, s.orgId, f), 'utf8')).sort()).toEqual(['of no row', 'one'])
  })
})

describe('the other places that move or write a paper', () => {
  /** Two papers of one name and one day of 2022, and the year locked. */
  async function year() {
    const s = await shop()
    const [a, b] = await s.two()
    await s.read(b, 'goods_receipt')
    for (const [id, name] of [[a, 'scan.pdf'], [b, 'scan-2.pdf']] as const) {
      const to = `${s.orgId}/docs/2022-03-04/${name}`
      mkdirSync(dirname(s.at(to)), { recursive: true })
      const doc = await s.row(id)
      renameSync(s.at(doc.currentPath), s.at(to))
      await DocFile.updateOne({ _id: id }, { $set: { currentPath: to, docDate: '2022-03-04' } })
      await FileModel.updateOne({ _id: doc.fileId }, { $set: { storagePath: to } })
    }
    const fy = await createTestFiscalYear(s.orgId as any, { name: '2022', startDate: new Date('2022-01-01'), endDate: new Date('2022-12-31'), status: 'locked' } as any)
    const out = await archiveFiscalYear(s.orgId, String(fy._id))
    return { ...s, a, b, out }
  }

  it('the archive of a year holds both, and gives each its own back', async () => {
    const y = await year()
    expect(y.out).toMatchObject({ status: 'packed', fileCount: 2, checksumFailures: [] })
    expect([await y.opens(y.b), await y.opens(y.a)]).toEqual(['the second', 'the first'])
    expect(await y.wrong()).toEqual([])
  })

  it('un-archived, each is where its row says', async () => {
    const y = await year()
    expect(await unarchiveUnit(y.orgId, y.out.unitId)).toEqual({ restored: 2, failures: [] })
    expect([await y.opens(y.a), await y.opens(y.b), await y.wrong()]).toEqual(['the first', 'the second', []])
  })

  it('a paper that came to its place meanwhile stays, and is not taken for the archived one', async () => {
    for (const [back, text] of [['one', 'came later'], ['all', 'came later'], ['one', 'the first'], ['all', 'the first']] as const) {
      const y = await year()
      // Its name was free, as the year's files are in the archive.
      const c = (await y.up(text, { docDate: '2022-03-04' })).docFile
      if (back === 'one') expect((await rehydrateDocFile(y.orgId, y.a))?.rehydrated).toBe(true)
      else expect(await unarchiveUnit(y.orgId, y.out.unitId)).toEqual({ restored: 2, failures: [] })
      expect([await y.opens(c._id), await y.opens(y.a), await y.opens(y.b), await y.wrong()]).toEqual([text, 'the first', 'the second', []])
      await clearCollections()
    }
  })

  it('two attachments of one name at the same moment are two files', async () => {
    const s = await shop()
    const rows: any[] = await Promise.all(Array.from({ length: 40 }, (_, i) => uploadFile(s.orgId, s.userId, 'vat', { name: `${'АБ'[i % 2]}.pdf`, type: 'application/pdf', size: 3, arrayBuffer: async () => new TextEncoder().encode(`no ${i}`).buffer as ArrayBuffer })))
    expect(new Set(rows.map(r => r.storagePath)).size).toBe(40)
    for (const r of rows) expect(sha(readFileSync(s.at(r.storagePath), 'utf8'))).toBe(r.sha256)
  })

  it('a file of a replaced server\'s export is not put over one that came to its place meanwhile', async () => {
    const s = await shop()
    const { docFile } = await s.up('uploaded just now', { docDate: DAY })
    const dir = join(TMP, 'apart')
    mkdirSync(dir)
    const put = async (path: string) => {
      writeFileSync(apartFile(dir, path), 'from the export')
      return intoPlace({ dir, carried: new Map() }, { path, size: 15, sha256: sha('from the export') }, s.orgId)
    }
    expect(await put(docFile.currentPath)).toBe(false)
    expect(await s.opens(docFile._id)).toBe('uploaded just now')
    const free = `${s.orgId}/docs/${DAY}/other.pdf`
    expect(await put(free)).toBe(true)
    expect([readFileSync(s.at(free), 'utf8'), existsSync(apartFile(dir, free))]).toEqual(['from the export', false])
  })

  it('a name as long as a disk takes: its earlier version is kept and listed, and it can be removed', async () => {
    const s = await shop()
    // 251 bytes on a Linux disk, which takes 255 for a name.
    const name = `${'ф'.repeat(123)}1.pdf`
    const { _id } = (await s.up('one', {}, name)).docFile
    await s.up('two', {}, name)
    const { versions } = await getVersions(s.orgId, String(_id))
    expect(versions).toHaveLength(1)
    const { trashed: trash } = await removeDocument(s.orgId, await s.row(_id))
    for (const f of [versions[0]!.name, basename(trash!)]) expect([Buffer.byteLength(f) <= 255, f.endsWith('Z.pdf'), f.startsWith('ффф')]).toEqual([true, true, true])
    // A shorter one is called as it always was.
    const short = (await s.up('three', {}, 'фактура 12.pdf')).docFile
    await s.up('four', {}, 'фактура 12.pdf')
    expect((await getVersions(s.orgId, String(short._id))).versions[0]!.name).toMatch(/^фактура 12_20[\dT-]+Z\.pdf$/)
  })

  it('two of one name removed at the same moment are both in the trash, each opened by the row of its upload', async () => {
    const s = await shop()
    const [a, b] = await s.two()
    await s.read(b, 'goods_receipt')
    const ups = [(await s.row(a)).fileId, (await s.row(b)).fileId]
    const stop = spyOn(Date.prototype, 'toISOString').mockReturnValue('2026-12-29T10:00:00.000Z')
    try { await Promise.all([a, b].map(id => s.remove(id))) } finally { stop.mockRestore() }
    expect(await Promise.all(ups.map(id => s.upload(id)))).toEqual(['the first', 'the second'])
    expect(s.files().every(f => f.startsWith(`docs/_deleted/${DAY}/scan_`))).toBe(true)
  })
})

/** #1812: a removal begins with what was booked, which can take long. `meanwhile` runs whole before it comes to the file. */
describe('a removal takes the document\'s own file, whatever lies at its path by then', () => {
  async function during(s: Awaited<ReturnType<typeof shop>>, id: string, meanwhile: () => Promise<unknown>) {
    const real = trashing.removeDocument
    const spy = spyOn(trashing, 'removeDocument').mockImplementationOnce(async (...a: Parameters<typeof real>) => { await meanwhile(); return real(...a) })
    try { return await s.remove(id) } finally { expect(spy).toHaveBeenCalledTimes(1); spy.mockRestore() }
  }
  const trash = (s: Awaited<ReturnType<typeof shop>>) => s.files().filter(f => f.startsWith('docs/_deleted/')).map(f => readFileSync(join(TMP, s.orgId, f), 'utf8'))

  it('another paper of its name was uploaded there meanwhile: that one stays and opens, and its own is in the trash', async () => {
    const s = await shop()
    const { _id, fileId } = (await s.up('one', { docDate: DAY })).docFile
    await DocFile.updateOne({ _id }, { $set: { docType: 'invoice' } }) // else the upload is its next version
    let other: unknown
    const said = await during(s, String(_id), async () => { other = (await s.up('two', { docDate: DAY })).docFile._id })
    expect([await s.opens(other), await s.upload(fileId), trash(s), await s.wrong(), said.warnings]).toEqual(['two', 'one', ['one'], [], []])
    expect(await s.row(_id)).toBeNull()
  })

  it('it was read into another day meanwhile: its file is found there', async () => {
    const s = await shop()
    const { _id, fileId } = (await s.up('one')).docFile
    const said = await during(s, String(_id), () => s.read(_id, 'invoice', '2026-10-28'))
    expect([await s.upload(fileId), s.files().length, trash(s), await s.wrong(), said.warnings]).toEqual(['one', 1, ['one'], [], []])
  })

  it('a newer version of it came meanwhile: that one stays, not booked, and the person is told', async () => {
    const s = await shop()
    const { _id } = (await s.up('one')).docFile
    await DocFile.updateOne({ _id }, { $set: { status: 'committed', committedTarget: 'movement', committedIds: [_id], committedChecksum: sha('one'), committedVersion: 1, markers: ['stokrazp:1'] } })
    const said = await during(s, String(_id), () => s.up('two'))
    const row = await s.row(_id)
    expect([await s.opens(_id), await s.wrong(), said.warnings!.filter(w => w.includes('newer version')).length]).toEqual(['two', [], 1])
    expect([row.status, row.committedIds, row.markers, row.committedChecksum, row.committedTarget, row.claimedUntil]).toEqual(['uploaded', undefined, undefined, undefined, undefined, undefined])
    expect((await getVersions(s.orgId, String(_id))).versions).toHaveLength(1)
    // It can be removed as any other.
    await s.remove(String(_id))
    expect([await s.row(_id), trash(s)]).toEqual([null, ['two']])
  })

  it('…and also where it comes when its file has its name in the trash already', async () => {
    const s = await shop()
    const { _id } = (await s.up('one')).docFile
    const real = DocFile.findOneAndDelete
    const spy = spyOn(DocFile, 'findOneAndDelete').mockImplementationOnce(((...a: unknown[]) => ({ lean: async () => { await s.up('two'); return (real as any).apply(DocFile, a).lean() } })) as any)
    const said = await s.remove(String(_id)).finally(() => spy.mockRestore())
    expect([await s.opens(_id), await s.wrong(), trash(s), said.warnings!.length, s.files().length]).toEqual(['two', [], [], 1, 2])
  })

  it('its file is not there for a moment, as somebody is at work on it: it is waited for', async () => {
    const s = await shop()
    const { _id, currentPath, fileId } = (await s.up('one')).docFile
    const away = join(TMP, 'away')
    let back: Promise<void> = Promise.resolve()
    const said = await during(s, String(_id), async () => { renameSync(s.at(currentPath), away); back = later(15).then(() => renameSync(away, s.at(currentPath))) })
    await back
    expect([await s.upload(fileId), trash(s), said.warnings]).toEqual(['one', ['one'], []])
  })

  it('it is removed whole while a newer version of it is on its way: that one is a new document', async () => {
    const s = await shop()
    const { _id } = (await s.up('one')).docFile
    const real = DocFile.prototype.save
    const spy = spyOn(DocFile.prototype, 'save').mockImplementationOnce(async function (this: any, ...a: unknown[]) { await s.remove(String(_id)); return (real as any).apply(this, a) } as any)
    const { docFile, isNew } = await s.up('two').finally(() => spy.mockRestore())
    expect([isNew, docFile.version, await s.opens(docFile._id), await s.wrong(), await s.row(_id), trash(s)]).toEqual([true, 1, 'two', [], null, ['one']])
  })

  it('two papers under one path from before: the one that opens the other\'s goes, and the other one\'s file stays', async () => {
    const s = await shop()
    const [a, b] = await s.two()
    const { currentPath } = await s.row(a)
    rmSync(s.at((await s.row(b)).currentPath))
    await DocFile.updateOne({ _id: b }, { $set: { currentPath } })
    const said = await s.remove(b)
    expect([await s.opens(a), trash(s), said.deleted!.length, said.warnings]).toEqual(['the first', [], 1, [expect.stringContaining('could not be moved to the trash folder')]])
  })

  it('two documents of equal bytes on one file from before: one is removed, and the other still opens it', async () => {
    const s = await shop()
    const { _id: a, currentPath, fileId } = (await s.up('one')).docFile
    const b = await DocFile.create({ orgId: s.orgId, docType: 'invoice', docNumber: '1', docDate: 'inbox', originalName: 'scan.pdf', currentPath, currentChecksum: sha('one'), mimeType: 'application/pdf', size: 3, uploadedBy: s.userId } as any)
    // Its name is not taken away for a moment either: a server that ends then would leave the other one without its paper.
    const taken = spyOn(whole, 'renameOnceFree')
    await s.remove(String(a))
    expect(taken).not.toHaveBeenCalled()
    taken.mockRestore()
    expect([await s.opens(b._id), (await s.row(b._id)).currentPath, await s.upload(fileId), trash(s)]).toEqual(['one', currentPath, 'one', ['one']])
  })

  it('…and one of them is read into another day: the other still opens it', async () => {
    const s = await shop()
    const { _id: a, currentPath } = (await s.up('one')).docFile
    const b = await DocFile.create({ orgId: s.orgId, docType: 'invoice', docNumber: '1', docDate: 'inbox', originalName: 'scan.pdf', currentPath, currentChecksum: sha('one'), mimeType: 'application/pdf', size: 3, uploadedBy: s.userId } as any)
    await s.read(b._id, 'invoice')
    expect([await s.opens(a), (await s.row(a)).currentPath, await s.opens(b._id), (await s.row(b._id)).currentPath]).toEqual(['one', currentPath, 'one', `${s.orgId}/docs/${DAY}/scan.pdf`])
  })

  it('it is uploaded again after its removal: a document as it was, and the one in the trash stays there', async () => {
    const s = await shop()
    const { _id, fileId } = (await s.up('one', { docDate: DAY })).docFile
    await s.remove(String(_id))
    const again = await s.up('one', { docDate: DAY })
    expect([again.isNew, await s.opens(again.docFile._id), await s.upload(fileId), await s.wrong(), s.files().length]).toEqual([true, 'one', 'one', [], 2])
  })

  it('the server ends at any step: the document opens its paper or is gone, and the paper is there', async () => {
    const steps: Array<[any, string]> = [[place, 'nameToo'], [DocFile, 'findOneAndDelete'], [FileModel, 'updateOne'], [DocFile, 'deleteOne'], [FileModel, 'find']]
    let ended = 0
    for (const [on, method] of steps) for (const after of [false, true]) {
      const s = await shop()
      const { _id, fileId } = (await s.up('one', { docDate: DAY })).docFile
      const real = on[method]
      let reached = () => {}
      const there = new Promise<void>(r => { reached = r })
      // Never answered: what comes after it does not happen.
      const spy = spyOn(on, method).mockImplementation(((...a: unknown[]) => {
        const stop = async () => { if (after) await real.apply(on, a); reached(); return new Promise(() => {}) }
        return on === place ? stop() : { then: (ok: any, no: any) => stop().then(ok, no), lean: () => stop(), exec: () => stop() }
      }) as any)
      const done = s.remove(String(_id)).then(() => 'ended')
      if (await Promise.race([done, there.then(() => 'cut')]) === 'cut') ended++
      spy.mockRestore()
      const row = await s.row(_id)
      expect([method, after, row ? await s.opens(_id) : 'one', await s.upload(fileId)]).toEqual([method, after, 'one', 'one'])
      if (row) {
        await DocFile.updateOne({ _id }, { $unset: { claimedUntil: 1 } })
        await s.remove(String(_id))
        expect([await s.row(_id), await s.upload(fileId), trash(s).every(t => t === 'one')]).toEqual([null, 'one', true])
      }
    }
    expect(ended).toBeGreaterThanOrEqual(8)
  })
})

/** #1812 */
describe('two at one moment, one of them between its place and its rows', () => {
  /** The next call of `method` runs `act` and then what `act` waits for, before (or `after`) it is made. */
  const at = (on: any, method: string, act: () => Promise<unknown>, after = false) => {
    const real = on[method]
    return spyOn(on, method).mockImplementationOnce(((...a: unknown[]) => {
      const run = async () => { if (after) { const said = await real.apply(on, a); await act(); return said } await act(); return real.apply(on, a) }
      return { then: (ok: any, no: any) => run().then(ok, no) }
    }) as any)
  }
  const gate = () => { let open = () => {}; const opened = new Promise<void>(r => { open = r }); return { open, opened } }

  it('a first upload writes its rows while its file is set aside, and the other server ends once the name is taken: its row opens it', async () => {
    for (const after of [false, true]) {
      const s = await shop()
      const [placed, go, cut] = [gate(), gate(), gate()]
      const spies = [at(FileModel, 'create', async () => { placed.open(); await go.opened })]
      const one = s.up('one')
      await placed.opened
      spies.push(at(FileModel, 'updateMany', async () => {
        go.open()
        await one
        // It takes the name away, and then is there no more.
        spies.push(spyOn(DocFile, 'find').mockImplementation((() => ({ lean: () => { cut.open(); return new Promise(() => {}) } })) as any))
      }, after))
      void s.up('two')
      await cut.opened
      for (const spy of spies) spy.mockRestore()
      expect(await s.opens((await one).docFile._id)).toBe('one')
    }
  })

  it('a first upload that never writes its rows, as its server ended: the next one waits a moment for it, and is stored', async () => {
    const s = await shop()
    const placed = gate()
    const spy = at(FileModel, 'create', async () => { placed.open(); await new Promise(() => {}) })
    void s.up('one')
    await placed.opened
    spy.mockRestore()
    const { docFile } = await s.up('two')
    expect([await s.opens(docFile._id), await s.wrong()]).toEqual(['two', []])
    expect(new Set(s.files().map(f => readFileSync(join(TMP, s.orgId, f), 'utf8')))).toEqual(new Set(['one', 'two']))
  })

  it('a paper is read into a day while the same paper is uploaded there: each has a file of its own, and one can be removed', async () => {
    const s = await shop()
    const a = (await s.up('one')).docFile
    await DocFile.updateOne({ _id: a._id }, { $set: { docType: 'invoice' } })
    // The reading has given the file its name there, and its row is written once the upload has the place and no document yet.
    const [named, go] = [gate(), gate()]
    const spies = [at(DocFile, 'updateOne', async () => { named.open(); await go.opened })]
    const read = s.read(a._id, 'invoice')
    await named.opened
    spies.push(at(DocFile, 'create', async () => { go.open(); await read }))
    const b = (await s.up('one', { docDate: DAY })).docFile
    for (const spy of spies) spy.mockRestore()
    expect([await s.opens(a._id), await s.opens(b._id), await s.wrong()]).toEqual(['one', 'one', []])
    await s.remove(String(a._id))
    expect([await s.opens(b._id), await s.wrong()]).toEqual(['one', []])
  })
})

it('a hard link has the number of the file it names, on this disk', () => {
  const [x, y] = [join(TMP, 'x'), join(TMP, 'y')]
  writeFileSync(x, 'x')
  linkSync(x, y)
  const no = (p: string) => statSync(p, { bigint: true })
  expect([no(x).ino === no(y).ino, no(x).nlink]).toEqual([true, 2n])
})
