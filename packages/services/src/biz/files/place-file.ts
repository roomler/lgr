/**
 * Putting a file where none stands (#1766, #1797). Two papers often have one name (`scan.pdf`, as a scanner calls them), and two people,
 * or two pods, can store at the same moment: a rename or a plain write onto a name leaves the bytes of one under the row of the other.
 *
 * ⚠ Whatever moves or writes a stored file goes through here, and names it in its row only as what it is told here. A document's file, which
 * a reading and an upload can move at the same moment, goes through `settle-file.ts` too.
 */
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, link, mkdir, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { stampedUploadPath } from './safe-path.js'

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException)?.code

/** Which file a name means: the same for each of its names, and for no other file. Null when nothing is there. */
export async function fileAt(path: string): Promise<{ id: string; names: number } | null> {
  try {
    const s = await stat(path, { bigint: true })
    if (!s.isFile()) throw new Error(`${path} is no file`)
    return { id: `${s.dev}:${s.ino}`, names: Number(s.nlink) }
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return null
    throw e
  }
}

/**
 * Gives the file at `from`, which is `id`, the name `to` as well, where none stands: which file has that name now. Null when one stood
 * there: it is never written over.
 */
export async function nameToo(from: string, id: string, to: string): Promise<string | null> {
  try {
    await link(from, to)
    return id
  } catch (e) {
    if (codeOf(e) === 'EEXIST') return null
    if (codeOf(e) === 'ENOENT') throw e
  }
  // A disk that knows no second name for a file (exFAT, some network shares).
  try {
    await copyFile(from, to, constants.COPYFILE_EXCL)
    return (await fileAt(to))?.id ?? null
  } catch (e) {
    if (codeOf(e) === 'EEXIST') return null
    throw e
  }
}

/** A name nobody else has, in this folder. Short, as a name in Cyrillic can be near the longest a disk takes. */
export const ownName = (dir: string) => join(dir, `.${randomUUID()}.part`)

/** Writes a file whole at `abs`, where none stands: which file it is (`fileAt`), or null when one stands there. */
export async function placeNew(abs: string, bytes: Uint8Array): Promise<string | null> {
  await mkdir(dirname(abs), { recursive: true })
  // A name of its own: two uploads never write into one file.
  const part = ownName(dirname(abs))
  try {
    await Bun.write(part, bytes)
    return await nameToo(part, (await fileAt(part))!.id, abs)
  } finally {
    await rm(part, { force: true })
  }
}

/** The names a file may take: `scan.pdf`, then `scan-2.pdf`, `scan-3.pdf`. A long one is cut for the number: a disk takes 255 bytes. */
export function* namesFrom(abs: string): Generator<string> {
  const ext = extname(abs)
  yield abs
  const letters = [...basename(abs, ext)]
  for (let n = 2; ; n++) {
    while (letters.length > 1 && Buffer.byteLength(`${letters.join('')}-${n}${ext}`) > 255) letters.pop()
    yield join(dirname(abs), `${letters.join('')}-${n}${ext}`)
  }
}

/** The first of a file's names (`namesFrom`) that nothing has. */
export async function freeName(abs: string): Promise<string> {
  for (const path of namesFrom(abs)) if (!(await stat(path).then(() => true, () => false))) return path
  return abs
}

/** Writes an attachment under the time and its name (`stampedUploadPath`): of two of one moment the second gets the next millisecond. */
export async function placeStamped(dir: string, name: unknown, bytes: Uint8Array): Promise<string> {
  for (let at = Date.now(); ; at++) {
    const path = stampedUploadPath(dir, name, at)
    if (await placeNew(path, bytes)) return path
  }
}
