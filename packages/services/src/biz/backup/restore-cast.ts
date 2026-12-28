import { mongoose } from 'db/connection'
import { withOneTaxNumber } from 'config/contact-tax-number'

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
    const cast = model.castObject(doc, { ignoreCastErrors: true })
    // `castObject` honours `strict` and can drop `_id`; preserving identity is the whole
    // basis of both the Merge diff and the reference integrity remap relies on.
    if (doc._id !== undefined && cast._id === undefined) {
      cast._id = mongoose.Types.ObjectId.isValid(doc._id) ? new mongoose.Types.ObjectId(String(doc._id)) : doc._id
    }
    keepEmpty(model.schema, doc, cast)
    return cast
  } catch {
    return doc
  }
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
