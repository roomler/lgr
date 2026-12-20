import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { createTestEmployee, createTestOrg, createTestUser, createTestPerson } from '../helpers/factories'
import { tokenize } from 'services/biz/auth.service'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AuditLog, Employee, Org, PayrollRun, PersonalDataKey } from 'db/models'
import { employeeNumberIsNationalId } from 'services/biz/payroll/employee-number'
import { logger } from 'services/logger'
import { recordAuditEntry, storedChanges } from 'services/biz/audit-log.service'
import { clearVaultCache, checkPersonalDataKeys, forOrg, keyRowOpens, rewrapKeyRows } from 'services/biz/personal-data/personal-data.service'
import { openEmployeePersonal, sealPlainEmployees } from 'services/biz/personal-data/employee-personal'
import { planPersonalDataRestore } from 'services/biz/personal-data/restore'
import { generateKey, isSealed } from 'services/biz/personal-data/crypto'

/**
 * FR-25 §3.12: personal data is sealed at rest, shown masked, read only through a recorded call, and
 * a missing key is loud. Over HTTP, against the real route table, and against the raw collections:
 * the assertion that matters is what is stored, not what an API chooses to return.
 *
 * Made-up people only. The ЕГН passes the checksum, and month 13 means it can be nobody's.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
const FAKE_EGN = '7513020014'
const FAKE_IBAN = 'BG80BNBG96611020345678'
/** The entity types of payroll (FR-25 §3.11): an entry about one is payroll's whatever module it names. */
const PAYROLL_ENTITY_TYPES = ['employee', 'employment_contract', 'absence', 'leave_balance', 'timesheet', 'payroll_run', 'payroll_month', 'payslip']

/**
 * What a search for a person's values must not read as one: an ObjectId (24 hex digits), a time as JSON writes it
 * (`…T22:41:05.251Z` holds "5.25") and a log line's epoch milliseconds (`"time":1797713131…` holds "3131"). CI of
 * 12-19 failed on a `createdAt` that held the timesheet's 5.25 hours (#1387).
 */
const masked = (v: unknown): string =>
  JSON.stringify(v)
    .replace(/\b[0-9a-f]{24}\b/g, '<id>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<at>')
    .replace(/\b\d{13}\b/g, '<ms>')

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const realKek = config.personalData.kek

let app: Elysia
let orgId: string
let otherOrgId: string
let adminToken: string
let hrToken: string
let readerToken: string

/** A session for `role` with exactly `permissions` in `org` (FR-27 P3-2: a person of its own whose role holds just that). */
async function tokenFor(_user: any, role: string, permissions: string[], org: string) {
  const person = await createTestPerson(new mongoose.Types.ObjectId(org), { role, permissions })
  return (signer as any).decorator.jwt.sign(await tokenize(person))
}

function call(method: string, path: string, token: string, body?: unknown) {
  return app.handle(new Request(`http://localhost/api/org/${orgId}/payroll/employee${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }))
}

/** Any payroll route of the org (`/contract`, `/run/…`, `/payslip/…`). */
function payroll(method: string, path: string, token: string, body?: unknown) {
  return app.handle(new Request(`http://localhost/api/org/${orgId}/payroll${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }))
}

const newEmployee = (over: Record<string, unknown> = {}) => ({
  employeeNumber: `E-${Math.random().toString(36).slice(2, 9)}`,
  firstName: 'Jane',
  lastName: 'Example',
  department: 'Sales',
  position: 'Clerk',
  employmentType: 'full_time',
  contractStartDate: '2026-01-01',
  salary: { baseSalary: 1000, currency: 'EUR', frequency: 'monthly' },
  ...over,
})

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  const org = await createTestOrg()
  const other = await createTestOrg()
  orgId = String(org._id)
  otherOrgId = String(other._id)
  const user = await createTestUser(org._id)
  adminToken = await tokenFor(user, 'admin', [], orgId)
  hrToken = await tokenFor(user, 'hr_manager', ['payroll.read', 'payroll.write', 'payroll.approve', 'payroll.personal'], orgId)
  readerToken = await tokenFor(user, 'member', ['payroll.read'], orgId)
})

afterEach(() => {
  ;(config.personalData as any).kek = realKek
  ;(config.personalData as any).previousKek = undefined
  clearVaultCache()
})

afterAll(async () => {
  await teardownTestDB()
})

async function createSealed() {
  const res = await call('POST', '/', hrToken, newEmployee({ personal: { nationalId: FAKE_EGN, iban: FAKE_IBAN, address: { city: 'Town' } } }))
  expect(res.status).toBe(200)
  return (await res.json()).employee
}

describe('what is stored', () => {
  it('holds nothing of the values in the raw document, and the response only a mask', async () => {
    const employee = await createSealed()
    const raw: any = await Employee.collection.findOne({ employeeNumber: employee.employeeNumber })
    const stored = JSON.stringify(raw)
    expect(stored).not.toContain(FAKE_EGN)
    expect(stored).not.toContain(FAKE_IBAN)
    expect(stored).not.toContain('Town')
    expect(isSealed(raw.personal)).toBe(true)
    expect(raw.nationalIdMask).toBe('••••••0014')

    const text = JSON.stringify(employee)
    expect(text).not.toContain(FAKE_EGN)
    expect(text).not.toContain(FAKE_IBAN)
    expect(text).not.toContain('pd1.')
    expect(text).not.toContain('nationalIdHmac')
    expect(employee.nationalIdMask).toBe('••••••0014')
    expect(employee.hasPersonal).toBe(true)
  })

  it('a list and a read show the mask and never the record', async () => {
    const employee = await createSealed()
    for (const path of ['/', `/${employee._id ?? employee.id}`]) {
      const res = await call('GET', path, hrToken)
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).not.toContain(FAKE_EGN)
      expect(text).not.toContain('pd1.')
      expect(text).toContain('••••••0014')
    }
  })

  it('an exact ЕГН finds its person without opening anything', async () => {
    const employee = await createSealed()
    const res = await call('GET', `/?search=${FAKE_EGN}`, hrToken)
    const { employees } = await res.json()
    expect(employees.map((e: any) => e.employeeNumber)).toContain(employee.employeeNumber)
  })
})

describe('reading a value', () => {
  it('needs the permission: a run\'s totals are not a person', async () => {
    const employee = await createSealed()
    const id = employee._id ?? employee.id
    expect((await call('GET', '/', readerToken)).status).toBe(403)
    expect((await call('POST', `/${id}/reveal`, readerToken, { fields: ['nationalId'], reason: 'audit' })).status).toBe(403)
  })

  it('answers only the fields asked for, and writes the row first, without the value', async () => {
    const employee = await createSealed()
    const id = employee._id ?? employee.id
    const res = await call('POST', `/${id}/reveal`, hrToken, { fields: ['nationalId'], reason: 'declaration' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ personal: { nationalId: FAKE_EGN } })

    const rows: any[] = await AuditLog.find({ entityName: employee.employeeNumber, action: 'reveal' }).lean()
    expect(rows).toHaveLength(1)
    expect(rows[0].changes.map((c: any) => c.field)).toEqual(['personal.nationalId'])
    expect(rows[0].changes[0].oldValue).toBe('declaration')
    expect(JSON.stringify(rows[0])).not.toContain(FAKE_EGN)
  })

  it('no audit row anywhere names the values or the person', async () => {
    const employee = await createSealed()
    const id = employee._id ?? employee.id
    await call('PUT', `/${id}`, adminToken, { personal: { iban: 'BG80BNBG96611020300000' }, salary: { baseSalary: 2222 } })
    await Bun.sleep(100) // the update's audit row is fire-and-forget
    const rows: any[] = await AuditLog.find({ entityName: employee.employeeNumber }).lean()
    expect(rows.length).toBeGreaterThan(0)
    // The ids masked first: an ObjectId is 24 hex digits, and one that holds 2222 is not the salary
    // (CI on 11-28: `…b81122225807` failed this test).
    const text = masked(rows)
    for (const secret of [FAKE_EGN, FAKE_IBAN, 'BG80BNBG96611020300000', '2222', 'pd1.', 'Example']) expect(text).not.toContain(secret)
  })

  it('no payroll entry and no log line carries a person\'s values: an employee, a contract, a run, a payslip, a timesheet and an absence, changed (#1387)', async () => {
    const levels = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const
    const spies = levels.map(level => spyOn(logger, level))
    try {
      const employee = await createSealed()
      const id = String(employee._id ?? employee.id)
      // An employee update: the name, the email and the salary.
      const update = { firstName: 'Ivanka', lastName: 'Primerova', email: 'ivanka.primerova@example.test', salary: { baseSalary: 3131, currency: 'EUR', frequency: 'monthly' } }
      expect((await call('PUT', `/${id}`, adminToken, update)).status).toBe(200)
      // A contract made and updated: its pay.
      const contract = await payroll('POST', '/contract', hrToken, { employeeId: id, date: '2026-01-01', number: 'C-1387', position: 'Cashier', salaries: [{ effectiveFrom: '2026-01-01', amount: 2727, currency: 'EUR' }] })
      expect(contract.status).toBe(200)
      const contractId = String((await contract.json()).contract._id)
      expect((await payroll('PUT', `/contract/${contractId}`, hrToken, { position: 'Senior cashier', salaries: [{ effectiveFrom: '2026-01-01', amount: 2828, currency: 'EUR' }] })).status).toBe(200)
      // A run made and calculated: the generic engine writes the person's gross and net into its lines.
      // Named after a person, as a run may be: its entries are named by its period, never by what was typed (#1387).
      const run = await payroll('POST', '/run', adminToken, { name: 'Ivanka Primerova, December', period: { from: '2026-12-01', to: '2026-12-31' }, currency: 'EUR' })
      expect(run.status).toBe(200)
      const runId = String((await run.json()).payrollRun._id)
      expect((await payroll('POST', `/run/${runId}/calculate`, adminToken, {})).status).toBe(200)
      const line: any = ((await PayrollRun.findById(runId).lean()) as any).items.find((i: any) => String(i.employeeId) === id)
      expect(line.grossPay).toBe(3131)
      expect((await payroll('PUT', `/run/${runId}`, adminToken, { name: 'Ivanka Primerova, December again' })).status).toBe(200)
      // A payslip made and updated: its gross and net.
      const slipBody = { payrollRunId: runId, employeeId: id, period: { from: '2026-12-01', to: '2026-12-31' }, grossPay: 4747, totalDeductions: 909, netPay: 3838, paymentMethod: 'bank_transfer', earnings: [], deductions: [] }
      const slip = await payroll('POST', '/payslip', adminToken, slipBody)
      expect(slip.status).toBe(200)
      const slipId = String((await slip.json()).payslip._id)
      expect((await payroll('PUT', `/payslip/${slipId}`, adminToken, { grossPay: 4848, totalDeductions: 909, netPay: 3939 })).status).toBe(200)
      // A timesheet made and updated: its hours and what it says.
      const sheet = await payroll('POST', '/timesheet', adminToken, { employeeId: id, date: '2026-12-10', hoursWorked: 6.75, overtimeHours: 0, type: 'regular', status: 'submitted', description: 'Primerova at the clinic' })
      expect(sheet.status).toBe(200)
      const sheetId = String((await sheet.json()).timesheet._id)
      expect((await payroll('PUT', `/timesheet/${sheetId}`, adminToken, { hoursWorked: 5.25, description: 'Primerova, a half day' })).status).toBe(200)
      // An absence made and taken back: its days and its document.
      const absence = await payroll('POST', '/absence', hrToken, { employeeId: id, from: '2026-12-14', to: '2026-12-16', workingDays: 3, code: 'incapacity', document: 'БЛ Primerova 1387' })
      expect(absence.status).toBe(200)
      const absenceId = String((await absence.json()).absence._id)
      expect((await payroll('DELETE', `/absence/${absenceId}`, hrToken)).status).toBe(200)
      // A payroll write logged under another module, as one written elsewhere would be: its entity type makes it payroll's.
      expect(await recordAuditEntry({ orgId, action: 'update', module: 'hr', entityType: 'employee', entityId: id, entityName: employee.employeeNumber, actor: { kind: 'system', name: 'hr.sync' }, changes: [{ field: 'lastName', oldValue: 'Primerova', newValue: 'Example' }] })).toBe(true)
      await Bun.sleep(200) // the entries are fire-and-forget

      // Every entry of payroll: by its module, and by its entity type whatever module it names.
      const rows: any[] = await AuditLog.find({ orgId, $or: [{ module: 'payroll' }, { entityType: { $in: PAYROLL_ENTITY_TYPES } }] }).lean()
      expect(rows.some(r => r.module === 'hr')).toBe(true)
      expect(rows.filter(r => r.entityType === 'timesheet').map(r => r.action).sort()).toEqual(['create', 'update'])
      expect(rows.filter(r => r.entityType === 'absence').map(r => r.action).sort()).toEqual(['create', 'delete'])
      // A run's entries are named by its period, never by its name.
      expect([...new Set(rows.filter(r => String(r.entityId) === runId).map(r => r.entityName))]).toEqual(['2026-12-01..2026-12-31'])
      const updates = rows.filter(r => r.action === 'update' && r.module === 'payroll' && [id, contractId, runId, slipId].includes(String(r.entityId)))
      expect(updates.map(r => r.entityType).sort()).toEqual(['employee', 'employment_contract', 'payroll_run', 'payslip'])
      // What changed is kept, by name.
      const fields = (type: string) => updates.find(r => r.entityType === type)!.changes.map((c: any) => c.field)
      expect(fields('employee')).toEqual(expect.arrayContaining(['firstName', 'lastName', 'email', 'salary']))
      expect(fields('payslip')).toEqual(expect.arrayContaining(['grossPay', 'netPay']))
      // The ids masked first: an ObjectId is 24 hex digits, and one may hold a figure's digits.
      const audited = masked(rows)
      const logged = masked(spies.flatMap(s => s.mock.calls))
      const values = [FAKE_EGN, FAKE_IBAN, 'Jane', 'Example', 'Ivanka', 'Primerova', 'ivanka.primerova', 'Cashier', '3131', '2727', '2828', String(line.netPay), '4747', '4848', '3838', '3939', '6.75', '5.25', 'clinic', 'half day', 'БЛ']
      expect(values.filter(v => audited.includes(v))).toEqual([])
      expect(values.filter(v => logged.includes(v))).toEqual([])
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  }, 30_000)
})

describe('an employee number is never an ЕГН (FR-25 §3.11, #1387)', () => {
  // It is kept in clear in every payroll entry, and it names each employee entry (`entityName`).
  const refusal = { code: 'employee_number_is_national_id', message: "An employee number must not be a national ID (ЕГН): give the person a number of the firm's own, such as E-0001." }

  it('is told apart: ten digits whose checksum holds, as written or inside the number; other numbers pass', () => {
    for (const n of [FAKE_EGN, '751 302 0014', '7513-020014', 'E-7513020014']) expect({ n, refused: employeeNumberIsNationalId(n) }).toEqual({ n, refused: true })
    for (const n of ['7513020013', 'E-0001', '0012', 'E-75130200145']) expect({ n, refused: employeeNumberIsNationalId(n) }).toEqual({ n, refused: false })
    // One from before the rule is withheld in an entry, as any value of a person is.
    expect(storedChanges({ action: 'update', module: 'payroll', entityType: 'employee' }, [{ field: 'employeeNumber', oldValue: FAKE_EGN, newValue: 'E-0001' }]))
      .toEqual([{ field: 'employeeNumber', oldValue: '[REDACTED]', newValue: 'E-0001' }])
  })

  it('a create is refused with its code and words, and nothing is made', async () => {
    const before = await Employee.countDocuments({ orgId })
    for (const employeeNumber of [FAKE_EGN, 'E-7513020014']) {
      const res = await call('POST', '/', hrToken, newEmployee({ employeeNumber }))
      expect(res.status).toBe(422)
      expect(await res.json()).toEqual(refusal)
    }
    expect(await Employee.countDocuments({ orgId })).toBe(before)
    // Ten digits whose checksum fails are a number like any other.
    expect((await call('POST', '/', hrToken, newEmployee({ employeeNumber: '7513020013' }))).status).toBe(200)
  })

  it('an update is refused with its code, and the number stays; another number is taken', async () => {
    const created = await call('POST', '/', hrToken, newEmployee())
    const employee = (await created.json()).employee
    const id = String(employee._id ?? employee.id)
    const res = await call('PUT', `/${id}`, hrToken, { employeeNumber: FAKE_EGN, firstName: 'Renamed' })
    expect(res.status).toBe(422)
    expect(await res.json()).toEqual(refusal)
    expect(await Employee.findById(id).lean()).toMatchObject({ employeeNumber: employee.employeeNumber, firstName: 'Jane' })
    const renumbered = `E-R${Math.random().toString(36).slice(2, 8)}`
    expect((await call('PUT', `/${id}`, hrToken, { employeeNumber: renumbered })).status).toBe(200)
    expect(((await Employee.findById(id).lean()) as any).employeeNumber).toBe(renumbered)
  })

  it('an import is refused before anything is written when a number it would give holds an ЕГН, a dry run too', async () => {
    const org = await createTestOrg()
    await Org.collection.updateOne({ _id: org._id }, { $set: { 'settings.payroll.engine': 'bg' } })
    const token = await tokenFor(null, 'admin', [], String(org._id))
    // The last number given is E-7513020013, so the next is E-7513020014: ten digits that are an ЕГН.
    await Employee.collection.insertOne({ orgId: org._id, employeeNumber: 'E-7513020013', firstName: 'Earlier', lastName: 'Person' } as any)
    const people = [{ personId: '8001010008', personIdKind: 0, firstName: 'New', lastName: 'Person', active: true, knownFrom: '2026-01-01' }]
    for (const dryRun of [false, true]) {
      const res = await app.handle(new Request(`http://localhost/api/org/${String(org._id)}/payroll/import/employees`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ dryRun, people }),
      }))
      expect({ dryRun, status: res.status }).toEqual({ dryRun, status: 422 })
      expect(await res.json()).toEqual(refusal)
    }
    expect(await Employee.countDocuments({ orgId: org._id })).toBe(1)
    // With a number that is none, the same import makes the person.
    await Employee.collection.updateOne({ orgId: org._id }, { $set: { employeeNumber: 'E-0041' } })
    const res = await app.handle(new Request(`http://localhost/api/org/${String(org._id)}/payroll/import/employees`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ dryRun: false, people }),
    }))
    expect(res.status).toBe(200)
    expect(((await Employee.findOne({ orgId: org._id, firstName: 'New' }).lean()) as any)?.employeeNumber).toBe('E-0042')
  })
})

describe('changing a value', () => {
  it('merges, and null clears', async () => {
    const employee = await createSealed()
    const id = employee._id ?? employee.id
    const res = await call('PUT', `/${id}`, adminToken, { personal: { iban: null, taxId: '123' } })
    expect(res.status).toBe(200)
    const doc: any = await Employee.findOne({ _id: id }).lean()
    const opened = await openEmployeePersonal(orgId, doc)
    expect(opened.nationalId).toBe(FAKE_EGN)
    expect(opened.taxId).toBe('123')
    expect(opened.iban).toBeUndefined()
  })

  it('takes a new ЕГН with a new mask and lookup', async () => {
    const employee = await createSealed()
    const id = employee._id ?? employee.id
    await call('PUT', `/${id}`, adminToken, { personal: { nationalId: '7513020000' } })
    const doc: any = await Employee.findOne({ _id: id }).lean()
    expect(doc.nationalIdMask).toBe('••••••0000')
    const { employees } = await (await call('GET', '/?search=7513020000', hrToken)).json()
    expect(employees.map((e: any) => e.employeeNumber)).toContain(employee.employeeNumber)
  })

  it('refuses an unknown key rather than storing it', async () => {
    const employee = await createSealed()
    const id = employee._id ?? employee.id
    await call('PUT', `/${id}`, adminToken, { personal: { nationalId: FAKE_EGN, shoeSize: 44 } })
    const doc: any = await Employee.findOne({ _id: id }).lean()
    expect((await openEmployeePersonal(orgId, doc) as any).shoeSize).toBeUndefined()
  })
})

describe('who may change a person', () => {
  const grantedBoth = () => tokenFor({ _id: orgId, email: 'a@e.st', username: 'a' }, 'accountant', ['payroll.read', 'payroll.write', 'payroll.personal'], orgId)
  const writeOnly = () => tokenFor({ _id: orgId, email: 'b@e.st', username: 'b' }, 'accountant', ['payroll.read', 'payroll.write'], orgId)

  it('is a permission, never a role name: an accountant granted it edits and removes', async () => {
    const employee = await createSealed()
    const token = await grantedBoth()
    const id = employee._id ?? employee.id

    expect((await call('PUT', `/${id}`, token, { notes: 'moved desk', personal: { address: { city: 'Elsewhere' } } })).status).toBe(200)
    expect((await call('DELETE', `/${id}`, token)).status).toBe(200)
    expect((await Employee.collection.findOne({ employeeNumber: employee.employeeNumber }) as any).status).toBe('terminated')
  })

  it('needs both permissions: payroll.write alone touches nobody, sealed fields or not', async () => {
    const employee = await createSealed()
    const token = await writeOnly()
    const id = employee._id ?? employee.id

    expect((await call('POST', '/', token, newEmployee())).status).toBe(403)
    expect((await call('PUT', `/${id}`, token, { notes: 'x' })).status).toBe(403)
    expect((await call('DELETE', `/${id}`, token)).status).toBe(403)

    const stored: any = await Employee.collection.findOne({ employeeNumber: employee.employeeNumber })
    expect(stored.status).not.toBe('terminated')
    expect(stored.notes).toBeUndefined()
  })

  it('payroll.personal alone writes nothing: the route rule still asks for payroll.write', async () => {
    const employee = await createSealed()
    const token = await tokenFor({ _id: orgId, email: 'c@e.st', username: 'c' }, 'accountant', ['payroll.read', 'payroll.personal'], orgId)

    expect((await call('PUT', `/${employee._id ?? employee.id}`, token, { notes: 'x' })).status).toBe(403)
  })
})

describe('a value cannot be moved', () => {
  it('does not open on another person: nobody redirects a salary by copying a ciphertext', async () => {
    const victim = await createSealed()
    const attacker = await createSealed()
    const attackerRaw: any = await Employee.collection.findOne({ employeeNumber: attacker.employeeNumber })
    await Employee.collection.updateOne({ employeeNumber: victim.employeeNumber }, { $set: { personal: attackerRaw.personal } })
    const moved: any = await Employee.findOne({ employeeNumber: victim.employeeNumber }).lean()
    const refusal = await captureRejection(openEmployeePersonal(orgId, moved))
    expect(String(refusal)).toContain('does not open')
  })

  it('does not open in another org', async () => {
    const employee = await createSealed()
    const raw: any = await Employee.collection.findOne({ employeeNumber: employee.employeeNumber })
    const refusal = await captureRejection(openEmployeePersonal(otherOrgId, raw))
    expect(String(refusal)).toContain('locked')
  })
})

describe('a missing or wrong key is loud', () => {
  it('without a key: 503 with a name, nothing half-made, and everything else still works', async () => {
    ;(config.personalData as any).kek = undefined
    clearVaultCache()
    const number = `E-locked-${Date.now()}`
    const res = await call('POST', '/', adminToken, newEmployee({ employeeNumber: number, personal: { nationalId: FAKE_EGN } }))
    expect(res.status).toBe(503)
    expect((await res.json()).code).toBe('personal_data_locked')
    expect(await Employee.countDocuments({ employeeNumber: number })).toBe(0)

    const plain = await call('POST', '/', adminToken, newEmployee())
    expect(plain.status).toBe(200)
  })

  it('without a key a sealed record is not a blank', async () => {
    const employee = await createSealed()
    const id = employee._id ?? employee.id
    ;(config.personalData as any).kek = undefined
    clearVaultCache()
    const res = await call('POST', `/${id}/reveal`, hrToken, { fields: ['nationalId'], reason: 'edit' })
    expect(res.status).toBe(503)
    expect((await res.json()).code).toBe('personal_data_locked')
    expect((await call('GET', `/${id}`, hrToken)).status).toBe(200)
  })

  it('with the wrong key too, and the startup check names the org', async () => {
    await createSealed()
    ;(config.personalData as any).kek = generateKey().toString('base64')
    clearVaultCache()
    const status = await checkPersonalDataKeys()
    expect(status.unopenable).toContain(orgId)
    const refusal = await captureRejection(forOrg(orgId))
    expect(String(refusal)).toContain('locked')
  })
})

describe('rows from before the sealing', () => {
  it('are sealed at startup, once, and what they held still reads back', async () => {
    const employee = await createTestEmployee((await createTestOrg())._id)
    await Employee.collection.updateOne({ _id: employee._id }, {
      $set: { nationalId: FAKE_EGN, dateOfBirth: new Date('1975-01-02'), 'salary.iban': FAKE_IBAN, address: { city: 'Town', street: 'S', postalCode: '1', country: 'BG' } },
    })
    const first = await sealPlainEmployees()
    expect(first.sealed).toBe(1)
    const raw: any = await Employee.collection.findOne({ _id: employee._id })
    expect(raw.nationalId).toBeUndefined()
    expect(raw.salary.iban).toBeUndefined()
    expect(raw.address).toBeUndefined()
    expect(JSON.stringify(raw)).not.toContain(FAKE_EGN)
    expect(raw.nationalIdMask).toBe('••••••0014')

    const opened = await openEmployeePersonal(raw.orgId, raw)
    expect(opened.nationalId).toBe(FAKE_EGN)
    expect(opened.iban).toBe(FAKE_IBAN)
    expect(opened.dateOfBirth).toBe('1975-01-02')
    expect(opened.address.city).toBe('Town')
    expect((await sealPlainEmployees()).sealed).toBe(0)
  })

  it('without a key are left alone and counted, and no response shows them', async () => {
    const res = await call('POST', '/', adminToken, newEmployee())
    const { employee } = await res.json()
    const id = employee._id ?? employee.id
    await Employee.collection.updateOne({ _id: (await Employee.findOne({ employeeNumber: employee.employeeNumber }).lean() as any)._id }, { $set: { nationalId: FAKE_EGN } })
    ;(config.personalData as any).kek = undefined
    clearVaultCache()
    const swept = await sealPlainEmployees()
    expect(swept.sealed).toBe(0)
    expect(swept.waiting).toBeGreaterThan(0)
    const text = await (await call('GET', `/${id}`, adminToken)).text()
    expect(text).not.toContain(FAKE_EGN)
    ;(config.personalData as any).kek = realKek
    clearVaultCache()
    await sealPlainEmployees()
  })
})

describe('rotating the KEK', () => {
  it('rewraps the rows, touches no data, and everything still opens', async () => {
    const employee = await createSealed()
    const before: any = await Employee.collection.findOne({ employeeNumber: employee.employeeNumber })
    ;(config.personalData as any).previousKek = realKek
    ;(config.personalData as any).kek = generateKey().toString('base64')
    clearVaultCache()
    const { rewrapped } = await rewrapKeyRows()
    expect(rewrapped).toBeGreaterThan(0)
    ;(config.personalData as any).previousKek = undefined
    clearVaultCache()
    const after: any = await Employee.collection.findOne({ employeeNumber: employee.employeeNumber })
    expect(after.personal).toBe(before.personal)
    expect((await openEmployeePersonal(orgId, after)).nationalId).toBe(FAKE_EGN)
    // Put the keys back under the suite's own KEK for the tests after this one.
    ;(config.personalData as any).previousKek = (config.personalData as any).kek
    ;(config.personalData as any).kek = realKek
    clearVaultCache()
    await rewrapKeyRows()
  })
})

describe('rotating the KEK on a node that holds other orgs\' rows', () => {
  it('rewraps what is in scope and leaves the rest as they were', async () => {
    await createSealed()
    await forOrg(otherOrgId)
    const other: any = await PersonalDataKey.collection.findOne({ orgId: new mongoose.Types.ObjectId(otherOrgId) })
    ;(config.personalData as any).previousKek = realKek
    ;(config.personalData as any).kek = generateKey().toString('base64')
    clearVaultCache()

    const { rewrapped } = await rewrapKeyRows({ orgId })
    expect(rewrapped).toBe(1)
    const untouched: any = await PersonalDataKey.collection.findOne({ orgId: new mongoose.Types.ObjectId(otherOrgId) })
    expect(untouched.kekId).toBe(other.kekId)
    expect(untouched.indexKey).toBe(other.indexKey)

    // Put the keys back under the suite's own KEK for the tests after this one.
    ;(config.personalData as any).previousKek = (config.personalData as any).kek
    ;(config.personalData as any).kek = realKek
    clearVaultCache()
    await rewrapKeyRows()
  })
})

describe('restoring a bundle', () => {
  async function bundleOf(employee: any) {
    const raw: any = await Employee.collection.findOne({ employeeNumber: employee.employeeNumber })
    const row: any = await PersonalDataKey.collection.findOne({ orgId: raw.orgId })
    return { raw, row, byCollection: new Map<string, any[]>([['Employee', [raw]], ['PersonalDataKey', [row]]]) }
  }

  it('refuses a bundle this server\'s key cannot open, before anything is written', async () => {
    const { byCollection } = await bundleOf(await createSealed())
    ;(config.personalData as any).kek = generateKey().toString('base64')
    clearVaultCache()
    const refusal = await captureRejection(planPersonalDataRestore(byCollection, null))
    expect(String(refusal)).toContain('locked')
  })

  it('refuses sealed values with no keys in the bundle', async () => {
    const { raw } = await bundleOf(await createSealed())
    const refusal = await captureRejection(planPersonalDataRestore(new Map([['Employee', [raw]]]), null))
    expect(String(refusal)).toContain('locked')
  })

  it('re-seals onto a new id and another org\'s keys, and the lookup follows', async () => {
    const { raw, byCollection } = await bundleOf(await createSealed())
    const plan = await planPersonalDataRestore(byCollection, otherOrgId)
    const rewritten = { ...raw, _id: new (raw._id.constructor)(), orgId: (await createTestOrg())._id }
    const [doc] = await plan.prepare('Employee', [raw], [rewritten])
    expect(doc.personal).not.toBe(raw.personal)
    const opened = await (await forOrg(otherOrgId)).open<any>('Employee', String(doc._id), 'personal', doc.personal)
    expect(opened.nationalId).toBe(FAKE_EGN)
    expect(doc.nationalIdHmac).toBe((await forOrg(otherOrgId)).blindIndex('nationalId', FAKE_EGN))
    expect((await plan.applyKeyRow(otherOrgId)).inserted).toBe(0)
  })

  it('brings a lost key row back, and merges keys a replaced row no longer has', async () => {
    const { row, byCollection } = await bundleOf(await createSealed())
    expect(keyRowOpens(row)).toBe(true)
    await PersonalDataKey.collection.deleteOne({ _id: row._id })
    clearVaultCache()
    const plan = await planPersonalDataRestore(byCollection, null)
    expect((await plan.applyKeyRow(orgId)).inserted).toBe(1)
    plan.finished(orgId)

    const live: any = await PersonalDataKey.collection.findOne({ orgId: row.orgId })
    await PersonalDataKey.collection.updateOne({ _id: live._id }, { $set: { keys: [] } })
    expect((await plan.applyKeyRow(orgId)).merged).toBe(row.keys.length)
    await PersonalDataKey.collection.updateOne({ _id: live._id }, { $set: { keys: row.keys } })
    plan.finished(orgId)
  })

  it('brings a lost key row back from a bundle line as the database holds one, and the org\'s values open with it', async () => {
    const { raw, row } = await bundleOf(await createSealed())
    // A bundle line is JSON (`backup-restore.service.ts#readBundle`): every id and date in it is a string.
    const line = (doc: any) => JSON.parse(JSON.stringify(doc))
    await PersonalDataKey.collection.deleteOne({ _id: row._id })
    clearVaultCache()
    const plan = await planPersonalDataRestore(new Map<string, any[]>([['Employee', [line(raw)]], ['PersonalDataKey', [line(row)]]]), null)
    expect((await plan.applyKeyRow(orgId)).inserted).toBe(1)
    plan.finished(orgId)

    const stored: any = await PersonalDataKey.collection.findOne({ orgId: row.orgId })
    expect(stored).toEqual(row)
    expect(await PersonalDataKey.collection.countDocuments({ orgId: String(row.orgId) } as never)).toBe(0)
    const opened = await (await forOrg(orgId)).open<any>('Employee', String(raw._id), 'personal', raw.personal)
    expect(opened.nationalId).toBe(FAKE_EGN)
    expect(await PersonalDataKey.collection.countDocuments({ orgId: row.orgId })).toBe(1)
  })
})
