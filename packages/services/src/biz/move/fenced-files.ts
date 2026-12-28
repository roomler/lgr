/**
 * The files of a fenced export on the disk (FR-20.84, #1690): put apart from it once, for the import, and the list of those that did
 * not fit it.
 *
 * - **Apart.** An export is one zstd stream, which can only be read from its start, and gigabytes of it take longer than a pass of the
 *   import. So its files are put into a folder beside it in one reading, and every pass takes them from there: by name, never by where
 *   a reading stood. A kill leaves whole files (written beside, then renamed) and no `whole` mark: the next reading keeps them.
 *   The folder is named by the export's sha256, so what lies there is never of another export. A file is moved from it to its place,
 *   which takes no room and is never half a file. The import's end removes the folder.
 * - **The list** of the files that stayed on the server lies beside the export, on the server and on lgrai.app alike. The export carries it.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm, stat, statfs, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { normalizeStored, resolveStored, validateStored } from '../files/stored-path.js'
import { fencedFileOf, fencedLines } from './fenced-export.service.js'
import { fileSha256 } from './move-bundle.js'

/** The disk's own part, which a test replaces: the free bytes where `dir` is, and one write, which may take less than it was given. */
export const disk = {
  free: async (dir: string): Promise<number> => {
    const s = await statfs(dir)
    return s.bavail * s.bsize
  },
  write: async (fh: FileHandle, bytes: Uint8Array, at: number): Promise<number> => (await fh.write(bytes, 0, bytes.length, at)).bytesWritten,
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

/** A file whole or not at all: written beside, then renamed. */
async function writeWhole(path: string, bytes: Uint8Array): Promise<void> {
  const part = `${path}.${randomUUID()}.part`
  try {
    const fh = await open(part, 'w')
    try {
      await writeAll(fh, bytes)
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

/** What a file's line says of it before its bytes; null for one written otherwise. */
function headOf(line: string): { path: string; size: number; sha256: string } | null {
  const m = /^\{"path":"(?:[^"\\]|\\.)*","size":\d+,"sha256":"[0-9a-f]{64}"/.exec(line)
  return m ? JSON.parse(`${m[0]}}`) : null
}

/** The file is in its place already, as the export has it. */
async function inPlace(rel: string, orgId: string, f: { size: number; sha256: string }): Promise<boolean> {
  const abs = resolveStored(rel, orgId)
  return existsSync(abs) && (await stat(abs)).size === f.size && (await fileSha256(abs)) === f.sha256
}

/**
 * Puts the files of a received export apart, in one reading, however long; `ask` before each (it throws once another process has the
 * import), `done` with how many went by. One that is in its place already stays there alone. A disk without room gets back what was put.
 */
export async function putApart(path: string, sha256: string, orgId: string, ask: () => Promise<void>, done: (files: number) => Promise<void>): Promise<string> {
  const dir = apartDir(path, sha256)
  if (existsSync(join(dir, WHOLE))) return dir
  let n = 0
  try {
    await mkdir(dir, { recursive: true })
    for await (const l of fencedLines(path, { files: true })) {
      await ask()
      const head = headOf(l.line)
      const rel = head && validateStored(head.path)
      if (!rel || !(existsSync(apartFile(dir, rel)) || await inPlace(rel, orgId, head))) {
        const f = fencedFileOf(l, orgId)
        await writeWhole(apartFile(dir, f.path), f.bytes)
      }
      await done(++n)
    }
    await writeWhole(join(dir, WHOLE), new Uint8Array(0))
  } catch (e) {
    if (isNoRoom(e)) await rm(dir, { recursive: true, force: true })
    throw e
  }
  return dir
}

/** The import's end: what is left apart goes, of this export and of any other under its name. */
export async function dropApart(path: string): Promise<void> {
  if (!existsSync(dirname(path))) return
  for (const f of await readdir(dirname(path))) if (f.startsWith(`${basename(path)}.`) && f.endsWith('.files')) await rm(join(dirname(path), f), { recursive: true, force: true })
}

// ── The files that did not fit ────────────────────────────────────────────────────────────────

/** A file that stayed on the server, and the document whose it is: `docfiles` a document of Files, `files` an earlier version or an attachment. */
export interface LeftOutFile { path: string; size: number; coll: string; name?: string }

const listPath = (path: string) => `${path}.left-out.jsonl`

/** Keeps the list beside the export at `path`; none when every file fits. */
export async function keepLeftOut(path: string, files: readonly LeftOutFile[]): Promise<void> {
  if (files.length) await writeWhole(listPath(path), Buffer.from(files.map(f => `${JSON.stringify(f)}\n`).join('')))
  else await rm(listPath(path), { force: true })
}

export async function leftOutOf(path: string): Promise<LeftOutFile[]> {
  if (!existsSync(listPath(path))) return []
  return (await readFile(listPath(path), 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l))
}

/** The list as an export carries it. ⚠ Each path is asked about on this disk later: only one of the organisation's own. */
export function leftOutIn(list: unknown, orgId: string): LeftOutFile[] {
  return (Array.isArray(list) ? list : []).map((f: any) => {
    const path = validateStored(String(f?.path ?? ''))
    if (path.split('/')[0] !== orgId) throw new Error(`a file outside the organisation's tree: ${path}`)
    return { path, size: Number(f.size) || 0, coll: String(f.coll).slice(0, 40), ...(typeof f.name === 'string' ? { name: f.name.slice(0, 200) } : {}) }
  })
}

/** Whether the organisation's file is on this disk. */
export const isHere = (stored: string, orgId: string) => existsSync(resolveStored(normalizeStored(stored), orgId))
