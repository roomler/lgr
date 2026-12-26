import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { createTestOrg, createTestPerson } from '../helpers/factories'
import { db, orgDir, shop, sockets } from '../helpers/move-fixtures'
import { tokenize } from 'services/biz/auth.service'
import { logger } from 'services/logger'
import { isReadOnlyRoute } from 'services/biz/route-class'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { handleUplinkClose } from '../../../api/src/websocket/uplink'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { HOME_CACHE_MS, forgetAllHomes, homeOf } from 'db/home/home'
import {
  AbsenceEntry, Employee, EmploymentContract, Identity, LeaveBalance, NodeState, Org, OrgHome, OrgMove, PayrollRun, Payslip, PersonalDataKey, Timesheet,
} from 'db/models'
import { clearVaultCache, forOrg, PersonalDataLockedError, PersonalDataOffMasterError } from 'services/biz/personal-data/personal-data.service'
import { nationalIdLookup } from 'services/biz/personal-data/employee-personal'
import { planPersonalDataRestore } from 'services/biz/personal-data/restore'
import { PERSONAL_DATA_MODELS, personalDataHeldIn } from 'services/biz/personal-data/sealed-paths'
import { importMoveBundle, orgHasData, writeMoveBundle } from 'services/biz/move/move-bundle'
import { copyFor, moveTick, movesForNode, preflightMove, startMove } from 'services/biz/move/move.service'
import { moveWorkerTick } from 'services/biz/move/move-worker.service'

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
const saved = { role: config.node.role, id: (config.node as any).id, tokenFile: config.outbox.tokenFile }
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
  ;(config.outbox as any).tokenFile = saved.tokenFile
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
    // #1387: passing, the check carries no failure text.
    const passing = (await preflightMove(String(s.orgId), s.nodeId, s.allow)).checks.find(c => c.name === 'personal_data_stays')
    expect(passing).toEqual({ name: 'personal_data_stays', ok: true })
    // An employee with nothing sealed: not a books org, and still refused.
    const plain = await Employee.create({ orgId: s.orgId, ...newEmployee() } as any)
    expect(await failed()).toEqual(['personal_data_stays'])
    // #1387: the detail says what in words, never a model's name.
    const detail = async () => (await preflightMove(String(s.orgId), s.nodeId, s.allow)).checks.find(c => c.name === 'personal_data_stays')?.detail ?? ''
    expect(await detail()).toContain('this organisation holds employees')
    expect(await detail()).not.toContain('Employee')
    await Employee.collection.deleteOne({ _id: plain._id })
    expect(await failed()).toEqual([])
    await forOrg(s.orgId)
    expect(await failed()).toEqual(['personal_data_stays'])
    expect(await detail()).toContain("the key to employees' personal data")
    expect(await detail()).not.toContain('PersonalDataKey')
  }, 60_000)

  it('one list holds the border (#1387): a leave balance alone, or a timesheet alone, is refused by the preflight, the import and a restore on a master', async () => {
    for (const [Model, doc, words] of [
      [LeaveBalance, { employeeId: new mongoose.Types.ObjectId(), year: 2026, entitled: 20 }, 'leave balances'],
      [Timesheet, { employeeId: new mongoose.Types.ObjectId(), date: new Date('2026-11-10'), hoursWorked: 8 }, 'timesheets'],
    ] as const) {
      const s = await shop()
      const failed = async () => (await preflightMove(String(s.orgId), s.nodeId, s.allow)).checks.filter(c => !c.ok)
      expect(await failed()).toEqual([])
      const inserted = await (Model as any).collection.insertOne({ orgId: s.orgId, ...doc })
      expect(await personalDataHeldIn(s.orgId)).toBe((Model as any).modelName)
      const [check] = await failed()
      expect(check).toMatchObject({ name: 'personal_data_stays' })
      expect(check.detail).toContain(words)
      // The import of a copy that carries it.
      const path = join(scratch, `one-${++n}.ndjson.zst`)
      await writeMoveBundle(db(), s.orgId, path)
      const target = mongoose.connection.getClient().db(`${db().databaseName}-one-${n}`)
      try {
        const refused = await captureRejection(importMoveBundle(target as any, s.orgId, path, { refusePersonalData: true, applyCredentials: async xs => ({ live: xs.map(String), unopened: 0 }) }))
        expect({ model: (Model as any).modelName, code: refused?.code }).toEqual({ model: (Model as any).modelName, code: 'personal_data_stays' })
        expect(String(refused?.message)).toContain(words)
      } finally {
        await target.dropDatabase()
      }
      // A restore on a master.
      ;(config.node as any).role = 'master'
      const restoring = await captureRejection(planPersonalDataRestore(new Map([[(Model as any).modelName, [{ _id: inserted.insertedId, orgId: s.orgId, ...doc }]]]) as any, null))
      expect(restoring).toBeInstanceOf(PersonalDataOffMasterError)
      ;(config.node as any).role = 'global'
      for (const ws of sockets.splice(0)) await handleUplinkClose(ws)
      await clearCollections()
    }
    // The list itself: §3.11's models, the timesheet and the key row.
    expect([...PERSONAL_DATA_MODELS].sort()).toEqual(['AbsenceEntry', 'Employee', 'EmploymentContract', 'LeaveBalance', 'PayrollRun', 'Payslip', 'PersonalDataKey', 'Timesheet'])
  }, 120_000)

  it("the master's import refuses a copy that carries a key row or sealed values, by its code", async () => {
    const s = await shop()
    await forOrg(s.orgId)
    const path = join(scratch, `with-keys-${++n}.ndjson.zst`)
    await writeMoveBundle(db(), s.orgId, path)
    const target = mongoose.connection.getClient().db(`${db().databaseName}-pd-${n}`)
    try {
      const refused = await captureRejection(importMoveBundle(target as any, s.orgId, path, { refusePersonalData: true, applyCredentials: async xs => ({ live: xs.map(String), unopened: 0 }) }))
      expect(refused?.code).toBe('personal_data_stays')
      expect(String(refused?.message)).toContain("the key to employees' personal data")
      expect(String(refused?.message)).not.toContain('PersonalDataKey')
      expect(await target.collection('personaldatakeys').countDocuments({})).toBe(0)
    } finally {
      await target.dropDatabase()
    }
    // #1387: only a move's first import refuses (`importCopy` asks it). By default the copy is taken whole: a re-seed
    // and its rollback put back what the server already held.
    const whole = mongoose.connection.getClient().db(`${db().databaseName}-pd-whole-${n}`)
    try {
      await importMoveBundle(whole as any, s.orgId, path, { applyCredentials: async xs => ({ live: xs.map(String), unopened: 0 }) })
      expect(await whole.collection('personaldatakeys').countDocuments({ orgId: s.orgId })).toBe(1)
    } finally {
      await whole.dropDatabase()
    }
    // And an employee alone, sealed values with no key row.
    await PersonalDataKey.collection.deleteMany({ orgId: s.orgId })
    await Employee.collection.insertOne({ orgId: s.orgId, employeeNumber: 'E-x', personal: 'pd1.x.y.z' } as any)
    const second = join(scratch, `with-employee-${++n}.ndjson.zst`)
    await writeMoveBundle(db(), s.orgId, second)
    const other = mongoose.connection.getClient().db(`${db().databaseName}-pd-${n}`)
    try {
      const refused = await captureRejection(importMoveBundle(other as any, s.orgId, second, { refusePersonalData: true, applyCredentials: async xs => ({ live: xs.map(String), unopened: 0 }) }))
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

describe("a master refuses every payroll write, before any database work (#1387)", () => {
  /** What a master's org may hold of payroll at worst: an employee and a draft run written before the guard, raw. */
  async function masterWithPayroll() {
    const org = await createTestOrg()
    const token = await adminOf(org._id)
    const employee = new mongoose.Types.ObjectId()
    await Employee.collection.insertOne({ _id: employee, orgId: org._id, ...newEmployee(), contractStartDate: new Date('2026-01-01'), status: 'active' } as any)
    const run = new mongoose.Types.ObjectId()
    await PayrollRun.collection.insertOne({ _id: run, orgId: org._id, name: 'November', period: { from: new Date('2026-11-01'), to: new Date('2026-11-30') }, currency: 'EUR', status: 'draft', items: [], totals: { grossPay: 0, totalDeductions: 0, netPay: 0, totalEmployerCost: 0, employeeCount: 0 } } as any)
    await asMasterHomeOf(org._id)
    return { org, token, employee: String(employee), run: String(run) }
  }

  const refusedWithItsWords = async (res: Response) => {
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ code: 'personal_data_on_lgrai_only', message: "Payroll and employees' personal data are kept on lgrai.app, never on a store's server." })
  }

  it('each write the review named: 409 with its words, and nothing written', async () => {
    const m = await masterWithPayroll()
    const counts = async () => ({
      employees: await Employee.countDocuments({ orgId: m.org._id }),
      runs: await PayrollRun.countDocuments({ orgId: m.org._id }),
      payslips: await Payslip.countDocuments({ orgId: m.org._id }),
      contracts: await EmploymentContract.countDocuments({ orgId: m.org._id }),
      timesheets: await Timesheet.countDocuments({ orgId: m.org._id }),
      absences: await AbsenceEntry.countDocuments({ orgId: m.org._id }),
      leave: await LeaveBalance.countDocuments({ orgId: m.org._id }),
      keys: await PersonalDataKey.countDocuments({ orgId: m.org._id }),
    })
    const before = await counts()
    const runBefore = await PayrollRun.collection.findOne({ _id: new mongoose.Types.ObjectId(m.run) })
    // An employee with NO personal field: its salary would be stored in clear, and the vault is never asked.
    await refusedWithItsWords(await call(m.org._id, 'POST', '/payroll/employee', m.token, newEmployee()))
    await refusedWithItsWords(await call(m.org._id, 'POST', '/payroll/run', m.token, { name: 'December', period: { from: '2026-12-01', to: '2026-12-31' }, currency: 'EUR' }))
    // The generic engine writes each person's gross and net into the run's items.
    await refusedWithItsWords(await call(m.org._id, 'POST', `/payroll/run/${m.run}/calculate`, m.token, {}))
    await refusedWithItsWords(await call(m.org._id, 'POST', `/payroll/run/${m.run}/approve`, m.token))
    await refusedWithItsWords(await call(m.org._id, 'POST', '/payroll/payslip', m.token, { payrollRunId: m.run, employeeId: m.employee, period: { from: '2026-10-01', to: '2026-10-31' }, grossPay: 1000, totalDeductions: 200, netPay: 800, paymentMethod: 'bank_transfer', earnings: [], deductions: [] }))
    await refusedWithItsWords(await call(m.org._id, 'POST', '/payroll/contract', m.token, { employeeId: m.employee, date: '2026-01-01', number: 'C-1' }))
    await refusedWithItsWords(await call(m.org._id, 'POST', '/payroll/timesheet', m.token, { employeeId: m.employee, date: '2026-11-10', hoursWorked: 8, overtimeHours: 0, type: 'regular', status: 'submitted' }))
    // An absence of a person this server does not hold: refused before the person is looked up.
    await refusedWithItsWords(await call(m.org._id, 'POST', '/payroll/absence', m.token, { employeeId: String(new mongoose.Types.ObjectId()), from: '2026-11-03', to: '2026-11-04', workingDays: 2, code: 'sick' }))
    await refusedWithItsWords(await call(m.org._id, 'PUT', '/payroll/leave-balance', m.token, { employeeId: m.employee, year: 2026, entitled: 20 }))
    await refusedWithItsWords(await call(m.org._id, 'POST', '/payroll/import/employees', m.token, { dryRun: false, people: [] }))
    expect(await counts()).toEqual(before)
    expect(await PayrollRun.collection.findOne({ _id: new mongoose.Types.ObjectId(m.run) })).toEqual(runBefore)
  }, 60_000)

  it('a foreign org\'s URL still gets the tenant guard\'s 403, and no session a 401, before the 409: a write of each of the eight payroll controllers', async () => {
    // Another org's admin, made before this process turns master.
    const stranger = await adminOf((await createTestOrg())._id)
    const m = await masterWithPayroll()
    // One write of each controller that carries the guard (`payrollStaysOnLgrai`), and two more of the employee's and the run's.
    const writes: Array<[string, string, unknown]> = [
      ['POST', '/payroll/employee', newEmployee()],
      ['PUT', `/payroll/employee/${m.employee}`, { firstName: 'Ivanka' }],
      ['POST', '/payroll/run', { name: 'December', period: { from: '2026-12-01', to: '2026-12-31' }, currency: 'EUR' }],
      ['POST', `/payroll/run/${m.run}/calculate`, {}],
      ['POST', '/payroll/payslip', { payrollRunId: m.run, employeeId: m.employee, period: { from: '2026-10-01', to: '2026-10-31' }, grossPay: 1000, totalDeductions: 200, netPay: 800, paymentMethod: 'bank_transfer', earnings: [], deductions: [] }],
      ['POST', '/payroll/contract', { employeeId: m.employee, date: '2026-01-01', number: 'C-1' }],
      ['POST', '/payroll/absence', { employeeId: m.employee, from: '2026-11-03', to: '2026-11-04', workingDays: 2, code: 'incapacity' }],
      ['PUT', '/payroll/leave-balance', { employeeId: m.employee, year: 2026, entitled: 20 }],
      ['POST', '/payroll/timesheet', { employeeId: m.employee, date: '2026-11-10', hoursWorked: 8, overtimeHours: 0, type: 'regular', status: 'submitted' }],
      ['POST', '/payroll/import/employees', { dryRun: false, people: [] }],
    ]
    // Each of the eight is walked: employee, run, payslip, contract, absence, leave balance, timesheet, import.
    expect(new Set(writes.map(([, path]) => path.split('/')[2])).size).toBe(8)
    for (const [method, path, body] of writes) {
      const anonymous = await app.handle(new Request(`http://localhost/api/org/${String(m.org._id)}${path}`, {
        method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }))
      expect({ path, status: anonymous.status }).toEqual({ path, status: 401 })
      const foreign = await call(m.org._id, method, path, stranger, body)
      expect({ path, status: foreign.status }).toEqual({ path, status: 403 })
      expect((await foreign.json()).code).not.toBe('personal_data_on_lgrai_only')
    }
    // The org's own admin meets the 409.
    await refusedWithItsWords(await call(m.org._id, 'POST', '/payroll/employee', m.token, newEmployee()))
  }, 60_000)

  it('every writing route of the payroll API, walked from the route table, is refused; its reads answer', async () => {
    const m = await masterWithPayroll()
    const writes = (app as any).routes
      .filter((r: any) => typeof r.path === 'string' && r.path.startsWith('/api/org/:orgId/payroll/') && !isReadOnlyRoute(r.method, r.path))
    // The payroll API's writes, all of them: a route added under it is walked too.
    expect(writes.length).toBeGreaterThanOrEqual(29)
    const answers: string[] = []
    for (const r of writes) {
      const path = String(r.path).replace('/api/org/:orgId', '').replace(/:id\b/, m.run).replace(/:(\w+)/g, 'x')
      const res = await call(m.org._id, r.method, path, m.token, {})
      answers.push(`${r.method} ${r.path} ${res.status} ${res.status === 409 ? (await res.json()).code : ''}`)
    }
    expect(answers.filter(a => !a.endsWith(' 409 personal_data_on_lgrai_only'))).toEqual([])
    // Reads stay allowed: there is nothing to find.
    for (const path of ['/payroll/employee', '/payroll/run', '/payroll/payslip', '/payroll/timesheet', '/payroll/contract', '/payroll/absence', '/payroll/leave-balance']) {
      expect({ path, status: (await call(m.org._id, 'GET', path, m.token)).status }).toEqual({ path, status: 200 })
    }
    // On lgrai.app the same write goes on.
    ;(config.node as any).role = 'global'
    forgetAllHomes()
    await OrgHome.deleteMany({ orgId: m.org._id })
    await Org.collection.updateOne({ _id: m.org._id as any }, { $unset: { homeEpochHighWater: '' } })
    forgetAllHomes()
    expect((await call(m.org._id, 'POST', '/payroll/run', m.token, { name: 'December', period: { from: '2026-12-01', to: '2026-12-31' }, currency: 'EUR' })).status).toBe(200)
  }, 60_000)
})

describe('a move refused at its border, end to end (FR-20.79, #1387)', () => {
  it("the master's first import refuses a copy carrying a timesheet: nothing of the org stays there, lgrai.app aborts, unfreezes and words the code", async () => {
    const s = await shop()
    const move: any = await startMove(String(s.orgId), s.nodeId, { id: String(s.ana.user._id) }, s.allow)
    // Past the preflight, raw (the freeze refuses the app's writes): what a bug or a hand might leave. A timesheet sorts
    // after most of the copy, so the import has written the rest before it meets it.
    await db().collection('timesheets').insertOne({ orgId: s.orgId, employeeId: new mongoose.Types.ObjectId(), date: new Date('2026-11-10'), hoursWorked: 8 })
    expect(await moveTick(new Date(Date.now() + 2 * HOME_CACHE_MS + 1_000))).toBe(1)
    const built: any = await OrgMove.findById(move._id).lean()
    expect(Object.keys(built.digests)).toContain('timesheets')
    const carried = Object.keys(built.digests).filter(c => c !== 'timesheets')
    expect(carried.filter(c => c < 'timesheets').length).toBeGreaterThanOrEqual(3)
    const [view] = await movesForNode(s.nodeId)
    const paths = await copyFor(s.nodeId, String(move._id))
    const bundle = join(scratch, `refused-${++n}.ndjson.zst`)
    const files = join(scratch, `refused-${n}.files.ndjson.zst`)
    copyFileSync(paths.bundle, bundle)
    copyFileSync(paths.files, files)

    // lgrai.app's state, kept while this database is the master's.
    const lgraiState: Array<[string, any[]]> = []
    for (const c of await db().listCollections({}, { nameOnly: true }).toArray()) {
      if (String(c.name).startsWith('system.')) continue
      const docs = await db().collection(c.name).find({}).toArray()
      if (docs.length) lgraiState.push([c.name, docs])
    }
    for (const ws of sockets.splice(0)) await handleUplinkClose(ws)
    await clearCollections()
    rmSync(orgDir(s.orgId), { recursive: true, force: true })
    ;(config.node as any).role = 'master'
    ;(config.node as any).id = s.nodeId
    forgetAllHomes()
    const tokenFile = join(scratch, `node-token-${n}.json`)
    writeFileSync(tokenFile, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: Math.floor(Date.now() / 1000) + 3600 }))
    ;(config.outbox as any).tokenFile = tokenFile
    await NodeState.create({ _id: 'seal-key', value: { ...s.seal, createdAt: new Date() } } as any)
    const calls: any[] = []
    const fetchImpl = (async (input: any, init: any = {}) => {
      const url = new URL(String(input))
      calls.push({ path: url.pathname, body: init.body ? JSON.parse(init.body) : undefined })
      if (url.pathname === '/api/node/v1/moves') return Response.json({ moves: [view] })
      const part = url.pathname.match(/^\/api\/node\/v1\/moves\/[0-9a-f]{24}\/(bundle|files|copied|failed)$/)?.[1]
      if (part === 'bundle') return new Response(Bun.file(bundle))
      if (part === 'files') return new Response(Bun.file(files))
      if (part === 'failed') return Response.json({ ok: true })
      return new Response('{}', { status: 404 })
    }) as unknown as typeof fetch
    expect(await moveWorkerTick(new Date(), fetchImpl)).toBe(1)

    // Nothing of the org on the master: every collection the copy carried, its people, its row and its files.
    for (const c of Object.keys(built.digests)) {
      const filter = c === 'orgs' ? { _id: s.orgId } : { orgId: s.orgId }
      expect({ c, left: await db().collection(c).countDocuments(filter) }).toEqual({ c, left: 0 })
    }
    expect(await orgHasData(db(), s.orgId)).toBeNull()
    expect(await Identity.exists({ _id: s.ana.person._id })).toBeNull()
    expect(await Identity.exists({ _id: s.boris.person._id })).toBeNull()
    expect(await OrgHome.exists({ orgId: s.orgId })).toBeNull()
    expect(existsSync(join(orgDir(s.orgId), 'docs', 'receipt.txt'))).toBe(false)
    expect(((await NodeState.findById(`move:${String(move._id)}`).lean()) as any).value.phase).toBe('failed')
    const failed = calls.filter(c => c.path.endsWith('/failed'))
    expect(failed).toHaveLength(1)
    expect(failed[0].body.code).toBe('personal_data_stays')
    expect(failed[0].body.reason).toContain('timesheets')
    expect(calls.filter(c => c.path.endsWith('/copied'))).toHaveLength(0)

    // lgrai.app hears the failure through its node route, with the code.
    await clearCollections()
    for (const [name, docs] of lgraiState) await db().collection(name).insertMany(docs)
    ;(config.node as any).role = 'global'
    ;(config.node as any).id = saved.id
    forgetAllHomes()
    const heard = await app.handle(new Request(`http://localhost/api/node/v1/moves/${String(move._id)}/failed`, {
      method: 'POST',
      headers: { authorization: `Bearer ${s.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(failed[0].body),
    }))
    expect(heard.status).toBe(200)
    const after: any = await OrgMove.findById(move._id).lean()
    expect(after).toMatchObject({ state: 'aborted', errorCode: 'personal_data_stays' })
    forgetAllHomes()
    expect(await homeOf(s.orgId, { fresh: true })).toMatchObject({ home: 'global', state: 'active', epoch: 0 })
    // The Servers page reads the code.
    const token = await adminOf(s.orgId)
    const current = await call(s.orgId, 'GET', '/moves/current', token)
    expect((await current.json()).move).toMatchObject({ state: 'aborted', errorCode: 'personal_data_stays' })
  }, 120_000)
})

describe('the vault, its reads and its words (#1387)', () => {
  it('a row another process made between the first read and the holder check is the one: no false lock', async () => {
    const org = await createTestOrg()
    // The other process: its row, and a value sealed with it, made while this one looked.
    const other = await forOrg(org._id)
    const id = new mongoose.Types.ObjectId()
    await Employee.collection.insertOne({ _id: id, orgId: org._id, employeeNumber: 'E-race', personal: other.seal('Employee', String(id), 'personal', { nationalId: FAKE_EGN }) } as any)
    clearVaultCache()
    const real = PersonalDataKey.findOne.bind(PersonalDataKey)
    let first = true
    const spy = spyOn(PersonalDataKey, 'findOne').mockImplementation(((...args: any[]) => {
      if (first) {
        first = false
        return { lean: () => ({ exec: async () => null }) }
      }
      return (real as any)(...args)
    }) as any)
    try {
      const vault = await forOrg(org._id)
      const doc: any = await Employee.collection.findOne({ _id: id })
      expect(vault.open('Employee', String(id), 'personal', doc.personal)).toEqual({ nationalId: FAKE_EGN })
    } finally {
      spy.mockRestore()
    }
    expect(await PersonalDataKey.countDocuments({ orgId: org._id })).toBe(1)
  })

  it('a search by ЕГН never makes a key row: with none there is nothing sealed to match', async () => {
    const org = await createTestOrg()
    const token = await adminOf(org._id)
    expect(await nationalIdLookup(org._id, FAKE_EGN)).toBeNull()
    const res = await call(org._id, 'GET', `/payroll/employee?search=${FAKE_EGN}`, token)
    expect(res.status).toBe(200)
    expect((await res.json()).total).toBe(0)
    expect(await PersonalDataKey.countDocuments({ orgId: org._id })).toBe(0)
    // Once the org has its key, the same search finds the person.
    expect((await call(org._id, 'POST', '/payroll/employee', token, newEmployee({ personal: { nationalId: FAKE_EGN } }))).status).toBe(200)
    expect((await (await call(org._id, 'GET', `/payroll/employee?search=${FAKE_EGN}`, token)).json()).total).toBe(1)
  })

  it('a locked org is told in words a person reads, with a reference; the org, the model and the runbook go to the log only', async () => {
    const org = await createTestOrg()
    const token = await adminOf(org._id)
    const made = await call(org._id, 'POST', '/payroll/employee', token, newEmployee({ personal: { nationalId: FAKE_EGN } }))
    const id = (await made.json()).employee.id
    // Its row is lost: the org is locked by name.
    await PersonalDataKey.collection.deleteMany({ orgId: org._id })
    clearVaultCache()
    const errors = spyOn(logger, 'error')
    try {
      const res = await call(org._id, 'POST', `/payroll/employee/${id}/reveal`, token, { fields: ['nationalId'], reason: 'edit' })
      expect(res.status).toBe(503)
      const body = await res.json()
      expect(body.code).toBe('personal_data_locked')
      expect(body.ref).toMatch(/^[0-9a-f]{10}$/)
      expect(body.message).toContain(`(ref ${body.ref})`)
      expect(body.message).toBe(`Employees' personal data cannot be opened on this server just now, so nothing was changed. Tell your administrator (ref ${body.ref}).`)
      for (const internal of [String(org._id), '(Employee)', 'docs/guides', 'KEK', 'key row', 'sealed']) expect(body.message).not.toContain(internal)
      const logged = errors.mock.calls.find(c => (c[0] as any)?.ref === body.ref)
      expect(String((logged?.[0] as any)?.reason)).toContain(String(org._id))
      expect(String((logged?.[0] as any)?.reason)).toContain('docs/guides/personal-data-key.md')
    } finally {
      errors.mockRestore()
    }
    expect(await PersonalDataKey.countDocuments({ orgId: org._id })).toBe(0)
  })
})
