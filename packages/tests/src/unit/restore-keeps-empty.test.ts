import { describe, expect, it } from 'bun:test'
import 'db/models'
import { mongoose } from 'db/connection'
import { tenantCollections } from 'services/biz/backup/backup-bundle.service'
import { castForModel } from 'services/biz/backup/restore-cast'

/**
 * #1730: a restore wrote a row without what was empty in it (an imported VAT register row's `source: {}`), and the row
 * was then not the one that was backed up. Over every model a bundle holds: each field empty, through the restore's
 * cast and BSON, comes back as it went in. No database: a new model or field is in it by itself.
 */

const { BSON } = (mongoose as any).mongo
type Kind = 'null' | 'object'

/** A row whose every field is `null`, or holds only what has nothing in it: objects, lists, and one row in each list of rows. */
function emptyRow(schema: any, kind: Kind, deep = 0): Record<string, any> {
  const row: Record<string, any> = {}
  const put = (path: string, value: unknown) => {
    const names = path.split('.')
    const last = names.pop()!
    names.reduce((at, name) => (at[name] ??= {}), row)[last] = value
  }
  if (kind === 'object') for (const path of Object.keys(schema.nested)) put(path, {})
  schema.eachPath((path: string, type: any) => {
    if (path === '_id') return put(path, new mongoose.Types.ObjectId().toHexString())
    const rows = type.$isMongooseDocumentArray && deep < 3
    if (rows) return put(path, [emptyRow(type.schema, kind, deep + 1)])
    if (kind === 'null') return put(path, type.$isSingleNested ? emptyRow(type.schema, kind, deep + 1) : null)
    if (type.$isMongooseArray) return put(path, [])
    if (type.$isSingleNested || type.instance === 'Mixed') return put(path, {})
  })
  return JSON.parse(JSON.stringify(row))
}

const restored = (model: string, row: unknown) => JSON.parse(JSON.stringify(BSON.deserialize(BSON.serialize(castForModel(model, row)))))

describe('what a restore writes of an empty field (#1730)', () => {
  for (const kind of ['null', 'object'] as const) {
    it(`keeps it, in every model a bundle holds: ${kind}`, () => {
      const models = tenantCollections()
      expect(models.length).toBeGreaterThan(50)
      const lost = models.filter(model => {
        const row = emptyRow(mongoose.models[model].schema, kind)
        return !Bun.deepEquals(restored(model, row), row)
      })
      expect(lost).toEqual([])
    })
  }

  it('keeps an empty source and no more: what was not there is not made up, and a field no schema knows stays out', () => {
    expect(restored('VatRegisterEntry', { _id: '6a99000000000000000000ff', source: {}, party: 'x', cells: {} })).toMatchObject({ source: {}, cells: {} })
    const row = { _id: '6a99000000000000000000ff', period: '202611', code: null, source: { kind: 'invoice', id: null } }
    expect(restored('VatRegisterEntry', { ...row, neverAField: null, old: {} })).toEqual(row)
  })
})
