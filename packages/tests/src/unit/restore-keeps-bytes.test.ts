import { describe, expect, it } from 'bun:test'
import 'db/models'
import { mongoose } from 'db/connection'
import { tenantCollections } from 'services/biz/backup/backup-bundle.service'
import { castForModel } from 'services/biz/backup/restore-cast'

/** #1744: a field of bytes comes back from a bundle's line as the same bytes. */

/** The paths of a schema that hold bytes, in lists and in sub-rows too. */
function bytePaths(schema: any, before = ''): string[] {
  return Object.entries<any>(schema.paths).flatMap(([path, type]) => {
    if (type.schema && type.schema !== schema) return bytePaths(type.schema, `${before}${path}.`)
    return [type, type.caster, type.embeddedSchemaType].some(t => t?.instance === 'Buffer') ? [before + path] : []
  })
}

describe('what a restore writes of bytes (#1744)', () => {
  it('every such field of the models a bundle holds is named here: one inside a list or a sub-row needs more than `withBytes`', () => {
    const found = tenantCollections().flatMap(name => bytePaths(mongoose.models[name].schema).map(path => `${name}.${path}`))
    expect(found).toEqual(['OrgLogo.data'])
  })

  it('each byte there is, no bytes, and none given', () => {
    const { BSON } = (mongoose as any).mongo
    const restored = (data: unknown) => BSON.deserialize(BSON.serialize(castForModel('OrgLogo', { _id: '6a99000000000000000000ff', data, mimeType: 'image/png' })), { promoteBuffers: true }).data
    for (const bytes of [Buffer.from(Array.from({ length: 256 }, (_, i) => i)), Buffer.from('QUJD'), Buffer.alloc(0)]) {
      // As a bundle's line has it: what the driver's own type says in JSON.
      const { data } = JSON.parse(JSON.stringify({ data: new BSON.Binary(bytes) }))
      expect(typeof data).toBe('string')
      expect(Buffer.from(restored(data)).equals(bytes)).toBe(true)
    }
    expect(restored(null)).toBeNull()
  })
})
