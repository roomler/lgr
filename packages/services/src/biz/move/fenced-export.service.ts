/**
 * What a FENCED master did after the cutoff (FR-20.84, plan step P3-6e): exported by the master,
 * received and kept by global, listed for a person to review. Bringing its sales into the home is
 * the audited import, the next step: nothing here writes any of it into the org.
 *
 * - **What it holds.** Every document the master's journal holds above the promotion's
 *   `fenceCutoff`, as a move carries it (`moveProjection`). A row of another journal epoch than the
 *   cutoff's was journaled again after a lost history, so whether global saw it is unknown: it goes
 *   too. A document gone since is listed as deleted. The bytes of the files those rows name come in
 *   the same artifact.
 *   ⚠ The journal must hold everything first (`export-wait.ts`, #1681). One that never does gives
 *   way to `everything`: each document the org has, and the deletions the journal knows. The review says so.
 * - **Sealed**: one zstd stream (`lgr-fenced/1`) with a header (org, node, promotion, cutoff, epoch,
 *   journal head), then per collection its documents in `_id` order, then the deletions, then the
 *   files, then a trailer with each section's count and sha256. Global checks the whole file against
 *   the sha256 the master announced, then every section against the trailer.
 * - ⚠ **One org's.** Every document must carry the header's org and every file must lie in its tree,
 *   or global refuses the bundle (AC 38).
 * - **Sent in chunks** at the offset global holds, so a cut link resumes where it stopped.
 * - **Small enough to be taken** (#1690): it carries the newest files that fit `fencedLimits.files`, and says how many
 *   stayed on the server, and their size. The documents always go. One announced over `fencedLimits.export` (a server
 *   from before this sends every file) is answered `refused`, which stops that server's asking, and its row says the
 *   size; the server makes a smaller one once it is updated, and that one is taken in its place.
 * - ⚠ **Never discarded, never imported by itself.** The master keeps it under the org's `docs/`, and
 *   so does global, whose backups carry it: it is the evidence the audited import keeps (Прил. 42:
 *   full and unchanged content, with source and time). A bundle that fails its checks is `refused`,
 *   and kept as well.
 */
import { createHash } from 'node:crypto'
import { constants as fsConstants, createReadStream, createWriteStream, existsSync } from 'node:fs'
import { mkdir, open, rename, rm, stat, truncate } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'
import type { mongo } from 'mongoose'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { FencedExport, FencedImportItem, Invoice, OrgMove, ServerNode, type FencedLegalDoc } from 'db/models'
import { logger } from '../../logger/logger.js'
import { splitLines } from '../backup/backup-files.service.js'
import { normalizeStored, resolveStored, validateStored } from '../files/stored-path.js'
import { idKey } from '../replication/pages.js'
import { disk, hereOf, isNoRoom, keepCarried, keepLeftOut, leftOutIn, leftOutOf, NoRoomError, writeAll, type CarriedFile, type Here, type LeftOutFile } from './fenced-files.js'
import { FOR_A_PERSON, SAID_THOUGH_IN, legalDocOf, nameOf, tallyOf, type Tally } from './fenced-judge.js'
import { heldAtPromotion, canStillGo } from './promotion-held.service.js'
import { digestMismatch, fileSha256, moveCollections, moveProjection, type Digests, type SectionDigest } from './move-bundle.js'
import { MoveError } from './move.service.js'

type Db = mongo.Db
type ObjectId = mongo.ObjectId
type Doc = Record<string, unknown>

export const FENCED_FORMAT = 'lgr-fenced/1'
/** One chunk of the upload. */
export const FENCED_CHUNK = 4 * 1024 * 1024
/**
 * `export`: the largest export global takes. `files`: the bytes of files a server puts into one, which leaves the
 * documents their room. A test sets them small.
 */
export const fencedLimits = { export: 4 * 1024 ** 3, files: 3 * 1024 ** 3 }
/** How long the check of a whole export may take before another ask starts it again: its process died. */
const CHECK_MS = 10 * 60_000
/** The review lists this many sales, the last ones, and each that needs a person; the import reads them all from the bundle. */
const LEGAL_LISTED = 5_000
/** Of the sales before those, the review keeps at most this many that lgrai.app lacks or whose number is another's (#1694). */
const EARLIER_LISTED = 20_000

const EJSON = mongoose.mongo.BSON.EJSON
const JOURNAL = 'repl_journal'
const ORGS = 'repl_orgs'
const BATCH = 500

/** Where an export lives, on the master and on global alike: under the org's documents. */
export function fencedExportPath(orgId: string, moveId: string): string {
  return join(config.upload.dir, String(orgId), 'docs', 'fenced', `fenced-${moveId}.ndjson.zst`)
}

export interface FencedHeader {
  format: string
  orgId: string
  nodeId: string
  moveId: string
  cutoff: number
  journalEpoch?: number
  /** The org's journal head when the export was made: everything up to it is inside. */
  head: number
  exportedAt: string
  /** #1681: every document of the org, as its journal did not hold them all. */
  everything?: true
}

export interface WrittenFencedExport {
  path: string
  sha256: string
  size: number
  documents: number
  deleted: number
  files: number
  /** Files a row names that were not on disk to send. */
  missingFiles: number
  leftOut?: LeftOut
}

/** #1690: the files that did not fit, which stay on the server, in its folder of files (`root`). */
export interface LeftOut { files: number; bytes: number; root?: string }

const section = () => ({ h: createHash('sha256'), count: 0 })
const digestOf = (s: { h: ReturnType<typeof createHash>; count: number }): SectionDigest => ({ count: s.count, sha256: s.h.digest('hex') })
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
const orgOf = (orgPath: string | null | undefined, doc: Doc) => (orgPath === '_id' ? doc._id : doc.orgId)

/** The journal rows of an org that global may not have seen. */
export function aboveCutoff(cutoff: number, journalEpoch?: number) {
  return typeof journalEpoch === 'number'
    ? { $or: [{ journalEpoch: { $ne: journalEpoch } }, { seq: { $gt: cutoff } }] }
    : { seq: { $gt: cutoff } }
}

/** The stored paths of the files a row names: a document's current file, a File row's bytes. */
function pathsOf(coll: string, doc: Doc): string[] {
  if (coll === 'docfiles' && doc.archived !== true && typeof doc.currentPath === 'string') return [doc.currentPath]
  if (coll === 'files' && (doc.storageProvider ?? 'local') === 'local' && typeof doc.storagePath === 'string') return [doc.storagePath]
  return []
}

/** When the document last changed, or was made: which files go first. */
function writtenAt(doc: Doc): number {
  const at = new Date((doc.updatedAt ?? doc.uploadedAt ?? doc.createdAt ?? 0) as string).getTime()
  return Number.isFinite(at) ? at : 0
}

/** A file the rows name: when its document was last written, whose it is, and what its row says of its bytes. */
interface NamedFile extends Pick<LeftOutFile, 'coll' | 'name' | 'sha256' | 'id' | 'version'> { at: number }

/** Whose a file is, as the list of those that stay says it. */
function whoseOf(coll: string, doc: Doc): Omit<NamedFile, 'at'> {
  const sum = coll === 'docfiles' ? doc.currentChecksum : doc.sha256
  return {
    coll, name: nameOf(coll, doc), ...(/^[0-9a-f]{64}$/.test(String(sum)) ? { sha256: String(sum) } : {}),
    ...(coll === 'docfiles' ? { id: String(doc._id), version: Number(doc.version) || 1 } : {}),
  }
}

/** #1690: of the files the rows name, the newest that fit `room`: of the older ones lgrai.app's copy holds most already. */
async function filesThatFit(paths: ReadonlyMap<string, NamedFile>, orgId: ObjectId, room: number): Promise<{ take: string[]; taken: number; left: LeftOutFile[] }> {
  const take: string[] = []
  const left: LeftOutFile[] = []
  let taken = 0
  for (const [stored, f] of [...paths].sort((a, b) => b[1].at - a[1].at || (a[0] < b[0] ? -1 : 1))) {
    // One that is not on disk takes no room, and is said to be missing where it is read.
    const size = await sizeOf(stored, orgId)
    if (taken + size > room) {
      const { at: _at, ...whose } = f
      const path = normalizeStored(stored)
      left.push({ path, size, ...whose, sha256: f.sha256 ?? await fileSha256(resolveStored(path, orgId)) })
      continue
    }
    taken += size
    take.push(stored)
  }
  return { take: take.sort(), taken, left }
}
const sumOf = (left: readonly LeftOutFile[]): LeftOut => ({ files: left.length, bytes: left.reduce((n, f) => n + f.size, 0), root: resolve(config.upload.dir) })
async function sizeOf(stored: string, orgId: ObjectId): Promise<number> {
  try {
    return (await stat(resolveStored(normalizeStored(stored), orgId))).size
  } catch {
    return 0
  }
}

/**
 * The master: write the export of `orgId` to `path`. The org is fenced here, so nothing writes it
 * under the cursor. Written beside and renamed into place, so a crash never leaves half an export. A disk without room for it is a
 * `NoRoomError` with the bytes it needs, asked before the files are written, and nothing of it stays there.
 */
export async function writeFencedExport(
  db: Db,
  h: { orgId: ObjectId; nodeId: string; moveId: string; cutoff: number; journalEpoch?: number; everything?: boolean },
  path: string,
  room = fencedLimits.files,
): Promise<WrittenFencedExport> {
  const orgId = h.orgId
  const head = ((await db.collection<any>(ORGS).findOne({ orgId }, { projection: { seq: 1 } })) as any)?.seq ?? 0
  const above = aboveCutoff(h.cutoff, h.journalEpoch)
  const digests: Digests = {}
  let deleted = section()
  let files = section()
  const deletions: string[] = []
  const paths = new Map<string, NamedFile>()
  let left: LeftOutFile[] = []
  let needs = 0
  let documents = 0
  let missingFiles = 0
  /** After a full disk: the same reading once more, which only counts, as `needs` had only what was read by then (#1766). */
  let counting = false
  async function* lines(): AsyncGenerator<Buffer> {
    const header: FencedHeader = {
      format: FENCED_FORMAT, orgId: String(orgId), nodeId: h.nodeId, moveId: h.moveId, cutoff: h.cutoff,
      ...(typeof h.journalEpoch === 'number' ? { journalEpoch: h.journalEpoch } : {}), head, exportedAt: new Date().toISOString(), ...(h.everything ? { everything: true } : {}),
    }
    yield Buffer.from(`${JSON.stringify(header)}\n`)
    for (const e of moveCollections()) {
      const s = section()
      // Index-backed ({orgId, coll, docId}); the cutoff is a residual filter.
      const journaled = db.collection<any>(JOURNAL).find({ orgId, coll: e.collection, ...above, ...(h.everything ? { op: 'delete' } : {}) }, { sort: { docId: 1 }, projection: { docId: 1, op: 1, clusterTime: 1 } })
      const held = h.everything ? db.collection<any>(e.collection).find(e.orgPath === '_id' ? { _id: orgId } : { orgId }, { sort: { _id: 1 }, projection: { _id: 1 } }) : null
      const cursor = {
        next: async (): Promise<any> => {
          const d = await held?.next()
          return d ? { docId: d._id, op: 'upsert' } : journaled.next()
        },
      }
      for (;;) {
        const batch: any[] = []
        while (batch.length < BATCH) {
          const r = await cursor.next()
          if (!r) break
          batch.push(r)
        }
        if (!batch.length) break
        const ids = batch.filter(r => r.op === 'upsert').map(r => r.docId)
        const docs = ids.length ? await db.collection(e.collection).find({ _id: { $in: ids } } as any, { promoteValues: false }).toArray() : []
        const byId = new Map(docs.map((d: any) => [idKey(d._id), d as Doc]))
        for (const r of batch) {
          const doc = r.op === 'upsert' ? byId.get(idKey(r.docId)) : undefined
          if (!doc) {
            deletions.push(`${EJSON.stringify({ coll: e.collection, id: r.docId, at: r.clusterTime ?? null } as any, { relaxed: false })}\n`)
            continue
          }
          // A journal row is one org's, and so is its document; anything else is not this export's.
          if (String(orgOf(e.orgPath, doc)) !== String(orgId)) continue
          if (!s.count) yield Buffer.from(`${JSON.stringify({ $coll: e.collection })}\n`)
          const line = `${EJSON.stringify(moveProjection(e, doc) as any, { relaxed: false })}\n`
          s.h.update(line)
          s.count++
          yield Buffer.from(line)
          needs += Buffer.byteLength(line)
          for (const p of pathsOf(e.collection, doc)) {
            const was = paths.get(p)
            // A document's current file is its document's, though a row of its upload names it too.
            const whose = was?.coll === 'docfiles' ? was : whoseOf(e.collection, doc)
            paths.set(p, { ...whose, at: Math.max(was?.at ?? 0, writtenAt(doc)) })
          }
        }
      }
      if (s.count) {
        digests[e.collection] = digestOf(s)
        documents += s.count
      }
    }
    if (deletions.length) {
      yield Buffer.from('{"$deleted":true}\n')
      for (const line of deletions) {
        deleted.h.update(line)
        deleted.count++
        needs += Buffer.byteLength(line)
        yield Buffer.from(line)
      }
    }
    if (paths.size) {
      let opened = false
      const fit = await filesThatFit(paths, orgId, room)
      left = fit.left
      needs += fit.taken
      if (counting) return
      if (fit.taken > await disk.free(dirname(path))) throw new NoRoomError(needs)
      for (const stored of fit.take) {
        let rel: string
        let content: Buffer
        try {
          rel = normalizeStored(stored)
          content = Buffer.from(await Bun.file(resolveStored(rel, orgId)).arrayBuffer())
        } catch (e: any) {
          missingFiles++
          logger.warn({ orgId: String(orgId), file: stored, err: e?.message }, 'Fenced export: a file a row names is not here to send')
          continue
        }
        if (!opened) yield Buffer.from('{"$files":true}\n')
        opened = true
        const line = `${JSON.stringify({ path: rel, size: content.length, sha256: sha(content), b64: content.toString('base64') })}\n`
        files.h.update(line)
        files.count++
        yield Buffer.from(line)
      }
    }
    yield Buffer.from(`${JSON.stringify({ $end: true, documents, digests, deleted: digestOf(deleted), files: digestOf(files), missingFiles, ...(left.length ? { leftOut: { ...sumOf(left), list: left } } : {}) })}\n`)
  }
  await mkdir(dirname(path), { recursive: true })
  const part = `${path}.writing`
  try {
    await pipeline(Readable.from(lines()), zlib.createZstdCompress(), createWriteStream(part))
    await keepLeftOut(path, left)
    await rename(part, path)
  } catch (e) {
    // What was written of it would keep a full disk full.
    await rm(part, { force: true })
    if (e instanceof NoRoomError || !isNoRoom(e)) throw e
    counting = true
    needs = 0
    deletions.length = 0
    paths.clear()
    // A small export has these closed before the first byte of it is written.
    deleted = section()
    files = section()
    for await (const _ of lines()) { /* counted, written nowhere */ }
    throw new NoRoomError(needs)
  }
  const { size } = await stat(path)
  // The documents need more than the room they were left: without any file, then.
  if (size > fencedLimits.export && files.count && room > 0) return writeFencedExport(db, h, path, 0)
  return { path, sha256: await fileSha256(path), size, documents, deleted: deleted.count, files: files.count, missingFiles, ...(left.length ? { leftOut: sumOf(left) } : {}) }
}

export class FencedExportError extends Error {
  readonly code = 'fenced_export_invalid'
}

export type FencedItem =
  | { kind: 'doc'; coll: string; doc: Doc }
  | { kind: 'deleted'; coll: string; id: unknown; at: Date | null }
  | { kind: 'file'; path: string; size: number; sha256: string; bytes: Buffer }

export interface FencedTrailer {
  header: FencedHeader
  documents: number
  digests: Digests
  deleted: number
  files: number
  missingFiles: number
  leftOut?: LeftOut
  /** Each of the files that stayed. */
  leftOutFiles?: LeftOutFile[]
}

const sameSection = (a: SectionDigest, b: any) => a.count === (b?.count ?? 0) && (a.count === 0 || a.sha256 === b?.sha256)

/**
 * Every item of an export, in order, each checked as it goes past: its format, its org and its
 * promotion, collections a move carries, documents of that org only, files inside its tree whose
 * bytes hash to what they say, and every section against the trailer.
 */
export async function* readFencedExport(path: string, expect: { orgId?: string; moveId?: string } = {}): AsyncGenerator<FencedItem, FencedTrailer> {
  const entries = new Map(moveCollections().map(e => [e.collection, e]))
  const seen: Record<string, { h: ReturnType<typeof createHash>; count: number }> = {}
  const deleted = section()
  const files = section()
  let header: FencedHeader | null = null
  let part: 'docs' | 'deleted' | 'files' = 'docs'
  let coll: string | null = null
  const unzipped = zlib.createZstdDecompress()
  // ⚠ Not `.pipe`: a reader that stops early (#1690) would leave the file open, and an error of the file would be nobody's.
  pipeline(createReadStream(path), unzipped).catch(() => { /* the reader below meets it: its stream is ended with it */ })
  for await (const line of splitLines(unzipped)) {
    if (!line) continue
    if (!header) {
      const h = JSON.parse(line)
      if (h?.format !== FENCED_FORMAT) throw new FencedExportError(`not a fenced export (${String(h?.format)})`)
      if (expect.orgId && h.orgId !== expect.orgId) throw new FencedExportError(`an export of another organisation (${String(h.orgId)})`)
      if (expect.moveId && h.moveId !== expect.moveId) throw new FencedExportError('an export of another promotion')
      header = h as FencedHeader
      continue
    }
    if (line.startsWith('{"$coll":')) {
      if (part !== 'docs') throw new FencedExportError('a collection after the deletions or the files')
      coll = JSON.parse(line).$coll
      if (!coll || !entries.has(coll)) throw new FencedExportError(`${String(coll)} is not a collection a move carries`)
      if (seen[coll]) throw new FencedExportError(`${coll} appears twice`)
      seen[coll] = section()
      continue
    }
    if (line === '{"$deleted":true}') {
      if (part !== 'docs') throw new FencedExportError('the deletions appear twice, or after the files')
      part = 'deleted'
      continue
    }
    if (line === '{"$files":true}') {
      if (part === 'files') throw new FencedExportError('the files appear twice')
      part = 'files'
      continue
    }
    if (line.startsWith('{"$end":')) {
      const t = JSON.parse(line)
      const got: Digests = Object.fromEntries(Object.entries(seen).map(([c, s]) => [c, digestOf(s)]))
      const bad = digestMismatch(got, t.digests ?? {})
      const ours = { deleted: digestOf(deleted), files: digestOf(files) }
      if (!sameSection(ours.deleted, t.deleted)) bad.push('deleted')
      if (!sameSection(ours.files, t.files)) bad.push('files')
      if (bad.length) throw new FencedExportError(`the export does not match its own digests: ${bad.join(', ')}`)
      const documents = Object.values(got).reduce((n, d) => n + d.count, 0)
      return { header, documents, digests: got, deleted: ours.deleted.count, files: ours.files.count, missingFiles: Number(t.missingFiles) || 0, ...(t.leftOut ? { leftOut: { files: Number(t.leftOut.files) || 0, bytes: Number(t.leftOut.bytes) || 0, ...(typeof t.leftOut.root === 'string' ? { root: t.leftOut.root.slice(0, 400) } : {}) }, leftOutFiles: leftOutIn(t.leftOut.list, header.orgId) } : {}) }
    }
    if (part === 'deleted') {
      deleted.h.update(`${line}\n`)
      deleted.count++
      const d = EJSON.parse(line, { relaxed: false }) as any
      if (!entries.has(d?.coll)) throw new FencedExportError(`a deletion in ${String(d?.coll)}, which a move does not carry`)
      yield { kind: 'deleted', coll: d.coll, id: d.id, at: d.at instanceof Date ? d.at : null }
      continue
    }
    if (part === 'files') {
      files.h.update(`${line}\n`)
      files.count++
      const f = JSON.parse(line)
      let rel: string
      try {
        rel = validateStored(String(f?.path ?? ''))
      } catch (e: any) {
        throw new FencedExportError(`a file with a path that is not a stored path: ${e?.message ?? ''}`)
      }
      if (rel.split('/')[0] !== header.orgId) throw new FencedExportError(`a file outside the organisation's tree: ${rel}`)
      const bytes = Buffer.from(String(f.b64 ?? ''), 'base64')
      if (bytes.length !== f.size || sha(bytes) !== f.sha256) throw new FencedExportError(`${rel} does not hash to what it says`)
      yield { kind: 'file', path: rel, size: bytes.length, sha256: f.sha256, bytes }
      continue
    }
    if (!coll) throw new FencedExportError('a document before any collection')
    seen[coll].h.update(`${line}\n`)
    seen[coll].count++
    const doc = EJSON.parse(line, { relaxed: false }) as Doc
    // ⚠ AC 38: an export names one org, and carries nothing of another.
    if (String(orgOf(entries.get(coll)!.orgPath, doc)) !== header.orgId) throw new FencedExportError(`a document of another organisation in ${coll}`)
    yield { kind: 'doc', coll, doc }
  }
  throw new FencedExportError('the export ends without its trailer')
}

/** A line of an export as it stands, unread: a document or a file as the export wrote it, a deletion. */
export interface FencedLine { part: 'docs' | 'deleted' | 'files'; coll: string; line: string }

/**
 * The lines of a RECEIVED export that `want` names, in order, and nothing read of the others. ⚠ It checks nothing: the whole
 * export was checked when it arrived (`readFencedExport`), and is kept as it was. It stops where nothing more can come, so
 * the files, by far the largest part, are gone through only for a reader that wants them. ⚠ One that ends before its trailer, or cannot be
 * read, is an error: taken for the end, the rest of its files would be said to be missing.
 */
export async function* fencedLines(path: string, want: { docs?: ReadonlySet<string>; deleted?: boolean; files?: boolean }): AsyncGenerator<FencedLine> {
  const source = createReadStream(path)
  const unzipped = zlib.createZstdDecompress()
  pipeline(source, unzipped).catch(() => { /* the reader below meets it: its stream is ended with it */ })
  let part: FencedLine['part'] = 'docs'
  let coll = ''
  let header = false
  try {
    for await (const line of splitLines(unzipped)) {
      if (!header) { header = true; continue }
      if (line.startsWith('{"$')) {
        if (line.startsWith('{"$end":')) return
        if (line === '{"$deleted":true}') part = 'deleted'
        else if (line === '{"$files":true}') part = 'files'
        else if (line.startsWith('{"$coll":')) coll = JSON.parse(line).$coll
        if ((part === 'files' && !want.files) || (part === 'deleted' && !want.deleted && !want.files)) return
        continue
      }
      if (part === 'docs' ? want.docs?.has(coll) : part === 'deleted' ? want.deleted : want.files) yield { part, coll, line }
    }
    throw new FencedExportError('the export ends without its trailer')
  } finally {
    source.destroy()
  }
}

/** The document of a line, or what a deletion names (`{coll, id}`). ⚠ AC 38: never one of another organisation. */
export function fencedDocOf(l: FencedLine, orgId: string): Doc {
  const doc = EJSON.parse(l.line, { relaxed: false }) as Doc
  if (l.part === 'docs' && String(orgOf(moveCollections().find(e => e.collection === l.coll)?.orgPath, doc)) !== orgId) throw new FencedExportError(`a document of another organisation in ${l.coll}`)
  return doc
}

/** The file of a line. */
export function fencedFileOf(l: FencedLine, orgId: string): { path: string; bytes: Buffer } {
  const f = JSON.parse(l.line)
  const path = validateStored(String(f.path))
  const bytes = Buffer.from(String(f.b64 ?? ''), 'base64')
  if (path.split('/')[0] !== orgId || sha(bytes) !== f.sha256) throw new FencedExportError(`${path} is not the file the export says it is`)
  return { path, bytes }
}

// ── Global ─────────────────────────────────────────────────────────────────────────────────────

/** The promotion a master asks about: of an org it was home of, and finished. */
async function promotionFor(nodeId: string, moveId: string) {
  if (!/^[0-9a-f]{24}$/.test(moveId)) throw new MoveError(404, 'not_found', 'No such promotion.')
  const m: any = await OrgMove.findById(moveId).lean()
  if (!m || m.kind !== 'promote' || m.from !== nodeId) throw new MoveError(404, 'not_found', 'No such promotion of an organisation this server was home of.')
  if (m.state !== 'done') throw new MoveError(409, 'not_done', 'The promotion has not finished.')
  return m
}

export interface FencedStatus {
  state: 'none' | 'receiving' | 'received' | 'refused'
  received: number
  size?: number
  sha256?: string
  error?: string
  /** #1690: refused by its size alone, so a smaller one is taken in its place. */
  tooLarge?: true
  /** lgrai.app's disk had no room for the last piece of it, or for its check. */
  noRoom?: true
}
const statusOf = (row: any): FencedStatus => ({ state: row.state, received: row.received, size: row.size, sha256: row.sha256, ...(row.error ? { error: row.error } : {}), ...(row.tooLarge ? { tooLarge: true as const } : {}), ...(row.noRoom ? { noRoom: true as const } : {}) })

/** Where global stands with a promotion's export: the master resumes from `received`. */
export async function fencedExportStatus(nodeId: string, moveId: string): Promise<FencedStatus> {
  const m = await promotionFor(nodeId, moveId)
  const row: any = await FencedExport.findOne({ moveId: m._id }).lean()
  if (!row) return { state: 'none', received: 0 }
  // Whole, and its check never ended: that process died. Not waited for: a large one takes minutes.
  if (row.state === 'receiving' && row.received === row.size) finishFencedExport(String(row._id)).catch(e => logger.error({ exportId: String(row._id), err: e?.message ?? String(e) }, 'Fenced export: its check failed; it is tried again'))
  return statusOf(row)
}

/**
 * #1690: an export over the limit. Nothing of it is taken, and its row says so on the Servers page. `refused` is what a server
 * of any version stops at; an error instead had it ask again every 10 seconds, for good.
 */
async function refuseTooLarge(m: any, nodeId: string, at: { size: number; sha256: string }): Promise<FencedStatus> {
  const error = `it is ${at.size} bytes, and lgrai.app takes at most ${fencedLimits.export}`
  try {
    const row = await FencedExport.create({ orgId: m.orgId, moveId: m._id, nodeId, size: at.size, sha256: at.sha256, received: 0, state: 'refused', tooLarge: true, error, receivedAt: new Date() })
    logger.error({ orgId: String(m.orgId), moveId: String(m._id), nodeId, size: at.size, limit: fencedLimits.export }, 'Fenced export: too large, and nothing of it was taken; it stays on the server')
    return statusOf(row)
  } catch (e: any) {
    if (e?.code !== 11000) throw e
    return statusOf(await FencedExport.findOne({ moveId: m._id }).lean())
  }
}

/** #1690: a full disk while `row` arrives: its review says so, and so does the server, which sends the piece again. */
async function sayNoRoom(row: any, e: unknown): Promise<never> {
  if (!isNoRoom(e)) throw e
  await FencedExport.updateOne({ _id: row._id, state: 'receiving' }, { $set: { noRoom: true } })
  logger.error({ orgId: String(row.orgId), moveId: String(row.moveId), nodeId: row.nodeId, received: row.received, size: row.size }, 'Fenced export: this disk has no room for the rest of it; the server sends it again')
  throw new MoveError(507, 'no_room', 'lgrai.app\'s disk has no room for the rest of this export. Nothing is lost: send it again.')
}

/**
 * One chunk of a promotion's export, at `offset`. The first chunk fixes the export's size and sha256
 * for good; a chunk anywhere but where global stands is answered with where that is. The last one
 * makes it whole: checked, summarized, kept.
 */
export async function receiveFencedChunk(nodeId: string, moveId: string, at: { offset: number; size: number; sha256: string }, bytes: Uint8Array): Promise<FencedStatus & { offsetMismatch?: true }> {
  const m = await promotionFor(nodeId, moveId)
  if (!Number.isSafeInteger(at.size) || at.size < 1) throw new MoveError(422, 'bad_size', 'An export is at least 1 byte.')
  if (!/^[0-9a-f]{64}$/.test(at.sha256)) throw new MoveError(422, 'bad_sha256', 'The export\'s sha256 is 64 lower-case hex digits.')
  if (!Number.isSafeInteger(at.offset) || at.offset < 0 || bytes.length < 1 || bytes.length > FENCED_CHUNK || at.offset + bytes.length > at.size) {
    throw new MoveError(422, 'bad_chunk', `A chunk is 1 to ${FENCED_CHUNK} bytes, inside the export.`)
  }
  let row: any = await FencedExport.findOne({ moveId: m._id }).lean()
  if (at.size > fencedLimits.export && (!row || row.tooLarge)) return row ? statusOf(row) : refuseTooLarge(m, nodeId, at)
  // Nothing was held of one refused by its size: the server made a smaller one.
  if (row?.tooLarge) {
    row = await FencedExport.findOneAndUpdate(
      { _id: row._id, tooLarge: true },
      { $set: { size: at.size, sha256: at.sha256, received: 0, state: 'receiving' }, $unset: { tooLarge: 1, error: 1, receivedAt: 1 } },
      { new: true },
    ).lean() ?? await FencedExport.findById(row._id).lean()
  }
  if (!row) {
    try {
      row = (await FencedExport.create({ orgId: m.orgId, moveId: m._id, nodeId, size: at.size, sha256: at.sha256, received: 0, state: 'receiving' })).toObject()
    } catch (e: any) {
      if (e?.code !== 11000) throw e
      row = await FencedExport.findOne({ moveId: m._id }).lean()
    }
  }
  // ⚠ Never replaced: what arrived first is the evidence.
  if (row.size !== at.size || row.sha256 !== at.sha256) {
    throw new MoveError(409, 'export_changed', 'This promotion\'s export was announced with another size or sha256, and is never replaced.')
  }
  if (row.state !== 'receiving') return { state: row.state, received: row.received, size: row.size, sha256: row.sha256 }
  if (at.offset !== row.received) return { state: 'receiving', received: row.received, size: row.size, sha256: row.sha256, offsetMismatch: true }
  const part = `${fencedExportPath(String(m.orgId), String(m._id))}.part`
  try {
    await mkdir(dirname(part), { recursive: true })
    // Never truncated: a slow retry of an earlier chunk must not cut off the ones after it.
    const fh = await open(part, fsConstants.O_RDWR | fsConstants.O_CREAT)
    try {
      // ⚠ On the disk before it is counted: a chunk that a full disk took a part of, or that a power cut lost, would have the
      // whole export refused for good. An error here leaves it uncounted, and the server sends it again.
      await writeAll(fh, bytes, at.offset)
      await disk.sync(fh)
    } finally {
      await fh.close()
    }
  } catch (e) {
    await sayNoRoom(row, e)
  }
  const end = at.offset + bytes.length
  const moved = await FencedExport.updateOne({ _id: row._id, state: 'receiving', received: at.offset }, { $set: { received: end }, $unset: { noRoom: 1 } })
  if (!moved.modifiedCount) {
    const now: any = await FencedExport.findById(row._id).lean()
    return { state: now.state, received: now.received, size: now.size, sha256: now.sha256 }
  }
  if (end < at.size) return { state: 'receiving', received: end, size: row.size, sha256: row.sha256 }
  return finishFencedExport(String(row._id))
}

/** The whole export, checked and summarized; refused, and kept, when it fails either. */
async function finishFencedExport(id: string): Promise<FencedStatus> {
  const now = new Date()
  // One process at a time: a check that goes on is asked about every 10 seconds.
  const row: any = await FencedExport.findOneAndUpdate({ _id: id, state: 'receiving', $or: [{ checkingUntil: null }, { checkingUntil: { $lt: now } }] }, { $set: { checkingUntil: new Date(now.getTime() + CHECK_MS) } }, { new: true }).lean()
  if (!row) return statusOf(await FencedExport.findById(id).lean())
  const final = fencedExportPath(String(row.orgId), String(row.moveId))
  const part = `${final}.part`
  const refuse = async (error: string) => {
    await FencedExport.updateOne({ _id: row._id }, { $set: { state: 'refused', error: error.slice(0, 2000), receivedAt: new Date() } })
    logger.error({ orgId: String(row.orgId), moveId: String(row.moveId), nodeId: row.nodeId, error }, 'Fenced export: refused, and kept')
    return { state: 'refused' as const, received: row.size, size: row.size, sha256: row.sha256, error }
  }
  // A tail left from a row removed by hand would change the hash: the export is `size` bytes.
  // A check that stopped after the rename left no part, and the export where it belongs.
  if (existsSync(part) || !existsSync(final)) {
    await truncate(part, row.size)
    const got = await fileSha256(part)
    if (got !== row.sha256) return refuse(`it arrived with another sha256 (${got.slice(0, 12)}…) than the one announced`)
    await rename(part, final)
    await disk.syncDir(dirname(final))
  }
  let summary
  try {
    summary = await summarizeFencedExport(final, { orgId: String(row.orgId), moveId: String(row.moveId) }, docs => notHeldAsTheyAre(row.orgId, docs))
    await keepLeftOut(final, summary.leftOutFiles ?? [])
    await keepCarried(final, summary.carried)
    await disk.syncDir(dirname(final))
  } catch (e: any) {
    // The disk or the database, never the export: another ask checks it again (`CHECK_MS`).
    if (isNoRoom(e)) await sayNoRoom(row, e)
    if (e?.syscall || String(e?.name).startsWith('Mongo')) throw e
    return refuse(e instanceof FencedExportError ? e.message : `it could not be read: ${e?.message ?? e}`)
  }
  const { header, leftOutFiles: _list, carried: _carried, ...rest } = summary
  await FencedExport.updateOne(
    { _id: row._id },
    { $set: { state: 'received', receivedAt: new Date(), cutoff: header.cutoff, ...(typeof header.journalEpoch === 'number' ? { journalEpoch: header.journalEpoch } : {}), head: header.head, exportedAt: new Date(header.exportedAt), ...(header.everything ? { everything: true } : {}), summary: rest }, $unset: { noRoom: 1 } },
  )
  logger.warn({ orgId: String(row.orgId), moveId: String(row.moveId), nodeId: row.nodeId, documents: rest.documents, legal: rest.legal.length }, 'Fenced export: what the replaced server did after the cutoff has arrived, for review')
  return { state: 'received', received: row.size, size: row.size, sha256: row.sha256 }
}

export interface FencedSummary {
  header: FencedHeader
  documents: number
  deleted: number
  files: number
  missingFiles: number
  leftOut?: LeftOut
  leftOutFiles?: LeftOutFile[]
  /** Each file it carries, without its bytes. */
  carried: CarriedFile[]
  byColl: Record<string, number>
  legal: FencedLegalDoc[]
  earlier?: FencedLegalDoc[]
  legalTruncated?: boolean
}

/** Of these sales, those lgrai.app does not hold, or whose number another document here has. */
async function notHeldAsTheyAre(orgId: ObjectId, docs: FencedLegalDoc[]): Promise<FencedLegalDoc[]> {
  const { has, byNumber } = await heldOf(String(orgId), docs)
  return docs.filter(d => !has.has(d.id) || (byNumber.get(d.number ?? '') ?? []).some(g => String(g._id) !== d.id))
}

/**
 * What an export holds, by collection, and its sales and invoices by number: what the review shows. `look` picks, of the sales
 * before the last ones, those a person must see (#1694).
 */
export async function summarizeFencedExport(path: string, expect: { orgId?: string; moveId?: string } = {}, look?: (docs: FencedLegalDoc[]) => Promise<FencedLegalDoc[]>): Promise<FencedSummary> {
  const byColl: Record<string, number> = {}
  const legal: FencedLegalDoc[] = []
  const carried: CarriedFile[] = []
  let legalTruncated = false
  const earlier: FencedLegalDoc[] = []
  let passed: FencedLegalDoc[] = []
  const lookAtPassed = async () => {
    if (look && passed.length && earlier.length < EARLIER_LISTED) earlier.push(...(await look(passed)).slice(0, EARLIER_LISTED - earlier.length))
    passed = []
  }
  const items = readFencedExport(path, expect)
  for (;;) {
    const next = await items.next()
    if (next.done) {
      await lookAtPassed()
      const t = next.value
      return { header: t.header, documents: t.documents, deleted: t.deleted, files: t.files, missingFiles: t.missingFiles, ...(t.leftOut ? { leftOut: t.leftOut, leftOutFiles: t.leftOutFiles } : {}), carried, byColl, legal, ...(earlier.length ? { earlier } : {}), ...(legalTruncated ? { legalTruncated } : {}) }
    }
    const it = next.value
    if (it.kind === 'file') carried.push({ path: it.path, size: it.size, sha256: it.sha256 })
    if (it.kind !== 'doc') continue
    byColl[it.coll] = (byColl[it.coll] ?? 0) + 1
    if (it.coll !== 'invoices') continue
    legal.push(legalDocOf(it.doc))
    // The last ones by id: an export of every document (#1681) begins with sales lgrai.app has held for long.
    if (legal.length > LEGAL_LISTED) {
      legalTruncated = true
      passed.push(legal.shift()!)
      if (passed.length >= BATCH) await lookAtPassed()
    }
  }
}

export interface FencedLegalView extends FencedLegalDoc {
  /**
   * `absent`: new to global. `deleted_here`: global had it at the promotion, and it was deleted here since (#1691). `same`: global has it, last
   * written at the same moment. `same_id`: global has it, changed since on either side. `collision`: global gave its number to another document.
   */
  onGlobal: 'absent' | 'deleted_here' | 'same' | 'same_id' | 'collision'
  collidesWith?: { id: string; number: string; type?: string; issueDate?: Date; total?: number }
  /** What the audited import did with it, once it ran (P3-6e). */
  imported?: { outcome: string; reason?: string; detail?: string }
  /** A person has to look at it: left or not booked by the import, or its number is another document's too (#1694). */
  needsPerson: boolean
}

/** Of the org's documents: those of these sales' ids, by when they were last written, and those of their numbers. */
async function heldOf(orgId: string, docs: readonly FencedLegalDoc[]): Promise<{ has: Map<string, number | undefined>; byNumber: Map<string, any[]> }> {
  const ids = docs.map(l => l.id).filter(id => /^[0-9a-f]{24}$/.test(id))
  const numbers = [...new Set(docs.map(l => l.number).filter((n): n is string => !!n))]
  const [present, sameNumber]: [any[], any[]] = await Promise.all([
    ids.length ? Invoice.find({ orgId, _id: { $in: ids } }, { updatedAt: 1 }).lean() : [],
    numbers.length ? Invoice.find({ orgId, invoiceNumber: { $in: numbers } }, { invoiceNumber: 1, type: 1, issueDate: 1, total: 1 }).lean() : [],
  ])
  const byNumber = new Map<string, any[]>()
  for (const g of sameNumber) byNumber.set(g.invoiceNumber, [...(byNumber.get(g.invoiceNumber) ?? []), g])
  return { has: new Map(present.map(p => [String(p._id), p.updatedAt?.getTime()])), byNumber }
}

const LEGAL_ROW = { docKey: 1, outcome: 1, reason: 1, detail: 1, number: 1, sale: 1 }

/**
 * The sales the review lists: the last ones, those before them that the arrival found new or colliding, and every one the import
 * left, could not book, or brought in beside another of its number, wherever it stands in the export (#1694). What needs a person first.
 */
async function legalOf(orgId: string, r: any): Promise<FencedLegalView[]> {
  const of = { exportId: r._id, coll: 'invoices' }
  const left: any[] = r.import ? await FencedImportItem.find({ ...of, docKey: { $not: /^deleted:/ }, ...FOR_A_PERSON }, LEGAL_ROW).sort({ docKey: 1 }).lean() : []
  const legal = new Map<string, FencedLegalDoc>()
  for (const l of [...left.map(i => (i.sale ?? { coll: 'invoices', id: i.docKey, number: i.number }) as FencedLegalDoc), ...(r.summary?.earlier ?? []), ...(r.summary?.legal ?? [])]) legal.set(l.id, l)
  const docs = [...legal.values()]
  const rows: any[] = r.import ? await FencedImportItem.find({ ...of, docKey: { $in: docs.map(d => d.id) } }, LEGAL_ROW).lean() : []
  const outcomes = new Map(rows.map(i => [i.docKey, { outcome: i.outcome, ...(i.reason ? { reason: i.reason } : {}), ...(i.detail ? { detail: i.detail } : {}) }]))
  const forAPerson = new Set(left.map(i => i.docKey))
  const { has, byNumber } = await heldOf(orgId, docs)
  const held = await heldAtPromotion(r.moveId)
  const view: FencedLegalView[] = []
  for (const l of docs) {
    const done = outcomes.get(l.id)
    const imported = done ? { imported: done } : {}
    const other = (l.number ? byNumber.get(l.number) ?? [] : []).find(g => String(g._id) !== l.id)
    // Once the import said what became of it, its row says whether the number is a person's: a draft got the next one.
    if (other && (!done || done.reason === 'number_clash' || done.reason === 'number_taken')) {
      view.push({ ...l, onGlobal: 'collision', collidesWith: { id: String(other._id), number: other.invoiceNumber, type: other.type, issueDate: other.issueDate, total: other.total }, ...imported, needsPerson: true })
      continue
    }
    // Once imported, the sale IS lgrai.app's own: say so, not "already here".
    const isHeld = has.has(l.id) && (done?.outcome !== 'imported' || done.reason === 'already_here')
    const onGlobal = isHeld ? (l.updatedAt && l.updatedAt.getTime() === has.get(l.id) ? 'same' : 'same_id')
      : done?.reason === 'deleted_here' || (!done && l.status === 'draft' && canStillGo('invoices', l) && await held.deleted('invoices', { _id: l.id, status: l.status, invoiceNumber: l.number }) === 'deleted_here') ? 'deleted_here' : 'absent'
    view.push({ ...l, onGlobal, ...imported, needsPerson: forAPerson.has(l.id) })
  }
  return view.sort((a, b) => Number(b.needsPerson) - Number(a.needsPerson))
}

/** What the import left for a person of the other kinds, and the deletions, by kind and reason, with the first names of each. */
export interface FencedOther { coll: string; outcome: string; reason: string; n: number; names: string[] }
const OTHER_NAMES = 20

async function othersOf(exportId: unknown): Promise<FencedOther[]> {
  const groups = await FencedImportItem.aggregate([
    { $match: { exportId, $and: [
      { $or: [{ coll: { $ne: 'invoices' } }, { docKey: /^deleted:/ }] },
      { $or: [FOR_A_PERSON, { reason: { $in: [...SAID_THOUGH_IN] } }] },
    ] } },
    { $group: { _id: { coll: '$coll', outcome: '$outcome', reason: '$reason' }, n: { $sum: 1 } } },
    { $sort: { '_id.coll': 1, '_id.reason': 1 } },
  ])
  return Promise.all(groups.map(async ({ _id: g, n }: any) => {
    const named: any[] = await FencedImportItem.find({ exportId, coll: g.coll, outcome: g.outcome, reason: g.reason, $or: [{ name: { $exists: true } }, { number: { $exists: true } }] }, { name: 1, number: 1 }).sort({ docKey: 1 }).limit(OTHER_NAMES).lean()
    return { coll: g.coll, outcome: g.outcome, reason: g.reason, n, names: named.map(i => i.name ?? i.number) }
  }))
}

/** How far an import is: its documents that have an outcome, of all the export holds, and its files while they are put apart. */
async function progressOf(r: any): Promise<{ done: number; of: number; files: { done: number; of: number } | null }> {
  const of = (r.summary?.documents ?? 0) + (r.summary?.deleted ?? 0)
  const files = typeof r.import.apart === 'number' ? { done: r.import.apart, of: r.summary?.files ?? 0 } : null
  return { done: Math.min(of, await FencedImportItem.countDocuments({ exportId: r._id })), of, files }
}

/** #1690: each file that did not fit an export of the org and stayed on the server, and what lgrai.app has of it all the same. */
export async function leftOutFilesOf(orgId: string, exportId: string): Promise<{ files: Array<LeftOutFile & { here: Here }>; root?: string }> {
  const row: any = /^[0-9a-f]{24}$/.test(exportId) ? await FencedExport.findOne({ _id: exportId, orgId }, { orgId: 1, moveId: 1, 'summary.leftOut': 1 }).lean() : null
  if (!row) throw new MoveError(404, 'not_found', 'No such export.')
  return { files: await hereOf(await leftOutOf(fencedExportPath(String(row.orgId), String(row.moveId))), orgId), root: row.summary?.leftOut?.root }
}

/** The documents of Files whose file, of this sha256, did not fit an export of `orgId`: each with its id and the version the server had. */
export async function leftOutByHash(orgId: string, sha256: string): Promise<Array<{ id: string; version: number }>> {
  const rows: any[] = await FencedExport.find({ orgId, 'summary.leftOut.files': { $gt: 0 } }, { orgId: 1, moveId: 1 }).sort({ createdAt: -1 }).lean()
  const lists = await Promise.all(rows.map(r => leftOutOf(fencedExportPath(String(r.orgId), String(r.moveId)))))
  return lists.flat().flatMap(f => (f.coll === 'docfiles' && f.sha256 === sha256 && f.id && f.version ? [{ id: f.id, version: f.version }] : []))
}

/** An org's fenced exports, newest first, each sale checked against what global holds now. */
export async function fencedExportsOf(orgId: string) {
  const rows: any[] = await FencedExport.find({ orgId }).sort({ createdAt: -1 }).lean()
  const out = []
  for (const r of rows) {
    const view = await legalOf(orgId, r)
    // The server's name, even once it is removed: the list of active servers would not have it.
    const node: any = await ServerNode.findById(r.nodeId, { name: 1 }).lean()
    const tally: Tally | null = r.import?.counts ? tallyOf(r.import.counts) : null
    out.push({
      id: String(r._id), moveId: String(r.moveId), nodeId: r.nodeId, nodeName: node?.name ?? null, state: r.state, tooLarge: !!r.tooLarge, noRoom: !!r.noRoom, size: r.size, received: r.received,
      import: r.import ? { state: r.import.state, requestedAt: r.import.requestedAt ?? null, doneAt: r.import.doneAt ?? null, counts: r.import.counts ?? null, tally, error: r.import.error ?? null, progress: await progressOf(r) } : null,
      receivedAt: r.receivedAt ?? null, exportedAt: r.exportedAt ?? null, cutoff: r.cutoff ?? null, head: r.head ?? null, everything: !!r.everything, error: r.error ?? null,
      summary: r.summary ? { documents: r.summary.documents, deleted: r.summary.deleted, files: r.summary.files, missingFiles: r.summary.missingFiles, leftOut: r.summary.leftOut ?? null, byColl: r.summary.byColl, legalTruncated: !!r.summary.legalTruncated } : null,
      legal: view,
      others: r.import ? await othersOf(r._id) : [],
      collisions: view.filter(v => v.onGlobal === 'collision').length,
    })
  }
  return out
}
