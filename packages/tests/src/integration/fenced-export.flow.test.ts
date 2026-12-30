import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import fsWrite from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import zlib from 'node:zlib'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { FencedExport, Invoice, NodeState, OrgHome, OrgMove } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import {
  FENCED_FORMAT, fencedExportPath, fencedExportStatus, fencedExportsOf, leftOutFilesOf, readFencedExport, receiveFencedChunk, summarizeFencedExport, writeFencedExport,
  type FencedItem, fencedLimits,
} from 'services/biz/move/fenced-export.service'
import { fencedLeftHere, fencedSentOf } from 'services/biz/move/fenced-send'
import { disk, NoRoomError } from 'services/biz/move/fenced-files'
import { fencedImportTick, requestFencedImport } from 'services/biz/move/fenced-import.service'
import { moveWorkerTick } from 'services/biz/move/move-worker.service'
import { MoveError } from 'services/biz/move/move.service'

/**
 * A fenced master's export of what it did after the promotion's cutoff (FR-20.84, plan step P3-6e):
 * built by the master, sent in chunks, checked and kept by global, listed for review.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const saved = { role: config.node.role, id: (config.node as any).id, tokenFile: config.outbox.tokenFile, upload: config.upload.dir, capture: config.replication.capture }
let root = ''
let n = 0
const NODE = 'master-fencedexporttest'
const EJSON = mongoose.mongo.BSON.EJSON

beforeAll(async () => {
  await setupTestDB()
}, 60_000)
afterAll(async () => {
  await teardownTestDB()
}, 60_000)
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lgr-fx-'))
  ;(config.upload as any).dir = join(root, 'master')
})
afterEach(async () => {
  ;(config.node as any).role = saved.role
  Object.assign(fencedLimits, limits)
  Object.assign(disk, room)
  ;(config.node as any).id = saved.id
  ;(config.outbox as any).tokenFile = saved.tokenFile
  ;(config.upload as any).dir = saved.upload
  ;(config.replication as any).capture = saved.capture
  forgetAllHomes()
  if (root) rmSync(root, { recursive: true, force: true })
  await clearCollections()
}, 60_000)

const db = () => mongoose.connection.db as any
const limits = { ...fencedLimits }
const room = { ...disk }
const full = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' })
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
const oid = () => new mongoose.Types.ObjectId()

/**
 * A master's org after a promotion took it over at `cutoff` 10 of journal epoch 2: what the journal
 * holds below and above it, a deletion, a document of the epoch before, a file, and a file gone.
 */
async function site() {
  const org = await createTestOrg({ slug: `fenced-${++n}` } as any)
  const orgId = org._id as any
  const admin = await createTestUser(orgId, { role: 'admin' } as any)
  const ids = { before: oid(), after: oid(), oldEpoch: oid(), gone: oid(), invoice: oid(), doc: oid(), fileRow: oid() }
  const now = new Date()
  await db().collection('contacts').insertMany([
    { _id: ids.before, orgId, companyName: 'Seen by global', type: 'customer' },
    { _id: ids.after, orgId, companyName: 'Made after the cutoff', type: 'customer' },
    { _id: ids.oldEpoch, orgId, companyName: 'Journaled again after a lost history', type: 'customer' },
  ])
  await db().collection('invoices').insertOne({ _id: ids.invoice, orgId, type: 'cash_sale', direction: 'outgoing', invoiceNumber: 'CS-2026-00043', status: 'paid', issueDate: now, total: 24.5, currency: 'EUR', lines: [] })
  const content = randomBytes(3000)
  const rel = `${String(orgId)}/docs/2026-10-27/after.pdf`
  mkdirSync(dirname(join(config.upload.dir, ...rel.split('/'))), { recursive: true })
  writeFileSync(join(config.upload.dir, ...rel.split('/')), content)
  await db().collection('docfiles').insertOne({ _id: ids.doc, orgId, docType: 'invoice', docNumber: 'x', docDate: '2026-10-27', originalName: 'after.pdf', currentPath: rel, currentChecksum: sha(content), version: 1, mimeType: 'application/pdf', size: content.length, status: 'uploaded', uploadedAt: now })
  await db().collection('files').insertOne({ _id: ids.fileRow, orgId, originalName: 'gone.pdf', storagePath: `${String(orgId)}/files/gone.pdf`, storageProvider: 'local', mimeType: 'application/pdf', size: 1 })
  const row = (coll: string, docId: unknown, seq: number, op: 'upsert' | 'delete' = 'upsert', journalEpoch = 2) =>
    ({ orgId, coll, docId, seq, op, changedFields: [], clusterTime: now, journalEpoch, updatedAt: now })
  await db().collection('repl_journal').insertMany([
    row('contacts', ids.before, 7),
    row('contacts', ids.after, 11),
    row('contacts', ids.oldEpoch, 3, 'upsert', 1),
    row('contacts', ids.gone, 12, 'delete'),
    row('invoices', ids.invoice, 13),
    row('docfiles', ids.doc, 14),
    row('files', ids.fileRow, 15),
  ])
  await db().collection('repl_orgs').insertOne({ orgId, enabled: true, seq: 15, pages: [] })
  return { orgId: String(orgId), oid: orgId, admin, ids, content, rel }
}

async function itemsOf(path: string, expect: { orgId?: string; moveId?: string } = {}) {
  const items: FencedItem[] = []
  const gen = readFencedExport(path, expect)
  for (;;) {
    const r = await gen.next()
    if (r.done) return { items, trailer: r.value }
    items.push(r.value)
  }
}

/** A promotion of the site's org, done, from NODE. */
async function promotion(orgId: unknown, extra: Record<string, unknown> = {}) {
  return (await OrgMove.create({
    orgId, kind: 'promote', state: 'done', from: NODE, to: 'global', epochFrom: 1, epochTo: 2, startedBy: oid(), startedAt: new Date(), endedAt: new Date(),
    fenceCutoff: 10, fenceJournalEpoch: 2, allowMissing: [], ...extra,
  } as any)).toObject() as any
}

/** Bundle lines into an export, its trailer computed: for the exports a master would never write. */
function craft(path: string, header: Record<string, unknown>, docs: Record<string, unknown[]>) {
  const lines = [`${JSON.stringify({ format: FENCED_FORMAT, nodeId: NODE, cutoff: 0, head: 1, exportedAt: new Date().toISOString(), ...header })}\n`]
  const digests: Record<string, { count: number; sha256: string }> = {}
  for (const [coll, list] of Object.entries(docs)) {
    lines.push(`${JSON.stringify({ $coll: coll })}\n`)
    const h = createHash('sha256')
    for (const d of list) {
      const line = `${EJSON.stringify(d as any, { relaxed: false })}\n`
      h.update(line)
      lines.push(line)
    }
    digests[coll] = { count: list.length, sha256: h.digest('hex') }
  }
  const empty = { count: 0, sha256: createHash('sha256').digest('hex') }
  lines.push(`${JSON.stringify({ $end: true, digests, deleted: empty, files: empty, missingFiles: 0 })}\n`)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, zlib.zstdCompressSync(Buffer.from(lines.join(''))))
}

describe('the fenced export (FR-20.84)', () => {
  it('holds everything above the cutoff, a row of another journal epoch, the deletions and the files those rows name', async () => {
    const s = await site()
    const moveId = String(oid())
    const path = fencedExportPath(s.orgId, moveId)
    const w = await writeFencedExport(db(), { orgId: s.oid, nodeId: NODE, moveId, cutoff: 10, journalEpoch: 2 }, path)
    // The File row is a document too; its bytes are the file that is gone.
    expect(w).toMatchObject({ documents: 5, deleted: 1, files: 1, missingFiles: 1 })
    expect(w.sha256).toBe(sha(readFileSync(path)))
    expect(path.split(/[\\/]/).slice(-3)).toEqual(['docs', 'fenced', `fenced-${moveId}.ndjson.zst`])
    const { items, trailer } = await itemsOf(path, { orgId: s.orgId, moveId })
    expect(trailer.header).toMatchObject({ orgId: s.orgId, nodeId: NODE, moveId, cutoff: 10, journalEpoch: 2, head: 15 })
    const docs = items.filter(i => i.kind === 'doc') as Array<Extract<FencedItem, { kind: 'doc' }>>
    const contactIds = docs.filter(d => d.coll === 'contacts').map(d => String(d.doc._id)).sort()
    // Above the cutoff, and the epoch before (whether global saw it is unknown); never what it saw.
    expect(contactIds).toEqual([String(s.ids.after), String(s.ids.oldEpoch)].sort())
    expect(docs.find(d => d.coll === 'invoices')?.doc).toMatchObject({ invoiceNumber: 'CS-2026-00043' })
    expect(items.find(i => i.kind === 'deleted')).toMatchObject({ kind: 'deleted', coll: 'contacts' })
    const file = items.find(i => i.kind === 'file') as Extract<FencedItem, { kind: 'file' }>
    expect(file.path).toBe(s.rel)
    expect(Buffer.compare(file.bytes, s.content)).toBe(0)
    expect(trailer).toMatchObject({ documents: 5, deleted: 1, files: 1, missingFiles: 1 })

    // Without an epoch, the cutoff alone: the epoch-1 row at seq 3 stays out.
    const plain = fencedExportPath(s.orgId, String(oid()))
    expect((await writeFencedExport(db(), { orgId: s.oid, nodeId: NODE, moveId: 'x', cutoff: 10 }, plain)).documents).toBe(4)
  }, 60_000)

  it('is one org\'s: a document or a file of another org, or another org\'s export, is refused (AC 38)', async () => {
    const s = await site()
    const moveId = String(oid())
    const path = fencedExportPath(s.orgId, moveId)
    await writeFencedExport(db(), { orgId: s.oid, nodeId: NODE, moveId, cutoff: 10, journalEpoch: 2 }, path)
    expect((await captureRejection(itemsOf(path, { orgId: String(oid()) })))?.message).toMatch(/another organisation/)
    expect((await captureRejection(itemsOf(path, { orgId: s.orgId, moveId: String(oid()) })))?.message).toMatch(/another promotion/)
    const foreign = join(root, 'foreign.ndjson.zst')
    craft(foreign, { orgId: s.orgId, moveId }, { contacts: [{ _id: oid(), orgId: oid(), companyName: 'Not this org' }] })
    expect((await captureRejection(itemsOf(foreign)))?.message).toMatch(/a document of another organisation in contacts/)
    const notMoved = join(root, 'not-moved.ndjson.zst')
    craft(notMoved, { orgId: s.orgId, moveId }, { node_states: [{ _id: 'x', orgId: s.oid }] })
    expect((await captureRejection(itemsOf(notMoved)))?.message).toMatch(/not a collection a move carries/)
    // A line changed after the trailer was written: the digests say so.
    const raw = zlib.zstdDecompressSync(readFileSync(path)).toString('utf8').replace('Made after the cutoff', 'Made after the cutoff, edited')
    const edited = join(root, 'edited.ndjson.zst')
    writeFileSync(edited, zlib.zstdCompressSync(Buffer.from(raw)))
    expect((await captureRejection(itemsOf(edited)))?.message).toMatch(/does not match its own digests: contacts/)
  }, 60_000)

  it('reaches global in chunks at the offset global holds, is checked, kept and never replaced', async () => {
    const s = await site()
    const move = await promotion(s.oid)
    const moveId = String(move._id)
    const local = fencedExportPath(s.orgId, moveId)
    const w = await writeFencedExport(db(), { orgId: s.oid, nodeId: NODE, moveId, cutoff: 10, journalEpoch: 2 }, local)
    const bytes = readFileSync(local)
    ;(config.upload as any).dir = join(root, 'global')
    const at = (offset: number) => ({ offset, size: w.size, sha256: w.sha256 })
    expect(await fencedExportStatus(NODE, moveId)).toEqual({ state: 'none', received: 0 })
    // Only the server that was home, and only a finished promotion.
    expect((await captureRejection(fencedExportStatus('master-someoneelse0000', moveId)))?.code).toBe('not_found')
    const third = Math.ceil(bytes.length / 3)
    expect(await receiveFencedChunk(NODE, moveId, at(0), bytes.subarray(0, third))).toMatchObject({ state: 'receiving', received: third })
    // A chunk sent again, or one ahead: told where global stands, nothing written twice.
    expect(await receiveFencedChunk(NODE, moveId, at(0), bytes.subarray(0, third))).toMatchObject({ offsetMismatch: true, received: third })
    expect(await receiveFencedChunk(NODE, moveId, at(2 * third), bytes.subarray(2 * third))).toMatchObject({ offsetMismatch: true, received: third })
    // Announced once, never replaced.
    expect((await captureRejection(receiveFencedChunk(NODE, moveId, { ...at(third), sha256: 'f'.repeat(64) }, bytes.subarray(third, 2 * third))))?.code).toBe('export_changed')
    await receiveFencedChunk(NODE, moveId, at(third), bytes.subarray(third, 2 * third))
    expect(await receiveFencedChunk(NODE, moveId, at(2 * third), bytes.subarray(2 * third))).toMatchObject({ state: 'received', received: w.size })
    const kept = fencedExportPath(s.orgId, moveId)
    expect(sha(readFileSync(kept))).toBe(w.sha256)
    const row: any = await FencedExport.findOne({ moveId: move._id }).lean()
    expect(row).toMatchObject({ state: 'received', nodeId: NODE, cutoff: 10, journalEpoch: 2, head: 15, summary: { documents: 5, deleted: 1, files: 1, missingFiles: 1, byColl: { contacts: 2, invoices: 1, docfiles: 1, files: 1 } } })
    expect(row.summary.legal).toEqual([expect.objectContaining({ coll: 'invoices', id: String(s.ids.invoice), number: 'CS-2026-00043', type: 'cash_sale', total: 24.5 })])
    // Received is final: a late chunk changes nothing.
    expect(await receiveFencedChunk(NODE, moveId, at(0), bytes.subarray(0, third))).toMatchObject({ state: 'received' })
    // Nothing of it was written into the org.
    expect(await db().collection('contacts').countDocuments({ orgId: s.oid })).toBe(3)

    const notDone = await promotion(s.oid, { state: 'verifying', fenceCutoff: 1 })
    expect((await captureRejection(receiveFencedChunk(NODE, String(notDone._id), at(0), bytes)))?.code).toBe('not_done')
  }, 60_000)

  it('says to the person who reviews it that it holds every document, so a deletion may be in no list (#1681)', async () => {
    const s = await site()
    const send = async (everything: boolean) => {
      const moveId = String((await promotion(s.oid))._id)
      const w = await writeFencedExport(db(), { orgId: s.oid, nodeId: NODE, moveId, cutoff: 10, journalEpoch: 2, everything }, fencedExportPath(s.orgId, moveId))
      const bytes = readFileSync(w.path)
      ;(config.upload as any).dir = join(root, 'global')
      await receiveFencedChunk(NODE, moveId, { offset: 0, size: w.size, sha256: w.sha256 }, bytes)
      ;(config.upload as any).dir = join(root, 'master')
      return moveId
    }
    const whole = await send(true)
    const usual = await send(false)
    const told = new Map((await fencedExportsOf(s.orgId)).map(e => [e.moveId, e.everything]))
    expect(told.get(whole)).toBe(true)
    expect(told.get(usual)).toBe(false)
  }, 60_000)

  it('lists the last 5,000 sales of an export that holds more, and says so (#1681)', async () => {
    const orgId = oid()
    const moveId = String(oid())
    const path = join(root, 'many.zst')
    const sales = Array.from({ length: 5_003 }, (_, i) => ({ _id: oid(), orgId, type: 'cash_sale', invoiceNumber: `CS-${i + 1}` }))
    craft(path, { orgId: String(orgId), moveId }, { invoices: sales })
    const many = await summarizeFencedExport(path, { orgId: String(orgId), moveId })
    expect([many.legal.length, many.legal[0].number, many.legal.at(-1)?.number]).toEqual([5_000, 'CS-4', 'CS-5003'])
    expect(many).toMatchObject({ legalTruncated: true, byColl: { invoices: 5_003 } })
    craft(path, { orgId: String(orgId), moveId }, { invoices: sales.slice(0, 5_000) })
    const all = await summarizeFencedExport(path, { orgId: String(orgId), moveId })
    expect([all.legal.length, all.legal[0].number, all.legalTruncated]).toEqual([5_000, 'CS-1', undefined])
  }, 60_000)

  it('of the sales before the last 5,000, lists each lgrai.app lacks, each whose number another has, and each the import left (#1694)', async () => {
    const s = await site()
    const moveId = String((await promotion(s.oid))._id)
    const sale = (i: number) => ({ _id: oid(), orgId: s.oid, type: 'cash_sale', direction: 'outgoing', invoiceNumber: `CS-2026-${String(i).padStart(5, '0')}`, status: 'voided', total: 10, currency: 'EUR', lines: [] })
    const sales = Array.from({ length: 5_010 }, (_, i) => sale(i + 1))
    const [fresh, clash, changed] = sales
    const theirs = { ...sale(2), _id: oid() }
    await db().collection('invoices').deleteMany({ orgId: s.oid })
    await db().collection('invoices').insertMany([{ ...changed, total: 11 }, theirs, ...sales.slice(3)])
    const path = join(root, 'long.zst')
    craft(path, { orgId: s.orgId, moveId, everything: true }, { invoices: sales })
    const bytes = readFileSync(path)
    ;(config.upload as any).dir = join(root, 'global')
    await receiveFencedChunk(NODE, moveId, { offset: 0, size: bytes.length, sha256: sha(bytes) }, bytes)
    const shown = async () => {
      const [ex] = await fencedExportsOf(s.orgId)
      const at = (d: { _id: unknown }) => ex.legal.find(l => l.id === String(d._id))
      return { ex, fresh: at(fresh), clash: at(clash), changed: at(changed) }
    }
    const before = await shown()
    expect(before.fresh).toMatchObject({ onGlobal: 'absent' })
    expect(before.clash).toMatchObject({ onGlobal: 'collision', needsPerson: true })
    expect([before.changed, before.ex.collisions, before.ex.legal.length, before.ex.legal[0].id]).toEqual([undefined, 1, 5_002, String(clash._id)])
    await requestFencedImport(s.orgId, before.ex.id, { id: String(s.admin._id) })
    for (let i = 0; i < 60 && ((await FencedExport.findById(before.ex.id).lean()) as any).import.state !== 'done'; i++) await fencedImportTick()
    const after = await shown()
    // It was in no list of the page: changed on both sides, and far from the last ones.
    expect(after.changed).toMatchObject({ number: 'CS-2026-00003', type: 'cash_sale', total: 10, onGlobal: 'same_id', needsPerson: true, imported: { outcome: 'skipped', reason: 'same_id' } })
    expect(after.clash).toMatchObject({ onGlobal: 'collision', needsPerson: true, imported: { outcome: 'imported', reason: 'number_clash' } })
    expect(after.ex.import!.tally).toEqual({ broughtIn: 1, here: 5_007, person: 2, notBooked: 0, nobody: 0 })
    expect(after.ex.legal.slice(0, 2).map(l => l.needsPerson)).toEqual([true, true])
    expect(after.ex.legal.filter(l => l.needsPerson)).toHaveLength(2)
  }, 180_000)

  it('a sale nobody changed is said to be here, not changed, before the import and after it (#1681)', async () => {
    const s = await site()
    const moveId = String((await promotion(s.oid))._id)
    const then = new Date('2026-12-01T10:00:00Z')
    const sale = (number: string) => ({ _id: oid(), orgId: s.oid, type: 'cash_sale', direction: 'outgoing', invoiceNumber: number, status: 'draft', issueDate: then, total: 10, currency: 'EUR', lines: [], updatedAt: then })
    const same = sale('CS-2026-00050')
    const there = sale('CS-2026-00051')
    const here = sale('CS-2026-00052')
    await db().collection('invoices').insertMany([same, { ...there, status: 'paid', updatedAt: new Date() }, here])
    const w = await writeFencedExport(db(), { orgId: s.oid, nodeId: NODE, moveId, cutoff: 10, journalEpoch: 2, everything: true }, fencedExportPath(s.orgId, moveId))
    const bytes = readFileSync(w.path)
    // Global: it holds the three; one was changed at the site since, one here.
    await db().collection('invoices').replaceOne({ _id: there._id }, there)
    await db().collection('invoices').updateOne({ _id: here._id }, { $set: { total: 11, updatedAt: new Date() } })
    ;(config.upload as any).dir = join(root, 'global')
    await receiveFencedChunk(NODE, moveId, { offset: 0, size: w.size, sha256: w.sha256 }, bytes)
    const shown = async () => {
      const [ex] = await fencedExportsOf(s.orgId)
      return Object.fromEntries(ex.legal.map(l => [l.number, [l.onGlobal, l.imported?.outcome, l.imported?.reason]]))
    }
    expect(await shown()).toMatchObject({
      'CS-2026-00050': ['same', undefined, undefined],
      'CS-2026-00051': ['same_id', undefined, undefined],
      'CS-2026-00052': ['same_id', undefined, undefined],
    })
    await requestFencedImport(s.orgId, (await fencedExportsOf(s.orgId))[0].id, { id: String(s.admin._id) })
    for (let i = 0; i < 20 && (await fencedExportsOf(s.orgId))[0].import?.state !== 'done'; i++) await fencedImportTick()
    expect(await shown()).toMatchObject({
      'CS-2026-00050': ['same', 'imported', 'already_here'],
      'CS-2026-00051': ['same_id', 'skipped', 'same_id'],
      'CS-2026-00052': ['same_id', 'skipped', 'same_id'],
    })
  }, 60_000)

  /** `n` files of `bytes` each at the site, the last one the newest, their rows journaled above the cutoff. */
  async function files(s: Awaited<ReturnType<typeof site>>, n: number, bytes: number) {
    const rows = Array.from({ length: n }, (_, i) => ({
      _id: oid(), orgId: s.oid, docType: 'invoice', docNumber: `f${i}-${bytes}`, docDate: '2026-10-27', originalName: `f${i}.pdf`, currentPath: `${s.orgId}/docs/2026-10-27/f${i}.pdf`, currentChecksum: 'x', version: 1,
      mimeType: 'application/pdf', size: bytes, status: 'uploaded', uploadedAt: new Date(Date.UTC(2030, 0, 1 + i)),
    }))
    for (const r of rows) writeFileSync(join(config.upload.dir, ...r.currentPath.split('/')), randomBytes(bytes))
    await db().collection('docfiles').insertMany(rows)
    await db().collection('repl_journal').insertMany(rows.map((r, i) => ({ orgId: s.oid, coll: 'docfiles', docId: r._id, seq: 30 + i, op: 'upsert', changedFields: [], clusterTime: new Date(), journalEpoch: 2, updatedAt: new Date() })))
    return rows
  }

  it('carries every document and the newest files that fit, and says how many stayed and their size (#1690)', async () => {
    const s = await site()
    const rows = await files(s, 4, 10_000)
    fencedLimits.files = 25_000
    const move = await promotion(s.oid)
    const moveId = String(move._id)
    const path = fencedExportPath(s.orgId, moveId)
    const w = await writeFencedExport(db(), { orgId: s.oid, nodeId: NODE, moveId, cutoff: 10, journalEpoch: 2 }, path)
    // f3 and f2 fit, then 3,000 bytes of the site's own file, the oldest of all.
    expect(w).toMatchObject({ documents: 9, files: 3, leftOut: { files: 2, bytes: 20_000 } })
    const { items, trailer } = await itemsOf(path)
    expect(items.flatMap(i => (i.kind === 'file' ? [i.path.split('/').pop()] : []))).toEqual(['after.pdf', 'f2.pdf', 'f3.pdf'])
    expect(trailer).toMatchObject({ documents: 9, leftOut: { files: 2, bytes: 20_000 } })
    const bytes = readFileSync(path)
    ;(config.upload as any).dir = join(root, 'global')
    expect((await receiveFencedChunk(NODE, moveId, { offset: 0, size: w.size, sha256: w.sha256 }, bytes)).state).toBe('received')
    const [view] = await fencedExportsOf(s.orgId)
    expect(view).toMatchObject({ tooLarge: false, summary: { leftOut: { files: 2, bytes: 20_000 } } })
    // Each of them by name, with whether lgrai.app holds it all the same. The row itself keeps the count only.
    const listed = await leftOutFilesOf(s.orgId, view!.id)
    expect(listed.root).toBe(join(root, 'master'))
    expect(listed.files).toEqual([rows[1]!, rows[0]!].map(r => ({ path: r.currentPath, size: 10_000, coll: 'docfiles', name: r.originalName, sha256: sha(readFileSync(join(root, 'master', ...r.currentPath.split('/')))), id: String(r._id), version: 1, here: 'none' })))
    expect(JSON.stringify(await FencedExport.findById(view!.id).lean())).not.toContain('f1.pdf')
    expect(((await captureRejection(leftOutFilesOf(String(oid()), view!.id))) as any).code).toBe('not_found')
  }, 60_000)

  it('the list says what lgrai.app has of each file: this version, an older one, another one, or none (#1690)', async () => {
    const s = await site()
    const rows = await files(s, 6, 1000)
    const attachment = { _id: oid(), orgId: s.oid, originalName: 'contract.pdf', storagePath: `${s.orgId}/attachments/x1.pdf`, storageProvider: 'local', mimeType: 'application/pdf', size: 3, module: 'invoicing', updatedAt: new Date() }
    mkdirSync(join(root, 'master', s.orgId, 'attachments'), { recursive: true })
    writeFileSync(join(root, 'master', ...attachment.storagePath.split('/')), 'att')
    await db().collection('files').insertOne(attachment)
    await db().collection('repl_journal').insertOne({ orgId: s.oid, coll: 'files', docId: attachment._id, seq: 60, op: 'upsert', changedFields: [], clusterTime: new Date(), journalEpoch: 2, updatedAt: new Date() })
    // Corrected at the site after the cutoff: its second version there. Its length stayed the same.
    await db().collection('docfiles').updateMany({ _id: { $in: [rows[1]!._id, rows[2]!._id] } }, { $set: { version: 2 } })
    fencedLimits.files = 0
    const moveId = String((await promotion(s.oid))._id)
    const path = join(root, 'e.zst')
    const w = await writeFencedExport(db(), { orgId: s.oid, nodeId: NODE, moveId, cutoff: 10, journalEpoch: 2 }, path)
    ;(config.upload as any).dir = join(root, 'global')
    await receiveFencedChunk(NODE, moveId, { offset: 0, size: w.size, sha256: w.sha256 }, readFileSync(path))
    const at = (rel: string) => join(root, 'global', ...rel.split('/'))
    const put = (rel: string, bytes: Uint8Array) => { mkdirSync(dirname(at(rel)), { recursive: true }); writeFileSync(at(rel), bytes) }
    const bytesOf = (i: number) => readFileSync(join(root, 'master', ...rows[i]!.currentPath.split('/')))
    put(rows[0]!.currentPath, bytesOf(0))
    await db().collection('docfiles').updateOne({ _id: rows[1]!._id }, { $set: { version: 1 } })
    put(rows[1]!.currentPath, randomBytes(1000))
    // Corrected on both sides.
    put(rows[2]!.currentPath, randomBytes(1000))
    // The very bytes, under the day it had before the site moved it.
    await db().collection('docfiles').updateOne({ _id: rows[3]!._id }, { $set: { currentPath: `${s.orgId}/docs/inbox/f3.pdf` } })
    put(`${s.orgId}/docs/inbox/f3.pdf`, bytesOf(3))
    // Cut short.
    put(rows[4]!.currentPath, bytesOf(4).subarray(0, 10))
    const [view] = await fencedExportsOf(s.orgId)
    const { files: list } = await leftOutFilesOf(s.orgId, view!.id)
    expect(Object.fromEntries(list.map(f => [f.name, f.here]))).toMatchObject({ 'f0.pdf': 'this', 'f1.pdf': 'older', 'f2.pdf': 'another', 'f3.pdf': 'this', 'f4.pdf': 'another', 'f5.pdf': 'none', 'contract.pdf': 'none' })
    // Asked again, of a file changed since.
    await Bun.sleep(20)
    put(rows[0]!.currentPath, randomBytes(1000))
    expect((await leftOutFilesOf(s.orgId, view!.id)).files.find(f => f.name === 'f0.pdf')!.here).toBe('another')
  }, 60_000)

  it('refuses an export whose list of files names one outside the organisation (#1690)', async () => {
    const s = await site()
    const moveId = String((await promotion(s.oid))._id)
    const path = join(root, 'e.zst')
    fencedLimits.files = 0
    await writeFencedExport(db(), { orgId: s.oid, nodeId: NODE, moveId, cutoff: 10, journalEpoch: 2 }, path)
    const lines = Bun.zstdDecompressSync(readFileSync(path)).toString()
    for (const [bad, why] of [[`${String(oid())}/docs/x.pdf`, 'outside'], ['../../etc/passwd', '']]) {
      writeFileSync(path, Bun.zstdCompressSync(Buffer.from(lines.replace(/"list":\[\{"path":"[^"]+"/, `"list":[{"path":"${bad}"`))))
      expect(String(await captureRejection(summarizeFencedExport(path)))).toContain(why!)
    }
  }, 60_000)

  it('a disk that fills while an export arrives refuses nothing: the chunk is sent again once there is room (#1690)', async () => {
    const s = await site()
    await files(s, 3, 10_000)
    const moveId = String((await promotion(s.oid))._id)
    const path = join(root, 'e.zst')
    fencedLimits.files = 25_000
    const w = await writeFencedExport(db(), { orgId: s.oid, nodeId: NODE, moveId, cutoff: 10, journalEpoch: 2 }, path)
    const bytes = readFileSync(path)
    ;(config.upload as any).dir = join(root, 'global')
    const send = (from: number, to: number) => receiveFencedChunk(NODE, moveId, { offset: from, size: w.size, sha256: w.sha256 }, bytes.subarray(from, to))
    expect((await send(0, 1000)).received).toBe(1000)
    // One write takes a part of the chunk, the next one fails.
    let writes = 0
    disk.write = async (fh, b, at) => {
      if (writes++) throw full()
      return room.write(fh, b.subarray(0, 700), at)
    }
    // Said on lgrai.app's page, and to the server, which says it on its own.
    expect(await captureRejection(send(1000, 5000))).toMatchObject({ code: 'no_room', statusCode: 507 })
    expect(await fencedExportStatus(NODE, moveId)).toMatchObject({ state: 'receiving', received: 1000, noRoom: true })
    expect((await fencedExportsOf(s.orgId))[0]).toMatchObject({ state: 'receiving', noRoom: true, error: null })
    // A short write alone is no error: the rest follows.
    disk.write = (fh, b, at) => room.write(fh, b.subarray(0, 700), at)
    expect((await send(1000, 5000)).received).toBe(5000)
    expect((await fencedExportsOf(s.orgId))[0]).toMatchObject({ noRoom: false })
    // And full again at the last step, the check: not refused either.
    let last = 0
    disk.write = async (fh, b, at) => {
      if (last++) throw full()
      return room.write(fh, b, at)
    }
    expect(((await captureRejection(send(5000, w.size))) as any).code).toBe('no_room')
    expect((await fencedExportsOf(s.orgId))[0]).toMatchObject({ state: 'receiving', noRoom: true })
    Object.assign(disk, room)
    expect(await FencedExport.findOne({}).lean()).toMatchObject({ state: 'receiving', received: w.size })
    await FencedExport.updateOne({}, { $set: { checkingUntil: new Date(Date.now() - 1) } })
    for (let i = 0; i < 50 && (await fencedExportStatus(NODE, moveId)).state === 'receiving'; i++) await Bun.sleep(100)
    const [view] = await fencedExportsOf(s.orgId)
    expect(view).toMatchObject({ state: 'received', error: null, noRoom: false })
    expect((await leftOutFilesOf(s.orgId, view!.id)).files).toHaveLength(view!.summary!.leftOut!.files)
  }, 60_000)

  it('leaves every file out rather than a document, when both do not fit (#1690)', async () => {
    const s = await site()
    await files(s, 2, 10_000)
    fencedLimits.export = 15_000
    const w = await writeFencedExport(db(), { orgId: s.oid, nodeId: NODE, moveId: String((await promotion(s.oid))._id), cutoff: 10, journalEpoch: 2 }, fencedExportPath(s.orgId, 'a'.repeat(24)))
    expect(w).toMatchObject({ documents: 7, files: 0, leftOut: { files: 3, bytes: 23_000 } })
    expect(w.size).toBeLessThan(15_000)
    // An empty file takes no room and goes along: the second try is the last one, whatever its size.
    const empty = await files(s, 1, 0)
    fencedLimits.export = 100
    expect(empty).toHaveLength(1)
    expect(await writeFencedExport(db(), { orgId: s.oid, nodeId: NODE, moveId: 'a'.repeat(24), cutoff: 10, journalEpoch: 2 }, fencedExportPath(s.orgId, 'a'.repeat(24)))).toMatchObject({ documents: 8 })
  }, 60_000)

  it('a disk that fills in the middle of the documents: the bytes it needs are those of the whole export (#1766)', async () => {
    const s = await site()
    await files(s, 2, 10_000)
    // Names of two bytes a letter, in more than one batch, that no packing makes small.
    const names = Array.from({ length: 1200 }, () => Array.from(randomBytes(300), b => String.fromCharCode(0x410 + (b % 64))).join(''))
    const rows = names.map(companyName => ({ _id: oid(), orgId: s.oid, companyName, type: 'customer' }))
    await db().collection('contacts').insertMany(rows)
    await db().collection('repl_journal').insertMany(rows.map((r, i) => ({ orgId: s.oid, coll: 'contacts', docId: r._id, seq: 100 + i, op: 'upsert', changedFields: [], clusterTime: new Date(), journalEpoch: 2, updatedAt: new Date() })))
    const path = join(root, 'full', 'e.zst')
    const h = { orgId: s.oid, nodeId: NODE, moveId: 'a'.repeat(24), cutoff: 10, journalEpoch: 2 }
    const whole = await writeFencedExport(db(), h, join(root, 'whole.zst'))
    expect(whole).toMatchObject({ files: 3 })
    // Asked before the files are written, it has read every document.
    disk.free = async () => 0
    const asked: any = await captureRejection(writeFencedExport(db(), h, path))
    Object.assign(disk, room)
    // The disk takes the first piece and no more.
    let took = 0
    const write = fsWrite.write
    const spy = spyOn(fsWrite, 'write').mockImplementation(((...a: any[]) => {
      if (took++) return void setImmediate(() => a.at(-1)(full()))
      return (write as any)(...a)
    }) as any)
    let e: any
    try { e = await captureRejection(writeFencedExport(db(), h, path)) } finally { spy.mockRestore() }
    expect(took).toBeGreaterThan(1)
    expect(e).toBeInstanceOf(NoRoomError)
    expect(e.bytes).toBe(asked.bytes)
    expect(e.bytes).toBeGreaterThan(whole.size)
    expect(e.bytes).toBeGreaterThan(names.join('').length * 2 + 23_000)
    expect(readdirSync(dirname(path))).toEqual([])
  }, 60_000)

  it('a disk that refuses the very end of a small export: it is still said to be full, with the bytes of the whole (#1766)', async () => {
    const s = await site()
    await files(s, 2, 1000)
    const path = join(root, 'end', 'e.zst')
    const h = { orgId: s.oid, nodeId: NODE, moveId: 'a'.repeat(24), cutoff: 10, journalEpoch: 2 }
    disk.free = async () => 0
    const asked: any = await captureRejection(writeFencedExport(db(), h, path))
    Object.assign(disk, room)
    // An export this small is packed to its end before anything of it is written: every section has its digest by then.
    const spy = spyOn(fsWrite, 'write').mockImplementation(((...a: any[]) => void setImmediate(() => a.at(-1)(full()))) as any)
    let e: any
    try { e = await captureRejection(writeFencedExport(db(), h, path)) } finally { spy.mockRestore() }
    expect(e).toBeInstanceOf(NoRoomError)
    expect(e.bytes).toBe(asked.bytes)
    expect(readdirSync(dirname(path))).toEqual([])
  }, 60_000)

  it('an export over the limit is refused once, with its size, and a smaller one is taken in its place (#1690)', async () => {
    const s = await site()
    const move = await promotion(s.oid)
    const moveId = String(move._id)
    fencedLimits.export = 1000
    const big = { offset: 0, size: 5000, sha256: 'b'.repeat(64) }
    for (let i = 0; i < 3; i++) expect(await receiveFencedChunk(NODE, moveId, big, new Uint8Array(100))).toMatchObject({ state: 'refused', tooLarge: true, size: 5000, received: 0 })
    // What a server of any version asks first, and stops at.
    expect(await fencedExportStatus(NODE, moveId)).toMatchObject({ state: 'refused', tooLarge: true })
    expect(await FencedExport.countDocuments({ moveId: move._id })).toBe(1)
    expect((await fencedExportsOf(s.orgId))[0]).toMatchObject({ state: 'refused', tooLarge: true, size: 5000, received: 0 })
    expect(existsSync(`${fencedExportPath(s.orgId, moveId)}.part`)).toBe(false)
    fencedLimits.export = limits.export
    const path = join(root, 'small.zst')
    const w = await writeFencedExport(db(), { orgId: s.oid, nodeId: NODE, moveId, cutoff: 10, journalEpoch: 2 }, path)
    expect(await receiveFencedChunk(NODE, moveId, { offset: 0, size: w.size, sha256: w.sha256 }, readFileSync(path))).toMatchObject({ state: 'received' })
    const row: any = await FencedExport.findOne({ moveId: move._id }).lean()
    expect(row).toMatchObject({ state: 'received', size: w.size })
    expect([row.tooLarge, row.error]).toEqual([undefined, undefined])
    // One that was received is never replaced, by a larger one either.
    fencedLimits.export = 1000
    expect(((await captureRejection(receiveFencedChunk(NODE, moveId, big, new Uint8Array(100)))) as any).code).toBe('export_changed')
  }, 60_000)

  it('the check of a whole export whose process died is done at the next ask (#1690)', async () => {
    const s = await site()
    const move = await promotion(s.oid)
    const moveId = String(move._id)
    const final = fencedExportPath(s.orgId, moveId)
    const w = await writeFencedExport(db(), { orgId: s.oid, nodeId: NODE, moveId, cutoff: 10, journalEpoch: 2 }, final)
    for (const renamed of [false, true]) {
      await FencedExport.deleteMany({})
      if (!renamed) writeFileSync(`${final}.part`, readFileSync(final))
      await FencedExport.create({ orgId: s.oid, moveId: move._id, nodeId: NODE, state: 'receiving', size: w.size, sha256: w.sha256, received: w.size, checkingUntil: new Date(Date.now() + 60_000) })
      // Another process is at it.
      expect((await fencedExportStatus(NODE, moveId)).state).toBe('receiving')
      await Bun.sleep(300)
      expect((await FencedExport.findOne({ moveId: move._id }).lean())!.state).toBe('receiving')
      await FencedExport.updateOne({ moveId: move._id }, { $set: { checkingUntil: new Date(Date.now() - 1) } })
      for (let i = 0; i < 50 && (await fencedExportStatus(NODE, moveId)).state === 'receiving'; i++) await Bun.sleep(100)
      expect(await FencedExport.findOne({ moveId: move._id }).lean()).toMatchObject({ state: 'received', summary: { documents: 5 } })
    }
  }, 60_000)

  it('refuses, and keeps, an export that is not what it says', async () => {
    const s = await site()
    const move = await promotion(s.oid)
    const moveId = String(move._id)
    // Bytes that hash to what the master says, but are no export: the reader refuses them.
    const junk = randomBytes(5000)
    ;(config.upload as any).dir = join(root, 'global')
    expect(await receiveFencedChunk(NODE, moveId, { offset: 0, size: junk.length, sha256: sha(junk) }, junk)).toMatchObject({ state: 'refused' })
    const row: any = await FencedExport.findOne({ moveId: move._id }).lean()
    expect(row.state).toBe('refused')
    expect(row.error).toMatch(/could not be read|not a fenced export/)
    expect(existsSync(fencedExportPath(s.orgId, moveId))).toBe(true)
    expect(await fencedExportStatus(NODE, moveId)).toMatchObject({ state: 'refused' })
  }, 60_000)

  it('lists each sale against what global holds now: new, already here, or its number given to another', async () => {
    const s = await site()
    const move = await promotion(s.oid)
    const moveId = String(move._id)
    const sale = (number: string) => ({ _id: oid(), orgId: s.oid, type: 'cash_sale', direction: 'outgoing', invoiceNumber: number, status: 'paid', issueDate: new Date(), total: 10, currency: 'EUR', lines: [] })
    const same = sale('CS-2026-00044')
    const clash = sale('CS-2026-00045')
    const fresh = sale('CS-2026-00046')
    await db().collection('invoices').insertMany([same, clash, fresh])
    const now = new Date()
    await db().collection('repl_journal').insertMany([same, clash, fresh].map((d, i) => ({ orgId: s.oid, coll: 'invoices', docId: d._id, seq: 20 + i, op: 'upsert', changedFields: [], clusterTime: now, journalEpoch: 2, updatedAt: now })))
    const local = fencedExportPath(s.orgId, moveId)
    const w = await writeFencedExport(db(), { orgId: s.oid, nodeId: NODE, moveId, cutoff: 10, journalEpoch: 2 }, local)
    const bytes = readFileSync(local)
    // Global: it has `same` (made before the cutoff), gave CS-…45 to another sale, has never seen …46 or …43.
    await db().collection('invoices').deleteMany({ _id: { $in: [clash._id, fresh._id, s.ids.invoice] } })
    const theirs = sale('CS-2026-00045')
    await db().collection('invoices').insertOne(theirs)
    ;(config.upload as any).dir = join(root, 'global')
    await receiveFencedChunk(NODE, moveId, { offset: 0, size: w.size, sha256: w.sha256 }, bytes)
    const [ex] = await fencedExportsOf(s.orgId)
    expect(ex).toMatchObject({ moveId, nodeId: NODE, state: 'received', collisions: 1, summary: { documents: 8 } })
    const by = Object.fromEntries(ex.legal.map(l => [l.number, l]))
    expect(by['CS-2026-00043'].onGlobal).toBe('absent')
    expect(by['CS-2026-00044'].onGlobal).toBe('same_id')
    expect(by['CS-2026-00045']).toMatchObject({ onGlobal: 'collision', collidesWith: { id: String(theirs._id), number: 'CS-2026-00045' } })
    expect(by['CS-2026-00046'].onGlobal).toBe('absent')
  }, 60_000)

  it('the fenced master exports once, keeps it, and sends it until global has it', async () => {
    const s = await site()
    // Its journal holds everything the org wrote, read past the fence, and its capture runs.
    ;(config.replication as any).capture = true
    await db().collection('repl_orgs').updateOne({ orgId: s.oid }, { $set: { seededAt: new Date(), seededEpoch: 2 } })
    await db().collection('repl_engine').insertOne({ _id: 'engine', journalEpoch: 2, reachedAt: new Date(Date.now() + 3600_000) })
    const move = await promotion(s.oid)
    const moveId = String(move._id)
    ;(config.node as any).role = 'master'
    ;(config.node as any).id = NODE
    await OrgHome.collection.insertOne({ orgId: s.oid, home: NODE, epoch: 1, state: 'active', since: new Date() } as any)
    forgetAllHomes()
    const tokenFile = join(root, 'node-token.json')
    writeFileSync(tokenFile, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: Math.floor(Date.now() / 1000) + 3600 }))
    ;(config.outbox as any).tokenFile = tokenFile
    const view = { id: moveId, orgId: s.orgId, kind: 'promote', state: 'done', epochFrom: 1, epochTo: 2, startedBy: String(move.startedBy), fenceCutoff: 10, fenceJournalEpoch: 2 }
    let chunks = 0
    let cut = true
    // Global, played in-process; its files in their own tree.
    const asGlobal = async <T>(f: () => Promise<T>): Promise<T> => {
      const was = config.upload.dir
      ;(config.upload as any).dir = join(root, 'global')
      try {
        return await f()
      } finally {
        ;(config.upload as any).dir = was
      }
    }
    const fetchImpl = (async (input: any, init: any = {}) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/node/v1/moves') return Response.json({ moves: [view] })
      if (url.pathname === `/api/node/v1/moves/${moveId}/fenced-export`) {
        if (cut) throw new Error('the link is down')
        if ((init.method ?? 'GET') === 'GET') return Response.json(await asGlobal(() => fencedExportStatus(NODE, moveId)))
        chunks++
        const q = url.searchParams
        const r = await asGlobal(() => receiveFencedChunk(NODE, moveId, { offset: Number(q.get('offset')), size: Number(q.get('size')), sha256: String(q.get('sha256')) }, new Uint8Array(init.body))).catch((e) => {
          if (e instanceof MoveError) return e
          throw e
        })
        if (r instanceof MoveError) return Response.json({ code: r.code, message: r.message }, { status: r.statusCode })
        return r.offsetMismatch ? Response.json({ code: 'offset', received: r.received }, { status: 409 }) : Response.json(r)
      }
      return new Response('{}', { status: 404 })
    }) as unknown as typeof fetch

    expect(await moveWorkerTick(new Date(), fetchImpl)).toBe(1) // fenced
    expect(await OrgHome.findOne({ orgId: s.oid }).lean()).toMatchObject({ state: 'fenced', epoch: 2, fenceCutoff: 10 })
    // #1690: no room for it on this server's disk: said on its page, nothing of it left there, and tried again later.
    const local = fencedExportPath(s.orgId, moveId)
    let asked = 0
    disk.free = async () => {
      asked++
      return 2999
    }
    expect(await moveWorkerTick(new Date(), fetchImpl)).toBe(0)
    const short = await fencedSentOf(s.orgId)
    expect(short).toMatchObject({ state: 'no_room', leftOut: null })
    expect(short!.size).toBeGreaterThan(3000)
    expect(readdirSync(dirname(local))).toEqual([])
    expect(await moveWorkerTick(new Date(), fetchImpl)).toBe(0)
    expect(asked).toBe(1)
    // A disk that fills all the same, as something else took its room.
    disk.free = async () => {
      throw full()
    }
    expect(await moveWorkerTick(new Date(Date.now() + 11 * 60_000), fetchImpl)).toBe(0)
    expect(await fencedSentOf(s.orgId)).toMatchObject({ state: 'no_room' })
    expect(readdirSync(dirname(local))).toEqual([])
    Object.assign(disk, room)
    expect(await moveWorkerTick(new Date(Date.now() + 22 * 60_000), fetchImpl)).toBe(1) // exported, kept here
    const kept: any = (await NodeState.findById(`fenced-export:${moveId}`).lean() as any)?.value
    expect(kept).toMatchObject({ documents: 5, deleted: 1, files: 1, missingFiles: 1, sha256: sha(readFileSync(local)) })
    // The link is down: nothing is lost, the next tick tries again.
    expect(await moveWorkerTick(new Date(), fetchImpl)).toBe(0)
    cut = false
    // lgrai.app's disk is full: said on this server's page, and the piece is sent again ten minutes later, not at every round.
    disk.write = async () => {
      throw full()
    }
    await moveWorkerTick(new Date(), fetchImpl)
    expect(await fencedSentOf(s.orgId)).toMatchObject({ state: 'no_room_there', size: kept.size })
    await moveWorkerTick(new Date(Date.now() + 60_000), fetchImpl)
    expect(chunks).toBe(1)
    Object.assign(disk, room)
    chunks = 0
    expect(await moveWorkerTick(new Date(Date.now() + 11 * 60_000), fetchImpl)).toBe(1)
    expect(chunks).toBe(1)
    expect(((await NodeState.findById(`fenced-export:${moveId}`).lean()) as any).value).not.toHaveProperty('noRoomThere')
    expect(((await NodeState.findById(`move:${moveId}`).lean()) as any).value.phase).toBe('uploaded')
    expect(await FencedExport.findOne({ moveId: move._id }).lean()).toMatchObject({ state: 'received', sha256: kept.sha256 })
    // Built once: the export here is the one global holds, and stays.
    expect(sha(readFileSync(local))).toBe(kept.sha256)
    expect(sha(readFileSync(join(root, 'global', s.orgId, 'docs', 'fenced', `fenced-${moveId}.ndjson.zst`)))).toBe(kept.sha256)
    expect(await moveWorkerTick(new Date(), fetchImpl)).toBe(0)
    expect(await Invoice.countDocuments({ orgId: s.oid })).toBe(1)
    expect(await fencedSentOf(s.orgId)).toMatchObject({ state: 'sent', size: kept.size, documents: 5, leftOut: null })

    // #1690: as a server from before the limit left it: an export too large, refused, and never asked about again.
    await FencedExport.deleteMany({})
    fencedLimits.export = kept.size - 1
    fencedLimits.files = 1000
    const { fits: _fits, ...old } = kept
    await NodeState.updateOne({ _id: `fenced-export:${moveId}` }, { $set: { value: old } })
    await asGlobal(() => receiveFencedChunk(NODE, moveId, { offset: 0, size: kept.size, sha256: kept.sha256 }, new Uint8Array(10)))
    await NodeState.updateOne({ _id: `move:${moveId}` }, { $set: { value: { phase: 'refused_by_global', at: new Date() } } })
    expect(await fencedSentOf(s.orgId)).toMatchObject({ state: 'refused', size: kept.size })
    // Killed once it was made and before that was noted: the first export stays the one kept (`.whole`).
    renameSync(local, `${local}.whole`)
    writeFileSync(local, 'the smaller one, not noted yet')
    // This version makes it again, smaller, and it is taken. The first one stays beside it.
    expect(await moveWorkerTick(new Date(), fetchImpl)).toBe(1)
    expect(await fencedSentOf(s.orgId)).toMatchObject({ state: 'sending', leftOut: { files: 1, bytes: 3000 } })
    expect(await fencedLeftHere(s.orgId)).toMatchObject({ files: [{ size: 3000, coll: 'docfiles' }], root: config.upload.dir })
    expect(await moveWorkerTick(new Date(), fetchImpl)).toBe(1)
    expect(await FencedExport.findOne({ moveId: move._id }).lean()).toMatchObject({ state: 'received', summary: { documents: 5, files: 0, leftOut: { files: 1, bytes: 3000 } } })
    expect(sha(readFileSync(`${local}.whole`))).toBe(kept.sha256)
    expect(await fencedSentOf(s.orgId)).toMatchObject({ state: 'sent' })
    expect(await moveWorkerTick(new Date(), fetchImpl)).toBe(0)

    // One that still does not fit is refused, and neither made nor sent again.
    await FencedExport.deleteMany({})
    fencedLimits.export = 100
    await NodeState.updateOne({ _id: `move:${moveId}` }, { $set: { value: { phase: 'exported', at: new Date() } } })
    expect(await moveWorkerTick(new Date(), fetchImpl)).toBe(1)
    const sent = chunks
    for (let i = 0; i < 3; i++) expect(await moveWorkerTick(new Date(), fetchImpl)).toBe(0)
    expect(chunks).toBe(sent)
    expect(await FencedExport.findOne({ moveId: move._id }).lean()).toMatchObject({ state: 'refused', tooLarge: true })
  }, 60_000)
})
