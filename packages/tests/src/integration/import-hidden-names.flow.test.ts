import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import type { CapabilityId } from 'config/access'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AuditLog, BackgroundTask, DocFile, Invoice, Reservation, Role, StockMovement, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestContact, createTestInvoice, createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'

/**
 * #1556: an import names a document, by number or by link, only to a role that may read it; the others are told that there
 * is one. What each could import before, it still can.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
const FILES: CapabilityId[] = ['doc-import.read', 'files.view', 'files.manage']
const ROLE_CAPS: Record<string, CapabilityId[]> = {
  // Makes every kind and reads none.
  blind: ['bills.create', 'sales-docs.create', 'sales-docs.import', 'movements.create', ...FILES],
  buyer: ['bills.view', 'bills.create', ...FILES],
  seller: ['sales-docs.view', 'sales-docs.create', 'sales-docs.import', 'orders.view', ...FILES],
  storekeeper: ['movements.view', 'movements.create', ...FILES],
  // Reads everything but the quotes.
  noQuotes: ['bills.view', 'sales-docs.view', 'movements.view', ...FILES],
}
const HERE = 'already in the system', HIDDEN = 'a document your role may not see'

let app: any, orgId: string, warehouseId: string, contactId: string, productId: string, adminId: string
const tokens: Record<string, string> = {}
let seq = 500

async function call(method: string, path: string, who: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
    method, headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  return { status: res.status, json: await res.json() as any }
}
async function settled(door: string, who: string, started: { status: number; json: any }) {
  expect(started.status).toBe(200)
  for (let i = 0; i < 400; i++) {
    const { json } = await call('GET', `/${door}/task/${started.json.taskId}`, who)
    if (json.status === 'completed' && await BackgroundTask.exists({ _id: started.json.taskId, status: 'completed' })) return json.result
    if (json.status === 'failed') throw new Error(json.error)
    await Bun.sleep(20)
  }
  throw new Error('the job did not settle')
}
const commit = async (who: string, target: string, items: unknown[]) => (await settled('doc-import', who, await call('POST', '/doc-import/commit', who, { target, items }))).results as any[]

const invoiceOf = (over: Record<string, unknown> = {}, line: Record<string, unknown> = {}): Record<string, any> => ({
  type: 'invoice', direction: 'outgoing', contactId, issueDate: '2026-12-01', currency: 'EUR', exchangeRate: 1, reference: String(++seq), paymentMethod: 'bank_transfer',
  billingAddress: { street: '-', city: '-', postalCode: '-', country: 'BG' },
  lines: [{ productId, description: 'Гайка М8', quantity: 3, unit: 'pcs', unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 6, lineTotal: 36, warehouseId, ...line }],
  subtotal: 30, taxTotal: 6, total: 36, tags: [], ...over,
})
const receiptOf = (): Record<string, any> => ({
  type: 'receipt', toWarehouseId: warehouseId, date: '2026-12-01', notes: `Доставки (stokrazp:${++seq})`, marker: `stokrazp:${seq}`,
  lines: [{ productId, productName: 'Гайка М8', quantity: 1, unitCost: 1 }], totalAmount: 1, newProducts: [],
})
const fileOf = async (analysis: Record<string, any> | undefined, over: Record<string, unknown> = {}) => String((await DocFile.create({
  orgId, docType: 'invoice', docNumber: `F-${++seq}`, docDate: '2026-12-01', originalName: `f-${seq}.pdf`, currentPath: `f-${seq}.pdf`, currentChecksum: String(seq),
  mimeType: 'application/pdf', size: 1, uploadedBy: adminId, status: 'analyzed', ...(analysis ? { analysis } : {}), ...over,
} as any) as any)._id)
const listed = async (who: string, id: string) => (await call('GET', '/files/?size=200', who)).json.docFiles.find((d: any) => String(d._id) === id)
const reviewed = async (who: string, id: string) => (await call('POST', '/files/analysis', who, { docFileIds: [id] })).json.results[0]

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(createApiApp())
  const org = await createTestOrg({ slug: 'import-hidden-names', taxNumber: '123456786' } as any)
  orgId = String(org._id)
  warehouseId = String((await createTestWarehouse(org._id, { isDefault: true, name: 'Main' } as any))._id)
  productId = String((await createTestProduct(org._id, { name: 'Гайка М8', sku: 'GM8' } as any))._id)
  contactId = String((await createTestContact(org._id))._id)
  const signer: any = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
  const admin = await createTestUser(org._id, { role: 'admin', username: 'ihn-admin', email: 'admin@ihn.test' } as any)
  adminId = String(admin._id)
  tokens.admin = await signer.decorator.jwt.sign(await tokenize(admin))
  for (const [key, caps] of Object.entries(ROLE_CAPS)) {
    const person = await createTestUser(org._id, { role: 'member', username: `ihn-${key}`, email: `${key}@ihn.test` } as any)
    const role: any = await Role.create({ orgId, name: key, caps, isBuiltin: false, edited: true, version: 1 } as any)
    await User.updateOne({ _id: person._id }, { $set: { roleId: role._id } }).exec()
    tokens[key] = await signer.decorator.jwt.sign(await tokenize(await User.findById(person._id) as any))
  }
}, 120_000)
afterAll(async () => { await Bun.sleep(200); await teardownTestDB() })

describe('the Files app', () => {
  it('GET /files: the document that won, by the kind of the file', async () => {
    const bill = await fileOf({ target: 'sales_invoice', direction: 'incoming', mapped: invoiceOf({ direction: 'incoming' }) }, { status: 'superseded', supersededBy: 'WON-BILL' })
    const note = await fileOf({ target: 'movement', docKind: 'goods_receipt', mapped: receiptOf() }, { docType: 'goods_receipt', status: 'superseded', supersededBy: 'WON-NOTE' })
    for (const who of ['admin', 'buyer']) expect(await listed(who, bill)).toMatchObject({ status: 'superseded', supersededBy: 'WON-BILL' })
    // Who reads sales documents may read a stock document's page.
    for (const who of ['admin', 'storekeeper', 'seller']) expect(await listed(who, note)).toMatchObject({ supersededBy: 'WON-NOTE' })
    for (const [who, id] of [['blind', bill], ['seller', bill], ['blind', note], ['buyer', note]]) {
      const row = await listed(who, id)
      expect(row.status).toBe('superseded')
      expect(JSON.stringify(row)).not.toContain('WON-')
    }
  })

  it('GET /files: after a new upload over the file, and where its kind is a quote or unknown, the number is not taken for a sale\'s', async () => {
    const again = await fileOf(undefined, { status: 'uploaded', supersededBy: 'WON-OLD' })
    const read = await fileOf({ target: 'sales_invoice', direction: 'outgoing', mapped: invoiceOf() }, { status: 'analyzed', supersededBy: 'WON-OLD' })
    const mute = await fileOf({ target: 'sales_invoice', error: 'x' }, { status: 'superseded', supersededBy: 'WON-OLD' })
    const quote = await fileOf({ target: 'sales_invoice', direction: 'outgoing', mapped: invoiceOf({ type: 'proforma' }) }, { status: 'superseded', supersededBy: 'WON-OLD' })
    const sale = await fileOf({ target: 'sales_invoice', direction: 'outgoing', mapped: invoiceOf() }, { status: 'superseded', supersededBy: 'WON-SALE' })
    for (const id of [again, read, mute, quote]) {
      expect((await listed('admin', id)).supersededBy).toBe('WON-OLD')
      for (const who of ['seller', 'noQuotes', 'blind']) expect([who, (await listed(who, id)).supersededBy]).toEqual([who, undefined])
    }
    expect((await listed('seller', sale)).supersededBy).toBe('WON-SALE')
  })

  it('GET /files: the ids of what a file booked, each to who reads that document', async () => {
    const bill: any = await createTestInvoice(orgId as any, contactId as any, { ...invoiceOf({ direction: 'incoming' }), invoiceNumber: 'LIST-BILL', status: 'draft' } as any)
    const note: any = await StockMovement.create({ orgId, movementNumber: 'LIST-NOTE', type: 'receipt', status: 'completed', date: new Date('2026-12-01'), toWarehouseId: warehouseId, lines: [{ productId, quantity: 1, unitCost: 1, totalCost: 1 }], totalAmount: 1, createdBy: adminId } as any)
    const id = await fileOf({ target: 'sales_invoice', direction: 'incoming', mapped: invoiceOf({ direction: 'incoming' }) }, { status: 'committed', committedIds: [bill._id, note._id] })
    const ids = { admin: [bill, note], noQuotes: [bill, note], buyer: [bill], storekeeper: [note], blind: [] } as Record<string, any[]>
    for (const [who, docs] of Object.entries(ids)) expect([who, await listed(who, id)]).toMatchObject([who, { status: 'committed', committedIds: docs.map(d => String(d._id)) }])
  })

  it('GET /files/audit: what a file booked, what won over it, what an undo took back', async () => {
    const bill = await fileOf({ target: 'sales_invoice', direction: 'incoming', mapped: invoiceOf({ direction: 'incoming' }) })
    const entry = (action: string, changes: unknown[]) => ({ orgId, userId: adminId, action, module: 'files', entityType: 'DocFile', entityId: bill, entityName: 'f.pdf', changes, timestamp: new Date() })
    await AuditLog.create([
      entry('supersede', [{ field: 'status', oldValue: 'analyzed', newValue: 'superseded' }, { field: 'supersededBy', oldValue: null, newValue: 'WON-1' }]),
      entry('commit', [{ field: 'target', oldValue: null, newValue: 'sales_invoice' }, { field: 'id', oldValue: null, newValue: 'WON-ID' }, { field: 'number', oldValue: null, newValue: 'WON-2' }]),
      entry('delete', [{ field: 'voidedInvoices', oldValue: null, newValue: 'WON-3' }, { field: 'reversedMovements', oldValue: null, newValue: 'WON-4' }]),
    ] as any)
    const trail = async (who: string) => {
      const { json } = await call('GET', '/files/audit?size=200', who)
      const of = json.auditLogs.filter((e: any) => String(e.entityId) === bill)
      expect(of).toHaveLength(3)
      return Object.fromEntries(of.flatMap((e: any) => e.changes.map((c: any) => [c.field, c.newValue])))
    }
    const all = { status: 'superseded', target: 'sales_invoice', supersededBy: 'WON-1', id: 'WON-ID', number: 'WON-2', voidedInvoices: 'WON-3', reversedMovements: 'WON-4' }
    expect(await trail('admin')).toEqual(all)
    expect(await trail('buyer')).toEqual({ ...all, voidedInvoices: HIDDEN, reversedMovements: HIDDEN })
    expect(await trail('blind')).toEqual({ ...all, supersededBy: HERE, id: HIDDEN, number: HIDDEN, voidedInvoices: HIDDEN, reversedMovements: HIDDEN })
    // An undo may have taken back a quote, and names it beside the sales and the bills.
    expect(await trail('noQuotes')).toEqual({ ...all, voidedInvoices: HIDDEN })
  })

  it('GET /files/audit: an entry whose file is gone, or is another kind now, is judged by what it says itself', async () => {
    const bill: any = await createTestInvoice(orgId as any, contactId as any, { ...invoiceOf({ direction: 'incoming' }), invoiceNumber: 'GONE-BILL', status: 'voided' } as any)
    const oid = () => String(new mongoose.Types.ObjectId())
    const reread = await fileOf({ target: 'movement', mapped: receiptOf() }), purchase = { target: 'sales_invoice', direction: 'incoming', mapped: invoiceOf({ direction: 'incoming' }) }
    // The file of another org says nothing here.
    const foreign = String((await DocFile.create({ orgId: new mongoose.Types.ObjectId(), docType: 'invoice', docNumber: 'X', docDate: '2026-12-01', originalName: 'x', currentPath: 'x', currentChecksum: 'x', mimeType: 'x', size: 1, uploadedBy: adminId, analysis: purchase } as any) as any)._id)
    const cases: [string, string, string, Record<string, boolean>][] = [
      [oid(), 'movement', oid(), { storekeeper: true, seller: true, buyer: false, blind: false }],
      [oid(), 'cash_sale', oid(), { storekeeper: false, seller: true, buyer: false, blind: false }],
      [oid(), 'sales_invoice', String(bill._id), { storekeeper: false, seller: false, buyer: true, blind: false }],
      // Neither the file nor the document is there: nobody can tell a sale from a purchase.
      [oid(), 'sales_invoice', oid(), { storekeeper: false, seller: false, buyer: false, noQuotes: false }],
      [reread, 'sales_invoice', oid(), { storekeeper: false, seller: false, buyer: false, noQuotes: false }],
      [foreign, 'sales_invoice', oid(), { buyer: false, noQuotes: false }],
    ]
    for (const [entityId, target, id, reads] of cases) {
      const number = `GONE-${++seq}`
      await AuditLog.create({ orgId, userId: adminId, action: 'commit', module: 'files', entityType: 'DocFile', entityId, entityName: 'f.pdf', timestamp: new Date(),
        changes: [{ field: 'target', oldValue: null, newValue: target }, { field: 'id', oldValue: null, newValue: id }, { field: 'number', oldValue: null, newValue: number }] } as any)
      for (const [who, named] of Object.entries({ admin: true, ...reads })) {
        const text = JSON.stringify((await call('GET', '/files/audit?size=200', who)).json)
        expect([target, who, text.includes(number)]).toEqual([target, who, named])
      }
    }
  })

  it('POST /files/analysis: the numbers a file booked, each by its own kind, the others counted', async () => {
    const bill: any = await createTestInvoice(orgId as any, contactId as any, { ...invoiceOf({ direction: 'incoming' }), invoiceNumber: 'BOOKED-BILL', status: 'draft' } as any)
    const note: any = await StockMovement.create({ orgId, movementNumber: 'BOOKED-NOTE', type: 'receipt', status: 'completed', date: new Date('2026-12-01'), toWarehouseId: warehouseId, lines: [{ productId, quantity: 1, unitCost: 1, totalCost: 1 }], totalAmount: 1, createdBy: adminId } as any)
    const id = await fileOf({ target: 'sales_invoice', direction: 'incoming', mapped: invoiceOf({ direction: 'incoming' }) }, { status: 'committed', committedIds: [bill._id, note._id] })
    const said = async (who: string) => { const r = await reviewed(who, id); return [r.booked, r.bookedHidden] }
    expect(await said('admin')).toEqual([['BOOKED-BILL', 'BOOKED-NOTE'], undefined])
    expect(await said('buyer')).toEqual([['BOOKED-BILL'], 1])
    expect(await said('storekeeper')).toEqual([['BOOKED-NOTE'], 1])
    expect(await said('blind')).toEqual([[], 2])
  })

  it('the day\'s cash sale in the till\'s warning, wherever an analysis is answered', async () => {
    const day: any = await createTestInvoice(orgId as any, contactId as any, { ...invoiceOf({ type: 'cash_sale', reference: 'salesAnalysis:2026-12-07' }), invoiceNumber: 'TILL-77', status: 'paid' } as any)
    expect(day.invoiceNumber).toBe('TILL-77')
    const id = await fileOf({ target: 'sales_invoice', direction: 'outgoing', mapped: invoiceOf(), diagnostics: { perLine: [], warnings: [] } }, { docDate: '2026-12-07' })
    const batch = async (who: string) => (await settled('files', who, await call('POST', '/files/analyze-batch', who, { docFileIds: [id] }))).results[0]
    for (const [who, named] of [['admin', true], ['seller', true], ['blind', false]] as const) {
      for (const answer of [await batch(who), await reviewed(who, id), (await listed(who, id)).analysis]) {
        const text = JSON.stringify(answer)
        expect([who, text.includes('TILL-77'), text.includes('VERIFY before committing')]).toEqual([who, named, true])
      }
    }
  })
})

describe('a sale whose goods a stock note took out', () => {
  it('names the note to who may read one, and tells the others that there is one; it moves no stock either way', async () => {
    for (const [who, named] of [['admin', true], ['seller', true], ['blind', false]] as const) {
      const quantity = ++seq, number = `NOTE-${seq}`
      await StockMovement.create({ orgId, movementNumber: number, type: 'transfer', status: 'completed', date: new Date('2026-12-01'), fromWarehouseId: warehouseId, contactId,
        notes: `Прехвърляне (sklrazp:0000${seq})`, lines: [{ productId, quantity, unitCost: 1, totalCost: quantity }], totalAmount: quantity, createdBy: adminId } as any)
      const [r] = await commit(who, 'sales_invoice', [{ mapped: invoiceOf({}, { quantity }), options: { convert: true } }])
      expect(r.ok).toBe(true)
      expect([who, r.error.includes(number), !!r.stockSource, r.error.includes('may not see')]).toEqual([who, named, named, !named])
      expect((await Invoice.findById(r.id).lean() as any).stockSource.docNumber).toContain(String(quantity))
    }
  })
})

describe('/doc-import/convert of a movement', () => {
  it('confirms it for whoever makes one, and answers its number to who may read it', async () => {
    for (const [who, named] of [['admin', true], ['storekeeper', true], ['blind', false]] as const) {
      const m: any = await StockMovement.create({ orgId, movementNumber: `CONV-${++seq}`, type: 'receipt', status: 'draft', date: new Date('2026-12-01'), toWarehouseId: warehouseId, lines: [{ productId, quantity: 1, unitCost: 1, totalCost: 1 }], totalAmount: 1, createdBy: adminId } as any)
      const { json } = await call('POST', '/doc-import/convert', who, { target: 'movement', ids: [String(m._id)] })
      expect(json.results).toEqual([{ id: String(m._id), ok: true, status: 'completed', ...(named ? { invoiceNumber: m.movementNumber } : {}) }])
      expect((await StockMovement.findById(m._id).lean() as any).status).toBe('completed')
    }
  })
})

describe('/doc-import/convert of a movement somebody else holds', () => {
  it('names it to who may read one; the others are told that it is busy', async () => {
    const m: any = await StockMovement.create({ orgId, movementNumber: `BUSY-${++seq}`, type: 'receipt', status: 'draft', claimedUntil: new Date(Date.now() + 600_000), date: new Date('2026-12-01'), toWarehouseId: warehouseId, lines: [{ productId, quantity: 1, unitCost: 1, totalCost: 1 }], totalAmount: 1, createdBy: adminId } as any)
    for (const [who, named] of [['admin', true], ['storekeeper', true], ['blind', false]] as const) {
      const [r] = (await call('POST', '/doc-import/convert', who, { target: 'movement', ids: [String(m._id)] })).json.results
      expect([who, r.ok, r.error.includes(m.movementNumber), r.error.includes('is being confirmed')]).toEqual([who, false, named, true])
    }
  })
})

describe('a reservation an imported sale names', () => {
  it('is held to what `POST /invoices` holds it to: it exists, it is live, and no more than it reserves', async () => {
    const res: any = await Reservation.create({
      orgId, reservationNumber: `RES-${++seq}`, status: 'active', statusHistory: [], contactId, source: 'stock', warehouseId, productId, productName: 'Гайка М8', quantity: 5, unit: 'pcs', unitPrice: 1, currency: 'EUR', createdBy: adminId,
    } as any)
    const sale = (quantity: number, reservationId = String(res._id), over = {}) => ({ mapped: invoiceOf(over, { quantity, orderRef: { reservationId } }), options: { adjustStock: false } })
    const results = await commit('seller', 'sales_invoice', [sale(4), sale(2), sale(1, '64b0000000000000000000aa'), sale(1), sale(1, String(res._id), { type: 'credit_note' })])
    expect(results.map(r => r.ok)).toEqual([true, false, false, true, false])
    expect(results[1].error).toContain('exceeds reserved 5')
    expect(results[2].error).toContain('not found')
    expect(await Invoice.countDocuments({ orgId, 'lines.orderRef.reservationId': res._id })).toBe(2)
  })
})

describe('a purchase guessed a sale', () => {
  const draft = (company: string) => ({
    extraction: { document_number: String(++seq), issue_date: '2026-12-01', currency: 'EUR', supplier: { name: 'Доставчик', company_id: company }, customer: { name: 'Клиент' }, line_items: [{ description: 'Гайка М8', quantity: 1, unit_price: 10, total: 10 }], net_total: 10, vat_total: 2, gross_total: 12 },
    validation: { status: 'valid', checks: [] }, model: 'stub', engine: 'stub',
  })
  it('is refused as a sale, saying that it is a guess: from the dialog and from Files', async () => {
    // One text without the company's own number, one that says it: a sale, and no guess.
    for (const [text, guessed] of [['ФАКТУРА', true], ['ФАКТУРА Доставчик ЕИК 123456786', false]] as const) {
      const fileId = `g-${++seq}`
      const started = await call('POST', '/doc-import/analyze', 'buyer', { target: 'bill', items: [{ fileId, filename: 'x.pdf', text, draft: draft(guessed ? '201234567' : '123456786') }], context: { warehouseId } })
      const [a] = (await settled('doc-import', 'buyer', started)).results
      expect([a.mapped.direction, !!a.uncertain]).toEqual(['outgoing', guessed])
      const [r] = await commit('buyer', 'bill', [{ fileId, mapped: a.mapped }])
      expect(r).toMatchObject({ ok: false, code: 'capability_required', refused: 'sales_invoice' })
      expect([!!r.guessed, /is a guess/.test(r.error)]).toEqual([guessed, guessed])
    }
    const id = await fileOf({ target: 'bill', direction: 'outgoing', uncertain: true, mapped: invoiceOf() })
    const [r] = (await settled('files', 'buyer', await call('POST', '/files/commit-batch', 'buyer', { docFileIds: [id] }))).results
    expect(r).toMatchObject({ ok: false, refused: 'sales_invoice', guessed: true })
  })
})
