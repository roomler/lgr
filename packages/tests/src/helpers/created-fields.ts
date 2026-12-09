import { mongoose } from 'db/connection'
import { CREATED_RECORDS, recordValues } from 'services/biz/audit-create-values'
import { diffChanges } from 'services/biz/audit-log.service'

/**
 * The fields a `create` entry can show (`services/biz/audit-create-values.ts`), read from the schema of every model a
 * create looks its record up in (`CREATED_RECORDS`): each top-level path is given a value of its type, and the record
 * goes through what the trail does to it as it writes the entry, `diffChanges({}, recordValues(record, private))`
 * (`audit-log.service.ts#createdValues`). What that leaves out (an id, the org, a timestamp, a search mirror, the
 * bookkeeping, a file's bytes) is left out here, by the same code; a secret and a private field are kept, as the page
 * shows them: by name, never by value.
 */

type Path = { instance?: string }
type Schema = { paths: Record<string, Path>; nested?: Record<string, unknown> }
type Model = { schema: Schema; discriminators?: Record<string, { schema: Schema }> }

/** A value of the path's type, as a record read back from the database holds it. */
function sampleValue(path: Path | undefined): unknown {
  switch (path?.instance) {
    case 'String': return 'x'
    case 'Number': return 1
    case 'Boolean': return true
    case 'Date': return new Date('2026-12-09T10:00:00Z')
    case 'ObjectId': case 'ObjectID': return new mongoose.Types.ObjectId()
    case 'Decimal128': return mongoose.Types.Decimal128.fromString('1.5')
    case 'Buffer': return Buffer.from('x')
    case 'Array': return ['x']
    case 'Map': return new Map([['a', 1]])
    // A sub-document, a mixed value, a nested object: a record of its own.
    default: return { a: 1 }
  }
}

/** A record of the schema with a value in every top-level path (a nested path's head holds an object). */
function sampleRecord(schema: Schema): Record<string, unknown> {
  const record: Record<string, unknown> = {}
  for (const name of [...Object.keys(schema.paths), ...Object.keys(schema.nested ?? {})]) {
    const head = name.split('.')[0]!
    if (!(head in record)) record[head] = sampleValue(schema.paths[head])
  }
  return record
}

/** Every field a create entry can show, with the entity types whose entries show it. */
export function createdRecordFields(): Map<string, string[]> {
  const fields = new Map<string, string[]>()
  for (const [entityType, source] of Object.entries(CREATED_RECORDS)) {
    const model = source.model() as unknown as Model
    const schemas = [model.schema, ...Object.values(model.discriminators ?? {}).map(d => d.schema)]
    for (const schema of schemas) {
      for (const { field } of diffChanges({}, recordValues(sampleRecord(schema), source.private))) {
        const types = fields.get(field) ?? []
        if (!types.includes(entityType)) types.push(entityType)
        fields.set(field, types)
      }
    }
  }
  return fields
}
