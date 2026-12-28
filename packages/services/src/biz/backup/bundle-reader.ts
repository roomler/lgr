import { bsonOf, docsOf, frame, frames, FRAME_MAX, type Frame } from './bundle-frames.js'
import { openBundleFile, type BundleFile } from './bundle-file.js'
import { hashRow } from './row-hash.js'

/**
 * #1729: the process that unpacks, reads and casts a bundle for a restore, started by the server for each run (`bundle-rows.ts`,
 * which gives it a limit of memory and time). The rows are read here in pieces.
 *
 * ⚠ It gets no secret, no database and no address: only the bundle's path and a place for its rows. Nothing it imports may need one.
 * It ends with the server: its stdin closes then.
 */

// stdout is for the frames alone.
console.log = console.info = console.debug = console.error

let bundle: BundleFile | undefined
let ids: Map<string, any> | undefined
/** The models, for a restore that casts. An inspection needs none of them, nor their memory. */
const models = async () => {
  const { mongoose } = await import('db/connection')
  await import('db/models')
  return mongoose
}
const parsed = (rows: Buffer[]): any[] => rows.map(r => JSON.parse(r.toString('utf8')))
/** What weighs more than this is parsed here first, and then by the server. */
const HEAVY = 16 * 1024 * 1024
/** A row over this is cast alone. */
const LONG_ROW = 100 * 1024

/**
 * The engine does not know of the process's limit, so after a long row it is told to collect what that row left.
 */
let long = false
const read = async (name: string, from: number | null) => {
  const some = await bundle!.read(name, from)
  long ||= some.rows.some(r => r.length > LONG_ROW)
  return some
}
async function castRows(name: string, docs: any[], each: boolean): Promise<Buffer> {
  const { mongo } = await models()
  const { castForInsert } = await import('./restore-cast.js')
  // `undefined` as the driver writes it.
  const cast = (some: any[]) => bsonOf(mongo.BSON, castForInsert(name, some), { ignoreUndefined: false })
  if (!each) return cast(docs)
  const parts: Buffer[] = []
  while (docs.length) {
    parts.push(cast([docs.shift()]))
    Bun.gc(true)
  }
  return Buffer.concat(parts)
}

async function answer({ about, bytes }: Frame): Promise<Buffer> {
  switch (about.do) {
    case 'open': {
      bundle = await openBundleFile(about.path, about.spool, { expectedSha: about.expectedSha ?? undefined, own: about.own, limits: about.limits })
      return frame({ manifest: bundle.manifest, sha256: bundle.sha256, sections: bundle.sections })
    }
    case 'read': {
      const { rows, weight, next } = await read(about.name, about.from)
      if (weight > HEAVY) parsed(rows)
      return frame({ next, weight }, Buffer.concat(rows.flatMap(r => [r, NEWLINE])))
    }
    case 'hashes': {
      const { rows, next } = await read(about.name, about.from)
      // An id is some letters: a longer one names no document, and need not go to the server.
      const said = (id: unknown) => (id !== undefined && JSON.stringify(id).length <= 200 ? id : null)
      return frame({ next, rows: parsed(rows).map((r, i) => [said(r?._id), hashRow(r), rows[i]!.includes(COST)]) })
    }
    case 'ids': {
      const { Types } = await models()
      ids = new Map()
      for (const { name } of bundle!.sections) {
        if (about.without.includes(name)) continue
        for (let from: number | null = null; ;) {
          const { rows, next }: Awaited<ReturnType<BundleFile['read']>> = await bundle!.read(name, from)
          for (const row of parsed(rows)) {
            const id = String(row?._id ?? '')
            if (id && !ids.has(id)) ids.set(id, new Types.ObjectId())
          }
          if ((from = next) === null) break
        }
      }
      return frame({})
    }
    case 'rehearse': {
      const { models: known } = await models()
      for (const { name } of bundle!.sections) {
        if (!known[name]) continue
        for (let from: number | null = null; ;) {
          const { rows, next }: Awaited<ReturnType<BundleFile['read']>> = await bundle!.read(name, from)
          for (const row of rows) if (row.length > LONG_ROW) await castRows(name, parsed([row]), true)
          if ((from = next) === null) break
        }
      }
      return frame({})
    }
    case 'remap': {
      const { mongo } = await models()
      const { rewritten } = await import('./restore-remap.js')
      return frame({}, bsonOf(mongo.BSON, docsOf(mongo.BSON, bytes, false).map(d => rewritten(d, about.to, about.origin, ids)), { ignoreUndefined: true }))
    }
    case 'cast': {
      const { mongo } = await models()
      const docs = docsOf(mongo.BSON, bytes, false)
      return frame({}, await castRows(about.name, docs, bytes.length > LONG_ROW * docs.length))
    }
    case 'close': {
      await bundle?.close()
      return frame({})
    }
    default: throw new Error(`the reading process does not know "${about.do}"`)
  }
}
const NEWLINE = Buffer.from('\n')
/** As a key: in a text the quote before it is escaped. */
const COST = Buffer.from('"unitCost":')

/** Windows and macOS have no limit to start it under: a thread of its own looks at what the process holds, whatever this one does. */
const watchOver = Number(process.env.READER_MEMORY_WATCH)
if (watchOver) {
  const text = `setInterval(() => { if (process.memoryUsage.rss() > ${watchOver}) process.kill(process.pid, 'SIGKILL') }, 50)`
  new Worker(URL.createObjectURL(new Blob([text], { type: 'application/javascript' })))
}

for await (const asked of frames(process.stdin as AsyncIterable<Uint8Array>)) {
  if (long) Bun.gc(true)
  long = false
  let out: Buffer
  try {
    out = await answer(asked)
    if (out.length > FRAME_MAX) throw new Error('a record is larger than the database stores')
  } catch (e) {
    out = frame({ error: String(e instanceof Error ? e.message : e).slice(0, 1000), memory: e instanceof RangeError && /memory/i.test(e.message) })
  }
  await new Promise<void>((resolve, reject) => process.stdout.write(out, e => (e ? reject(e) : resolve())))
}
process.exit(0)
