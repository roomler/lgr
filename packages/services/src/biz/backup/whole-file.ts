import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { open, rename, rm, stat, type FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'

/** #1744: a backup's file, written in pieces, which has its name only once all of it is on the disk. */

/** What a platform answers when it cannot flush a folder; the file in it is flushed already. */
const CANNOT_FLUSH_FOLDER = new Set(['EISDIR', 'EINVAL', 'ENOTSUP', 'EPERM'])

/** A file's bytes, or a folder's entries, on the disk. A folder only where the platform can: never on Windows, and never a failure. */
export async function flushToDisk(path: string, folder = false): Promise<void> {
  if (folder && process.platform === 'win32') return
  let fh: FileHandle | undefined
  try {
    fh = await open(path, folder ? 'r' : 'r+')
    await fh.sync()
  } catch (e: any) {
    if (!folder || !CANNOT_FLUSH_FOLDER.has(e?.code)) throw e
  } finally {
    await fh?.close()
  }
}

/** zstd as a stream, at a level. `size`: what it will be given in all; it refuses any other, and says it at the head of what it writes. */
export function zstdPacker(level: number, size?: number): Transform {
  const z: any = zlib
  if (typeof z.createZstdCompress !== 'function') throw new Error('zlib.createZstdCompress is unavailable in this runtime')
  return z.createZstdCompress({ params: { [z.constants.ZSTD_c_compressionLevel]: level }, ...(size === undefined ? {} : { pledgedSrcSize: size }) })
}

export interface WholeFileOptions {
  level: number
  size?: number
  mode?: number
  /** Whether a file of that name may be replaced. It is, in one step, and only by a whole one. */
  mayReplace: boolean
}

/**
 * Compresses what `plain` gives into `absolutePath`, and says its size and its SHA-256. Until it is whole it is `.<id>.part` beside
 * it: a run that fails takes that away, and one that was killed leaves it for `pruneUploads`.
 */
export async function writeZstdFile(absolutePath: string, plain: AsyncIterable<Buffer>, opts: WholeFileOptions): Promise<{ bytes: number; sha256: string }> {
  const part = join(dirname(absolutePath), `.${crypto.randomUUID()}.part`)
  const hash = createHash('sha256')
  let bytes = 0
  const counted = new Transform({ transform(chunk, _encoding, done) { hash.update(chunk); bytes += chunk.length; done(null, chunk) } })
  try {
    await pipeline(Readable.from(plain), zstdPacker(opts.level, opts.size), counted, createWriteStream(part, { flags: 'wx', mode: opts.mode ?? 0o666 }))
    await flushToDisk(part)
    if (!opts.mayReplace && (await stat(absolutePath).then(() => true, () => false))) {
      throw Object.assign(new Error(`${absolutePath} is there already`), { code: 'EEXIST' })
    }
    await rename(part, absolutePath)
  } catch (e) {
    await rm(part, { force: true }).catch(() => { /* why it failed is the news; `pruneUploads` takes the rest */ })
    throw e
  }
  await flushToDisk(dirname(absolutePath), true)
  return { bytes, sha256: hash.digest('hex') }
}
