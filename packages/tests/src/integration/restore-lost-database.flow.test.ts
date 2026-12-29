import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Types } from 'mongoose'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { BackupRun, Contact, RestoreRun } from 'db/models'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { applyRestore, inspectBundle } from 'services/biz/backup/backup-restore.service'
import { READER, rowsOf } from 'services/biz/backup/bundle-rows'
import { insertDocs } from 'services/biz/backup/restore-insert'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { createTestContact, createTestOrg, createTestUser } from '../helpers/factories'

/**
 * #1729: a restore says "completed" only where every row of the bundle was written, or refused by a unique index. The
 * driver throws one class of error for both a refused row and a lost connection, and the second names no row.
 */
setDefaultTimeout(60_000)
let TMP = ''
beforeAll(async () => {
  await setupTestDB()
  TMP = mkdtempSync(join(tmpdir(), 'lgr-lost-'))
  config.upload.dir = TMP
}, 60_000)
afterAll(async () => {
  await teardownTestDB()
  if (TMP) rmSync(TMP, { recursive: true, force: true })
}, 60_000)

const contacts: any = Contact.collection
const insertMany = contacts.insertMany
afterEach(async () => {
  contacts.insertMany = insertMany
  await clearCollections()
}, 30_000)

/** What the driver throws where the connection went while a batch was on its way (`bulk/common.js`, "return early"). */
function lostConnection(): Error {
  const { MongoBulkWriteError, MongoNetworkError } = mongoose.mongo as any
  return new MongoBulkWriteError(new MongoNetworkError('connection 7 to 127.0.0.1:27017 closed'), { insertedCount: 0, insertedIds: {} })
}

/** The nth insert of contacts (from 1) writes the first row of its batch, and then ends as `end` says. */
function interrupt(which: number[], end: () => Error) {
  let n = 0
  contacts.insertMany = async function (this: any, docs: any[], options: any) {
    if (!which.includes(++n)) return insertMany.call(this, docs, options)
    await insertMany.call(this, docs.slice(0, 1), options)
    throw end()
  }
}

async function shop(slug: string) {
  const org = await createTestOrg({ slug } as any)
  const orgId = String(org._id as Types.ObjectId)
  const admin = await createTestUser(org._id as Types.ObjectId, { email: `${slug}@lost.test`, role: 'admin' } as any)
  const actor = { userId: String(admin._id), email: `${slug}@lost.test` }
  for (const companyName of ['Първи', 'Втори', 'Трети']) await createTestContact(org._id as Types.ObjectId, { companyName } as any)
  await runBackupForOrg(orgId, '2026-12-01', { kind: 'full' })
  const run: any = await BackupRun.findOne({ orgId }).lean().exec()
  // After the backup one contact is deleted and one is new.
  await Contact.deleteOne({ orgId, companyName: 'Първи' }).exec()
  await createTestContact(org._id as Types.ObjectId, { companyName: 'Нов' } as any)
  const names = async () => (await Contact.find({ orgId }).lean().exec()).map((c: any) => c.companyName).sort()
  const restore = async (mode: 'merge' | 'replace') => {
    const source = { type: 'run' as const, runId: String(run._id) }
    const inspection: any = await inspectBundle(orgId, source, actor)
    const said = await applyRestore(orgId, source, { mode, confirmSlug: slug, inspectionId: String(inspection._id), actor })
      .then((r: any) => ({ run: r, error: null as any }), (error: any) => ({ run: null, error }))
    return { ...said, row: await RestoreRun.findOne({ orgId, mode }).sort({ _id: -1 }).lean().exec() as any }
  }
  return { orgId, names, restore }
}
const plain = rowsOf(new Map())
const BEFORE = ['Втори', 'Нов', 'Трети']

describe('a restore that loses the database', () => {
  for (const mode of ['merge', 'replace'] as const) {
    it(`${mode}: goes back, and never says that it has completed`, async () => {
      const s = await shop(`lost-${mode}`)
      interrupt([1], lostConnection)
      const { run, row, error } = await s.restore(mode)
      expect(run).toBeNull()
      expect(error.message).toContain('closed')
      expect([error.code, error.safetyFilename]).toEqual([undefined, undefined])
      expect([row.status, row.rolledBack]).toEqual(['rolled_back', true])
      expect(await s.names()).toEqual(BEFORE)
    })
  }

  it('loses it on the way back too, and begins that collection again', async () => {
    const s = await shop('lost-twice')
    interrupt([1, 2, 3], lostConnection)
    const { row } = await s.restore('replace')
    expect(row.status).toBe('rolled_back')
    expect(await s.names()).toEqual(BEFORE)
  })

  it('says that the way back failed where a row of the safety copy could not be put back', async () => {
    const s = await shop('lost-row')
    const refused = () => new (mongoose.mongo as any).MongoBulkWriteError({ message: 'E11000', code: 11000, writeErrors: [{ code: 11000 }, { code: 11000 }] }, { insertedCount: 1, insertedIds: {} })
    let n = 0
    contacts.insertMany = async function (this: any, docs: any[], options: any) {
      if (++n === 1) throw lostConnection()
      await insertMany.call(this, docs.slice(0, 1), options)
      throw refused()
    }
    const { row, error } = await s.restore('replace')
    // What the page says it by, with the safety copy's name.
    expect([error.code, error.safetyFilename]).toEqual(['restore_way_back_failed', row.safetyFilename])
    expect(row.safetyFilename).toContain('pre-restore')
    expect([row.status, row.rolledBack]).toEqual(['failed', false])
    expect(row.rollbackDetail).toContain('2 of 3 documents of the safety copy were refused')
    expect(row.rollbackDetail).toContain('must be restored by hand')
  })
})

describe('the rows written and refused are all the rows', () => {
  const rows = (orgId: any, n: number) => Array.from({ length: n }, (_, i) => ({ _id: new mongoose.Types.ObjectId(), orgId, type: 'customer', companyName: `К${i}` }))

  it('counts what a unique index refused, over more than one batch', async () => {
    const docs = rows(new mongoose.Types.ObjectId(), 1200)
    await insertDocs('Contact', docs.slice(490, 520), plain)
    expect(await insertDocs('Contact', docs, plain)).toEqual({ inserted: 1170, conflicts: 30 })
  })

  it('throws for a row refused for another reason, and for a count that does not add up', async () => {
    const docs = rows(new mongoose.Types.ObjectId(), 3)
    const { MongoBulkWriteError } = mongoose.mongo as any
    for (const errors of [[{ code: 121 }], [{ code: 11000 }, { code: 121 }], [{ code: 11000 }]]) {
      contacts.insertMany = async () => { throw new MongoBulkWriteError({ message: 'refused', code: errors[0]!.code, writeErrors: errors }, { insertedCount: 1, insertedIds: {} }) }
      const said = await insertDocs('Contact', docs, plain).then(r => r as any, e => e)
      expect(said).toBeInstanceOf(Error)
    }
  })
})

describe('a bundle whose reading ends in the middle (#1729)', () => {
  it('is an error in words, and the organisation is as it was', async () => {
    const { names, restore } = await shop('reader-ends')
    const step = READER.stepMs
    // From the first write on, the reading process has no time left: the way back has a reader of its own, with no end.
    contacts.insertMany = async function (this: any, docs: any[], options: any) {
      READER.stepMs = 0
      return insertMany.call(this, docs, options)
    }
    try {
      const { error, row } = await restore('replace')
      expect(error?.message).toBe('this backup takes longer to read than a restore may take')
      expect([row.status, row.rolledBack, row.ahead]).toEqual(['rolled_back', true, undefined])
    } finally { READER.stepMs = step }
    expect(await names()).toEqual(BEFORE)
  })

  it('before anything is written it says that nothing was changed', async () => {
    const { names, restore, orgId } = await shop('reader-late')
    const open = READER.openMs
    READER.openMs = 0
    try {
      expect(String((await restore('merge').then(() => null, e => e))?.message)).toBe('this backup takes longer to read than a restore may take. Nothing was changed')
    } finally { READER.openMs = open }
    expect((await RestoreRun.findOne({ orgId, mode: 'inspect' }).lean().exec() as any).status).toBe('failed')
    expect(await names()).toEqual(BEFORE)
  })
})
