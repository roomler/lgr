import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { createTestOrg, createTestPerson } from '../helpers/factories'
import { db, shop, sockets } from '../helpers/move-fixtures'
import { tokenize } from 'services/biz/auth.service'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { handleUplinkClose } from '../../../api/src/websocket/uplink'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { forgetAllHomes } from 'db/home/home'
import { Employee, Org, OrgHome, PersonalDataKey } from 'db/models'
import { clearVaultCache, forOrg, PersonalDataLockedError, PersonalDataOffMasterError } from 'services/biz/personal-data/personal-data.service'
import { planPersonalDataRestore } from 'services/biz/personal-data/restore'
import { importMoveBundle, writeMoveBundle } from 'services/biz/move/move-bundle'
import { preflightMove } from 'services/biz/move/move.service'

/**
 * FR-25 §3.11 (#1387): payroll and employees' personal data stay on lgrai.app. A store's server (a master) refuses
 * them in its own words wherever a person acts, a move's preflight refuses an org that holds any, the master's import
 * refuses a copy that carries any, and a restore on a master refuses a bundle with them. And, anywhere: the vault never
 * makes a fresh key for an org that already holds sealed values.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
const FAKE_EGN = '7513020014'
const NODE = 'master-aaaaaaaaaaaaaaaa'
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const saved = { role: config.node.role, id: (config.node as any).id }
const scratch = mkdtempSync(join(tmpdir(), 'lgr-pd-master-'))
let app: Elysia
let n = 0

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
  rmSync(scratch, { recursive: true, force: true })
}, 60_000)

afterEach(async () => {
  for (const ws of sockets.splice(0)) await handleUplinkClose(ws)
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  forgetAllHomes()
  clearVaultCache()
  await clearCollections()
}, 60_000)

/** This process as a master that is home of `orgId`. */
async function asMasterHomeOf(orgId: unknown) {
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = NODE
  await OrgHome.create({ orgId, home: NODE, epoch: 1, state: 'active', since: new Date() } as any)
  await Org.collection.updateOne({ _id: orgId as any }, { $set: { homeEpochHighWater: 1 } })
  forgetAllHomes()
  clearVaultCache()
}

async function adminOf(orgId: unknown) {
  const person = await createTestPerson(new mongoose.Types.ObjectId(String(orgId)), { role: 'admin', permissions: [] })
  return (signer as any).decorator.jwt.sign(await tokenize(person))
}

function call(orgId: unknown, method: string, path: string, token: string, body?: unknown) {
  return app.handle(new Request(`http://localhost/api/org/${String(orgId)}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }))
}

const newEmployee = (over: Record<string, unknown> = {}) => ({
  employeeNumber: `E-${++n}`, firstName: 'Jane', lastName: 'Example', department: 'Sales', position: 'Clerk',
  employmentType: 'full_time', contractStartDate: '2026-01-01', salary: { baseSalary: 1000, currency: 'EUR', frequency: 'monthly' },
  ...over,
})

describe("a store's server refuses personal data in its own words (FR-25 §3.11)", () => {
  it('the vault: no key row is made, nothing sealed or opened, and the words are never the KEK\'s', async () => {
    const org = await createTestOrg()
    await asMasterHomeOf(org._id)
    const refused = await captureRejection(forOrg(org._id))
    expect(refused).toBeInstanceOf(PersonalDataOffMasterError)
    expect(refused).not.toBeInstanceOf(PersonalDataLockedError)
    expect(refused).toMatchObject({ code: 'personal_data_on_lgrai_only', statusCode: 409 })
    expect(String(refused.message)).not.toContain('KEK')
    expect(await PersonalDataKey.countDocuments({ orgId: org._id })).toBe(0)
  })

  it('an employee with personal fields is refused with a 409 and its code, and nothing is half-made', async () => {
    const org = await createTestOrg()
    const token = await adminOf(org._id)
    await asMasterHomeOf(org._id)
    const number = `E-master-${++n}`
    const res = await call(org._id, 'POST', '/payroll/employee', token, newEmployee({ employeeNumber: number, personal: { nationalId: FAKE_EGN } }))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ code: 'personal_data_on_lgrai_only', message: "Payroll and employees' personal data are kept on lgrai.app, never on a store's server." })
    expect(await Employee.countDocuments({ employeeNumber: number })).toBe(0)
    expect(await PersonalDataKey.countDocuments({ orgId: org._id })).toBe(0)
  })

  it('the engine that seals payroll is not chosen, and a payroll import is refused', async () => {
    const org = await createTestOrg()
    const token = await adminOf(org._id)
    await asMasterHomeOf(org._id)
    const res = await call(org._id, 'PUT', '', token, { settings: { payroll: { engine: 'bg' } } })
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('personal_data_on_lgrai_only')
    expect(((await Org.findById(org._id).lean()) as any).settings?.payroll?.engine).toBeUndefined()
    // The rest of the settings still save.
    expect((await call(org._id, 'PUT', '', token, { settings: { timezone: 'Europe/Sofia' } })).status).toBe(200)

    const imported = await call(org._id, 'POST', '/payroll/import/employees', token, { dryRun: true, people: [] })
    expect(imported.status).toBe(409)
    expect((await imported.json()).code).toBe('personal_data_on_lgrai_only')
  })

  it('on lgrai.app the same calls go on', async () => {
    const org = await createTestOrg()
    const token = await adminOf(org._id)
    const res = await call(org._id, 'POST', '/payroll/employee', token, newEmployee({ personal: { nationalId: FAKE_EGN } }))
    expect(res.status).toBe(200)
    expect(await PersonalDataKey.countDocuments({ orgId: org._id })).toBe(1)
    expect((await call(org._id, 'PUT', '', token, { settings: { payroll: { engine: 'bg' } } })).status).toBe(200)
  })

  it('a restore on a master refuses a bundle that carries personal data, before anything is written', async () => {
    const org = await createTestOrg()
    const vault = await forOrg(org._id)
    const id = new mongoose.Types.ObjectId()
    const raw = { _id: id, orgId: org._id, employeeNumber: 'E-1', personal: vault.seal('Employee', String(id), 'personal', { nationalId: FAKE_EGN }) }
    const row: any = await PersonalDataKey.collection.findOne({ orgId: org._id })
    await asMasterHomeOf(org._id)
    for (const byCollection of [new Map([['PersonalDataKey', [row]]]), new Map([['Employee', [raw]]]), new Map([['Employee', [{ _id: id, orgId: org._id }]]])]) {
      const refused = await captureRejection(planPersonalDataRestore(byCollection as any, null))
      expect(refused).toBeInstanceOf(PersonalDataOffMasterError)
    }
    // A bundle with none goes on.
    expect(await planPersonalDataRestore(new Map([['Contact', [{ _id: id }]]]) as any, null)).toBeTruthy()
  })
})

describe('the borders of a move (FR-20.79, FR-25 §3.11)', () => {
  it("the preflight refuses an org of any mode holding personal data: an employee, or a key row alone", async () => {
    const s = await shop()
    const failed = async () => (await preflightMove(String(s.orgId), s.nodeId, s.allow)).checks.filter(c => !c.ok).map(c => c.name)
    expect(await failed()).toEqual([])
    // An employee with nothing sealed: not a books org, and still refused.
    const plain = await Employee.create({ orgId: s.orgId, ...newEmployee() } as any)
    expect(await failed()).toEqual(['personal_data_stays'])
    const check = (await preflightMove(String(s.orgId), s.nodeId, s.allow)).checks.find(c => c.name === 'personal_data_stays')
    expect(check?.detail).toContain('Employee')
    await Employee.collection.deleteOne({ _id: plain._id })
    expect(await failed()).toEqual([])
    await forOrg(s.orgId)
    expect(await failed()).toEqual(['personal_data_stays'])
  }, 60_000)

  it("the master's import refuses a copy that carries a key row or sealed values, by its code", async () => {
    const s = await shop()
    await forOrg(s.orgId)
    const path = join(scratch, `with-keys-${++n}.ndjson.zst`)
    await writeMoveBundle(db(), s.orgId, path)
    const target = mongoose.connection.getClient().db(`${db().databaseName}-pd-${n}`)
    try {
      const refused = await captureRejection(importMoveBundle(target as any, s.orgId, path, { applyCredentials: async xs => ({ live: xs.map(String), unopened: 0 }) }))
      expect(refused?.code).toBe('personal_data_stays')
      expect(String(refused?.message)).toContain('PersonalDataKey')
      expect(await target.collection('personaldatakeys').countDocuments({})).toBe(0)
    } finally {
      await target.dropDatabase()
    }
    // And an employee alone, sealed values with no key row.
    await PersonalDataKey.collection.deleteMany({ orgId: s.orgId })
    await Employee.collection.insertOne({ orgId: s.orgId, employeeNumber: 'E-x', personal: 'pd1.x.y.z' } as any)
    const second = join(scratch, `with-employee-${++n}.ndjson.zst`)
    await writeMoveBundle(db(), s.orgId, second)
    const other = mongoose.connection.getClient().db(`${db().databaseName}-pd-${n}`)
    try {
      const refused = await captureRejection(importMoveBundle(other as any, s.orgId, second, { applyCredentials: async xs => ({ live: xs.map(String), unopened: 0 }) }))
      expect(refused?.code).toBe('personal_data_stays')
      expect(await other.collection('employees').countDocuments({})).toBe(0)
    } finally {
      await other.dropDatabase()
    }
  }, 60_000)
})

describe('the vault never makes a key over sealed values (#1387)', () => {
  it("an org whose key row is gone keeps its sealed values locked, by name, and no new row is made", async () => {
    const org = await createTestOrg()
    const vault = await forOrg(org._id)
    const id = new mongoose.Types.ObjectId()
    await Employee.collection.insertOne({ _id: id, orgId: org._id, employeeNumber: 'E-sealed', personal: vault.seal('Employee', String(id), 'personal', { nationalId: FAKE_EGN }) } as any)
    // The row is lost (or set aside): a fresh key would orphan the value above for good.
    await PersonalDataKey.collection.deleteMany({ orgId: org._id })
    clearVaultCache()
    const refused = await captureRejection(forOrg(org._id))
    expect(refused).toBeInstanceOf(PersonalDataLockedError)
    expect(String(refused.message)).toContain(String(org._id))
    expect(String(refused.message)).toContain('Employee')
    expect(await PersonalDataKey.countDocuments({ orgId: org._id })).toBe(0)
    // A run's item counts too.
    await Employee.collection.deleteMany({ orgId: org._id })
    await db().collection('payrollruns').insertOne({ orgId: org._id, sealedItems: [{ employeeId: id, sealed: 'pd1.a.b.c' }] })
    expect(await captureRejection(forOrg(org._id))).toBeInstanceOf(PersonalDataLockedError)
    // An org with nothing sealed gets its first key as before.
    await db().collection('payrollruns').deleteMany({ orgId: org._id })
    await db().collection('employees').insertOne({ orgId: org._id, employeeNumber: 'E-plain' })
    await forOrg(org._id)
    expect(await PersonalDataKey.countDocuments({ orgId: org._id })).toBe(1)
  })
})
