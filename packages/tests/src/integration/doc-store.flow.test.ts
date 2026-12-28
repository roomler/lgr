import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { DocFile, AuditLog } from 'db/models'
import { config } from 'config'
import { assignDateAfterOcr, storeDocument, storeDocuments, getVersions, listDocuments, parseDocMeta, batchDocDate } from 'services/biz/files/doc-store.service'
import { join } from 'path'
import { existsSync, readdirSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'

let TMP: string
beforeAll(async () => {
  await setupTestDB()
  TMP = join(tmpdir(), `lgr-docstore-test-${Date.now()}`)
  config.upload.dir = TMP // override so the test writes into a throwaway dir
})
afterAll(async () => { await teardownTestDB(); try { rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ } })
afterEach(async () => { await clearCollections() })

/** A minimal File-like the store accepts ({ name, type, size, arrayBuffer }). */
function fakeFile(name: string, content: string, type = 'application/pdf') {
  const bytes = new TextEncoder().encode(content)
  return { name, type, size: bytes.byteLength, arrayBuffer: async () => bytes.buffer as ArrayBuffer }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('Files — doc-store', () => {
  it('parseDocMeta classifies by filename; xlsx dates from the stamp, PDFs defer', () => {
    expect(parseDocMeta('invoicem_3000703691.pdf')).toEqual({ docType: 'invoice', docNumber: '3000703691', docDate: null })
    expect(parseDocMeta('stokrazp_3000619216.pdf')).toEqual({ docType: 'goods_receipt', docNumber: '3000619216', docDate: null })
    expect(parseDocMeta('sklrazp_0000615642.pdf')).toEqual({ docType: 'transfer_note', docNumber: '0000615642', docDate: null })
    expect(parseDocMeta('storeAvailability_20260826_195852.xlsx')).toEqual({ docType: 'store_availability', docNumber: '20260826_195852', docDate: '2026-08-26' })
    expect(parseDocMeta('salesAnalysis_20260813_172956.xlsx')).toEqual({ docType: 'cash_register', docNumber: '20260813_172956', docDate: '2026-08-13' })
  })


  it('treats a downloaded copy as the SAME document, not a new number', () => {
    // "invoicem_3000703975_1.pdf" is what a second download of the same export is called. Stripping
    // non-digits made it 30007039751 — a document that does not exist — with its own DocFile row, so
    // the byte-identical original was never recognised and the day carried a phantom extra invoice.
    expect(parseDocMeta('invoicem_3000703975_1.pdf').docNumber).toBe('3000703975')
    expect(parseDocMeta('invoicem_3000703975 (1).pdf').docNumber).toBe('3000703975')
    expect(parseDocMeta('sklrazp_0000615710-2.pdf').docNumber).toBe('0000615710')
    // …while a real number is untouched, including one that ends in a digit run
    expect(parseDocMeta('invoicem_3000703975.pdf').docNumber).toBe('3000703975')
    expect(parseDocMeta('sklrazp_0000615710.pdf').docNumber).toBe('0000615710')
    expect(parseDocMeta('stokrazp_3000619359.pdf').docNumber).toBe('3000619359')
  })

  it('stores a new PDF in inbox, creates a DocFile v1, writes an upload audit', async () => {
    const org = await createTestOrg()
    const user = await createTestUser(org._id)
    const r = await storeDocument(String(org._id), String(user._id), fakeFile('stokrazp_3000619216.pdf', 'v1-content'))

    expect(r.isNew).toBe(true)
    expect(r.duplicate).toBe(false)
    expect(r.docFile.docType).toBe('goods_receipt')
    expect(r.docFile.docNumber).toBe('3000619216')
    expect(r.docFile.docDate).toBe('inbox')
    expect(r.docFile.version).toBe(1)
    // FR-20.24: stored relative to the upload root.
    expect(r.docFile.currentPath).toBe(`${org._id}/docs/inbox/stokrazp_3000619216.pdf`)
    expect(existsSync(join(TMP, ...r.docFile.currentPath.split('/')))).toBe(true)

    await sleep(60)
    const audits = await AuditLog.find({ orgId: org._id, module: 'files', action: 'upload' })
    expect(audits.length).toBe(1)
    expect(audits[0].entityName).toBe('stokrazp_3000619216.pdf')
  })

  it('files an xlsx into its date folder immediately', async () => {
    const org = await createTestOrg()
    const user = await createTestUser(org._id)
    const r = await storeDocument(String(org._id), String(user._id), fakeFile('storeAvailability_20260826_195852.xlsx', 'snap', 'application/vnd.ms-excel'))
    expect(r.docFile.docType).toBe('store_availability')
    expect(r.docFile.docDate).toBe('2026-08-26')
    expect(r.docFile.currentPath).toBe(`${org._id}/docs/2026-08-26/storeAvailability_20260826_195852.xlsx`)
  })

  it('re-upload with NEW content versions the prior copy (v2) and audits an overwrite', async () => {
    const org = await createTestOrg()
    const user = await createTestUser(org._id)
    const first = await storeDocument(String(org._id), String(user._id), fakeFile('stokrazp_3000619216.pdf', 'v1-content'))
    const firstPath = join(TMP, ...first.docFile.currentPath.split('/'))
    const second = await storeDocument(String(org._id), String(user._id), fakeFile('stokrazp_3000619216.pdf', 'v2-DIFFERENT'))

    expect(second.isNew).toBe(false)
    expect(second.duplicate).toBe(false)
    expect(second.replacedVersion).toBe(1)
    expect(second.docFile.version).toBe(2)
    // one canonical DocFile (idempotent key), not two
    expect(await DocFile.countDocuments({ orgId: org._id, docType: 'goods_receipt', docNumber: '3000619216' })).toBe(1)
    // the prior bytes were archived under versions/
    const vdir = join(TMP, String(org._id), 'docs', 'inbox', 'versions')
    expect(existsSync(vdir)).toBe(true)
    expect(readdirSync(vdir).some((f) => f.startsWith('stokrazp_3000619216_'))).toBe(true)
    // the canonical path now holds the new bytes
    expect(await Bun.file(firstPath).text()).toBe('v2-DIFFERENT')

    await sleep(60)
    expect(await AuditLog.countDocuments({ orgId: org._id, module: 'files', action: 'overwrite' })).toBe(1)

    const versions = await getVersions(String(org._id), String(second.docFile._id))
    expect(versions.current?.version).toBe(2)
    expect(versions.versions.length).toBe(1)
  })

  it('identical re-upload (same checksum) is a no-op', async () => {
    const org = await createTestOrg()
    const user = await createTestUser(org._id)
    await storeDocument(String(org._id), String(user._id), fakeFile('sklrazp_0000615642.pdf', 'same-bytes'))
    const again = await storeDocument(String(org._id), String(user._id), fakeFile('sklrazp_0000615642.pdf', 'same-bytes'))

    expect(again.duplicate).toBe(true)
    expect(again.docFile.version).toBe(1) // unchanged
    const list = await listDocuments(String(org._id), { docType: 'transfer_note' })
    expect(list.total).toBe(1)
  })
})

describe('Files — a re-upload that CHANGED, versus one that did not', () => {
  /** Put a document in the state a committed import leaves behind. */
  async function commitLike(orgId: string, docFileId: any, checksum: string, version: number) {
    await DocFile.updateOne({ _id: docFileId }, {
      $set: {
        status: 'committed', committedTarget: 'movement', committedIds: [docFileId],
        markers: ['stokrazp:3000619311'], extractedText: 'OLD TEXT — ПОП-НИТ 4х20', extractMethod: 'tesseract',
        analysis: { target: 'movement', mapped: { lines: [{ description: 'ПОП-НИТ 4х20' }] } },
        committedChecksum: checksum, committedVersion: version,
      },
    })
  }

  it('the same bytes put a document\'s missing file back in its place, and nothing else of it changes (#1690)', async () => {
    const org = await createTestOrg()
    const [orgId, userId] = [String(org._id), String((await createTestUser(org._id))._id)]
    const file = () => fakeFile('invoicem_3000703691.pdf', 'as it was')
    const first = await storeDocument(orgId, userId, file(), { docDate: '2026-10-27' })
    const at = join(TMP, ...first.docFile.currentPath.split('/'))
    rmSync(at)
    // Uploaded under another day: the document says where its file belongs.
    const again = await storeDocument(orgId, userId, file())
    expect(again).toMatchObject({ isNew: false, duplicate: false, updated: false, restored: true })
    expect(readFileSync(at, 'utf8')).toBe('as it was')
    const [doc, more] = await DocFile.find({ orgId }).lean()
    expect(more).toBeUndefined()
    expect(doc).toMatchObject({ version: 1, docDate: '2026-10-27', currentPath: first.docFile.currentPath })
    expect(await storeDocument(orgId, userId, file())).toMatchObject({ duplicate: true, restored: false })
  })

  describe('a document OCR gave its type takes its missing file back, and no second one is made (#1690)', () => {
    /** Uploaded under a name that says nothing, then read by OCR. */
    async function read(orgId: string, userId: string, name: string, content: string, type: 'invoice' | 'goods_receipt') {
      const { docFile } = await storeDocument(orgId, userId, fakeFile(name, content))
      expect(docFile.docType).toBe('unknown')
      await assignDateAfterOcr(orgId, String(docFile._id), '2026-10-27', type)
      const doc = await DocFile.findById(docFile._id).lean()
      return { id: String(docFile._id), at: join(TMP, ...doc!.currentPath.split('/')), doc: doc! }
    }

    for (const [name, type] of [['scan-4711.pdf', 'invoice'], ['Фактура 88 Доставчик.pdf', 'goods_receipt'], ['IMG_20261220_101112.jpg', 'invoice']] as const) {
      it(`${name}, read as ${type}`, async () => {
        const org = await createTestOrg()
        const [orgId, userId] = [String(org._id), String((await createTestUser(org._id))._id)]
        const was = await read(orgId, userId, name, 'its bytes', type)
        rmSync(was.at)
        const again = await storeDocument(orgId, userId, fakeFile(name, 'its bytes'))
        expect({ ...again, docFile: String(again.docFile._id) }).toEqual({ docFile: was.id, isNew: false, replacedVersion: null, duplicate: false, restored: true, updated: false, staleBooking: false })
        expect(readFileSync(was.at, 'utf8')).toBe('its bytes')
        expect(await DocFile.find({ orgId }).lean()).toEqual([was.doc])
      })
    }

    it('of two of the same bytes the one of this name first; another organisation\'s, an archived one and one no longer shown never', async () => {
      const org = await createTestOrg()
      const [orgId, userId] = [String(org._id), String((await createTestUser(org._id))._id)]
      const other = String((await createTestOrg({ slug: 'another-store' } as any))._id)
      const [a, b] = [await read(orgId, userId, 'a-1.pdf', 'same', 'invoice'), await read(orgId, userId, 'b-2.pdf', 'same', 'invoice')]
      const theirs = await read(other, userId, 'b-2.pdf', 'same', 'invoice')
      for (const d of [a, b, theirs]) rmSync(d.at)
      const up = async (name: string) => { const r = await storeDocument(orgId, userId, fakeFile(name, 'same')); return [String(r.docFile._id), r.restored] }
      expect(await up('b-2.pdf')).toEqual([b.id, true])
      expect([existsSync(b.at), existsSync(a.at), existsSync(theirs.at)]).toEqual([true, false, false])
      // Under any name: the bytes say whose they are.
      expect(await up('from my phone.pdf')).toEqual([a.id, true])
      for (const $set of [{ archived: true }, { isActive: false }]) {
        const c = await read(orgId, userId, `c-${Object.keys($set)[0]}.pdf`, JSON.stringify($set), 'invoice')
        await DocFile.updateOne({ _id: c.id }, { $set })
        rmSync(c.at)
        expect(await storeDocument(orgId, userId, fakeFile('new.pdf', JSON.stringify($set)))).toMatchObject({ restored: false })
        expect(existsSync(c.at)).toBe(false)
      }
    })

    it('its file there, the answer is what it always was', async () => {
      const org = await createTestOrg()
      const [orgId, userId] = [String(org._id), String((await createTestUser(org._id))._id)]
      const was = await read(orgId, userId, 'scan-4711.pdf', 'its bytes', 'invoice')
      expect(await storeDocument(orgId, userId, fakeFile('scan-4711.pdf', 'its bytes'))).toMatchObject({ isNew: true, restored: false, duplicate: false })
      expect(await DocFile.findById(was.id).lean()).toEqual(was.doc)
    })
  })

  it('an identical re-upload is a duplicate and changes nothing', async () => {
    const org = await createTestOrg(); const user = await createTestUser(org._id)
    const a = await storeDocument(String(org._id), String(user._id), fakeFile('stokrazp_3000619311.pdf', 'same-bytes'))
    await commitLike(String(org._id), a.docFile._id, a.docFile.currentChecksum, a.docFile.version)

    const b = await storeDocument(String(org._id), String(user._id), fakeFile('stokrazp_3000619311.pdf', 'same-bytes'))
    expect(b.duplicate).toBe(true)
    expect(b.updated).toBe(false)
    expect(b.staleBooking).toBe(false)          // booked from exactly these bytes
    const after: any = await DocFile.findById(a.docFile._id).lean()
    expect(after.version).toBe(1)
    expect(after.extractedText).toBe('OLD TEXT — ПОП-НИТ 4х20')   // untouched
    expect(after.extractMethod).toBe('tesseract')
  })

  it('a CHANGED re-upload is an update, drops the stale extraction, and flags the booking', async () => {
    const org = await createTestOrg(); const user = await createTestUser(org._id)
    const a = await storeDocument(String(org._id), String(user._id), fakeFile('stokrazp_3000619311.pdf', 'v1-lines'))
    await commitLike(String(org._id), a.docFile._id, a.docFile.currentChecksum, a.docFile.version)

    const b = await storeDocument(String(org._id), String(user._id), fakeFile('stokrazp_3000619311.pdf', 'v2-lines-renamed'))
    expect(b.duplicate).toBe(false)
    expect(b.updated).toBe(true)
    expect(b.staleBooking).toBe(true)

    const after: any = await DocFile.findById(a.docFile._id).lean()
    expect(after.version).toBe(2)
    // The whole bug: these described the OLD bytes, and buildAnalyzeItem reuses extractedText
    // whenever it is set — so the correction re-analyzed to exactly what it said before.
    expect(after.extractedText).toBeUndefined()
    expect(after.extractMethod).toBeUndefined()                  // #1530: whether the NEW file is a scan is not known yet
    expect(after.analysis).toBeUndefined()
    // …while what it BOOKED is kept, because that is what a reconcile diffs against.
    expect(after.committedIds).toHaveLength(1)
    expect(after.markers).toEqual(['stokrazp:3000619311'])
  })

  it('the list marks the stale booking, so a corrected doc does not look finished', async () => {
    const org = await createTestOrg(); const user = await createTestUser(org._id)
    const a = await storeDocument(String(org._id), String(user._id), fakeFile('stokrazp_3000619311.pdf', 'v1'))
    await commitLike(String(org._id), a.docFile._id, a.docFile.currentChecksum, a.docFile.version)
    await storeDocument(String(org._id), String(user._id), fakeFile('stokrazp_3000619311.pdf', 'v2'))

    const { docFiles } = await listDocuments(String(org._id), {})
    const row: any = docFiles.find((d: any) => d.docNumber === '3000619311')
    expect(row.staleBooking).toBe(true)
  })

  it('a booking made before committedChecksum existed still reports as stale at v2', async () => {
    const org = await createTestOrg(); const user = await createTestUser(org._id)
    const a = await storeDocument(String(org._id), String(user._id), fakeFile('stokrazp_3000619311.pdf', 'v1'))
    // legacy row: booked, but nothing records WHICH bytes (this is 3000619311 on production)
    await DocFile.updateOne({ _id: a.docFile._id }, {
      $set: { status: 'committed', committedTarget: 'movement', committedIds: [a.docFile._id], version: 2 },
      $unset: { committedChecksum: '', committedVersion: '' },
    })
    const { docFiles } = await listDocuments(String(org._id), {})
    expect((docFiles.find((d: any) => d.docNumber === '3000619311') as any).staleBooking).toBe(true)
  })
})

describe('Files — a batch names its own day', () => {
  /**
   * 2026-09-14's 45 PDFs all landed in `inbox` because the (optional) date box was left empty:
   * a PlusMinus PDF carries no date in its filename, while the spreadsheets uploaded beside it do.
   */
  it('reads the day from the dated spreadsheets in the same batch', () => {
    expect(batchDocDate([
      { name: 'invoicem_3000704043.pdf' },
      { name: 'stokrazp_3000619385.pdf' },
      { name: 'storeAvailability_20260914_223839.xlsx' },
      { name: 'salesAnalysis_20260914_223813.xlsx' },
    ])).toBe('2026-09-14')
  })

  it('refuses to guess when the batch spans days, or carries no dated file at all', () => {
    expect(batchDocDate([
      { name: 'storeAvailability_20260914_223839.xlsx' },
      { name: 'salesAnalysis_20260913_101010.xlsx' },
    ])).toBeUndefined()
    expect(batchDocDate([{ name: 'invoicem_3000704043.pdf' }])).toBeUndefined()
    expect(batchDocDate([])).toBeUndefined()
  })

  it('files an undated PDF under the batch day instead of inbox', async () => {
    const org = await createTestOrg()
    const user = await createTestUser(org._id)
    const results = await storeDocuments(String(org._id), String(user._id), [
      new File([new Uint8Array([1, 2, 3])], 'invoicem_3000704043.pdf', { type: 'application/pdf' }),
      new File([new Uint8Array([4, 5, 6])], 'storeAvailability_20260914_223839.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
    ] as any)
    const pdf = results.find(r => r.name.endsWith('.pdf'))!
    expect(pdf.docFile.docDate).toBe('2026-09-14')
    expect(pdf.docFile.currentPath).toContain('2026-09-14')
    expect(pdf.docFile.currentPath).not.toContain('inbox')
  })

  it('still honours an explicit date over the one the batch names', async () => {
    const org = await createTestOrg()
    const user = await createTestUser(org._id)
    const [pdf] = await storeDocuments(String(org._id), String(user._id), [
      new File([new Uint8Array([7, 8, 9])], 'invoicem_3000704044.pdf', { type: 'application/pdf' }),
      new File([new Uint8Array([1])], 'storeAvailability_20260914_223839.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
    ] as any, { docDate: '2026-09-13' })
    expect(pdf.docFile.docDate).toBe('2026-09-13')
  })
})
