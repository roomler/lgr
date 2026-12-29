import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { open, rename, rm, stat, type FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'
import { fileAt } from '../files/place-file.js'

/** #1744: a backup's file, and a file a restore puts back: written in pieces, with its name only once all of it is there. */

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

/** A file's checksum, read in pieces. */
export async function shaOf(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const piece of createReadStream(path) as AsyncIterable<Buffer>) hash.update(piece)
  return hash.digest('hex')
}

/** A path's stat, or null when nothing is there. */
export const statOrNull = (path: string) =>
  stat(path).catch((e: any) => {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null
    throw e
  })

/** zstd as a stream, at a level. `size`: what it will be given in all; it refuses any other, and says it at the head of what it writes. */
export function zstdPacker(level: number, size?: number): Transform {
  const z: any = zlib
  if (typeof z.createZstdCompress !== 'function') throw new Error('zlib.createZstdCompress is unavailable in this runtime')
  return z.createZstdCompress({ params: { [z.constants.ZSTD_c_compressionLevel]: level }, ...(size === undefined ? {} : { pledgedSrcSize: size }) })
}

/** Asked before bytes are written; where the disk has no room for them it throws, and nothing of the file stays (#1790). */
export type BeforeWriting = (bytes: number) => Promise<void> | void

export interface WholeFileOptions {
  level: number
  size?: number
  mode?: number
  /** Whether a file of that name may be replaced. It is, in one step, and only by a whole one. */
  mayReplace: boolean
  beforeWriting?: BeforeWriting
}

/**
 * Compresses what `plain` gives into `absolutePath`, and says its size and its SHA-256. Until it is whole it is `.<id>.part` beside
 * it: a run that fails takes that away, and one that was killed leaves it for `pruneUploads`.
 */
export async function writeZstdFile(absolutePath: string, plain: AsyncIterable<Buffer>, opts: WholeFileOptions): Promise<{ bytes: number; sha256: string }> {
  const part = join(dirname(absolutePath), `.${crypto.randomUUID()}.part`)
  const hash = createHash('sha256')
  let bytes = 0
  const counted = new Transform({
    transform(chunk, _encoding, done) {
      hash.update(chunk)
      bytes += chunk.length
      Promise.resolve(opts.beforeWriting?.(chunk.length)).then(() => done(null, chunk), done)
    },
  })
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

/** Windows refuses a rename for a moment while another program (a virus scanner, the indexer) reads either file. */
const HELD_FOR_A_MOMENT = new Set(['EACCES', 'EBUSY', 'EPERM'])
export const isHeldForAMoment = (e: any): boolean => process.platform === 'win32' && HELD_FOR_A_MOMENT.has(e?.code)
export async function renameOnceFree(from: string, to: string): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      return await rename(from, to)
    } catch (e: any) {
      if (tries === 8 || !isHeldForAMoment(e)) throw e
      await new Promise(resolve => setTimeout(resolve, 10 * 2 ** tries))
    }
  }
}

/** A file on its way: `.<id>.part` in `dir`, which must be on the disk of its place, until `become` gives it its name. */
export interface PartFile {
  write(piece: Buffer): Promise<void>
  /** `flush`: its bytes are on the disk before it has its name, so that a power cut leaves none of that name with nothing in it. */
  become(target: string, flush: boolean): Promise<void>
  /** All of it is written: where it waits and which file it is (`fileAt`), for a place that is never written over (`merge-places.ts`). */
  whole(flush: boolean): Promise<{ path: string; id: string }>
  /** Takes it away. After `become` it does nothing. */
  drop(): Promise<void>
}

/** What a restore's half files begin with: one restore of an organisation works at a time, so the next takes away what is left (#1790). */
export const RESTORE_PART = '.restore-'

export async function openPart(dir: string): Promise<PartFile> {
  const path = join(dir, `${RESTORE_PART}${crypto.randomUUID()}.part`)
  const file = await open(path, 'wx')
  let there = true
  return {
    async write(piece) {
      for (let at = 0; at < piece.length;) at += (await file.write(piece, at, piece.length - at)).bytesWritten
    },
    async become(target, flush) {
      if (flush) await file.sync()
      await file.close()
      await renameOnceFree(path, target)
      there = false
    },
    async whole(flush) {
      if (flush) await file.sync()
      await file.close()
      return { path, id: (await fileAt(path))!.id }
    },
    async drop() {
      if (!there) return
      there = false
      await file.close().catch(() => { /* closed already */ })
      await rm(path, { force: true }).catch(() => { /* `pruneUploads` takes it */ })
    },
  }
}

const ZSTD_MAGIC = 0xfd2fb528
/** A frame that holds no content of ours: its size stands behind its magic. */
const isSkipped = (magic: number) => (magic & 0xfffffff0) >>> 0 === 0x184d2a50

/**
 * Whether a zstd file has its end. ⚠ The runtime's own stream does not say it: of a file that was cut it gives what is there and ends
 * as if that were all. So its blocks are walked here, each by the size it says of itself, and none is unpacked.
 */
export async function hasItsEnd(absolutePath: string): Promise<boolean> {
  const file = await open(absolutePath, 'r')
  try {
    const { size } = await file.stat()
    const bytes = Buffer.alloc(8)
    const read = async (at: number, n: number) => (bytes.fill(0), (await file.read(bytes, 0, n, at)).bytesRead === n)
    let at = 0
    while (at < size) {
      if (!(await read(at, 4))) return at > 0
      const magic = bytes.readUInt32LE(0)
      if (isSkipped(magic)) {
        if (!(await read(at + 4, 4))) return false
        at += 8 + bytes.readUInt32LE(0)
        if (at > size) return false
        continue
      }
      // What stands behind a whole frame and is none is not unpacked either.
      if (magic !== ZSTD_MAGIC) return at > 0
      if (!(await read(at + 4, 1))) return false
      const about = bytes[0]!
      const single = (about >> 5) & 1
      const checksum = (about >> 2) & 1
      const contentSize = [single, 2, 4, 8][about >> 6]!
      at += 5 + (single ? 0 : 1) + [0, 1, 2, 4][about & 3]! + contentSize
      for (let last = false; !last;) {
        if (!(await read(at, 3))) return false
        const block = bytes.readUIntLE(0, 3)
        last = (block & 1) === 1
        // One letter repeated stands there once.
        at += 3 + (((block >> 1) & 3) === 1 ? 1 : block >> 3)
      }
      at += checksum ? 4 : 0
      if (at > size) return false
    }
    return size > 0
  } finally {
    await file.close()
  }
}
