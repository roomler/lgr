import { describe, it, expect } from 'bun:test'
import { mongoose } from 'db/connection'
import * as dbModels from 'db/models'
import {
  NEW_UNIQUE_INDEXES, UNIQUE_INDEXES_BEFORE_B46, uniqueIndexId, uniqueIndexProblems, waitsForSettled, type DeclaredIndexes, type NewUniqueIndex,
} from 'db/indexes/unique-indexes'
import { toldSettled } from 'db/indexes/verify'

/**
 * B46 (FR-20.123): a master's way back stays open for seven days after its update is confirmed, and the version before
 * may run on the data again until it is settled. So every new unique index says which of three it is: the version
 * before keeps the same rule, a guard on a field only the new version writes, or one that waits for settled. A guard
 * never waits: code relies on it.
 */

/** The product's models, as `db/models` registers them: never a probe another test file of the same run adds. */
const PRODUCT_MODELS = new Set(Object.values(dbModels).flatMap(v => (typeof v === 'function' && typeof (v as { modelName?: unknown }).modelName === 'string' ? [(v as { modelName: string }).modelName] : [])))
const modelsAsDeclared = (): DeclaredIndexes[] =>
  mongoose.modelNames().filter(m => PRODUCT_MODELS.has(m)).map(model => ({ model, indexes: mongoose.model(model).schema.indexes() as DeclaredIndexes['indexes'] }))

/** A model of the probe's, with one index. */
const probe = (model: string, key: Record<string, 1 | -1>, options: Record<string, unknown>): DeclaredIndexes => ({ model, indexes: [[key, options]] })
const none = new Set<string>()
const guard = [{ model: 'Probe', key: { orgId: 1 as const, saleKey: 1 as const }, guards: 'one sale per key' }]
const declare = (release: NewUniqueIndex['release'], key: Record<string, 1 | -1> = { orgId: 1, saleKey: 1 }): NewUniqueIndex[] => [{ model: 'Probe', key, release, why: 'a probe' }]

describe('B46: every new unique index says which of the three it is', () => {
  it('the models as they are: each unique index is one of before B46, or declared, and every declaration is in a model', () => {
    expect(uniqueIndexProblems(modelsAsDeclared())).toEqual([])
    expect(PRODUCT_MODELS.size).toBeGreaterThan(100)
    expect(UNIQUE_INDEXES_BEFORE_B46.size).toBe(106)
    expect(NEW_UNIQUE_INDEXES.filter(d => d.release === 'waits')).toEqual([])
  })

  it('a new unique index that does not say which it is fails', () => {
    const models = [...modelsAsDeclared(), probe('Probe', { orgId: 1, saleKey: 1 }, { unique: true })]
    expect(uniqueIndexProblems(models)).toEqual([`${uniqueIndexId('Probe', { orgId: 1, saleKey: 1 })}: a new unique index that does not say which it is (same-rule, guard-new-field or waits): list it in NEW_UNIQUE_INDEXES`])
    // A plain index is no concern of this.
    expect(uniqueIndexProblems([...modelsAsDeclared(), probe('Probe', { orgId: 1, saleKey: 1 }, {})])).toEqual([])
  })

  it('a guard index declared to wait fails: code relies on it, and a waiting index may be absent for days', () => {
    const problems = uniqueIndexProblems([probe('Probe', { orgId: 1, saleKey: 1 }, waitsForSettled({ unique: true }))], declare('waits'), none, guard)
    expect(problems).toEqual(['Probe {"orgId":1,"saleKey":1}: a guard index never waits: code relies on it, and a waiting index may be absent for days'])
    // Not a guard: it may wait.
    expect(uniqueIndexProblems([probe('Probe', { orgId: 1, saleKey: 1 }, waitsForSettled({ unique: true }))], declare('waits'), none, [])).toEqual([])
  })

  it('one declared to wait must be kept from autoIndex, and one that is not must not be', () => {
    expect(uniqueIndexProblems([probe('Probe', { orgId: 1, saleKey: 1 }, { unique: true })], declare('waits'), none, [])[0]).toContain('autoIndex builds it at once')
    expect(uniqueIndexProblems([probe('Probe', { orgId: 1, saleKey: 1 }, waitsForSettled({ unique: true }))], declare('same-rule'), none, [])[0]).toContain('nothing would')
    expect(uniqueIndexProblems([probe('Probe', { orgId: 1, saleKey: 1 }, { unique: true })], declare('same-rule'), none, [])).toEqual([])
    expect(waitsForSettled({ unique: true })).toEqual({ unique: true, _autoIndex: false })
  })

  it('a guard on a new field holds only the documents where the field is set, and is a guard', () => {
    const partial = { unique: true, partialFilterExpression: { saleKey: { $exists: true } } }
    expect(uniqueIndexProblems([probe('Probe', { orgId: 1, saleKey: 1 }, partial)], declare('guard-new-field'), none, guard)).toEqual([])
    expect(uniqueIndexProblems([probe('Probe', { orgId: 1, saleKey: 1 }, { unique: true })], declare('guard-new-field'), none, guard)[0]).toContain('does not hold only the documents where its new field is set')
    expect(uniqueIndexProblems([probe('Probe', { orgId: 1, saleKey: 1 }, partial)], declare('guard-new-field'), none, [])[0]).toContain('not in GUARD_INDEXES')
  })

  it('a declaration that no model makes fails, and so does an old index kept from autoIndex', () => {
    expect(uniqueIndexProblems([], declare('same-rule'), none, [])[0]).toContain('no model declares it')
    const old = new Set([uniqueIndexId('Probe', { orgId: 1, saleKey: 1 })])
    expect(uniqueIndexProblems([probe('Probe', { orgId: 1, saleKey: 1 }, { unique: true })], [], old, [])).toEqual([])
    expect(uniqueIndexProblems([probe('Probe', { orgId: 1, saleKey: 1 }, waitsForSettled({ unique: true }))], [], old, [])[0]).toContain('nothing would build it')
  })

  it('a baseline index whose filter, collation or sparseness changes counts as new: those options change what is unique', () => {
    const key = { orgId: 1 as const, saleKey: 1 as const }
    const was = { unique: true, partialFilterExpression: { saleKey: { $type: 'string' } } }
    const old = new Set([uniqueIndexId('Probe', key, was)])
    expect(uniqueIndexProblems([probe('Probe', key, was)], [], old, [])).toEqual([])
    // A name or another option that changes nothing of what is unique: the same index.
    expect(uniqueIndexProblems([probe('Probe', key, { ...was, name: 'renamed', background: true })], [], old, [])).toEqual([])
    for (const changed of [
      { unique: true },
      { unique: true, partialFilterExpression: { saleKey: { $exists: true } } },
      { ...was, collation: { locale: 'bg', strength: 2 } },
      { ...was, sparse: true },
    ]) {
      expect(uniqueIndexProblems([probe('Probe', key, changed)], [], old, [])[0]).toContain('a new unique index that does not say which it is')
    }
    expect(uniqueIndexId('Probe', key, { unique: true, sparse: true, collation: { locale: 'bg' } })).toBe('Probe {"orgId":1,"saleKey":1} {"collation":{"locale":"bg"},"sparse":true}')
  })

  it('sparse: false is what an index is without it: the same id as one that does not say (B46-W3)', () => {
    const key = { orgId: 1 as const, saleKey: 1 as const }
    expect(uniqueIndexId('Probe', key, { unique: true, sparse: false })).toBe(uniqueIndexId('Probe', key, { unique: true }))
    expect(uniqueIndexId('Probe', key, { unique: true, sparse: false })).toBe('Probe {"orgId":1,"saleKey":1}')
    const old = new Set([uniqueIndexId('Probe', key, { unique: true })])
    expect(uniqueIndexProblems([probe('Probe', key, { unique: true, sparse: false })], [], old, [])).toEqual([])
    // sparse: true still counts as new.
    expect(uniqueIndexId('Probe', key, { unique: true, sparse: true })).not.toBe(uniqueIndexId('Probe', key, { unique: true }))
  })

  it('the API is told settled by its supervisor: hold is not, try and no word are, and a word it does not know is not', () => {
    expect(toldSettled({ LGR_MIGRATIONS_CONTRACT: 'hold' })).toBe(false)
    expect(toldSettled({ LGR_MIGRATIONS_CONTRACT: 'later' })).toBe(false)
    expect(toldSettled({ LGR_MIGRATIONS_CONTRACT: 'try' })).toBe(true)
    expect(toldSettled({ LGR_MIGRATIONS_CONTRACT: ' try ' })).toBe(true)
    expect(toldSettled({})).toBe(true)
  })
})
