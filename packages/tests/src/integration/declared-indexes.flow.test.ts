import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { mongoose } from 'db/connection'
import 'db/models'
import { buildDeclaredIndexes, declaredIndexGap, declaredIndexGaps, declaredIndexSpecs, lastIndexReport, missingDeclaredIndexes, verifyIndexes } from 'db/indexes/verify'

/**
 * #1448 (B51, review 3 of #1435, its probe `b51-rv3-index`): what a standby's check (`missingDeclaredIndexes`) and the
 * verification (`verifyIndexes`) count as a declared index that is THERE: an index of its key and every option that
 * changes what it enforces, under any name. By the key alone, a key declared twice on one collection, plain and
 * unique-partial (`vatregisterentries`, `possessions`), was there for both once one of them was: with
 * `vat_row_frozen_unique` dropped the check listed nothing, and the serve built a unique index over the VAT register
 * inside its 30 s.
 *
 * Mend 1 (review 1 of #1450, its probes `rv1-samekey-othername` and `rv1-samename`): never by its NAME. The same key and
 * options under another name are there (MongoDB refuses to build them again, error 85, and builds nothing). And what is
 * not there is said apart: `wouldBuild` (its name free: a build makes it, with no bound, so the serve refuses) and
 * `conflicts` (its name held by an index of another key or options: no build makes it, so no serve is refused, and an
 * operator drops that index).
 *
 * Mend 2 (review 2 of #1450, its probe `rv2-options`): an index under another name that is the declared one but for its
 * `expireAfterSeconds` (another, or missing on one side) is a conflict too: MongoDB 7.0 refuses the declared one as "an
 * equivalent index" (error 85) and builds nothing. Any other option that differs (`unique`, `sparse`, a partial filter,
 * a collation) makes a second index, which it builds: still `wouldBuild`.
 *
 * Against a real mongod, on a database every model's own declarations built, with a document in each collection.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
const db = () => mongoose.connection.db!

/** Each model's collection, with what it declares built as the serve builds it, and one document in it. */
async function everyCollectionBuilt(): Promise<void> {
  for (const name of mongoose.modelNames()) {
    const model = mongoose.model(name)
    await model.createCollection().catch(() => /* a discriminator's, or there already */ undefined)
    const specs = declaredIndexSpecs(model)
    if (specs.length) await model.collection.createIndexes(specs as any)
  }
  const collections = new Set(mongoose.modelNames().map(n => mongoose.model(n).collection.collectionName))
  for (const c of collections) await db().collection(c).insertOne({ __declaredIndexes: 1 } as any)
}

/** The two collections this file changes, put back as declared. */
async function putBack(): Promise<void> {
  for (const [model, collection] of [['VatRegisterEntry', 'vatregisterentries'], ['POSSession', 'possessions']] as const) {
    for (const ix of await db().collection(collection).indexes()) if (ix.name !== '_id_') await db().collection(collection).dropIndex(ix.name!)
    await db().collection(collection).createIndexes(declaredIndexSpecs(mongoose.model(model)) as any)
  }
}

beforeAll(async () => {
  await setupTestDB()
  await everyCollectionBuilt()
}, 240_000)

afterAll(async () => {
  await putBack().catch(() => undefined)
  await clearCollections()
  await teardownTestDB()
}, 120_000)

const VAT_KEY = { orgId: 1, ledger: 1, period: 1, side: 1, rowNo: 1 }
const NONE = { wouldBuild: [], conflicts: [] }
/** A conflict as `declaredIndexGaps` says it: the index that holds the name named in `taken`. */
const conflict = (model: string, index: string) => ({ model, index, taken: expect.stringContaining(index), needs: 'needs an operator: drop it' })
/** Each index of a collection, as the server lists it, but its version. */
const indexesOf = async (collection: string) => (await db().collection(collection).indexes()).map(({ v: _, ...ix }) => ix)

describe('#1448: a declared index is there by its key and what it enforces, under any name', () => {
  it('on a database every model\'s declarations built, with a document in each collection: none is missing, none conflicts', async () => {
    expect(await declaredIndexGaps()).toEqual(NONE)
    expect(await missingDeclaredIndexes()).toEqual([])
  }, 120_000)

  it('the unique-partial index of a key also declared plain, dropped over documents: a build would make it, listed by the check and by the verification', async () => {
    const vat = db().collection('vatregisterentries')
    await vat.dropIndex('vat_row_frozen_unique')
    try {
      // The plain index of the same key is still there.
      expect((await vat.indexes()).some(ix => JSON.stringify(ix.key) === JSON.stringify(VAT_KEY))).toBe(true)
      expect(await missingDeclaredIndexes()).toEqual([{ model: 'VatRegisterEntry', index: 'vat_row_frozen_unique' }])
      expect(await declaredIndexGaps()).toEqual({ wouldBuild: [{ model: 'VatRegisterEntry', index: 'vat_row_frozen_unique' }], conflicts: [] })
      // The verification says it too (the status and the sys-admin health read its report): a failure, and the line
      // that every handover takes the restart route while it is missing (#1448, item 6).
      const report = await verifyIndexes({ models: ['VatRegisterEntry'], settled: true })
      expect(report.failures.map(f => [f.index, f.conflict])).toEqual([['vat_row_frozen_unique', undefined]])
      expect(report.wouldBuild).toEqual([{ model: 'VatRegisterEntry', index: 'vat_row_frozen_unique' }])
      expect(report.conflicts).toEqual([])
      expect(lastIndexReport()?.wouldBuild).toEqual([{ model: 'VatRegisterEntry', index: 'vat_row_frozen_unique' }])
    } finally {
      await putBack()
    }
    expect(await missingDeclaredIndexes()).toEqual([])
    expect((await verifyIndexes({ models: ['VatRegisterEntry'], settled: true })).wouldBuild).toEqual([])
  }, 60_000)

  it('its key and options under another name: there (MongoDB builds nothing again under the declared name); nothing built, nothing failed', async () => {
    // Review 1 of #1450, `rv1-samekey-othername`: the check listed it, so the serve was refused for an index that
    // enforces what is declared, and that no build would make.
    const vat = db().collection('vatregisterentries')
    const orgs = db().collection('orgs')
    try {
      await vat.dropIndex('vat_row_frozen_unique')
      await vat.createIndex(VAT_KEY, { name: 'frozen_rows', unique: true, partialFilterExpression: { frozen: true } })
      const slug = (await orgs.indexes()).find(ix => JSON.stringify(ix.key) === JSON.stringify({ slug: 1 }))!
      expect(slug).toMatchObject({ name: 'slug_1', unique: true })
      await orgs.dropIndex('slug_1')
      await orgs.createIndex({ slug: 1 }, { name: 'renamed_slug', unique: true })
      const models = ['VatRegisterEntry', 'Org']
      expect(await declaredIndexGaps({ models })).toEqual(NONE)
      expect(await missingDeclaredIndexes({ models })).toEqual([])
      const before = { vat: await indexesOf('vatregisterentries'), orgs: await indexesOf('orgs') }
      // What the serve builds: MongoDB refuses it under the declared name (85) and builds nothing.
      const failed = await buildDeclaredIndexes({ models })
      expect(failed.map(f => f.reason).join(' ')).toContain('different name')
      expect({ vat: await indexesOf('vatregisterentries'), orgs: await indexesOf('orgs') }).toEqual(before)
      const report = await verifyIndexes({ models, settled: true })
      expect(report.failures.filter(f => f.index === 'slug_1' || f.index === 'vat_row_frozen_unique')).toEqual([])
      expect({ wouldBuild: report.wouldBuild, conflicts: report.conflicts }).toEqual(NONE)
    } finally {
      await putBack()
      for (const ix of await orgs.indexes()) if (ix.name !== '_id_') await orgs.dropIndex(ix.name!)
      await orgs.createIndexes(declaredIndexSpecs(mongoose.model('Org')) as any)
    }
    expect(await declaredIndexGaps({ models: ['VatRegisterEntry', 'Org'] })).toEqual(NONE)
  }, 60_000)

  it('of its name and key, but not unique, or with no partial filter, or another: a conflict, never a build', async () => {
    const vat = db().collection('vatregisterentries')
    try {
      for (const options of [
        { partialFilterExpression: { frozen: true } },
        { unique: true },
        { unique: true, partialFilterExpression: { frozen: false } },
      ]) {
        await vat.dropIndex('vat_row_frozen_unique')
        await vat.createIndex(VAT_KEY, { name: 'vat_row_frozen_unique', ...options })
        expect({ options, gaps: await declaredIndexGaps({ models: ['VatRegisterEntry'] }) })
          .toEqual({ options, gaps: { wouldBuild: [], conflicts: [conflict('VatRegisterEntry', 'vat_row_frozen_unique')] } })
        expect({ options, missing: await missingDeclaredIndexes({ models: ['VatRegisterEntry'] }) }).toEqual({ options, missing: [] })
      }
    } finally {
      await putBack()
    }
  }, 60_000)

  it('its name over another key: a conflict, never a build', async () => {
    const sessions = db().collection('possessions')
    try {
      await sessions.dropIndex('open_session_of_cashier')
      await sessions.createIndex({ cashierId: 1 }, { name: 'open_session_of_cashier', partialFilterExpression: { status: 'open' } })
      expect(await declaredIndexGaps({ models: ['VatRegisterEntry', 'POSSession'] }))
        .toEqual({ wouldBuild: [], conflicts: [{ ...conflict('POSSession', 'open_session_of_cashier'), taken: expect.stringContaining('{"cashierId":1}') }] })
      expect(await missingDeclaredIndexes({ models: ['VatRegisterEntry', 'POSSession'] })).toEqual([])
    } finally {
      await putBack()
    }
  }, 60_000)

  for (const [what, name, key, options] of [
    ['a time-to-live index with another expiry', 'heartbeatAt_1', { heartbeatAt: 1 }, { expireAfterSeconds: 3_600 }],
    ['a sparse index built dense', 'desktopId_1', { desktopId: 1 }, {}],
  ] as const) {
    it(`${what}, under its name: a conflict, never a build`, async () => {
      const presence = db().collection('fiscal_presence')
      try {
        await presence.dropIndex(name)
        await presence.createIndex(key, { name, ...options })
        expect(await declaredIndexGaps({ models: ['FiscalPresence'] })).toEqual({ wouldBuild: [], conflicts: [conflict('FiscalPresence', name)] })
        expect(await missingDeclaredIndexes({ models: ['FiscalPresence'] })).toEqual([])
      } finally {
        await presence.dropIndex(name)
        await presence.createIndexes(declaredIndexSpecs(mongoose.model('FiscalPresence')) as any)
      }
      expect(await declaredIndexGaps({ models: ['FiscalPresence'] })).toEqual(NONE)
    }, 60_000)
  }

  it('a conflict refuses no serve, and no build makes it: in the verification\'s failures and its conflicts, for an operator to drop', async () => {
    // Review 1 of #1450, `rv1-samename`: the check listed them, so every handover was refused for indexes that no build
    // would make (MongoDB refuses at once, error 85 or 86): a restart, and the same again at the next update.
    const presence = db().collection('fiscal_presence')
    const vat = db().collection('vatregisterentries')
    const models = ['FiscalPresence', 'VatRegisterEntry']
    try {
      await presence.dropIndex('heartbeatAt_1')
      await presence.createIndex({ heartbeatAt: 1 }, { name: 'heartbeatAt_1', expireAfterSeconds: 3_600 })
      await vat.dropIndex('vat_row_frozen_unique')
      await vat.createIndex(VAT_KEY, { name: 'vat_row_frozen_unique', partialFilterExpression: { frozen: true } })
      // The serve's check: nothing it would build.
      expect(await missingDeclaredIndexes({ models })).toEqual([])
      const before = { presence: await indexesOf('fiscal_presence'), vat: await indexesOf('vatregisterentries') }
      // What the serve builds: both refused at once, nothing built or changed.
      const failed = await buildDeclaredIndexes({ models })
      expect(failed.map(f => f.model).sort()).toEqual(models.slice().sort())
      expect({ presence: await indexesOf('fiscal_presence'), vat: await indexesOf('vatregisterentries') }).toEqual(before)
      // The operator's view: each a failure that says what to do, and a conflict naming the index that holds its name.
      const report = await verifyIndexes({ models, settled: true })
      expect(report.failures.map(f => ({ model: f.model, index: f.index, needs: f.reason.startsWith('needs an operator: drop it'), conflict: f.conflict }))
        .sort((a, b) => a.model.localeCompare(b.model))).toEqual([
        { model: 'FiscalPresence', index: 'heartbeatAt_1', needs: true, conflict: expect.stringContaining('"expireAfterSeconds":3600') },
        { model: 'VatRegisterEntry', index: 'vat_row_frozen_unique', needs: true, conflict: expect.stringContaining('"partialFilterExpression":{"frozen":true}') },
      ])
      expect(report.wouldBuild).toEqual([])
      expect(report.conflicts).toEqual([conflict('FiscalPresence', 'heartbeatAt_1'), conflict('VatRegisterEntry', 'vat_row_frozen_unique')])
      expect(lastIndexReport()?.conflicts).toEqual(report.conflicts)
    } finally {
      await presence.dropIndex('heartbeatAt_1')
      await presence.createIndexes(declaredIndexSpecs(mongoose.model('FiscalPresence')) as any)
      await putBack()
    }
    expect(await declaredIndexGaps({ models })).toEqual(NONE)
  }, 60_000)
  describe('mend 2: one under another name that differs from the declared index only in its expiry', () => {
    /** What MongoDB does with the declared index beside `have` (under another name), and what `declaredIndexGap` says. */
    for (const [what, have, want, mongoBuilds] of [
      ['another expiry', { expireAfterSeconds: 100 }, { expireAfterSeconds: 200 }, false],
      ['no expiry, one declared', {}, { expireAfterSeconds: 200 }, false],
      ['an expiry, none declared', { expireAfterSeconds: 100 }, {}, false],
      ['unique, both with another expiry', { unique: true, expireAfterSeconds: 100 }, { unique: true, expireAfterSeconds: 200 }, false],
      ['plain, unique declared', {}, { unique: true }, true],
      ['unique, plain declared', { unique: true }, {}, true],
      ['plain, sparse declared', {}, { sparse: true }, true],
      ['sparse, plain declared', { sparse: true }, {}, true],
      ['plain, a partial filter declared', {}, { partialFilterExpression: { a: { $gt: 0 } } }, true],
      ['plain, unique with a partial filter declared', {}, { unique: true, partialFilterExpression: { a: { $gt: 0 } } }, true],
      ['unique, unique and sparse declared', { unique: true }, { unique: true, sparse: true }, true],
      ['plain, a collation declared', {}, { collation: { locale: 'en', strength: 2 } }, true],
      ['an expiry, another expiry and unique declared', { expireAfterSeconds: 100 }, { unique: true, expireAfterSeconds: 200 }, true],
      ['an expiry, another expiry and a collation declared', { expireAfterSeconds: 100 }, { expireAfterSeconds: 200, collation: { locale: 'en', strength: 2 } }, true],
    ] as const) {
      it(`${what}: ${mongoBuilds ? 'MongoDB builds a second index, so a build would' : 'MongoDB refuses it (85) and builds nothing, so a conflict'}`, async () => {
        const c = db().collection(`declared_indexes_mend2_${what.replace(/\W+/g, '_')}`)
        try {
          await c.insertOne({ a: 1 })
          await c.createIndex({ a: 1 }, { ...have, name: 'other' } as any)
          const existing = await c.indexes()
          const gap = declaredIndexGap(existing as any, { key: { a: 1 }, ...want })
          let refused: { code?: number } | undefined
          try {
            await c.createIndex({ a: 1 }, want as any)
          } catch (e) {
            refused = e as { code?: number }
          }
          const now = (await c.indexes()).map(ix => ix.name)
          if (mongoBuilds) {
            expect({ gap, refused, now }).toEqual({ gap: { kind: 'wouldBuild' }, refused: undefined, now: ['_id_', 'other', 'a_1'] })
          } else {
            expect({ gap, code: refused?.code, now }).toEqual({ gap: { kind: 'conflict', by: 'expiry', taken: expect.stringMatching(/^other \{"a":1\}/) }, code: 85, now: ['_id_', 'other'] })
          }
        } finally {
          await c.drop()
        }
      }, 60_000)
    }

    it('a TTL index of the declared key under another name with another expiry: no serve refused, a conflict, the build changes nothing', async () => {
      // Review 2 of #1450, `rv2-options`: it was `wouldBuild`, so every handover was refused for an index MongoDB never builds.
      const presence = db().collection('fiscal_presence')
      const models = ['FiscalPresence']
      try {
        await presence.dropIndex('heartbeatAt_1')
        await presence.createIndex({ heartbeatAt: 1 }, { name: 'presence_lapse', expireAfterSeconds: 3_600 })
        // The serve's check: nothing it would build.
        expect(await missingDeclaredIndexes({ models })).toEqual([])
        expect(await declaredIndexGaps({ models }))
          .toEqual({ wouldBuild: [], conflicts: [{ model: 'FiscalPresence', index: 'heartbeatAt_1', taken: expect.stringContaining('presence_lapse {"heartbeatAt":1} {"expireAfterSeconds":3600}'), needs: 'needs an operator: drop it' }] })
        const before = await indexesOf('fiscal_presence')
        // What the serve builds: refused at once (85), nothing built or changed.
        const failed = await buildDeclaredIndexes({ models })
        expect(failed.map(f => f.reason).join(' ')).toContain('equivalent index already exists')
        expect(await indexesOf('fiscal_presence')).toEqual(before)
        // The operator's view: a failure that says what to do, and the conflict.
        const report = await verifyIndexes({ models, settled: true })
        expect(report.failures.map(f => ({ index: f.index, reason: f.reason.split(' (')[0], conflict: f.conflict }))).toEqual([
          { index: 'heartbeatAt_1', reason: 'needs an operator: drop it: another index has its key and options but another expiry', conflict: expect.stringContaining('presence_lapse') },
        ])
        expect(report.wouldBuild).toEqual([])
        expect(report.conflicts?.map(c => [c.model, c.index])).toEqual([['FiscalPresence', 'heartbeatAt_1']])
        expect(await indexesOf('fiscal_presence')).toEqual(before)
      } finally {
        await presence.dropIndex('presence_lapse').catch(() => undefined)
        await presence.createIndexes(declaredIndexSpecs(mongoose.model('FiscalPresence')) as any)
      }
      expect(await declaredIndexGaps({ models })).toEqual(NONE)
    }, 60_000)
  })
})
