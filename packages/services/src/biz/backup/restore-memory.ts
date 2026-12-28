import { createReadStream } from 'node:fs'
import { totalmem } from 'node:os'
import * as zlib from 'node:zlib'

/**
 * What a restore takes of memory for each byte of a bundle's rows, unpacked: the text, every row as an object, and the safety
 * copy it makes first. Measured 2026-12-28 in a container as production's pod is (2 GiB, one processor, Bun 1.4.4), on
 * invoices of four lines: 227 MiB of rows took 1.4 GiB to inspect and 1.5 GiB to restore, near all the container had. Fewer
 * rows took more for each (165 MiB: 1.5 GiB), since there was room: that is what is not yet collected, not what is needed.
 */
const MEMORY_PER_BYTE = 7
const MB = 1024 * 1024

/** The memory this process may have: its container's limit, or the machine's. */
const memoryHere = (): number => {
  const limit = process.constrainedMemory?.() ?? 0
  return limit > 0 ? Math.min(limit, totalmem()) : totalmem()
}

/**
 * #1729: refuses, in words, a bundle whose rows this server cannot hold. An upload is as large as the disk takes, and a
 * restore reads every row into memory: past the pod's limit the whole server was killed, for everybody on it.
 * The rows are counted as they unpack, and never held; the count stops where it is too much.
 */
export async function assertRowsFit(absolutePath: string): Promise<void> {
  const roomNow = () => Math.max(0, memoryHere() - process.memoryUsage().rss) / MEMORY_PER_BYTE
  let room = roomNow()
  let collected = false
  const file = createReadStream(absolutePath)
  const rows = file.pipe(zlib.createZstdDecompress())
  file.on('error', e => rows.destroy(e))
  let bytes = 0
  try {
    for await (const piece of rows as AsyncIterable<Buffer>) {
      bytes += piece.length
      if (bytes > room && !collected) {
        // ⚠ What an inspection a moment ago left behind is not in use: counted, it refused the restore that follows it.
        collected = true
        Bun.gc(true)
        room = roomNow()
      }
      if (bytes > room) break
    }
  } catch {
    return // no bundle, or a broken one: the verification says that
  } finally {
    file.destroy()
  }
  if (bytes <= room) return
  throw new Error(
    `this backup unpacks to more than ${Math.floor(room / MB)} MB of records, the most this server has the memory to restore. ` +
    'Nothing was changed. Restore it on a server with more memory',
  )
}
