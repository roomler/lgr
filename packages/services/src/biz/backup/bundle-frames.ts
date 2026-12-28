import type { mongoose } from 'db/connection'

/**
 * #1729: what the server and its reading process say to each other, over the process's own stdin and stdout: what it is about, as a
 * little JSON, and bytes. Rows go to the server as the bundle's own JSON, weighed before; documents go both ways as BSON.
 */
export interface Frame { about: any; bytes: Buffer }

/** More than the largest row has, as it stands or cast. */
export const FRAME_MAX = 64 * 1024 * 1024

export function frame(about: unknown, bytes: Uint8Array = new Uint8Array()): Buffer {
  const text = Buffer.from(JSON.stringify(about))
  const head = Buffer.alloc(8)
  head.writeUInt32LE(text.length, 0)
  head.writeUInt32LE(bytes.length, 4)
  return Buffer.concat([head, text, bytes])
}

/** The frames of a stream, each whole. Throws for one that is larger than any has to be. */
export async function* frames(stream: AsyncIterable<Uint8Array>): AsyncGenerator<Frame> {
  let held: Uint8Array[] = []
  let size = 0
  let need = 8
  for await (const piece of stream) {
    held.push(piece)
    size += piece.length
    while (size >= need) {
      const all = held.length === 1 ? Buffer.from(held[0]!.buffer, held[0]!.byteOffset, held[0]!.byteLength) : Buffer.concat(held)
      const text = all.readUInt32LE(0)
      const bytes = all.readUInt32LE(4)
      if (text + bytes > FRAME_MAX) throw new Error('a message of the reading process is larger than any has to be')
      need = 8 + text + bytes
      held = [all]
      if (size < need) break
      yield { about: JSON.parse(all.toString('utf8', 8, 8 + text)), bytes: all.subarray(8 + text, need) }
      held = [all.subarray(need)]
      size -= need
      need = 8
    }
  }
}

type Bson = typeof mongoose.mongo.BSON

/** The documents, one after the other: each says its own length. As the driver writes them, so nothing changes on the way. */
export function bsonOf(BSON: Bson, docs: any[], opts: { ignoreUndefined: boolean }): Buffer {
  return Buffer.concat(docs.map(d => {
    try {
      return BSON.serialize(d, opts)
    } catch (e) {
      if (e instanceof RangeError) throw new Error('a record is larger than the database stores')
      throw e
    }
  }))
}

/** `exact`: every number keeps the type it has in the database, for what is written there next. */
export function docsOf(BSON: Bson, bytes: Buffer, exact: boolean): any[] {
  const docs: any[] = []
  for (let at = 0; at < bytes.length;) {
    const size = bytes.readInt32LE(at)
    docs.push(BSON.deserialize(bytes.subarray(at, at + size), exact ? { promoteValues: false } : {}))
    at += size
  }
  return docs
}
