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
import * as place from 'services/biz/files/place-file'
import { hold, letGo, settle } from 'services/biz/files/settle-file'
import { assignDateAfterOcr, getVersions, resolveDownload, storeDocument, trashDocumentFile } from 'services/biz/files/doc-store.service'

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
  const clear = async () => { await DocFile.deleteMany({ orgId }); await FileModel.deleteMany({ orgId }); rmSync(join(TMP, orgId), { recursive: true }) }
  return { orgId, userId, at, up, row, opens, read, two, files, wrong, clear }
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
    const trash = await trashDocumentFile(s.orgId, await s.row(_id))
    for (const f of [versions[0]!.name, basename(trash!)]) expect([Buffer.byteLength(f) <= 255, f.endsWith('Z.pdf'), f.startsWith('ффф')]).toEqual([true, true, true])
    // A shorter one is called as it always was.
    const short = (await s.up('three', {}, 'фактура 12.pdf')).docFile
    await s.up('four', {}, 'фактура 12.pdf')
    expect((await getVersions(s.orgId, String(short._id))).versions[0]!.name).toMatch(/^фактура 12_20[\dT-]+Z\.pdf$/)
  })

  it('two of one name removed at the same moment are both in the trash', async () => {
    const s = await shop()
    const [a, b] = await s.two()
    await s.read(b, 'goods_receipt')
    const stop = spyOn(Date.prototype, 'toISOString').mockReturnValue('2026-12-29T10:00:00.000Z')
    let to: Array<string | null>
    try { to = [await trashDocumentFile(s.orgId, await s.row(a)), await trashDocumentFile(s.orgId, await s.row(b))] } finally { stop.mockRestore() }
    expect(to.map(p => readFileSync(p!, 'utf8'))).toEqual(['the first', 'the second'])
  })
})

it('a hard link has the number of the file it names, on this disk', () => {
  const [x, y] = [join(TMP, 'x'), join(TMP, 'y')]
  writeFileSync(x, 'x')
  linkSync(x, y)
  const no = (p: string) => statSync(p, { bigint: true })
  expect([no(x).ino === no(y).ino, no(x).nlink]).toEqual([true, 2n])
})
