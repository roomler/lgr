/**
 * FR-13.29/13.37 (#24) â€” the `full` variant's second half: the org's `docs/` bytes.
 *
 * âš  SERVER-ONLY. Reads and writes the uploads PV.
 *
 * A `data` bundle is Mongo rows. It restores the document INDEX and not one document: every
 * `DocFile` row comes back pointing at a PDF that is not there. FR-13.37 requires that to be
 * counted and stated rather than discovered, and FR-13.29 requires a variant that actually
 * carries the files â€” 3.2 MiB of rows against ~80 MB of PDFs today, ~68 MB against ~6.9 GB at
 * year 10 (Â§2.3), which is also why the two are separate artifacts and separate decisions.
 *
 * **Format** â€” the same NDJSON-under-zstd shape as the row bundle, one line per file:
 *
 *     {"format":"lgr-backup-files-1","orgId":"â€¦","createdAt":"â€¦"}   â† header
 *     {"path":"2026-09-03/Ñ„Ð°ÐºÑ‚ÑƒÑ€Ð°-1234.pdf","size":81234,"sha256":"â€¦","b64":"â€¦"}
 *     â€¦
 *
 * âš  Written and read as a STREAM, never as one buffer. The row bundle can be decompressed
 * whole because Â§2.3 caps it at ~68 MB after ten years; this one is projected at 6.9 GB, so
 * `readFile`-then-`split` is not a slower implementation of the same thing, it is an OOM with
 * a schedule. Base64 costs 33 % on the wire and is what keeps the container a line format
 * that `zstd -dc | head` can still be pointed at â€” the property Â§5.7 leans on when the
 * restoring party may not have this codebase.
 *
 * âš  Paths inside are RELATIVE to `<UPLOAD_DIR>/<orgId>/docs/`. `DocFile.currentPath` is
 * absolute (`doc-store.service.ts:28`), which is fine while the row and the byte live on the
 * same PV and is exactly wrong across a remap â€” see `restoreFilesSidecar`.
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, open, readdir, rename, stat, type FileHandle } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import zlib from 'node:zlib'
import { config } from 'config'
import { logger } from '../../logger/logger.js'
import { leftForDatabase, roomSaid, uploadsDisk } from './upload-disk.js'
import { MergePlaces, type Place } from './merge-places.js'
import { fileAt, isOwnName } from '../files/place-file.js'
import { flushToDisk, hasItsEnd, openPart, shaOf, statOrNull, writeZstdFile, type BeforeWriting, type PartFile } from './whole-file.js'

export const FILES_SIDECAR_FORMAT = 'lgr-backup-files-1'

/** `<UPLOAD_DIR>/<orgId>/docs` â€” the tree `doc-store.service.ts` writes into. */
export function orgDocsDir(orgId: string): string {
  return join(config.upload.dir, String(orgId), 'docs')
}

/**
 * FR-20.21 (P1-9): a sidecar of the org's WHOLE upload tree (`<UPLOAD_DIR>/<orgId>/`, `backups/`
 * aside). A master's backup has to carry every file, because nothing like mars's Layer-1 rsync of
 * the uploads PV exists for it. Its paths are relative to the org's directory, which is why it is a
 * format of its own: a reader that only knows `-1` refuses it rather than putting files under
 * `docs/` that never lived there.
 */
export const FILES_SIDECAR_FORMAT_ORG = 'lgr-backup-files-2'

/** `<UPLOAD_DIR>/<orgId>`: everything the org has uploaded, its own backups beside it. */
export function orgUploadDir(orgId: string): string {
  return join(config.upload.dir, String(orgId))
}

/** Never inside an org-rooted sidecar: the backups, which are what holds it. */
const NOT_UPLOADS = new Set(['backups'])

const WINDOWS = process.platform === 'win32'
/** Where `Backups` and `backups` are one directory. */
const CASE_FOLDS = WINDOWS || process.platform === 'darwin'

function plainSegment(s: string): boolean {
  if (!s || s === '.' || s === '..' || s.includes('\0')) return false
  // Windows reads `\` as a separator, `:` as a stream, and strips a trailing dot or space:
  // `backups./x` opens `backups\x` there.
  if (WINDOWS && (/[\\:<>"|?*]/.test(s) || /[. ]$/.test(s))) return false
  return true
}

/**
 * Where a sidecar entry restores to, or null when a restore refuses it.
 *
 * A sidecar is an operator-supplied file on the restore path, so its paths are judged, not trusted:
 * every segment must be a plain name, the result must resolve inside `root` (already resolved),
 * and nothing is ever restored INTO the backups, which could otherwise overwrite the very bundles a
 * later restore would need. ⚠ That last rule is judged on the RESOLVED path: read off the raw
 * string, `./backups/x` and (on Windows) `Backups/x` passed it.
 */
export function restoreTarget(root: string, path: string, wholeTree: boolean): string | null {
  const segments = path.split('/')
  if (!segments.every(plainSegment)) return null
  const target = resolve(root, ...segments)
  if (!target.startsWith(root + sep)) return null
  const top = relative(root, target).split(sep)[0]
  if (wholeTree && NOT_UPLOADS.has(CASE_FOLDS ? top.toLowerCase() : top)) return null
  return target
}

function unzstdStream() {
  const z: any = zlib
  if (typeof z.createZstdDecompress !== 'function') {
    throw new Error('zlib.createZstdDecompress is unavailable in this runtime')
  }
  return z.createZstdDecompress()
}

/** Every file under `docs/`, as paths relative to it, depth-first and sorted for determinism. */
async function walk(root: string, prefix = '', skipTop: Set<string> = new Set()): Promise<string[]> {
  let entries: any[]
  try {
    entries = await readdir(join(root, prefix), { withFileTypes: true })
  } catch {
    return []   // no docs/ tree at all is a legitimate state, not an error
  }
  const out: string[] = []
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!prefix && skipTop.has(e.name)) continue
    const rel = prefix ? join(prefix, e.name) : e.name
    if (e.isDirectory()) out.push(...await walk(root, rel))
    // #1812: a name of our own that a stopped server left is not packed, moved or counted. ⚠ But where it is the file's only name: it
    // can be all there is of a paper.
    else if (e.isFile() && (!isOwnName(e.name) || (await fileAt(join(root, rel)))?.names === 1)) out.push(rel)
  }
  return out
}

/** The files a sidecar packs: the whole upload tree but the backups, or `docs/`. */
async function filesToPack(orgId: string, wholeTree: boolean): Promise<Array<{ path: string; abs: string }>> {
  const root = wholeTree ? orgUploadDir(orgId) : orgDocsDir(orgId)
  return (await walk(root, '', wholeTree ? NOT_UPLOADS : new Set())).map(rel => ({ path: rel, abs: join(root, rel) }))
}

/** #1790: how much a sidecar would hold, and how much of it came or was changed after `since`. No file is read. */
export async function sizeToPack(orgId: string, wholeTree: boolean, since?: Date): Promise<{ all: number; changed: number }> {
  let all = 0
  let changed = 0
  for (const { abs } of await filesToPack(orgId, wholeTree)) {
    const s = await statOrNull(abs)
    if (!s) continue
    all += s.size
    // The change time too: a file that a restore or a move put there keeps the day it was written.
    if (since && Math.max(s.mtimeMs, s.ctimeMs) >= since.getTime()) changed += s.size
  }
  return { all, changed }
}

export interface BuiltFilesSidecar {
  filename: string
  path: string
  absolutePath: string
  bytes: number
  /** SHA-256 over the COMPRESSED sidecar, matching how `BuiltBundle.sha256` is defined. */
  sha256: string
  count: number
  /** Total uncompressed bytes of the files inside â€” what a restore will put back on the PV. */
  contentBytes: number
}

/**
 * Pack `<UPLOAD_DIR>/<orgId>/docs/` into one compressed sidecar next to the row bundle.
 *
 * `baseName` is the row bundle's filename without its extension, so the pair is obviously a
 * pair on an `ls` â€” an artifact whose partner is not identifiable is an artifact somebody
 * will eventually restore alone.
 */
export async function buildFilesSidecar(
  orgId: string,
  baseName: string,
  /**
   * `root: 'org'` packs the whole upload tree (FR-20.21, a master); `docs` is FR-13.29's scope.
   * `entries` packs exactly those files instead, each at its path under the org's tree, read from
   * wherever it lies (FR-20.71: a mirror's content store, by hash, for a re-seed).
   */
  opts: { subdir?: string; root?: 'docs' | 'org'; entries?: ReadonlyArray<{ path: string; abs: string }>; beforeWriting?: BeforeWriting; level?: number; mode?: number } = {},
): Promise<BuiltFilesSidecar> {
  const wholeTree = opts.root === 'org' || !!opts.entries
  const files = opts.entries ?? await filesToPack(orgId, wholeTree)

  const dir = join(config.upload.dir, String(orgId), 'backups', opts.subdir || '')
  await mkdir(dir, { recursive: true })
  const filename = `${baseName}.files.ndjson.zst`
  const absolutePath = join(dir, filename)

  let count = 0
  let contentBytes = 0
  async function* lines(): AsyncGenerator<Buffer> {
    yield Buffer.from(JSON.stringify({
      format: wholeTree ? FILES_SIDECAR_FORMAT_ORG : FILES_SIDECAR_FORMAT,
      orgId: String(orgId),
      createdAt: new Date().toISOString(),
    }) + '\n')
    for (const { path: rel, abs } of files) {
      let file: ReadFile
      try {
        file = await readForPacking(abs)
      } catch (e: any) {
        // A file that vanished between the walk and the read is a real event on a live PV
        // (retention, a concurrent delete). Recording it and continuing beats failing the whole
        // backup over one document.
        logger.warn({ orgId, file: rel, err: e?.message }, 'Backup: a docs file could not be read; skipping it')
        continue
      }
      try {
        // POSIX separators inside the artifact regardless of the host that wrote it — a bundle
        // taken on one platform must restore on another.
        yield Buffer.from(JSON.stringify({ path: rel.split(sep).join('/'), size: file.size, sha256: file.sha256 }).slice(0, -1) + ',"b64":"')
        const packed = createHash('sha256')
        for await (const piece of file.pieces()) {
          packed.update(piece)
          yield Buffer.from(piece.toString('base64'), 'latin1')
        }
        if (packed.digest('hex') !== file.sha256) throw new Error(`a file was changed while it was packed: ${rel}`)
        yield Buffer.from('"}\n')
      } finally {
        await file.close()
      }
      count++
      contentBytes += file.size
    }
  }

  const { bytes, sha256 } = await writeZstdFile(absolutePath, lines(), { level: opts.level ?? 19, mode: opts.mode, mayReplace: true, beforeWriting: opts.beforeWriting })

  logger.info({ orgId, count, bytes, contentBytes }, 'Backup files sidecar written')
  return {
    filename,
    path: join(String(orgId), 'backups', opts.subdir || '', filename),
    absolutePath,
    bytes,
    sha256,
    count,
    contentBytes,
  }
}

/** A file up to this size is read whole, and a line of a sidecar up to it is. A larger one is never whole in memory (#1744). */
const WHOLE_BYTES = 8 * 1024 * 1024
/** Each piece but the last is whole in base64: a multiple of three. */
const PIECE_BYTES = 768 * 1024

interface ReadFile { size: number; sha256: string; pieces(): AsyncGenerator<Buffer>; close(): Promise<void> }

/** A file, its size and its checksum, which its entry says before its content. A large one is read twice, through one handle. */
async function readForPacking(abs: string): Promise<ReadFile> {
  const file = await open(abs, 'r')
  try {
    if ((await file.stat()).size <= WHOLE_BYTES) {
      const content = await file.readFile()
      await file.close()
      return {
        size: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
        async *pieces() { yield content },
        async close() { /* it is closed already */ },
      }
    }
    const hash = createHash('sha256')
    let size = 0
    for await (const piece of filePieces(file, Infinity)) {
      hash.update(piece)
      size += piece.length
    }
    return { size, sha256: hash.digest('hex'), pieces: () => filePieces(file, size), close: () => file.close() }
  } catch (e) {
    await file.close().catch(() => { /* closed already */ })
    throw e
  }
}

/** A file's first `size` bytes, in pieces of {@link PIECE_BYTES}, each full but the last. */
async function* filePieces(file: FileHandle, size: number): AsyncGenerator<Buffer> {
  for (let at = 0; at < size;) {
    const piece = Buffer.allocUnsafe(Math.min(PIECE_BYTES, size - at))
    let held = 0
    while (held < piece.length) {
      const { bytesRead } = await file.read(piece, held, piece.length - held, at + held)
      if (!bytesRead) break
      held += bytesRead
    }
    if (held) yield piece.subarray(0, held)
    if (held < piece.length) return
    at += held
  }
}

/**
 * Split a byte stream into its lines, decoded as UTF-8.
 *
 * ⚠ One decoder for the whole stream. A chunk boundary can fall inside a multi-byte character,
 * and a path such as `фактура.pdf` is where it does: each chunk decoded on its own turned that
 * character into U+FFFD, and the restore wrote the file under a name nothing points at. Its
 * checksum covers the content, not the name, so nothing said so.
 */
export async function* splitLines(source: AsyncIterable<Buffer>): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8')
  let pending: string[] = []
  for await (const chunk of source) {
    const text = decoder.write(chunk)
    let start = 0
    let nl = text.indexOf('\n')
    while (nl !== -1) {
      pending.push(text.slice(start, nl))
      const line = pending.join('')
      pending = []
      if (line) yield line
      start = nl + 1
      nl = text.indexOf('\n', start)
    }
    // Only the new text is searched for a newline: a 50 MB document is one 67 MB line, and
    // re-scanning everything carried so far, chunk after chunk, made it quadratic.
    if (start < text.length) pending.push(text.slice(start))
  }
  const rest = pending.join('') + decoder.end()
  if (rest.trim()) yield rest
}

/**
 * A compressed sidecar's bytes as they unpack, without holding the whole thing.
 * `onCompressed` sees every byte read from the disk, so a checksum can be taken in the same pass.
 */
async function* unpackedSidecar(absolutePath: string, onCompressed?: (chunk: Buffer) => void): AsyncGenerator<Buffer> {
  const file = createReadStream(absolutePath)
  if (onCompressed) file.on('data', chunk => onCompressed(chunk as Buffer))
  const source = unzstdStream()
  // `pipe` does not forward a read error, and a decompressor waiting for input that never comes
  // would hold this loop for ever.
  file.on('error', (e: Error) => source.destroy(e))
  file.pipe(source)
  try {
    yield* source as AsyncIterable<Buffer>
  } finally {
    file.destroy()
    source.destroy()
  }
}

/** An entry as it was read back: what it says of itself, and what its content is. `content` is false where it has none. */
interface EntryRead { entry: any; content: boolean; size: number; sha256: string; /** Its content, unless it was too long to be held. */ held?: Buffer }

/** Takes the content of an entry too long to be held, as it passes. */
type Taker = (content: Buffer) => Promise<void>

const CONTENT = Buffer.from(',"b64":"')

/**
 * The entries of a sidecar, its header first, each read and none kept (#1744). Null for a line that is no entry. `takerOf` is asked for
 * each that is too long to be held, before its content is read; what it was given counts only once the entry has come, whole.
 */
async function* readEntries(source: AsyncIterable<Buffer>, takerOf?: (entry: any) => Promise<Taker | undefined>): AsyncGenerator<EntryRead | null> {
  let line: Buffer[] = []
  let held = 0
  let large: LargeEntry | undefined
  let taker: Taker | undefined
  const ended = (): EntryRead | null | undefined => {
    const read = large ? large.end() : held ? wholeEntry(Buffer.concat(line).toString('utf8')) : undefined
    line = []
    held = 0
    large = undefined
    taker = undefined
    return read
  }
  for await (const chunk of source) {
    for (let at = 0; at < chunk.length;) {
      const newline = chunk.indexOf(0x0a, at)
      const piece = chunk.subarray(at, newline === -1 ? chunk.length : newline)
      if (large) {
        const content = large.take(piece)
        if (content.length) await taker?.(content)
      } else {
        // A copy: a line cut by the chunk's end must not hold the whole chunk.
        line.push(Buffer.from(piece))
        held += piece.length
        if (held > WHOLE_BYTES) {
          large = new LargeEntry()
          const content = large.begin(Buffer.concat(line))
          line = []
          if (large.entry) taker = await takerOf?.(large.entry)
          await taker?.(content)
        }
      }
      if (newline === -1) break
      at = newline + 1
      const read = ended()
      if (read !== undefined) yield read
    }
  }
  const last = ended()
  if (last !== undefined) yield last
}

function wholeEntry(text: string): EntryRead | null {
  let entry: any
  try {
    entry = JSON.parse(text)
  } catch {
    return null
  }
  const content = Buffer.from(typeof entry?.b64 === 'string' ? entry.b64 : '', 'base64')
  return { entry, content: typeof entry?.b64 === 'string', size: content.length, sha256: createHash('sha256').update(content).digest('hex'), held: content }
}

/** An entry too long to be held: its content, which `buildFilesSidecar` writes last, is decoded as it passes. */
class LargeEntry {
  /** What it says of itself before its content; null where that is not an entry's. */
  entry: any = null
  private readonly hash = createHash('sha256')
  private size = 0
  /** Letters of a group of four that is not whole yet. */
  private rest = ''
  private closed = false
  private after = ''

  /** Its first letters, up to where it was seen to be too long. Answers, as `take` does, with the content they hold. */
  begin(start: Buffer): Buffer {
    // A quote inside a text is written \", so these letters stand nowhere else in a line.
    const at = start.indexOf(CONTENT)
    if (at === -1) return NOTHING
    try {
      this.entry = JSON.parse(start.toString('utf8', 0, at) + '}')
    } catch {
      return NOTHING
    }
    return this.take(start.subarray(at + CONTENT.length))
  }

  take(piece: Buffer): Buffer {
    if (!this.entry) return NOTHING
    let content = NOTHING
    if (!this.closed) {
      const quote = piece.indexOf(0x22)
      const letters = this.rest + piece.toString('latin1', 0, quote === -1 ? piece.length : quote)
      const whole = quote === -1 ? letters.length - (letters.length % 4) : letters.length
      content = Buffer.from(letters.slice(0, whole), 'base64')
      this.hash.update(content)
      this.size += content.length
      this.rest = letters.slice(whole)
      if (quote === -1) return content
      this.closed = true
      piece = piece.subarray(quote + 1)
    }
    if (this.after.length < 2) this.after += piece.toString('latin1', 0, 2)
    return content
  }

  end(): EntryRead | null {
    if (!this.entry || !this.closed || this.after !== '}') return null
    return { entry: this.entry, content: true, size: this.size, sha256: this.hash.digest('hex') }
  }
}
const NOTHING = Buffer.alloc(0)

/** The checksums of the papers that the archive of a year at a path holds whole. None where no archive is. */
export type PapersIn = (unit: string) => Promise<ReadonlySet<string>>

/**
 * #1812: what the archives of years hold, each read once, however many documents ask. An archive that is on the disk says nothing yet: it can
 * be damaged, or packed again without a paper. One that does not read to its end counts as holding none: a merge then brings the papers a
 * backup has beside it, which costs their room and nothing else.
 */
export function papersOnce(): PapersIn {
  const read = new Map<string, Promise<ReadonlySet<string>>>()
  return async unit => {
    const at = await statOrNull(unit)
    if (!at?.isFile()) return new Set()
    // By the file as it is: one that comes back in the middle of a restore is another.
    const key = `${unit}|${at.size}|${at.mtimeMs}|${at.ino}`
    const papers = read.get(key) ?? papersOf(unit)
    read.set(key, papers)
    return papers
  }
}

async function papersOf(unit: string): Promise<ReadonlySet<string>> {
  const papers = new Set<string>()
  try {
    for await (const read of readEntries(unpackedSidecar(unit))) if (read?.size && read.sha256 === read.entry?.sha256) papers.add(read.sha256)
    return papers
  } catch (e: any) {
    logger.warn({ unit, err: e?.message }, 'Restore: the archive of a year does not read back; its documents count as without their files')
    return new Set()
  }
}

export interface FilesRestoreResult {
  written: number
  bytes: number
  /** FR-13.37 â€” files whose bytes did not match the checksum recorded when they were packed. */
  checksumFailures: string[]
  /** Entries refused for naming outside the org's own `docs/` tree. */
  refused: string[]
  /** #1812: those of `checksumFailures` that were not written, because a file stands where they belong. It stays. */
  damagedLeft: string[]
  /** Files that did not come because a folder stands where they belong, or a file where their folder does (#1790). The others came. */
  blocked: string[]
  /** `onlyMissing`: how many did not come, because where they lay another file is, or a row says that another should be. */
  left: number
  /** `onlyMissing`: how many of `written` got a name of their own, because another file has theirs. Their rows name it. */
  ownName: number
  /** #1812: how many of `replaces` were written over. */
  replaced: number
  /** How many entries were gone through, whatever became of each. What a failure throws says it too (`filesSoFar`). */
  done: number
  /** Lines that are no entry, and so name no file. */
  unreadable: number
  /** The bundle has no end (`hasItsEnd`): what stood after the cut did not come, and nothing here can say what that was. */
  cut: boolean
}

export interface FilesRestoreOptions {
  /**
   * B31 (K7), passed by every move to a server, the plain one and the take-over: before an entry is written over a file
   * that holds OTHER bytes, that file is kept in this folder at its path under the org's upload tree. A kept file is
   * written once and whole, before the entry (`keepIfDiffering`), and never replaced; equal bytes are not kept. The
   * move's record says how many the folder holds, its failed record too. The re-seed does the
   * same (#1804). Without it a restore overwrites: a Replace, whose safety copy has what it writes over.
   */
  keepDiffering?: string
  /** #1804: only adds: what stands is never written over, and each file goes where the row of its bytes says (`merge-places.ts`). A merge, and the files bundle a role-holder uploaded. */
  onlyMissing?: boolean
  /** `assertRoomForFiles` was asked already, before the restore wrote anything at all. */
  roomAsked?: boolean
  /** #1812: the files here whose other bytes a Replace writes over (`assertRoomForFiles`), to count those it did. */
  replaces?: ReadonlySet<string>
  /** The archives of years that this restore has read already (`papersOnce`). */
  papers?: PapersIn
}

/**
 * K7a: the name a kept file's bytes are first written under, at the top of the folder that keeps them. It is `backups`,
 * the one name at the top of the org's tree that no restore writes (`NOT_UPLOADS`; a `docs/` sidecar writes under
 * `docs`), so no kept file can have it. One that a stop left is no kept file, and the next copy writes over it.
 */
export const KEEPING_FILE = 'backups'

/** Whether a folder stands where a file is to come, or a file where one of its folders is. */
async function inTheWay(target: string): Promise<boolean> {
  if ((await statOrNull(target))?.isDirectory()) return true
  for (let dir = dirname(target); dir !== dirname(dir); dir = dirname(dir)) {
    const there = await statOrNull(dir)
    if (there) return !there.isDirectory()
  }
  return false
}

/**
 * K7a: the file at `target` kept at `rel` in `keepRoot` when it holds other bytes than what `comes`, written once and
 * whole before the target is: copied under `KEEPING_FILE`, flushed, renamed to its kept name, and its folders up to
 * `keepRoot` flushed. A kept file that exists is left as it is, never replaced. When the target held other bytes before
 * the first write to its path, its kept file was made then and holds this server's bytes, whatever a stop later left in
 * the target. Since #1744 a stop leaves the target as it was or as it is to be. One that a stop of an older release cut
 * short differs from what comes, and is kept here as one more file.
 */
async function keepIfDiffering(target: string, comes: { size: number; sha256: string }, keepRoot: string, rel: string): Promise<void> {
  const keepAt = join(keepRoot, rel)
  if (await statOrNull(keepAt)) return
  const held = await statOrNull(target)
  if (!held || (held.size === comes.size && (await shaOf(target)) === comes.sha256)) return
  const keeping = join(keepRoot, KEEPING_FILE)
  await mkdir(dirname(keepAt), { recursive: true })
  await copyFile(target, keeping)
  await flushToDisk(keeping)
  await rename(keeping, keepAt)
  for (let dir = dirname(keepAt); ; dir = dirname(dir)) {
    await flushToDisk(dir, true)
    if (dir === keepRoot || dir === dirname(dir)) break
  }
}

/**
 * Put a sidecar's files back under `<UPLOAD_DIR>/<targetOrgId>/docs/`, verifying each one.
 *
 * âš  `targetOrgId`, not the sidecar's own `orgId`. On a remap (FR-13.32) the bytes belong to
 * the org being restored INTO, and writing them under the origin's id would reproduce the
 * exact hazard remap exists to prevent one directory down: files that exist, are backed up
 * forever, and are reachable from nothing.
 *
 * âš  Every entry's path is re-checked against the target root before it is opened. The sidecar
 * is an operator-supplied file on the restore path â€” `../../` inside one is a plausible way
 * to write anywhere the pod can reach, and "we wrote this format ourselves" is not a property
 * of the file in front of us.
 *
 * FR-13.37: a checksum mismatch is REPORTED, not thrown. The operator needs the list of files
 * that came back wrong, which means the rest of them have to come back first.
 *
 * ⚠ #1744: no file is held whole, and each has its name only once all of it has come: until then it is a `.part` in the
 * organisation's `backups/`, where a backup does not pack it, a person does not see it and `pruneUploads` takes what a dead server
 * left. So a restore that is cut leaves each file as it was or as it is to be, and the next one ends it.
 */
export async function restoreFilesSidecar(
  absolutePath: string,
  targetOrgId: string,
  opts: FilesRestoreOptions = {},
): Promise<FilesRestoreResult> {
  // #1812: a move's room is for the files it keeps, too.
  if (!opts.roomAsked) await assertRoomForFiles(absolutePath, targetOrgId, { onlyMissing: opts.onlyMissing, keepsReplaced: !!opts.keepDiffering, keptIn: opts.keepDiffering })
  let roots: FilesRoot | undefined
  const res: FilesRestoreResult = { written: 0, bytes: 0, checksumFailures: [], refused: [], damagedLeft: [], blocked: [], left: 0, ownName: 0, replaced: 0, done: 0, unreadable: 0, cut: !(await hasItsEnd(absolutePath)) }
  const keepRoot = opts.keepDiffering ? resolve(opts.keepDiffering) : undefined
  const partsDir = join(orgUploadDir(targetOrgId), 'backups')
  await mkdir(partsDir, { recursive: true })

  let places: MergePlaces | undefined
  const org = resolve(orgUploadDir(targetOrgId))
  /** Where an entry goes, or null where it does not: refused, here already, or left as it is. */
  const placeOf = async (entry: any, read?: EntryRead): Promise<{ target: string; place?: Place } | null> => {
    const target = typeof entry?.path === 'string' ? restoreTarget(roots!.root, entry.path, roots!.wholeTree) : null
    if (!target) {
      res.refused.push(String(entry?.path || '(nameless entry)'))
      return null
    }
    if (await inTheWay(target)) {
      res.blocked.push(entry.path)
      return null
    }
    if (!opts.onlyMissing) return { target }
    // Read once the rows are in, and of an organisation's whole folder, whatever the bundle holds.
    places ??= await MergePlaces.of(targetOrgId, path => restoreTarget(org, path, true), opts.papers ?? papersOnce())
    const place = await places.decide(target, comesOf(entry, read))
    if (place === 'left') res.left++
    if (typeof place === 'string') return null
    if (place.first !== target && await inTheWay(place.first)) {
      res.blocked.push(entry.path)
      return null
    }
    return { target: place.first, place }
  }

  let coming: { target: string; place?: Place; part: PartFile } | undefined
  const begun = async (to: { target: string; place?: Place }) => (coming = { ...to, part: await openPart(partsDir) }).part
  const take = async (read: EntryRead | null): Promise<void> => {
    if (!read) {
      await coming?.part.drop()
      coming = undefined
      res.unreadable++
      return
    }
    const { entry } = read
    if (!roots) {
      roots = rootOf(entry, targetOrgId)
      return
    }
    if (read.held) {
      if (!read.content) {
        res.refused.push(String(entry?.path || '(nameless entry)'))
        return
      }
      const target = await placeOf(entry, read)
      if (target) await (await begun(target)).write(read.held)
    }
    if (!coming) return
    const { target, place, part } = coming
    const damaged = !!entry.sha256 && read.sha256 !== entry.sha256
    if (damaged) {
      // Written where nothing is: a corrupted document is still evidence, and withholding it turns a
      // reported problem into a missing file nobody can chase. The list is the point.
      res.checksumFailures.push(entry.path)
      // #1812: never over a file that stands: that one may be the good one. A move and a re-seed keep it first, and begin again.
      if (place ? !place.free : !keepRoot && (await statOrNull(target))) {
        await part.drop()
        coming = undefined
        res.damagedLeft.push(entry.path)
        return
      }
    }
    if (place) {
      // On the disk before it has its name, unless a row says what belongs there: then the next restore sees a half one for what it is.
      const at = await part.whole(!read.held || !place.free || !place.rows.length)
      const how = await places!.put(at, place, comesOf(entry, read))
      await part.drop()
      coming = undefined
      if (how === 'left') res.left++
      if (how === 'own') res.ownName++
      if (how === 'put' || how === 'own') {
        res.written++
        res.bytes += read.size
      }
      return
    }
    await mkdir(dirname(target), { recursive: true })
    if (keepRoot) await keepIfDiffering(target, read, keepRoot, relative(org, target))
    // On the disk before it has its name, where it is large.
    await part.become(target, !read.held)
    coming = undefined
    if (opts.replaces?.has(target)) res.replaced++
    res.written++
    res.bytes += read.size
  }
  try {
    const entries = readEntries(unpackedSidecar(absolutePath), async entry => {
      const target = roots && (await placeOf(entry))
      return target ? (await begun(target)).write : undefined
    })
    for await (const read of entries) {
      const header = !roots
      await take(read)
      if (!header) res.done++
    }
  } catch (e) {
    throw Object.assign(e as Error, { filesSoFar: res })
  } finally {
    await coming?.part.drop()
  }
  return res
}

/** What an entry says it is; an entry that does not say it is what was read of it. */
const comesOf = (entry: any, read?: EntryRead) => ({ size: typeof entry.size === 'number' ? entry.size : read?.size, sha256: String(entry.sha256 || read?.sha256 || '') })

interface FilesRoot { root: string; wholeTree: boolean }

/** Where a sidecar's files go. Its format names the root (FR-20.21): `-1` holds `docs/`, `-2` the whole upload tree. */
function rootOf(header: any, orgId: string): FilesRoot {
  if (header?.format === FILES_SIDECAR_FORMAT_ORG) return { root: resolve(orgUploadDir(orgId)), wholeTree: true }
  if (header?.format === FILES_SIDECAR_FORMAT) return { root: resolve(orgDocsDir(orgId)), wholeTree: false }
  throw new Error(`not a ${FILES_SIDECAR_FORMAT} or ${FILES_SIDECAR_FORMAT_ORG} sidecar`)
}

/** What an entry says of itself is a path, a size and a checksum. */
const HEAD_BYTES = 64 * 1024

/** What each line of a sidecar says before its content, and how many bytes that content has: nothing of it is decoded, so this is quick. */
async function* headsOf(source: AsyncIterable<Buffer>): AsyncGenerator<{ entry: any; bytes: number }> {
  let head: Buffer[] = []
  let held = 0
  let length = 0
  const ended = () => {
    const text = Buffer.concat(head)
    const at = text.indexOf(CONTENT)
    let entry: any = null
    try {
      entry = JSON.parse(at === -1 ? text.toString('utf8') : text.toString('utf8', 0, at) + '}')
    } catch { /* it names no file */ }
    const bytes = at === -1 ? 0 : Math.max(0, Math.floor((length - at - CONTENT.length - 2) * 3 / 4))
    head = []
    held = length = 0
    return { entry, bytes }
  }
  for await (const chunk of source) {
    for (let at = 0; at < chunk.length;) {
      const newline = chunk.indexOf(0x0a, at)
      const piece = chunk.subarray(at, newline === -1 ? chunk.length : newline)
      if (held < HEAD_BYTES) {
        head.push(Buffer.from(piece.subarray(0, HEAD_BYTES - held)))
        held += Math.min(piece.length, HEAD_BYTES - held)
      }
      length += piece.length
      if (newline === -1) break
      at = newline + 1
      if (length) yield ended()
    }
  }
  if (length) yield ended()
}

/**
 * Throws, in words, where the disk has no room for the files of a bundle (#1744): asked before anything is written. A file that is
 * there already takes only what it grows by, and the largest is there twice for a moment; where files are only added, one of another
 * size can need all of it, under a name of its own. `besides`: what the restore writes on that disk before them.
 *
 * `keepsReplaced`: answers with the files here whose other bytes the bundle's replace (#1804), which the restore keeps first. `keptIn`: where
 * a move keeps them; one that an earlier round put there needs no more room. `files`: how many entries the bundle has, where it was read.
 */
export async function assertRoomForFiles(absolutePath: string, targetOrgId: string, opts: { onlyMissing?: boolean; besides?: number; keepsReplaced?: boolean; keptIn?: string } = {}): Promise<{ replaced: Array<{ path: string; abs: string }>; files?: number }> {
  const replaced: Array<{ path: string; abs: string }> = []
  const free = await uploadsDisk.free()
  if (free === Infinity && !opts.keepsReplaced) return { replaced }
  let files = 0
  const org = resolve(orgUploadDir(targetOrgId))
  let roots: FilesRoot | undefined
  let grows = 0
  let largest = 0
  for await (const { entry, bytes } of headsOf(unpackedSidecar(absolutePath))) {
    if (!roots) {
      roots = rootOf(entry, targetOrgId)
      continue
    }
    files++
    const target = typeof entry?.path === 'string' ? restoreTarget(roots.root, entry.path, roots.wholeTree) : null
    const there = target ? await statOrNull(target) : null
    if (!target || (there && opts.onlyMissing && there.size === entry.size)) continue
    if (there?.isFile() && opts.keepsReplaced && (there.size !== entry.size || (await shaOf(target)) !== entry.sha256)) {
      const path = relative(org, target).split(sep).join('/')
      replaced.push({ path, abs: target })
      if (!opts.keptIn || !(await statOrNull(join(opts.keptIn, path)))) grows += there.size
    }
    grows += opts.onlyMissing ? bytes : Math.max(0, bytes - (there ? there.size : 0))
    largest = Math.max(largest, bytes)
  }
  const room = { needBytes: grows + largest + (opts.besides ?? 0), freeBytes: free, floorBytes: await leftForDatabase() }
  if (free !== Infinity && room.needBytes > free - room.floorBytes) {
    throw Object.assign(new Error(`the files of this backup need ${roomSaid(room)}`), { code: 'restore_files_no_room', room })
  }
  return { replaced, files }
}

/** What a files bundle says of itself in its first line, or null where that line is none of ours. */
function headerOf(line: string): { orgId?: unknown } | null {
  try {
    const said = JSON.parse(line)
    return typeof said?.format === 'string' ? said : null
  } catch {
    return null
  }
}

/**
 * #1744: throws, in words, for an uploaded files bundle that a restore does not read: one of another organisation than its backup's, or
 * one that unpacks to more than half of the free disk, whatever it says of itself. Nothing of it is kept in memory.
 */
export async function assertUploadedSidecar(absolutePath: string, orgId: string, mayTake?: number): Promise<void> {
  const room = mayTake ?? await uploadsDisk.free() / 2
  let head: Buffer | undefined = Buffer.alloc(0)
  let all = 0
  for await (const chunk of unpackedSidecar(absolutePath)) {
    if ((all += chunk.length) > room) throw Object.assign(new Error('its files need more room than this server has free'), { code: 'restore_files_no_room' })
    if (!head) continue
    const first = chunk.indexOf(0x0a)
    head = Buffer.concat([head, first === -1 ? chunk : chunk.subarray(0, first)])
    if (first === -1 && head.length <= HEAD_BYTES) continue
    const said = headerOf(head.toString('utf8'))
    if (!said) throw new Error('it is no files bundle')
    if (String(said.orgId) !== orgId) throw new Error('it is of another organisation than the backup')
    head = undefined
  }
  if (head) throw new Error('it is no files bundle')
}

export interface FilesVerifyResult {
  ok: boolean
  /** The compressed bytes on disk hash to the value recorded when they were written. */
  sha256Ok: boolean
  count: number
  contentBytes: number
  problems: string[]
}

/**
 * Read a sidecar back the way a restore would, writing nothing. FR-20.21 asks for a master's
 * backup "restore-verified as FR-13 does it", which FR-13 does for the rows with `verifyBundle`
 * and did for nothing else. On a master this artifact is the ONLY copy of the uploads.
 *
 * Every entry must decode, match its size and checksum, and name a path the restore accepts. The
 * entries must number what the writer counted, and the bytes on disk must hash to what was
 * recorded. One pass, streamed: at 6.9 GB a second read is a second hour on a shop PC's disk.
 */
export async function verifyFilesSidecar(
  absolutePath: string,
  expected: { sha256?: string; count?: number } = {},
): Promise<FilesVerifyResult> {
  const res: FilesVerifyResult = { ok: false, sha256Ok: false, count: 0, contentBytes: 0, problems: [] }
  const onDisk = createHash('sha256')
  // Only the shape of each path matters, so it is judged against a root nothing is written to.
  const root = resolve(config.upload.dir, '.verify')
  let wholeTree: boolean | undefined
  try {
    for await (const read of readEntries(unpackedSidecar(absolutePath, chunk => onDisk.update(chunk)))) {
      if (!read) {
        res.problems.push('an unparseable line')
        continue
      }
      const { entry } = read
      if (wholeTree === undefined) {
        if (entry?.format === FILES_SIDECAR_FORMAT_ORG) wholeTree = true
        else if (entry?.format === FILES_SIDECAR_FORMAT) wholeTree = false
        else {
          res.problems.push(`unknown format: ${entry?.format}`)
          return res
        }
        continue
      }
      const path = typeof entry?.path === 'string' ? entry.path : ''
      if (!path || !read.content) {
        res.problems.push(`${path || '(nameless entry)'}: no content`)
        continue
      }
      if (!restoreTarget(root, path, wholeTree)) {
        res.problems.push(`${path}: a restore would refuse this path`)
        continue
      }
      if (read.size !== entry.size || read.sha256 !== entry.sha256) {
        res.problems.push(`${path}: does not match its checksum`)
      }
      res.count++
      res.contentBytes += read.size
    }
  } catch (e: any) {
    res.problems.push(`does not read back: ${e?.message || e}`)
    return res
  }

  if (wholeTree === undefined) {
    res.problems.push('the sidecar has no header')
    return res
  }
  res.sha256Ok = !expected.sha256 || onDisk.digest('hex') === expected.sha256
  if (!res.sha256Ok) {
    // Reported alone, as `verifyBundle` does: if the artifact changed, nothing inside it is
    // evidence of anything.
    res.problems = ['the sidecar sha256 does not match the recorded value']
    return res
  }
  if (expected.count !== undefined && res.count !== expected.count) {
    res.problems.push(`${res.count} files read back, ${expected.count} written`)
  }
  res.ok = res.problems.length === 0
  return res
}

/** Whether a sidecar exists and how big it is, for a report that has to mention it. */
export async function sidecarStat(absolutePath: string): Promise<{ bytes: number } | null> {
  try {
    const s = await stat(absolutePath)
    return { bytes: s.size }
  } catch {
    return null
  }
}
