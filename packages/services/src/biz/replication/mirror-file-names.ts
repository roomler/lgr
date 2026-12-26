/**
 * Which files the rows of an org name (B32, #1101): what the sweep of the mirror's files asks before it
 * removes one (`mirror-sweep.ts`).
 *
 * The places are read from the schemas of the models that replicate, never from a list kept here:
 * - **by content**: a string field named like a SHA-256 of bytes (`sha256`, `…Checksum`);
 * - **by id**: a field that refers to a row which itself names a content (`File`, `DocFile`, `ArchiveUnit`:
 *   the models with both a path and a content of their own).
 *
 * `unit/mirror-file-names.test.ts` holds every field of every model whose name could mean a file against what
 * is found here, so a new one is either read or said, with its reason, not to name a file.
 *
 * ⚠ It answers whole or not at all: a value that cannot be read as what its field holds, or a database error,
 * throws, and the sweep removes nothing. A file row without a content is only counted (`hashless`): the mirror asks
 * for, stores, serves and gives back a file by its content alone (`referencedBlobs`, `placements`,
 * `mirroredBlobFile`), so no file is here for such a row.
 */
import type { mongo } from 'mongoose'
import { mongoose } from 'db/connection'
import 'db/models'
import { SHA256_HEX } from './blob-frame.js'
import { capturedCollections } from './capture.js'

type Db = mongo.Db
type ObjectId = mongo.ObjectId

export interface NameField {
  model: string
  coll: string
  path: string
}

const last = (path: string) => path.slice(path.lastIndexOf('.') + 1)
export const isContentName = (path: string) => /^sha256$|checksum$/i.test(last(path))
const isPathName = (path: string) => /^(path|storagePath|currentPath)$/.test(path)

export interface Leaf {
  path: string
  /** `String`, `ObjectId`, `Mixed`…; of an array, what its elements are. */
  type: string
  ref?: string
}

/** Every leaf of a schema, those of its subdocuments and arrays too. */
export function leavesOf(schema: any, prefix = ''): Leaf[] {
  const out: Leaf[] = []
  for (const [p, t] of Object.entries<any>(schema.paths)) {
    const path = prefix + p
    if (t.schema) {
      out.push(...leavesOf(t.schema, `${path}.`))
      continue
    }
    const el = t.embeddedSchemaType ?? t.caster
    const inner = t.instance === 'Array' ? el : t
    const ref = inner?.options?.ref ?? t.options?.ref ?? (Array.isArray(t.options?.type) ? t.options.type[0]?.ref : undefined)
    out.push({ path, type: String(inner?.instance ?? 'Mixed'), ...(typeof ref === 'string' ? { ref } : {}) })
  }
  return out
}

export interface NamePlaces {
  content: NameField[]
  refs: Array<NameField & { to: string }>
  /** The models a file is stored as a row of: their path, and the field that says its content. */
  rows: Array<{ model: string; coll: string; path: string; content: string }>
}

let places: NamePlaces | undefined

/** Where the replicated models name files, from their schemas. */
export function namePlaces(): NamePlaces {
  if (places) return places
  const all = [...capturedCollections().values()].map(c => {
    const schema = mongoose.models[c.model]?.schema
    if (!schema) throw new Error(`the model ${c.model} is not loaded: what names a file cannot be read`)
    return { ...c, leaves: leavesOf(schema) }
  })
  const content = all.flatMap(c => c.leaves.filter(l => l.type === 'String' && isContentName(l.path)).map(l => ({ model: c.model, coll: c.coll, path: l.path })))
  const rows = all.flatMap(c => {
    const path = c.leaves.find(l => l.type === 'String' && isPathName(l.path))?.path
    // The first one is the row's own: `DocFile.currentChecksum` stands before `committedChecksum`.
    const own = c.leaves.find(l => l.type === 'String' && !l.path.includes('.') && isContentName(l.path))?.path
    return path && own ? [{ model: c.model, coll: c.coll, path, content: own }] : []
  })
  const kinds = new Set(rows.map(r => r.model))
  const refs = all.flatMap(c => c.leaves.filter(l => l.ref && kinds.has(l.ref)).map(l => ({ model: c.model, coll: c.coll, path: l.path, to: l.ref! })))
  return (places = { content, refs, rows })
}

/** What the rows name cannot be told: nothing is removed. */
export class NamesUnreadable extends Error {}

/** The values at a dotted path of a raw document, through its arrays. */
function valuesAt(doc: any, path: string): unknown[] {
  let at: unknown[] = [doc]
  for (const key of path.split('.')) {
    at = at.flatMap(v => (Array.isArray(v) ? v : [v])).filter(v => v !== null && typeof v === 'object').map(v => (v as Record<string, unknown>)[key])
  }
  return at.flatMap(v => (Array.isArray(v) ? v : [v])).filter(v => v !== undefined && v !== null && v !== '')
}

/** What one document names: contents (only what reads as a SHA-256), and the ids of file rows. For the page that writes it. */
export function namesOf(coll: string, doc: any): { contents: string[]; ids: string[]; isRow: boolean } {
  const { content, refs, rows } = namePlaces()
  const all = (fields: NameField[]) => fields.filter(f => f.coll === coll).flatMap(f => valuesAt(doc, f.path))
  return {
    contents: all(content).map(v => String(v).trim().toLowerCase()).filter(v => SHA256_HEX.test(v)),
    ids: all(refs).map(String).filter(v => /^[0-9a-f]{24}$/.test(v)),
    isRow: rows.some(r => r.coll === coll),
  }
}

export interface FileNames {
  /** Every content a row names, with the file rows that do. */
  contents: Map<string, Set<string>>
  /** Ids some row gives as a file's, of rows the copy does not hold: what they name cannot be told. */
  dangling: Set<string>
  /** File rows with a path and no content: no file of the mirror is theirs. */
  hashless: number
}

/** Every file the rows of `orgId` name on this copy now; within `session`, as its transaction sees them. */
export async function readFileNames(db: Db, orgId: ObjectId, session?: mongo.ClientSession): Promise<FileNames> {
  const { content, refs, rows } = namePlaces()
  const contents = new Map<string, Set<string>>()
  const held = new Map<string, Set<string>>(rows.map(r => [r.model, new Set()]))
  let hashless = 0
  const given = new Map<string, Set<string>>(rows.map(r => [r.model, new Set()]))
  for (const coll of new Set([...content, ...refs, ...rows].map(f => f.coll))) {
    const sums = content.filter(f => f.coll === coll)
    const ids = refs.filter(f => f.coll === coll)
    const row = rows.find(r => r.coll === coll)
    const fields = [...sums, ...ids].map(f => f.path)
    // Every file row is read. Of the other collections, only the documents that hold one of the fields.
    const filter: any = row ? { orgId } : { orgId, $or: fields.map(p => ({ [p]: { $exists: true, $ne: [] } })) }
    const projection = Object.fromEntries([...fields, ...(row ? [row.path] : [])].map(p => [p, 1]))
    for await (const doc of db.collection<any>(coll).find(filter, { projection, ...(session ? { session } : {}) })) {
      const id = String(doc._id)
      for (const f of sums) {
        for (const v of valuesAt(doc, f.path)) {
          const sha = typeof v === 'string' ? v.trim().toLowerCase() : ''
          if (!SHA256_HEX.test(sha)) throw new NamesUnreadable(`${f.model} ${id}: ${f.path} is not a SHA-256`)
          const by = contents.get(sha) ?? new Set<string>()
          if (row) by.add(id)
          contents.set(sha, by)
        }
      }
      if (row) {
        held.get(row.model)!.add(id)
        if (valuesAt(doc, row.path).length && !valuesAt(doc, row.content).length) hashless++
      }
      for (const f of ids) for (const v of valuesAt(doc, f.path)) given.get(f.to)!.add(String(v))
    }
  }
  const dangling = new Set<string>()
  for (const [model, ids] of given) for (const id of ids) if (!held.get(model)!.has(id)) dangling.add(id)
  return { contents, dangling, hashless }
}
