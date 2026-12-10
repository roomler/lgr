import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { auditLogController } from '../../../api/src/controllers/audit-log.controller.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { mongoose } from 'db/connection'
import {
  Account, AuditLog, CashOrder, Employee, InventoryCount, Invoice, JournalEntry, PaymentOrder, PayrollRun, POSSession, Product, Warehouse,
} from 'db/models'
import { setDisplayPrefix } from 'services/biz/sequence.service'
import { LEGACY_DISPLAY_ALIASES } from 'services/biz/sequence-registry'
import { SHADOW_NIGHTLY_ACTOR } from 'services/biz/accounting-books/registry'

/**
 * The audit page's type filter by KIND (owner, 2026-12-10): every invoicing document is one entity type, `invoice`, so
 * a bill, a cash sale and a draft proforma were one choice. A kind is the entries about a document of one type and
 * direction, split by the entry's name (the number when it was written): a name in the org's draft series is the draft
 * kind, any other the issued kind. Orders split by name the same way, journal entries by their number's series. No
 * migration: the entries are written here as the trail has always written them.
 *
 * And its search by numbers finds any object by its number, code or id, several at once (`audit-log-search.ts`).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const oid = () => new mongoose.Types.ObjectId()

let app: Elysia
let org: any
let orgId: string
let other: any
let userId: mongoose.Types.ObjectId
let token: string

async function get(path: string, query: Record<string, string>): Promise<{ status: number; json: any }> {
  const qs = new URLSearchParams(query).toString()
  const res = await app.handle(new Request(`http://localhost/org/${orgId}/audit-logs${path}?${qs}`, {
    headers: { authorization: `Bearer ${token}` },
  }))
  let json: any = null
  try { json = await res.json() } catch { /* not json */ }
  return { status: res.status, json }
}
const list = (query: Record<string, string>) => get('', { size: '100', ...query })
const names = (json: any): string[] => (json?.auditLogs ?? []).map((e: any) => e.entityName).sort()
const namesOf = async (query: Record<string, string>) => {
  const res = await list(query)
  expect(res.status).toBe(200)
  return names(res.json)
}

let minute = 0
const at = () => new Date(Date.UTC(2026, 11, 1, 8, minute++, 0))

/** One entry, as the trail stores it. */
function entry(entityName: string | undefined, extra: Record<string, unknown>) {
  return { _id: oid(), orgId: org._id, userId, action: 'update', module: 'invoicing', changes: [], timestamp: at(), ...(entityName === undefined ? {} : { entityName }), ...extra }
}

/** A document of the org, written as the invoices are, and nothing it does not need. */
async function document(type: string, direction: string, invoiceNumber: string, draftNumber?: string): Promise<mongoose.Types.ObjectId> {
  const _id = oid()
  await Invoice.collection.insertOne({
    _id, orgId: org._id, type, direction, invoiceNumber, ...(draftNumber ? { draftNumber } : {}), status: 'sent', issueDate: at(),
    currency: 'EUR', lines: [], payments: [], tags: [],
  } as any)
  return _id
}

/**
 * A document as the trail tells of it: created as a draft (its create entry names the draft number), then issued (its
 * send entry names the issued number). A series without drafts: one create entry under its number.
 */
async function told(type: string, direction: string, invoiceNumber: string, draftNumber?: string): Promise<string> {
  const _id = await document(type, direction, invoiceNumber, draftNumber)
  await AuditLog.insertMany([
    ...(draftNumber ? [entry(draftNumber, { action: 'create', entityType: 'invoice', entityId: _id })] : []),
    entry(invoiceNumber, { action: draftNumber ? 'send' : 'create', entityType: 'invoice', entityId: _id }),
  ])
  return String(_id)
}

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(auditLogController) as any
  org = await createTestOrg({ slug: 'audit-log-kinds' } as any)
  other = await createTestOrg({ slug: 'audit-log-kinds-other' } as any)
  orgId = String(org._id)
  const user = await createTestUser(org._id)
  userId = user._id as mongoose.Types.ObjectId
  token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'Admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  // This org numbers its cash sales CSR (another's are CS), and its offers' drafts OFD: a label shows the org's prefix.
  await setDisplayPrefix(orgId, 'CASH_SALE', 'CSR')
  await setDisplayPrefix(orgId, 'DRAFT_OFR', 'OFD')

  // Every document kind, each draft created then issued.
  await told('invoice', 'outgoing', 'INV-2026-00001', 'DRF-INV-2026-00001')
  await told('credit_note', 'outgoing', 'INV-2026-00002', 'DRF-INV-2026-00002')
  await told('debit_note', 'outgoing', 'INV-2026-00003', 'DRF-INV-2026-00003')
  await told('proforma', 'outgoing', 'PRF-2026-00001', 'DRF-PRF-2026-00001')
  await told('offer', 'outgoing', 'OFR-2026-00001', 'DRF-OFR-2026-00001')
  // A draft numbered after the org renamed its offers' draft series: a draft all the same.
  await told('offer', 'outgoing', 'OFR-2026-00002', 'OFD-2026-00002')
  await told('cash_sale', 'outgoing', 'CSR-2026-00001')
  await told('cash_storno', 'outgoing', 'CSR-2026-00002')
  await told('payment_receipt', 'outgoing', 'CSR-2026-00003')
  await told('payment_storno', 'outgoing', 'CSR-2026-00004')
  await told('invoice', 'incoming', 'BILL-2026-00001', 'DRF-BILL-2026-00001')
  await told('credit_note', 'incoming', 'BILL-2026-00002', 'DRF-BILL-2026-00002')
  await told('debit_note', 'incoming', 'BILL-2026-00003', 'DRF-BILL-2026-00003')
  const sales = await Invoice.findOne({ orgId: org._id, invoiceNumber: 'INV-2026-00001' }, { _id: 1 }).lean().exec()
  await AuditLog.insertMany([
    // A script's entry names what it did, not the number: still about the sales invoice, so its issued kind.
    entry('imported from the books: 3 lines', { action: 'import', entityType: 'invoice', entityId: sales!._id }),
    // A draft deleted since: no document says its kind any more; the plain type still finds it.
    entry('DRF-INV-2026-00099', { action: 'delete', entityType: 'invoice', entityId: oid() }),
    // The orders, split by name alone.
    entry('DRF-ORDO-2026-00001', { action: 'create', entityType: 'order', entityId: oid() }),
    entry('ORDO-2026-00001', { action: 'send', entityType: 'order', entityId: oid() }),
    entry('DRF-ORDI-2026-00001', { action: 'create', entityType: 'internal_order', entityId: oid() }),
    entry('ORDI-2026-00001', { action: 'confirm', entityType: 'internal_order', entityId: oid() }),
    // Journal entries: the books' series, the shadow's, the night's own row about the shadow, and the rest.
    entry('PM-2026-000001', { module: 'accounting', action: 'create', entityType: 'journal_entry', entityId: oid() }),
    entry('SH-2026-000001', { module: 'accounting', action: 'create', entityType: 'journal_entry', entityId: oid() }),
    entry('sales documents posted into the shadow ledger (the nightly run)', {
      module: 'accounting', action: 'create', entityType: 'journal_entry', entityId: org._id, userId: undefined, actor: { kind: 'system', name: SHADOW_NIGHTLY_ACTOR },
    }),
    entry('JE-2026-00001', { module: 'accounting', action: 'create', entityType: 'journal_entry', entityId: oid() }),
    // Plain types, and the trail's own: a contact, the two names of an org's record, a type no catalog names.
    entry('Acme Ltd', { action: 'update', entityType: 'contact', entityId: oid() }),
    entry('Org settings', { module: 'admin', action: 'update', entityType: 'org', entityId: org._id }),
    entry('Org details', { module: 'admin', action: 'update', entityType: 'organization', entityId: org._id }),
    entry('Something new', { module: 'admin', action: 'update', entityType: 'mystery_thing', entityId: oid() }),
  ])
}, 120_000)

afterAll(async () => { await teardownTestDB() }, 60_000)

describe('a document kind and its draft', () => {
  // kind → [its draft kind's entries, its issued kind's entries]
  const KINDS: Record<string, [string[] | null, string[]]> = {
    sales_invoice: [['DRF-INV-2026-00001'], ['INV-2026-00001', 'imported from the books: 3 lines']],
    sales_credit_note: [['DRF-INV-2026-00002'], ['INV-2026-00002']],
    sales_debit_note: [['DRF-INV-2026-00003'], ['INV-2026-00003']],
    proforma: [['DRF-PRF-2026-00001'], ['PRF-2026-00001']],
    offer: [['DRF-OFR-2026-00001', 'OFD-2026-00002'], ['OFR-2026-00001', 'OFR-2026-00002']],
    cash_sale: [null, ['CSR-2026-00001']],
    cash_storno: [null, ['CSR-2026-00002']],
    payment_receipt: [null, ['CSR-2026-00003']],
    payment_storno: [null, ['CSR-2026-00004']],
    bill: [['DRF-BILL-2026-00001'], ['BILL-2026-00001']],
    purchase_credit_note: [['DRF-BILL-2026-00002'], ['BILL-2026-00002']],
    purchase_debit_note: [['DRF-BILL-2026-00003'], ['BILL-2026-00003']],
  }

  for (const [kind, [drafts, issued]] of Object.entries(KINDS)) {
    it(`${kind}: the draft's create entry is the draft kind, its send entry the issued kind`, async () => {
      expect(await namesOf({ entityTypes: `invoice:${kind}` })).toEqual([...issued].sort())
      // A series without drafts has no draft kind: asked for anyway, it finds nothing.
      expect(await namesOf({ entityTypes: `invoice:${kind}:draft` })).toEqual(drafts ? [...drafts].sort() : [])
    })
  }

  it('the plain type is every document of any kind, a deleted one included', async () => {
    const all = await namesOf({ entityTypes: 'invoice' })
    expect(all.length).toBe(24)
    expect(all).toContain('DRF-INV-2026-00099')
    // ... which no kind holds: its document is gone.
    const kinds = Object.keys(KINDS).flatMap(k => [`invoice:${k}`, `invoice:${k}:draft`]).join(',')
    const inKinds = await namesOf({ entityTypes: kinds })
    expect(inKinds.length).toBe(23)
    expect(inKinds).not.toContain('DRF-INV-2026-00099')
  })

  it('a kind and a plain type mix in one filter: an entry of either', async () => {
    expect(await namesOf({ entityTypes: 'invoice:bill:draft,contact' })).toEqual(['Acme Ltd', 'DRF-BILL-2026-00001'])
    expect(await namesOf({ entityTypes: 'contact,invoice:cash_sale,invoice:proforma:draft' })).toEqual(['Acme Ltd', 'CSR-2026-00001', 'DRF-PRF-2026-00001'])
  })

  it('a kind narrows with the other filters, and with the records picked in the object search', async () => {
    expect(await namesOf({ entityTypes: 'invoice:sales_invoice', actions: 'send' })).toEqual(['INV-2026-00001'])
    const bill = await Invoice.findOne({ orgId: org._id, invoiceNumber: 'BILL-2026-00002' }, { _id: 1 }).lean().exec()
    expect(await namesOf({ entityTypes: 'invoice:purchase_credit_note:draft', entityIds: String(bill!._id) })).toEqual(['DRF-BILL-2026-00002'])
    expect(await namesOf({ entityTypes: 'invoice:bill', entityIds: String(bill!._id) })).toEqual([])
  })
})

describe('orders and journal entries', () => {
  it('a supplier and a customer order split into draft and issued by name', async () => {
    expect(await namesOf({ entityTypes: 'order:supplier_order:draft' })).toEqual(['DRF-ORDO-2026-00001'])
    expect(await namesOf({ entityTypes: 'order:supplier_order' })).toEqual(['ORDO-2026-00001'])
    expect(await namesOf({ entityTypes: 'internal_order:customer_order:draft,internal_order:customer_order' })).toEqual(['DRF-ORDI-2026-00001', 'ORDI-2026-00001'])
  })

  it('journal entries by their series: the books, the shadow (the nightly run with it), and the rest', async () => {
    expect(await namesOf({ entityTypes: 'journal_entry:imported' })).toEqual(['PM-2026-000001'])
    expect(await namesOf({ entityTypes: 'journal_entry:shadow' })).toEqual(['SH-2026-000001', 'sales documents posted into the shadow ledger (the nightly run)'])
    expect(await namesOf({ entityTypes: 'journal_entry:other' })).toEqual(['JE-2026-00001'])
    expect((await namesOf({ entityTypes: 'journal_entry' })).length).toBe(4)
  })

  it('a plain type finds its other name too, and an unknown value finds nothing', async () => {
    expect(await namesOf({ entityTypes: 'org' })).toEqual(['Org details', 'Org settings'])
    expect(await namesOf({ entityTypes: 'invoice:nothing' })).toEqual([])
    expect(await namesOf({ entityTypes: 'invoice:bill:draft:x' })).toEqual([])
  })
})

describe('the catalog the filter offers', () => {
  it('every kind by app with the org\'s own prefix, the drafts the registry gives, and the trail\'s own types', async () => {
    const res = await get('/filters', {})
    expect(res.status).toBe(200)
    const types: Array<{ value: string; app: string; prefix?: string }> = res.json.types
    const of = (value: string) => types.find(t => t.value === value)
    expect(of('invoice:bill')).toEqual({ value: 'invoice:bill', app: 'invoicing', prefix: 'BILL' })
    expect(of('invoice:bill:draft')).toEqual({ value: 'invoice:bill:draft', app: 'invoicing', prefix: 'DRF-BILL' })
    expect(of('invoice:cash_sale')?.prefix).toBe('CSR')
    expect(of('invoice:payment_receipt')?.prefix).toBe('CSR')
    expect(of('invoice:offer:draft')?.prefix).toBe('OFD')
    expect(of('invoice:sales_credit_note:draft')?.prefix).toBe('DRF-INV')
    expect(of('order:supplier_order:draft')?.prefix).toBe('DRF-ORDO')
    expect(of('internal_order:customer_order')?.prefix).toBe('ORDI')
    expect(of('reservation')?.prefix).toBe('RES')
    expect(of('journal_entry:imported')).toEqual({ value: 'journal_entry:imported', app: 'accounting', prefix: 'PM' })
    expect(of('journal_entry:shadow')?.prefix).toBe('SH')
    // Cash sales have no drafts in the registry, nor have reservations.
    expect(of('invoice:cash_sale:draft')).toBeUndefined()
    expect(of('reservation:reservation:draft')).toBeUndefined()
    // The catalog offers what the trail does not hold yet; the trail's own types are offered too, under their app.
    expect(of('employee')?.app).toBe('payroll')
    expect(of('product')?.app).toBe('inventory')
    expect(of('DocFile')?.app).toBe('files')
    expect(of('mystery_thing')?.app).toBe('other')
    // A type the kinds split whole is offered as its kinds; a second name as the first.
    for (const covered of ['order', 'internal_order', 'journal_entry', 'organization']) expect(of(covered)).toBeUndefined()
    expect(of('org')?.app).toBe('admin')
    // In the page's order of apps, each value once.
    const apps = ['invoicing', 'inventory', 'accounting', 'payroll', 'pos', 'admin', 'files', 'other']
    expect(types.map(t => apps.indexOf(t.app))).toEqual(types.map(t => apps.indexOf(t.app)).sort((a, b) => a - b))
    expect(new Set(types.map(t => t.value)).size).toBe(types.length)
    // Every document kind is searchable as its type.
    expect(res.json.searchableEntityTypes).toContain('invoice:bill:draft')
    expect(res.json.searchableEntityTypes).toContain('journal_entry:imported')
  })

  it('the object search with a kind picked searches the documents of that kind', async () => {
    const bills = await get('/search-entities', { entityType: 'invoice:bill', q: '2026' })
    expect(bills.status).toBe(200)
    expect(bills.json.results.map((r: any) => r.label).sort()).toEqual(['BILL-2026-00001'])
    // A draft kind finds a document by the number it had as a draft.
    const drafts = await get('/search-entities', { entityType: 'invoice:purchase_debit_note:draft', q: 'DRF-BILL' })
    expect(drafts.json.results.map((r: any) => r.label)).toEqual(['BILL-2026-00003'])
    const cash = await get('/search-entities', { entityType: 'invoice:cash_sale', q: 'CSR' })
    expect(cash.json.results.map((r: any) => r.label)).toEqual(['CSR-2026-00001'])
  })
})

describe('the search by numbers finds any object by its number, code or id', () => {
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    const mine = { orgId: org._id }
    const insert = async (model: { collection: { insertOne: (d: any) => Promise<unknown> } }, doc: Record<string, unknown>, key: string, inOrg = mine) => {
      const _id = oid()
      await model.collection.insertOne({ _id, ...inOrg, ...doc })
      ids[key] = String(_id)
      return _id
    }
    // Each record's entries name it otherwise than by the number looked for: only the record found by it finds them.
    const records: Array<[Parameters<typeof insert>[0], Record<string, unknown>, string]> = [
      [Product, { sku: 'PZ-00042', name: 'Bolt M8' }, 'product'],
      [Warehouse, { code: 'WH-SOF', name: 'Main store' }, 'warehouse'],
      [Employee, { employeeNumber: 'E-0007' }, 'employee'],
      [JournalEntry, { entryNumber: 'PM-2026-000777' }, 'journal'],
      [PaymentOrder, { orderNumber: 'PO-2026-00012' }, 'paymentOrder'],
      [CashOrder, { orderNumber: 'CO-2026-00034' }, 'cashOrder'],
      [PayrollRun, { name: 'Salaries 11.2026' }, 'payrollRun'],
      [InventoryCount, { countNumber: 'IC-2026-00005' }, 'count'],
      [POSSession, { sessionNumber: 'POS-2026-000051' }, 'session'],
      [Account, { code: '501', name: 'Cash' }, 'account'],
    ]
    for (const [model, doc, key] of records) {
      const _id = await insert(model, doc, key)
      await AuditLog.insertMany([entry(`record ${key}`, { entityType: key, entityId: _id })])
    }
    // An entry known only by its id.
    const bare = oid()
    ids.bare = String(bare)
    await AuditLog.insertMany([entry('by id only', { entityType: 'tag', entityId: bare })])
    // Another org's article and warehouse under the same SKU and code, named by an entry of THIS org: a resolver that
    // read across orgs would find them.
    const theirs = { orgId: other._id }
    const theirProduct = await insert(Product, { sku: 'PZ-00042', name: 'Their bolt' }, 'theirProduct', theirs)
    const theirStore = await insert(Warehouse, { code: 'WH-SOF', name: 'Their store' }, 'theirStore', theirs)
    await AuditLog.insertMany([
      entry('stray product', { entityType: 'product', entityId: theirProduct }),
      entry('stray warehouse', { entityType: 'warehouse', entityId: theirStore }),
    ])
  })

  it('an SKU, a warehouse code, an employee number, a document number and an id, in one query', async () => {
    const found = await namesOf({ numbers: `pz-00042; WH-SOF\nE-0007, INV-2026-00001\t${ids.bare}` })
    expect(found).toEqual(['DRF-INV-2026-00001', 'INV-2026-00001', 'by id only', 'imported from the books: 3 lines', 'record employee', 'record product', 'record warehouse'])
  })

  it('journal entry, payment and cash order, payroll run, count and session numbers, and an account code', async () => {
    const found = await namesOf({ numbers: 'PM-2026-000777, PO-2026-00012, CO-2026-00034, Salaries 11.2026, IC-2026-00005, POS-2026-000051, 501' })
    expect(found).toEqual(['record account', 'record cashOrder', 'record count', 'record journal', 'record paymentOrder', 'record payrollRun', 'record session'])
  })

  it('never finds another org\'s record by its number', async () => {
    const found = await namesOf({ numbers: 'PZ-00042, WH-SOF' })
    expect(found).not.toContain('stray product')
    expect(found).not.toContain('stray warehouse')
    expect(found).toEqual(['record product', 'record warehouse'])
  })

  it('a number and a kind together: the kind\'s entries of that number', async () => {
    expect(await namesOf({ numbers: 'INV-2026-00001', entityTypes: 'invoice:sales_invoice:draft' })).toEqual(['DRF-INV-2026-00001'])
  })
})

describe('a draft numbered in a prefix its series rendered in the past', () => {
  // Credit notes were drafted as DRF-CN- before 2026-08. Such a name is a draft's only when the registry lists the prefix
  // among those its draft counter rendered in the past (`LEGACY_DISPLAY_ALIASES`): no literal decides it.
  it('is the draft kind only when the registry lists that prefix', async () => {
    const id = await document('credit_note', 'outgoing', 'INV-2026-00077', 'DRF-CN-2026-00007')
    const row = entry('DRF-CN-2026-00007', { action: 'create', entityType: 'invoice', entityId: id })
    await AuditLog.insertMany([row])
    try {
      expect(await namesOf({ entityTypes: 'invoice:sales_credit_note:draft' })).toEqual(['DRF-INV-2026-00002'])
      expect(await namesOf({ entityTypes: 'invoice:sales_credit_note' })).toEqual(['DRF-CN-2026-00007', 'INV-2026-00002'])
      LEGACY_DISPLAY_ALIASES.DRAFT_INV = ['DRF-CN']
      expect(await namesOf({ entityTypes: 'invoice:sales_credit_note:draft' })).toEqual(['DRF-CN-2026-00007', 'DRF-INV-2026-00002'])
      expect(await namesOf({ entityTypes: 'invoice:sales_credit_note' })).toEqual(['INV-2026-00002'])
    } finally {
      delete LEGACY_DISPLAY_ALIASES.DRAFT_INV
      await AuditLog.deleteOne({ _id: row._id })
      await Invoice.deleteOne({ _id: id })
    }
  })
})
