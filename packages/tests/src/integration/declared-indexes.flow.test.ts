import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { mongoose } from 'db/connection'
import 'db/models'
import { declaredIndexSpecs, lastIndexReport, missingDeclaredIndexes, verifyIndexes } from 'db/indexes/verify'

/**
 * #1448 (B51, review 3 of #1435, its probe `b51-rv3-index`): what a standby's check (`missingDeclaredIndexes`) and the
 * verification (`verifyIndexes`) count as a declared index that is THERE: an index of its name, its key and every option
 * that changes what it enforces. By the key alone, a key declared twice on one collection, plain and unique-partial
 * (`vatregisterentries`, `possessions`), was there for both once one of them was: with `vat_row_frozen_unique` dropped
 * the check listed nothing, and the serve built a unique index over the VAT register inside its 30 s.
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

describe('#1448: a declared index is there by its name, its key and what it enforces', () => {
  it('on a database every model\'s declarations built, with a document in each collection: none is missing', async () => {
    expect(await missingDeclaredIndexes()).toEqual([])
  }, 120_000)

  it('the unique-partial index of a key also declared plain, dropped over documents: listed, by the check and by the verification', async () => {
    const vat = db().collection('vatregisterentries')
    await vat.dropIndex('vat_row_frozen_unique')
    try {
      // The plain index of the same key is still there.
      expect((await vat.indexes()).some(ix => JSON.stringify(ix.key) === JSON.stringify({ orgId: 1, ledger: 1, period: 1, side: 1, rowNo: 1 }))).toBe(true)
      expect(await missingDeclaredIndexes()).toEqual([{ model: 'VatRegisterEntry', index: 'vat_row_frozen_unique' }])
      // The verification says it too (the status and the sys-admin health read its report): a failure, and the line
      // that every handover takes the restart route while it is missing (#1448, item 6).
      const report = await verifyIndexes({ models: ['VatRegisterEntry'], settled: true })
      expect(report.failures.map(f => f.index)).toEqual(['vat_row_frozen_unique'])
      expect(report.refuseHandover).toEqual([{ model: 'VatRegisterEntry', index: 'vat_row_frozen_unique' }])
      expect(lastIndexReport()?.refuseHandover).toEqual([{ model: 'VatRegisterEntry', index: 'vat_row_frozen_unique' }])
    } finally {
      await putBack()
    }
    expect(await missingDeclaredIndexes()).toEqual([])
    expect((await verifyIndexes({ models: ['VatRegisterEntry'], settled: true })).refuseHandover).toEqual([])
  }, 60_000)

  it('of its name and key, but not unique, or with no partial filter, or another: listed', async () => {
    const vat = db().collection('vatregisterentries')
    const key = { orgId: 1, ledger: 1, period: 1, side: 1, rowNo: 1 }
    try {
      for (const options of [
        { partialFilterExpression: { frozen: true } },
        { unique: true },
        { unique: true, partialFilterExpression: { frozen: false } },
      ]) {
        await vat.dropIndex('vat_row_frozen_unique')
        await vat.createIndex(key, { name: 'vat_row_frozen_unique', ...options })
        expect({ options, missing: await missingDeclaredIndexes({ models: ['VatRegisterEntry'] }) })
          .toEqual({ options, missing: [{ model: 'VatRegisterEntry', index: 'vat_row_frozen_unique' }] })
      }
    } finally {
      await putBack()
    }
  }, 60_000)

  it('its key and options under another name, or its name over another key: listed', async () => {
    const vat = db().collection('vatregisterentries')
    const sessions = db().collection('possessions')
    try {
      await vat.dropIndex('vat_row_frozen_unique')
      await vat.createIndex({ orgId: 1, ledger: 1, period: 1, side: 1, rowNo: 1 }, { name: 'frozen_rows', unique: true, partialFilterExpression: { frozen: true } })
      await sessions.dropIndex('open_session_of_cashier')
      await sessions.createIndex({ cashierId: 1 }, { name: 'open_session_of_cashier', partialFilterExpression: { status: 'open' } })
      expect(await missingDeclaredIndexes({ models: ['VatRegisterEntry', 'POSSession'] })).toEqual([
        { model: 'POSSession', index: 'open_session_of_cashier' },
        { model: 'VatRegisterEntry', index: 'vat_row_frozen_unique' },
      ])
    } finally {
      await putBack()
    }
  }, 60_000)

  for (const [what, name, key, options] of [
    ['a time-to-live index with another expiry', 'heartbeatAt_1', { heartbeatAt: 1 }, { expireAfterSeconds: 3_600 }],
    ['a sparse index built dense', 'desktopId_1', { desktopId: 1 }, {}],
  ] as const) {
    it(`${what}: listed`, async () => {
      const presence = db().collection('fiscal_presence')
      try {
        await presence.dropIndex(name)
        await presence.createIndex(key, { name, ...options })
        expect(await missingDeclaredIndexes({ models: ['FiscalPresence'] })).toEqual([{ model: 'FiscalPresence', index: name }])
      } finally {
        await presence.dropIndex(name)
        await presence.createIndexes(declaredIndexSpecs(mongoose.model('FiscalPresence')) as any)
      }
      expect(await missingDeclaredIndexes({ models: ['FiscalPresence'] })).toEqual([])
    }, 60_000)
  }
})
