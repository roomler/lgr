/**
 * The files of a fenced export on the disk (FR-20.84, #1690): put apart from it once, for the import, and the list of those that did
 * not fit it.
 *
 * - **Apart.** An export is one zstd stream, which can only be read from its start, and gigabytes of it take longer than a pass of the
 *   import. So its files are put into a folder beside it in one reading, and every pass takes them from there: by name, never by where
 *   a reading stood. A kill leaves whole files (written beside, then renamed) and no `whole` mark: the next reading keeps them.
 *   A power cut too: each file is on the disk itself before it has its name, and all of them before the folder has its mark. And none is
 *   put in its place before its size and hash are those the export says (`carried`): the folder is a copy, and is made again.
 *   The folder is named by the export's sha256, so what lies there is never of another export. A file is moved from it to its place,
 *   which takes no room and is never half a file. The import's end removes the folder.
 * - **What the export carries**, each file's path, size and sha256, is kept beside it when it arrives, so the room they need is asked for
 *   before the first of them is unpacked.
 * - **The list** of the files that stayed on the server lies beside the export, on the server and on lgrai.app alike. The export carries it.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { link, mkdir, open, readdir, readFile, rename, rm, stat, statfs, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { DocFile } from 'db/models'
import { normalizeStored, resolveStored, validateStored } from '../files/stored-path.js'
import { fencedFileOf, fencedLines } from './fenced-export.service.js'
import { fileSha256 } from './move-bundle.js'

/**
 * The disk's own part, which a test replaces: the free bytes where `dir` is, one write, which may take less than it was given, and what
 * a power cut must not take: the bytes of a file, and the names in a folder (Windows has no call for these).
 */
export const disk = {
  free: async (dir: string): Promise<number> => {
    const s = await statfs(dir)
    return s.bavail * s.bsize
  },
  write: async (fh: FileHandle, bytes: Uint8Array, at: number): Promise<number> => (await fh.write(bytes, 0, bytes.length, at)).bytesWritten,
  sync: (fh: FileHandle): Promise<void> => fh.datasync(),
  syncDir: async (dir: string): Promise<void> => {
    if (process.platform === 'win32') return
    const fh = await open(dir, 'r')
    try {
      await fh.sync()
    } finally {
      await fh.close()
    }
  },
}

/** The disk has no room for `bytes` more. */
export class NoRoomError extends Error {
  constructor(readonly bytes: number) {
    super(`the disk has no room for ${bytes} bytes`)
  }
}
export const isNoRoom = (e: any): boolean => e instanceof NoRoomError || e?.code === 'ENOSPC' || e?.code === 'EDQUOT'

/** ⚠ Every byte, or an error: on a full disk one write takes a part, and only the next one fails. */
export async function writeAll(fh: FileHandle, bytes: Uint8Array, at = 0): Promise<void> {
  for (let done = 0; done < bytes.length;) {
    const n = await disk.write(fh, bytes.subarray(done), at + done)
    if (!n) throw new NoRoomError(bytes.length - done)
    done += n
  }
}

/** A file whole or not at all, a power cut or not: written beside, on the disk, then renamed. */
async function writeWhole(path: string, bytes: Uint8Array): Promise<void> {
  const part = `${path}.${randomUUID()}.part`
  try {
    const fh = await open(part, 'w')
    try {
      await writeAll(fh, bytes)
      await disk.sync(fh)
    } finally {
      await fh.close()
    }
    await rename(part, path)
  } catch (e) {
    await rm(part, { force: true })
    throw e
  }
}

// ── The files put apart ───────────────────────────────────────────────────────────────────────

const WHOLE = 'whole'

/** The folder of the files of the export at `path`. */
export const apartDir = (path: string, sha256: string) => `${path}.${sha256.slice(0, 16)}.files`
/** Where the file of the stored path `rel` lies in it. */
export const apartFile = (dir: string, rel: string) => join(dir, createHash('sha256').update(rel).digest('hex'))

/** A file an export carries, as the export says it is. */
export interface CarriedFile { path: string; size: number; sha256: string }
/** The files put apart, and what each must be. */
export interface Apart { dir: string; carried: ReadonlyMap<string, CarriedFile> }

/** What a file's line says of it; its bytes are read only of a line written otherwise. */
function headOf(line: string): CarriedFile {
  const m = /^\{"path":"(?:[^"\\]|\\.)*","size":\d+,"sha256":"[0-9a-f]{64}"/.exec(line)
  const { path, size, sha256 } = JSON.parse(m ? `${m[0]}}` : line)
  return { path: validateStored(String(path)), size, sha256 }
}

const carriedPath = (path: string) => `${path}.carried.jsonl`
const linesOf = (rows: readonly unknown[]) => Buffer.from(rows.map(r => `${JSON.stringify(r)}\n`).join(''))
const rowsIn = async (path: string): Promise<any[]> => (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l))

/** Keeps what the export at `path` carries beside it, until its import is done. */
export async function keepCarried(path: string, files: readonly CarriedFile[]): Promise<void> {
  await writeWhole(carriedPath(path), linesOf(files))
}

/** What the export at `path` carries. One that arrived before this was kept is read for it once. */
async function carriedBy(path: string, ask: () => Promise<void>): Promise<Map<string, CarriedFile>> {
  if (!existsSync(carriedPath(path))) {
    const files: CarriedFile[] = []
    for await (const l of fencedLines(path, { files: true })) {
      await ask()
      files.push(headOf(l.line))
    }
    await keepCarried(path, files)
  }
  return new Map((await rowsIn(carriedPath(path))).map(f => [f.path, f]))
}

const statAt = (abs: string) => stat(abs).catch(() => { /* no file is there */ return null })
const sizeAt = async (abs: string): Promise<number | null> => (await statAt(abs))?.size ?? null

/** What lies at `abs` is that file: its size, and only then its bytes. */
const holds = async (abs: string, f: { size: number; sha256: string }): Promise<boolean> => (await sizeAt(abs)) === f.size && (await fileSha256(abs)) === f.sha256
/** Whether the file the export carries is in its place, byte for byte. */
export const inPlace = (f: CarriedFile, orgId: string): Promise<boolean> => holds(resolveStored(f.path, orgId), f)

/** What a disk takes for a file: whole blocks. */
const BLOCK = 4096
/** The room the files need that are neither apart nor in their place yet. */
async function roomFor(dir: string, carried: Iterable<CarriedFile>, orgId: string): Promise<number> {
  let bytes = 0
  for (const f of carried) {
    if ((await sizeAt(apartFile(dir, f.path))) !== f.size && (await sizeAt(resolveStored(f.path, orgId))) !== f.size) bytes += Math.ceil(f.size / BLOCK) * BLOCK
  }
  return bytes
}

/**
 * Puts the files of a received export apart, in one reading, however long; `ask` before each (it throws once another process has the
 * import), `done` with how many went by. One that is in its place already stays there alone. ⚠ The room is asked for before the first
 * one: a disk filled to its end refuses every other organisation's files too. One that fills all the same gets back what was put.
 */
export async function putApart(path: string, sha256: string, orgId: string, ask: () => Promise<void>, done: (files: number) => Promise<void>): Promise<Apart> {
  const dir = apartDir(path, sha256)
  let n = 0
  try {
    const carried = await carriedBy(path, ask)
    if (existsSync(join(dir, WHOLE))) return { dir, carried }
    const needs = await roomFor(dir, carried.values(), orgId)
    if (needs > await disk.free(dirname(path))) throw new NoRoomError(needs)
    await mkdir(dir, { recursive: true })
    for await (const l of fencedLines(path, { files: true })) {
      await ask()
      const head = headOf(l.line)
      // One of its size was whole before it had its name; its bytes are asked for when it is put in its place.
      if ((await sizeAt(apartFile(dir, head.path))) !== head.size && !(await inPlace(head, orgId))) {
        const f = fencedFileOf(l, orgId)
        await writeWhole(apartFile(dir, f.path), f.bytes)
      }
      await done(++n)
    }
    // ⚠ In this order: the mark says that every file is on the disk.
    await disk.syncDir(dir)
    await writeWhole(join(dir, WHOLE), new Uint8Array(0))
    await disk.syncDir(dir)
    return { dir, carried }
  } catch (e) {
    if (isNoRoom(e)) await rm(dir, { recursive: true, force: true })
    throw e
  }
}

/** A file put apart is not what the export carries: it is unpacked again, at the next pass. */
export class NotWholeError extends Error {
  constructor(path: string) {
    super(`${path} was not put apart whole: it is taken from the export again`)
  }
}

/**
 * Moves a file from where it was put apart to its place. False when a file stands there, which an upload can have put there since the
 * caller looked: it is never written over (#1797). ⚠ Only one that is what the export says, byte for byte.
 */
export async function intoPlace(apart: Apart, f: CarriedFile, orgId: string): Promise<boolean> {
  const from = apartFile(apart.dir, f.path)
  if (!(await holds(from, f))) {
    // The mark first: without it the next pass reads the export, and puts there what is missing.
    await rm(join(apart.dir, WHOLE), { force: true })
    await rm(from, { force: true })
    throw new NotWholeError(f.path)
  }
  const to = resolveStored(f.path, orgId)
  const made = await mkdir(dirname(to), { recursive: true })
  try {
    await link(from, to)
    await rm(from, { force: true })
  } catch (e: any) {
    if (e?.code === 'EEXIST') return false
    // A disk that knows no second name for a file.
    await rename(from, to)
  }
  // On the disk before the document's row says that it is there.
  await disk.syncDir(dirname(to))
  if (made) await disk.syncDir(dirname(made))
  return true
}

/** The import's end: what is left apart goes, of this export and of any other under its name. */
export async function dropApart(path: string): Promise<void> {
  if (!existsSync(dirname(path))) return
  await rm(carriedPath(path), { force: true })
  for (const f of await readdir(dirname(path))) if (f.startsWith(`${basename(path)}.`) && f.endsWith('.files')) await rm(join(dirname(path), f), { recursive: true, force: true })
}

// ── The files that did not fit ────────────────────────────────────────────────────────────────

/**
 * A file that stayed on the server, and the document whose it is: `docfiles` a document of Files, with its id and version, `files` an
 * earlier version or an attachment.
 */
export interface LeftOutFile { path: string; size: number; coll: string; name?: string; sha256?: string; id?: string; version?: number }

const listPath = (path: string) => `${path}.left-out.jsonl`

/** Keeps the list beside the export at `path`; none when every file fits. */
export async function keepLeftOut(path: string, files: readonly LeftOutFile[]): Promise<void> {
  if (files.length) await writeWhole(listPath(path), linesOf(files))
  else await rm(listPath(path), { force: true })
}

export const leftOutOf = async (path: string): Promise<LeftOutFile[]> => (existsSync(listPath(path)) ? rowsIn(listPath(path)) : [])

/** The list as an export carries it. ⚠ Each path is asked about on this disk later: only one of the organisation's own. */
export function leftOutIn(list: unknown, orgId: string): LeftOutFile[] {
  return (Array.isArray(list) ? list : []).map((f: any) => {
    const path = validateStored(String(f?.path ?? ''))
    if (path.split('/')[0] !== orgId) throw new Error(`a file outside the organisation's tree: ${path}`)
    return {
      path, size: Number(f.size) || 0, coll: String(f.coll).slice(0, 40), ...(typeof f.name === 'string' ? { name: f.name.slice(0, 200) } : {}),
      ...(/^[0-9a-f]{64}$/.test(f.sha256) ? { sha256: f.sha256 } : {}), ...(/^[0-9a-f]{24}$/.test(f.id) ? { id: f.id } : {}), ...(Number(f.version) ? { version: Number(f.version) } : {}),
    }
  })
}

/**
 * What lgrai.app has of a file that stayed on the server: `this` very file, an `older` version of its document, `another` (changed on
 * lgrai.app too), or `none`.
 */
export type Here = 'this' | 'older' | 'another' | 'none'

/** Hashes already made, by the file as it was then: a long list is asked for more than once. */
const hashes = new Map<string, string>()
async function sha256At(abs: string, size: number, mtimeMs: number): Promise<string> {
  const key = `${abs}|${size}|${mtimeMs}`
  if (hashes.size > 50_000) hashes.clear()
  if (!hashes.has(key)) hashes.set(key, await fileSha256(abs))
  return hashes.get(key)!
}

/** Each of these files with what lgrai.app has of it: read from its disk, as a row can be ahead of its file. A document is found by its id, wherever it lies now. */
export async function hereOf(files: readonly LeftOutFile[], orgId: string): Promise<Array<LeftOutFile & { here: Here }>> {
  const out: Array<LeftOutFile & { here: Here }> = []
  for (let i = 0; i < files.length; i += 500) {
    const some = files.slice(i, i + 500)
    const rows = await DocFile.find({ orgId, _id: { $in: some.flatMap(f => (f.coll === 'docfiles' && f.id ? [f.id] : [])) } }, { currentPath: 1, version: 1 }).lean()
    const byId = new Map(rows.map(r => [String(r._id), r]))
    for (const f of some) {
      const doc = f.id ? byId.get(f.id) : undefined
      const abs = resolveStored(normalizeStored(doc?.currentPath ?? f.path), orgId)
      const at = await statAt(abs)
      const here = !at ? 'none' : at.size === f.size && (!f.sha256 || await sha256At(abs, at.size, at.mtimeMs) === f.sha256) ? 'this' : doc && doc.version < (f.version ?? 0) ? 'older' : 'another'
      out.push({ ...f, here })
    }
  }
  return out
}
