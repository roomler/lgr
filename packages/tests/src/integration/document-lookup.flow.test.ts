import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { Contact, InternalOrder, Invoice, Order, Org, Reservation, Role, StockMovement, User, type IUser } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { forgetMember, forgetRole } from 'services/biz/access/live'
import { rolesFromSets } from 'migrations/migrations/0015-roles-from-sets'
import type { CapabilityId } from 'config/access'
import { LOOKUP_LIMIT, type LookupAnswer } from 'config/document-lookup'

/**
 * FR-31.22 (#796, slice B5) — jump to a document by its number: `GET /org/:orgId/lookup/documents?number=…`.
 *
 * The number matches exactly (the document's number, in any case, or the draft number an issued one had), then as a
 * prefix; over invoices of every type, supplier and customer orders, reservations and movements. Another org's number
 * is never found, nor a document of a family the caller may not open. And its explain: every query the lookup runs
 * reads through an index, never the collection (read off the database's profiler, as `list-plans.flow` does).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const oid = () => new mongoose.Types.ObjectId()
const db = () => mongoose.connection.db!

let app: Elysia
let org: any
let orgId: string
const people: Record<string, IUser> = {}
const tokens: Record<string, string> = {}
const ids: Record<string, string> = {}

async function lookup(number: string, who = 'admin'): Promise<{ status: number; json: LookupAnswer }> {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/lookup/documents?number=${encodeURIComponent(number)}`, {
    headers: { authorization: `Bearer ${tokens[who]}` },
  }))
  let json: any = null
  try { json = await res.json() } catch { /* not json */ }
  return { status: res.status, json }
}

const numbers = (a: LookupAnswer) => a.matches.map(m => m.number)

async function giveRole(key: string, name: string, caps: CapabilityId[]) {
  const role: any = await Role.create({ orgId: org._id, name, caps, isBuiltin: false, edited: true, version: 1, legacy: { role: 'member', permissions: [] } } as any)
  await User.updateOne({ _id: people[key]._id }, { $set: { roleId: role._id } }).exec()
  forgetMember(people[key]._id)
  forgetRole(role._id)
}

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  org = await createTestOrg({ slug: 'document-lookup' } as any)
  orgId = String(org._id)
  for (const key of ['admin', 'seller', 'storekeeper']) {
    people[key] = await createTestUser(org._id, { role: key === 'admin' ? 'admin' : 'member', username: `lookup-${key}`, email: `${key}@lookup.test` } as any)
  }
  // The indexes exist before the rows go in, as on a server.
  for (const m of [Invoice, Order, InternalOrder, Reservation, StockMovement, Contact] as any[]) await m.createIndexes()

  const other = oid()
  const contact = oid()
  await Contact.collection.insertMany([{ _id: contact, orgId: org._id, type: 'customer', companyName: 'Demo Customer Ltd', addresses: [], bankDetails: [] }] as any[])
  const day = (d: number) => new Date(Date.UTC(2026, 0, d))
  const invoice = (number: string, extra: Record<string, unknown> = {}) => ({
    _id: oid(), orgId: org._id, invoiceNumber: number, type: 'invoice', direction: 'outgoing', status: 'sent', contactId: contact,
    issueDate: day(5), dueDate: day(30), currency: 'EUR', lines: [], payments: [], tags: [], ...extra,
  })
  const docs = {
    sale: invoice('INV-2026-00001'),
    // Issued from a draft: found by the draft number it had too.
    issued: invoice('INV-2026-00002', { draftNumber: 'DRF-INV-2026-00007' }),
    draft: invoice('DRF-INV-2026-00008', { status: 'draft' }),
    note: invoice('INV-2026-00003', { type: 'credit_note' }),
    proforma: invoice('PRF-2026-00001', { type: 'proforma' }),
    bill: invoice('BILL-2026-00001', { direction: 'incoming' }),
    cash: invoice('CS-2026-00001', { type: 'cash_sale', register: { origin: 'pos' } }),
  }
  await Invoice.collection.insertMany([
    ...Object.values(docs),
    // Another org's documents, numbered as ours are not.
    { ...invoice('OTHER-2026-00001'), orgId: other },
  ] as any[])
  for (const [k, d] of Object.entries(docs)) ids[k] = String(d._id)

  const supplierOrder = { _id: oid(), orgId: org._id, orderNumber: 'SHARED-1', status: 'sent', issueDate: day(6), supplierGroups: [{ supplierId: contact, lines: [] }] }
  const issuedOrder = { _id: oid(), orgId: org._id, orderNumber: 'ORDO-2026-00002', draftNumber: 'DRF-ORDO-2026-00004', status: 'sent', issueDate: day(7), supplierGroups: [] }
  await Order.collection.insertMany([supplierOrder, issuedOrder] as any[])
  ids.supplierOrder = String(supplierOrder._id)
  const customerOrder = { _id: oid(), orgId: org._id, orderNumber: 'ORDI-2026-00001', status: 'confirmed', contactId: contact, issueDate: day(8), requestedDeliveryDate: day(9), lines: [] }
  await InternalOrder.collection.insertMany([customerOrder] as any[])
  ids.customerOrder = String(customerOrder._id)
  const reservation = { _id: oid(), orgId: org._id, reservationNumber: 'RES-2026-00001', status: 'active', contactId: contact, source: 'stock', quantity: 1, createdAt: day(10) }
  await Reservation.collection.insertMany([reservation] as any[])
  ids.reservation = String(reservation._id)
  // More movements than the lookup lists (twenty-five, as when it listed twenty), one sharing a supplier order's number.
  const movements = Array.from({ length: 25 }, (_, i) => ({
    _id: oid(), orgId: org._id, movementNumber: `SM-2026-${String(i + 1).padStart(5, '0')}`, type: 'receipt', status: 'confirmed', date: day(11), lines: [],
  }))
  const sharedMovement = { _id: oid(), orgId: org._id, movementNumber: 'SHARED-1', type: 'transfer', status: 'confirmed', date: day(12), lines: [] }
  await StockMovement.collection.insertMany([...movements, sharedMovement] as any[])
  ids.movement = String(movements[0]!._id)
  ids.sharedMovement = String(sharedMovement._id)

  // Owner, 2026-12-13: a part of a number finds it anywhere. QX7 begins two numbers and sits inside two, over three
  // families and four dates; „imp-Qx8-1" is written in small letters; DOT.1 and DOTX1 differ only by a dot.
  const movement = (number: string, d: number) => ({ _id: oid(), orgId: org._id, movementNumber: number, type: 'receipt', status: 'confirmed', date: day(d), lines: [] })
  await StockMovement.collection.insertMany([movement('QX7-0001', 3), movement('B-QX7-0001', 2), movement('imp-Qx8-1', 4)] as any[])
  await Order.collection.insertMany([{ _id: oid(), orgId: org._id, orderNumber: 'QX7-0002', status: 'sent', issueDate: day(9), supplierGroups: [] }] as any[])
  await Invoice.collection.insertMany([invoice('A-QX7-0003', { issueDate: day(15) }), invoice('DOT.1'), invoice('DOTX1')] as any[])
  // Ten numbers carry MANY- and an eleventh MANY: ten match one, eleven the other, and no family holds eleven.
  await StockMovement.collection.insertMany(Array.from({ length: 6 }, (_, i) => movement(`MANY-0${i + 1}`, 1)) as any[])
  await Invoice.collection.insertMany([
    invoice('X-MANY-07', { issueDate: day(20) }), invoice('X-MANY-08', { issueDate: day(21) }),
    invoice('X-MANY-09', { issueDate: day(22) }), invoice('X-MANY-10', { issueDate: day(19) }),
  ] as any[])
  await Order.collection.insertMany([{ _id: oid(), orgId: org._id, orderNumber: 'MANYX11', status: 'sent', issueDate: day(2), supplierGroups: [] }] as any[])

  await rolesFromSets.up({ db: db() as any, log: () => {}, orgFilter: {} })
  await Org.updateOne({ _id: org._id }, { $set: { 'settings.access.model': 'roles' } }).exec()
  // Sales documents only: no bills, no till documents, no orders, no movements.
  await giveRole('seller', 'Lookup seller', ['sales-docs.view', 'sales-docs.create'] as CapabilityId[])
  // Movements only.
  await giveRole('storekeeper', 'Lookup storekeeper', ['movements.view', 'movements.create'] as CapabilityId[])
  for (const key of Object.keys(people)) tokens[key] = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(people[key]._id).exec())!))
}, 60_000)

/** The profiler off and its collection gone: the test database is the process's, and a later file sweeps every collection. */
async function profilerOff() {
  await db().command({ profile: 0 }).catch(() => { /* the profiler may never have been on */ })
  await db().collection('system.profile').drop().catch(() => { /* none */ })
}

afterAll(async () => {
  await profilerOff()
  await teardownTestDB()
}, 60_000)

describe('FR-31.22: a number finds its document', () => {
  it('exactly, whatever its case, with the date and the contact', async () => {
    const r = await lookup('INV-2026-00001')
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ number: 'INV-2026-00001', exact: true, more: false })
    expect(r.json.matches).toEqual([
      { family: 'sales', id: ids.sale, number: 'INV-2026-00001', type: 'invoice', status: 'sent', date: new Date(Date.UTC(2026, 0, 5)).toISOString(), contactName: 'Demo Customer Ltd' },
    ])
    expect(numbers((await lookup('  inv-2026-00001 ')).json)).toEqual(['INV-2026-00001'])
  })

  it('an exact match wins over the numbers it begins', async () => {
    // SM-2026-00001 is also the start of nothing longer, and SM-2026-0001 begins ten numbers: an exact one is one.
    const r = (await lookup('SM-2026-00001')).json
    expect(r.exact).toBe(true)
    expect(numbers(r)).toEqual(['SM-2026-00001'])
    expect((await lookup('SM-2026-0001')).json.matches.length).toBe(10)
  })

  it('an issued document by the draft number it had; a draft by its own', async () => {
    const issued = (await lookup('DRF-INV-2026-00007')).json
    expect(issued.exact).toBe(true)
    expect(issued.matches).toHaveLength(1)
    expect(issued.matches[0]).toMatchObject({ family: 'sales', id: ids.issued, number: 'INV-2026-00002', draftNumber: 'DRF-INV-2026-00007' })
    expect(numbers((await lookup('DRF-INV-2026-00008')).json)).toEqual(['DRF-INV-2026-00008'])
    // An order too.
    expect((await lookup('drf-ordo-2026-00004')).json.matches[0]).toMatchObject({ family: 'supplierOrder', number: 'ORDO-2026-00002', draftNumber: 'DRF-ORDO-2026-00004' })
  })

  it('every family, each with what opens it', async () => {
    const one = async (n: string) => (await lookup(n)).json.matches
    expect(await one('INV-2026-00003')).toMatchObject([{ family: 'sales', type: 'credit_note' }])
    expect(await one('PRF-2026-00001')).toMatchObject([{ family: 'proforma', type: 'proforma' }])
    expect(await one('BILL-2026-00001')).toMatchObject([{ family: 'bill' }])
    expect(await one('CS-2026-00001')).toMatchObject([{ family: 'cash', type: 'cash_sale', origin: 'pos' }])
    expect(await one('ORDI-2026-00001')).toMatchObject([{ family: 'customerOrder', id: ids.customerOrder, contactName: 'Demo Customer Ltd' }])
    expect(await one('RES-2026-00001')).toMatchObject([{ family: 'reservation', id: ids.reservation }])
    expect(await one('SM-2026-00001')).toMatchObject([{ family: 'movement', id: ids.movement, type: 'receipt' }])
  })

  it('a number several documents carry lists them all', async () => {
    const r = (await lookup('SHARED-1')).json
    expect(r.exact).toBe(true)
    expect(r.matches.map(m => `${m.family}:${m.id}`).sort()).toEqual([`movement:${ids.sharedMovement}`, `supplierOrder:${ids.supplierOrder}`].sort())
    expect(r.matches.find(m => m.family === 'supplierOrder')?.contactName).toBe('Demo Customer Ltd')
  })

  it('when nothing matches exactly, the numbers that begin with it, then those that contain it, each newest first', async () => {
    // A draft's own number carries INV-2026-0000 inside: it comes after the three that begin with it (one day, so the
    // higher number first).
    const few = (await lookup('inv-2026-0000')).json
    expect(few.exact).toBe(false)
    expect(numbers(few)).toEqual(['INV-2026-00003', 'INV-2026-00002', 'INV-2026-00001', 'DRF-INV-2026-00008'])
    // Over the families, by the date of each: a newer number that only contains it still comes after.
    expect(numbers((await lookup('qx7')).json)).toEqual(['QX7-0002', 'QX7-0001', 'A-QX7-0003', 'B-QX7-0001'])
    expect(numbers((await lookup('X7-000')).json)).toEqual(['A-QX7-0003', 'QX7-0002', 'QX7-0001', 'B-QX7-0001'])
  })

  it('a tail of a number finds it, in any case, and a pattern\'s characters are only characters', async () => {
    expect((await lookup('qx7-0003')).json).toMatchObject({ exact: false, more: false, matches: [{ family: 'sales', number: 'A-QX7-0003' }] })
    expect(numbers((await lookup('QX8')).json)).toEqual(['imp-Qx8-1'])
    expect(numbers((await lookup('IMP-QX8-1')).json)).toEqual(['imp-Qx8-1'])
    // A dot is a dot, not any character; an unclosed bracket is a bracket, not an error.
    expect(numbers((await lookup('t.1')).json)).toEqual(['DOT.1'])
    expect((await lookup('SM-.*')).json.matches).toEqual([])
    const bracket = await lookup('X7-000)')
    expect(bracket.status).toBe(200)
    expect(bracket.json.matches).toEqual([])
  })

  it('an exact number still wins over the numbers that contain it', async () => {
    const r = (await lookup('QX7-0001')).json
    expect(r.exact).toBe(true)
    expect(numbers(r)).toEqual(['QX7-0001'])
  })

  it('at most ten, and "more" only when more than ten match over every family', async () => {
    expect(LOOKUP_LIMIT).toBe(10)
    const ten = (await lookup('many-')).json
    expect(ten.matches).toHaveLength(10)
    expect(ten.more).toBe(false)
    // Eleven, none of the families holding more than six: the seven that begin with it, then the newest three of the
    // four that contain it.
    const eleven = (await lookup('many')).json
    expect(eleven.more).toBe(true)
    expect(numbers(eleven)).toEqual([
      'MANYX11', 'MANY-06', 'MANY-05', 'MANY-04', 'MANY-03', 'MANY-02', 'MANY-01', 'X-MANY-09', 'X-MANY-08', 'X-MANY-07',
    ])
    // Twenty-five of one family, one day: the ten highest numbers.
    const many = (await lookup('SM-2026')).json
    expect(many.exact).toBe(false)
    expect(many.matches).toHaveLength(LOOKUP_LIMIT)
    expect(many.more).toBe(true)
    expect(numbers(many)).toEqual(Array.from({ length: 10 }, (_, i) => `SM-2026-000${25 - i}`))
  })

  it('a number nothing carries, an empty one, and another org\'s', async () => {
    expect((await lookup('NOPE-1')).json).toEqual({ number: 'NOPE-1', exact: false, matches: [], more: false })
    expect((await lookup('   ')).json.matches).toEqual([])
    expect((await lookup('OTHER-2026-00001')).json.matches).toEqual([])
    expect((await lookup('OTHER')).json.matches).toEqual([])
  })
})

describe('FR-31.22: a document the caller may not open is not found', () => {
  it('a role of the sales documents finds them, and no bill, till document, order, reservation or movement', async () => {
    expect(numbers((await lookup('INV-2026-00001', 'seller')).json)).toEqual(['INV-2026-00001'])
    expect(numbers((await lookup('DRF-INV-2026-00007', 'seller')).json)).toEqual(['INV-2026-00002'])
    for (const n of ['BILL-2026-00001', 'CS-2026-00001', 'PRF-2026-00001', 'SHARED-1', 'ORDI-2026-00001', 'RES-2026-00001', 'SM-2026-00001', 'SM-2026']) {
      expect({ n, matches: (await lookup(n, 'seller')).json.matches }).toEqual({ n, matches: [] })
    }
  })

  it('a role of the movements finds only movements', async () => {
    expect((await lookup('SHARED-1', 'storekeeper')).json.matches.map(m => m.family)).toEqual(['movement'])
    expect((await lookup('INV-2026-00001', 'storekeeper')).json.matches).toEqual([])
    expect((await lookup('INV', 'storekeeper')).json.matches).toEqual([])
  })

  it('a part of a number finds only what the role reads, and "more" counts only that', async () => {
    expect(numbers((await lookup('qx7', 'seller')).json)).toEqual(['A-QX7-0003'])
    expect(numbers((await lookup('qx7', 'storekeeper')).json)).toEqual(['QX7-0001', 'B-QX7-0001'])
    const sales = (await lookup('many', 'seller')).json
    expect(numbers(sales)).toEqual(['X-MANY-09', 'X-MANY-08', 'X-MANY-07', 'X-MANY-10'])
    expect(sales.more).toBe(false)
  })

  it('an anonymous caller is refused', async () => {
    const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/lookup/documents?number=INV`))
    expect(res.status).toBe(401)
  })
})

describe('FR-31.22: the lookup reads through the numbers\' indexes', () => {
  it('no query of any lookup scans a collection', async () => {
    const collections = [Invoice, Order, InternalOrder, Reservation, StockMovement, Contact].map(m => m.collection.collectionName)
    await db().command({ profile: 0 })
    await db().collection('system.profile').drop().catch(() => { /* none yet */ })
    await db().command({ profile: 2 })
    try {
      // Exact, by a draft number, several, a prefix, none, a part inside the number (owner, 2026-12-13), and for a
      // role of one family.
      for (const n of ['INV-2026-00001', 'DRF-INV-2026-00007', 'SHARED-1', 'inv-2026-0000', 'SM-2026', 'NOPE-1', 'qx7', 'X7-000', 't.1', 'many']) await lookup(n)
      await lookup('INV-2026', 'seller')
      await lookup('qx7', 'seller')
    } finally {
      await db().command({ profile: 0 })
    }
    const ops = (await db().collection('system.profile').find({ op: 'query', ns: { $in: collections.map(c => `${db().databaseName}.${c}`) } }).toArray()) as any[]
    await profilerOff()
    // The lookup did ask every family (and the contacts).
    const asked = new Set(ops.map(o => String(o.ns).split('.').slice(1).join('.')))
    expect([...asked].sort()).toEqual([...collections].sort())
    const scans = ops.filter(o => !o.planSummary || /COLLSCAN/.test(o.planSummary)).map(o => `${o.ns}: ${o.planSummary} ${JSON.stringify(o.command?.filter)}`)
    expect(scans).toEqual([])
    // The draft numbers went through their own index.
    expect(ops.some(o => /IXSCAN \{ orgId: 1, draftNumber: 1 \}/.test(o.planSummary ?? ''))).toBe(true)
    // A part inside the number is matched on the number index's keys: every family was asked so, and a document is
    // read only when it is returned (no condition of those queries waits for the document itself).
    const NUMBER_FIELDS = ['invoiceNumber', 'orderNumber', 'reservationNumber', 'movementNumber']
    const inside = ops.filter(o => NUMBER_FIELDS.some(f => o.command?.filter?.[f] instanceof RegExp && !String(o.command.filter[f].source).startsWith('^')))
    expect(new Set(inside.map(o => String(o.ns).split('.').slice(1).join('.')))).toEqual(new Set(collections.filter(c => c !== Contact.collection.collectionName)))
    expect(inside.filter(o => !/^IXSCAN \{ orgId: 1, (direction: 1, )?(invoiceNumber|orderNumber|reservationNumber|movementNumber): 1 \}$/.test(o.planSummary ?? '')).map(o => `${o.ns}: ${o.planSummary}`)).toEqual([])
    const fetchedMore = inside.filter(o => !o.command.filter.type && o.docsExamined > o.nreturned).map(o => `${o.ns}: ${o.docsExamined} read, ${o.nreturned} returned`)
    expect(fetchedMore).toEqual([])
  })
})
