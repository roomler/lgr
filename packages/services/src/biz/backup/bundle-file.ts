import { createHash, type Hash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, rm, statfs, type FileHandle } from 'node:fs/promises'
import { dirname } from 'node:path'
import * as zlib from 'node:zlib'
import { manifestProblems } from './bundle-manifest.js'
import { BUNDLE_FORMAT, type BackupBundleManifest } from './backup-bundle.types.js'
import { weighJson } from '../../http/json-weight.js'

/**
 * #1729: a bundle's file, unpacked and read. Only the reading process runs this (`bundle-reader.ts`), within its limit of memory
 * and time. No model, no config and no secret here.
 *
 * One walk unpacks the bundle onto the disk, checks it against its manifest and notes where each section's rows stand; a few rows
 * are then read when it is their turn.
 */

const MB = 1024 * 1024
/** What is read of a section at once. A row over it is read alone. */
const PIECE = { rows: 500, bytes: 4 * MB, weight: 16 * MB }
/**
 * What a bundle may hold. A row: more than any document MongoDB stores (16 MB, at least about 30 bytes for a named value), and in
 * memory what the server parses of it at once.
 * All of it: FR-13 §2.3 expects 1.76 GB and 737,000 documents after ten years; the shops have about 50 values in a KiB.
 */
export const BUNDLE_LIMITS = { rowBytes: 32 * MB, rowValues: 500_000, rowWeight: 96 * MB, bytes: 4096 * MB, rows: 3_000_000, values: 150_000_000, sections: 1000 }
/** The header of the shops' bundles is 18 KB. A section's line is its name, its count and its checksum. */
const HEADER_BYTES = 1 * MB
const HEADER_WEIGHT = 16 * MB
const SECTION_BYTES = 1000
const NAME_LETTERS = 100
const TEXT_LETTERS = 500

const QUOTE = 0x22, BACKSLASH = 0x5c, NEWLINE = 0x0a, COMMA = 0x2c, BRACKET = 0x5b, BRACE = 0x7b
const SECTION = Buffer.from('{"$collection":')

interface Section { count: number; hash: Hash; start: number; end: number }

const tooLarge = (what: string) => new Error(`${what}. Nothing was changed`)
const notAHeader = () => tooLarge('the header of this backup is larger than one this server writes')
const notASection = () => tooLarge('this backup names a kind of records in a way this server never does')

/**
 * The manifest with only what this server knows of it, every text at the length one has. The server keeps parts of it in its
 * own rows (`RestoreRun`), so what is longer is refused here and never cut there.
 */
function boundedManifest(given: any): BackupBundleManifest {
  const no = () => new Error('the header of this backup is not one this server writes. Nothing was changed')
  const kept: any = {}
  for (const key of ['format', 'orgId', 'orgSlug', 'orgName', 'kind', 'date', 'startedAt', 'createdAt', 'reason', 'coversFrom', 'coversTo', 'schemaVersion', 'appImageTag'] as const) {
    const text = given[key]
    if (text == null) continue
    if (typeof text !== 'string' || text.length > TEXT_LETTERS) throw no()
    kept[key] = text
  }
  if (typeof given.documentCount === 'number') kept.documentCount = given.documentCount
  kept.collections = given.collections.map((c: any) => {
    if (typeof c?.name !== 'string' || c.name.length > NAME_LETTERS || typeof c.sha256 !== 'string' || c.sha256.length > NAME_LETTERS) throw no()
    return { name: c.name, collection: String(c.collection ?? '').slice(0, NAME_LETTERS), count: Number(c.count), bytes: Number(c.bytes), sha256: c.sha256 }
  })
  return kept
}

/** The bundle file as it unpacks. Also where the walk is ended early, both streams are. */
async function* unpacked(absolutePath: string, hash: Hash): AsyncGenerator<Buffer> {
  const file = createReadStream(absolutePath, { highWaterMark: 64 * 1024 })
  file.on('data', piece => hash.update(piece))
  const rows = file.pipe(zlib.createZstdDecompress())
  file.on('error', e => rows.destroy(e))
  try {
    yield* rows as AsyncIterable<Buffer>
  } catch (e) {
    throw new Error(`bundle failed verification: the file does not unpack (${e instanceof Error ? e.message : String(e)})`)
  } finally {
    file.destroy()
    rows.destroy()
  }
}

export interface BundleFile {
  manifest: BackupBundleManifest
  /** The SHA-256 of the file as it was read. */
  sha256: string
  sections: Array<{ name: string; count: number; bytes: number }>
  /** Some rows of a section as their JSON, from `from` on, and where the next ones begin (null after the last). */
  read(name: string, from: number | null): Promise<{ rows: Buffer[]; weight: number; next: number | null }>
  close(): Promise<void>
}

/**
 * Opens a bundle. Throws, in words, for one that does not agree with its manifest or that holds more than a restore reads. `own`:
 * this server's safety copy, which is read back whatever it holds. `spoolPath`: where its rows stand until it is closed.
 */
export async function openBundleFile(absolutePath: string, spoolPath: string, opts: { expectedSha?: string; own?: boolean; limits?: Partial<Limits> }): Promise<BundleFile> {
  const limits: Limits = opts.own
    ? { rowBytes: Infinity, rowValues: Infinity, rowWeight: Infinity, bytes: Infinity, rows: Infinity, values: Infinity, sections: Infinity }
    : { ...BUNDLE_LIMITS, ...opts.limits }
  const spool = await open(spoolPath, 'wx+', 0o600)
  // On Linux it has no name from here on, so a process that dies leaves none behind. Windows may refuse that: `close` does it there.
  await rm(spoolPath, { force: true }).catch(() => { /* its name stays until `close` */ })
  const close = async () => {
    await spool.close().catch(() => { /* closed already: only its name is left to take away */ })
    await rm(spoolPath, { force: true })
  }
  try {
    const { manifest, sha256, sections } = await walk(absolutePath, spool, limits, opts)
    return {
      manifest, sha256, close,
      sections: [...sections].map(([name, s]) => ({ name, count: s.count, bytes: s.end - s.start })),
      async read(name, from) {
        const s = sections.get(name)
        if (!s?.count) return { rows: [], weight: 0, next: null }
        return readRows(spool, from ?? s.start, s.end, limits)
      },
    }
  } catch (e) {
    await close()
    throw e
  }
}

async function readRows(spool: FileHandle, from: number, end: number, limits: Limits) {
  let held = await spoolBytes(spool, from, Math.min(end, from + PIECE.bytes))
  const rows: Buffer[] = []
  let at = 0
  let weight = 0
  while (rows.length < PIECE.rows && from + at < end) {
    let to = held.indexOf(NEWLINE, at)
    if (to === -1) {
      // The rest of it is the beginning of a row. The first one is read to its end, however large.
      if (rows.length) break
      if (from + held.length >= end) throw new Error('the unpacked bundle is not whole on the disk')
      held = Buffer.concat([held, await spoolBytes(spool, from + held.length, Math.min(end, from + 2 * held.length))])
      continue
    }
    if (to > at) {
      const row = held.subarray(at, to)
      const w = weighJson(row, limits.rowWeight)
      if (w.over && limits.rowWeight !== Infinity) throw tooLarge('this backup has a record larger than the database stores')
      if (rows.length && weight + w.weight > PIECE.weight) break
      weight += w.weight
      rows.push(row)
    }
    at = to + 1
  }
  return { rows, weight, next: from + at < end ? from + at : null }
}

async function spoolBytes(spool: FileHandle, from: number, end: number): Promise<Buffer> {
  const piece = Buffer.allocUnsafe(end - from)
  for (let at = 0; at < piece.length;) {
    const { bytesRead } = await spool.read(piece, at, piece.length - at, from + at)
    if (!bytesRead) throw new Error('the unpacked bundle is not whole on the disk')
    at += bytesRead
  }
  return piece
}

type Limits = typeof BUNDLE_LIMITS

/** Unpacks the bundle into `spool`, checks it, and notes where its rows stand. */
async function walk(absolutePath: string, spool: FileHandle, limits: Limits, opts: { expectedSha?: string; own?: boolean }) {
  const fileHash = createHash('sha256')
  const sections = new Map<string, Section>()
  // Half of what is free, so that the safety copy has its room as well. That copy itself asks for none of it: it is needed.
  const room = opts.own ? Infinity : await statfs(dirname(absolutePath)).then(d => d.bavail * d.bsize / 2, () => Infinity)
  let manifest: BackupBundleManifest | undefined
  let current: Section | undefined
  let written = 0
  let rows = 0
  let allValues = 0
  // The line being read: where it stands, what it holds so far, and whether the walk is inside a string of it.
  let line = 0, values = 0, inString = false, escaped = false

  /** The line from `from` to `end` (its newline) of what is unpacked. */
  const take = async (from: number, end: number, text: () => Promise<string>, head: boolean) => {
    if (end === from) return   // an empty line is nothing, as it always was
    if (!manifest || head) {
      const words = await text()
      if (!manifest && !opts.own && weighJson(Buffer.from(words), HEADER_WEIGHT).over) throw notAHeader()
      const said = JSON.parse(words)
      if (!manifest) {
        if (said?.format !== BUNDLE_FORMAT || !Array.isArray(said.manifest?.collections)) throw new Error(`not an ${BUNDLE_FORMAT} bundle`)
        manifest = opts.own ? said.manifest as BackupBundleManifest : boundedManifest(said.manifest)
        return
      }
      const name = String(said.$collection)
      if (name.length > NAME_LETTERS) throw notASection()
      if (sections.has(name)) throw new Error(`bundle failed verification: ${name}: in the bundle twice`)
      if (sections.size >= limits.sections) throw tooLarge('this backup holds more kinds of records than a restore reads')
      current = { count: 0, hash: createHash('sha256'), start: end + 1, end: end + 1 }
      sections.set(name, current)
      return
    }
    if (!current) return
    if (++rows > limits.rows) throw tooLarge(`this backup holds more than ${limits.rows} records, the most a restore reads`)
    if ((allValues += values) > limits.values) throw tooLarge('this backup holds more than a restore reads')
    current.count++
    current.end = end + 1
  }

  /** One piece, which begins at `written` of what is unpacked and stands on the disk already. */
  const piece = async (p: Buffer) => {
    const base = written - p.length
    // What of this piece is rows, and not hashed yet.
    let hashed = 0
    for (let i = 0; i < p.length; i++) {
      const c = p[i]
      if (inString) {
        if (escaped) escaped = false
        else if (c === BACKSLASH) escaped = true
        else if (c === QUOTE) inString = false
        // JSON has no newline inside a string: the row is broken, and its end is here all the same.
        if (c !== NEWLINE) continue
        inString = escaped = false
      }
      if (c === QUOTE) inString = true
      else if (c === COMMA || c === BRACKET || c === BRACE) values++
      else if (c === NEWLINE) {
        const at = base + i
        if (at - line > limits.rowBytes || values > limits.rowValues) throw tooLarge('this backup has a record larger than the database stores')
        if (!manifest && at - line > HEADER_BYTES) throw notAHeader()
        const from = line - base   // negative where the line began in a piece before
        const head = at > line && startsAsSection(p, from)
        if (head && at - line > SECTION_BYTES) throw notASection()
        const before = current
        await take(line, at, async () => (from >= 0 ? p.toString('utf8', from, i) : await textAt(line, at)), head)
        if (before && !head && at > line) before.hash.update(p.subarray(Math.max(hashed, from, 0), i + 1))
        hashed = i + 1
        line = at + 1
        values = 0
      }
    }
    if (!manifest && written - line > HEADER_BYTES) throw notAHeader()
    if (written - line > limits.rowBytes || values > limits.rowValues) throw tooLarge('this backup has a record larger than the database stores')
    // The rest is the beginning of a line. The caller keeps it back while it may still be a section's.
    if (current && hashed < p.length) current.hash.update(p.subarray(hashed))
  }
  const startsAsSection = (p: Buffer, from: number) => from >= 0 && p.subarray(from, from + SECTION.length).equals(SECTION)
  const textAt = async (from: number, end: number) => {
    const b = Buffer.allocUnsafe(end - from)
    await spool.read(b, 0, b.length, from)
    return b.toString('utf8')
  }

  let kept: Buffer = Buffer.alloc(0)
  const feed = async (p: Buffer, last: boolean) => {
    let all = kept.length ? Buffer.concat([kept, p]) : p
    kept = Buffer.alloc(0)
    if (!last) {
      // A section's line may stand across two pieces: the last line's beginning waits, up to one that is no section's.
      const start = all.lastIndexOf(NEWLINE) + 1
      const tail = all.subarray(start)
      const fresh = start > 0 || line === written
      if (fresh && (tail.length < SECTION.length || tail.subarray(0, SECTION.length).equals(SECTION))) {
        if (tail.length > SECTION_BYTES) throw notASection()
        kept = Buffer.from(tail)
        all = all.subarray(0, start)
      }
    }
    if (!all.length) return
    for (let done = 0; done < all.length;) done += (await spool.write(all, done, all.length - done, written + done)).bytesWritten
    written += all.length
    if (written > limits.bytes) throw tooLarge(`this backup unpacks to more than ${Math.floor(limits.bytes / MB)} MB of records, the most a restore reads`)
    if (written > room) throw tooLarge('this server has not the free disk space to unpack this backup')
    await piece(all)
  }

  for await (const p of unpacked(absolutePath, fileHash)) {
    await feed(p, false)
  }
  const sha256 = fileHash.digest('hex')
  if (opts.expectedSha && sha256 !== opts.expectedSha) throw new Error('bundle failed verification: bundle sha256 does not match the recorded value')
  await feed(Buffer.from(kept.length || line < written ? '\n' : ''), true)
  if (!manifest) throw new Error('the bundle has no header')
  const { problems } = manifestProblems(manifest, sections)
  if (problems.length) throw new Error(`bundle failed verification: ${problems.slice(0, 3).join('; ')}`)
  return { manifest, sha256, sections }
}
