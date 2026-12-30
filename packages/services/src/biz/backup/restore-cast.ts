import { mongoose } from 'db/connection'
import { withOneTaxNumber } from 'config/contact-tax-number'
import { withDerivedFields } from 'db/plugins/invoice-number-parts'

/**
 * Turn a bundle line back into a document with real BSON types.
 *
 * ⚠ Inserting a parsed bundle line directly is the subtlest bug of the whole restore, and it is
 * silent: `_id` arrives as the string `"68b1…"` rather than an `ObjectId`, `orgId` likewise,
 * and every `Date` as an ISO string. Mongo accepts all of it happily. What then happens is
 * that `Model.find({ orgId })` — which mongoose CASTS to an ObjectId — matches none of it. The
 * documents exist, occupy the volume, ride along in every future backup, and are invisible to
 * the application: exactly the failure FR-13.32 describes for a wrong `orgId`, arrived at from
 * a completely different direction.
 *
 * `castObject` applies the model's own schema to the plain object, which is the only authority
 * on which paths are ObjectIds and which are Dates — a hand-rolled list would be wrong the
 * first time a model gained a field. `ignoreCastErrors` keeps one unparseable path from
 * costing the whole document: a restore that drops a field is recoverable, a restore that
 * refuses the row is not.
 */
export function castForModel(modelName: string, raw: any): any {
  const doc = modelName === 'Contact' ? withOneTaxNumber(raw) : raw   // #1588: the cast would drop an older bundle's `taxId`
  const model: any = mongoose.models[modelName]
  if (!model?.castObject) return doc
  try {
    return castInPieces(model, withBytes(model.schema, doc))
  } catch {
    return doc
  }
}

/**
 * #1744: a field of bytes stands in a bundle as base64, and the model's own cast takes the letters of that text for the bytes: an
 * organisation's logo was restored so. `unit/restore-keeps-bytes.test.ts` lists every such field.
 */
function withBytes(schema: any, row: any): any {
  const texts = Object.keys(row).filter(key => typeof row[key] === 'string' && schema.path(key)?.instance === 'Buffer')
  return texts.length ? { ...row, ...Object.fromEntries(texts.map(key => [key, Buffer.from(row[key], 'base64')])) } : row
}

function castWhole(model: any, doc: any): any {
  const cast = model.castObject(doc, { ignoreCastErrors: true })
  // `castObject` honours `strict` and can drop `_id`; preserving identity is the whole
  // basis of both the Merge diff and the reference integrity remap relies on.
  if (doc._id !== undefined && cast._id === undefined) {
    cast._id = mongoose.Types.ObjectId.isValid(doc._id) ? new mongoose.Types.ObjectId(String(doc._id)) : doc._id
  }
  keepEmpty(model.schema, doc, cast)
  return cast
}

const PIECE = 500

/**
 * #1729: a long list of sub-rows (an invoice's lines) is cast some hundreds at a time, so that the memory its cast takes does not
 * grow with the list.
 */
function castInPieces(model: any, doc: any): any {
  const long = Object.keys(doc).filter(key => Array.isArray(doc[key]) && doc[key].length > PIECE && model.schema.path(key)?.$isMongooseDocumentArray)
  if (!long.length) return castWhole(model, doc)
  // In their place, so that the keys keep their order.
  const cast = castWhole(model, { ...doc, ...Object.fromEntries(long.map(key => [key, []])) })
  for (const key of long) {
    const rows: any[] = []
    for (let i = 0; i < doc[key].length; i += PIECE) {
      const piece = doc[key].slice(i, i + PIECE)
      const done = castWhole(model, { [key]: piece })[key]
      if (done?.length !== piece.length) return castWhole(model, doc)
      for (const row of done) rows.push(row)
    }
    cast[key] = rows
  }
  return cast
}

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * #1730: puts back what `castObject` leaves out because it is empty: a `null`, and an object of the schema's own with
 * nothing in it (an imported VAT register row's `source: {}`). The restored row is then the row that was backed up:
 * the books' proof, an inspection's `differing` and an org drop compare the two. Only what the schema names: a field it
 * does not know stays out, as before.
 */
function keepEmpty(schema: any, raw: Record<string, any>, cast: Record<string, any>, under = ''): void {
  for (const [key, was] of Object.entries(raw)) {
    const path = under + key
    const kind = schema.pathType(path)
    if (kind !== 'real' && kind !== 'nested') continue
    if (was === null) {
      if (cast[key] === undefined) cast[key] = null
      continue
    }
    if (kind === 'nested') {
      if (isObject(was)) keepEmpty(schema, was, cast[key] ??= {}, `${path}.`)
      continue
    }
    const inner = schema.path(path).schema
    if (!inner || !cast[key]) continue
    if (isObject(was)) keepEmpty(inner, was, cast[key])
    else if (Array.isArray(was)) was.forEach((row, i) => { if (isObject(row) && isObject(cast[key][i])) keepEmpty(inner, row, cast[key][i]) })
  }
}

/** The rows as they are inserted: cast, and with what this server derives (#929: an invoice's running number) from the row, never as the bundle had it. */
export function castForInsert(modelName: string, docs: any[]): any[] {
  const model = mongoose.models[modelName]
  return docs.map(d => withDerivedFields(model.collection.collectionName, castForModel(modelName, d)))
}
