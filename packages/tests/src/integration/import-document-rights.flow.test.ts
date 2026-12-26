import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { ROLE_TEMPLATES, templateGrant, type CapabilityId } from 'config/access'
import { config } from 'config'
import { BackgroundTask, Contact, DocFile, File as FileModel, Invoice, Order, Org, Role, StockMovement, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { itemRefusal, targetRefusal } from 'services/biz/doc-import/target-access'
import type { ImportTarget } from 'services/biz/doc-import/types'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestContact, createTestInvoice, createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'

/**
 * #1551: an import is held to the right of each DOCUMENT, not only of the page it came in by. What is saved is decided
 * by the document's own `type` and `direction`, both from the body, so a role with `bills.create` alone could save a
 * sale from the Purchases page, issued and paid if it said `cash_sale`.
 *
 * Over HTTP, through the dialog's routes and the Files app's, each role with exactly the capabilities it is given.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const ROLE_CAPS: Record<string, CapabilityId[]> = {
  buyer: ['bills.view', 'bills.create', 'doc-import.read', 'doc-import.extract', 'files.view', 'files.manage'],
  seller: ['sales-docs.view', 'sales-docs.create', 'sales-docs.import', 'doc-import.read', 'doc-import.extract', 'files.view', 'files.manage'],
  // Both sides, and no orders: what an item names is asked apart from what it is.
  both: ['bills.view', 'bills.create', 'sales-docs.view', 'sales-docs.create', 'sales-docs.import', 'proforma.create', 'files.view', 'files.manage'],
  storekeeper: ['movements.create', 'files.view', 'files.manage'],
  // Reads both, makes sales alone; and one that makes both and reads purchases alone.
  clerk: ['bills.view', 'sales-docs.view', 'sales-docs.create', 'sales-docs.import'],
  blind: ['bills.view', 'bills.create', 'sales-docs.create', 'sales-docs.import'],
}

let app: Elysia
let orgId: string
let contactId: string
let productId: string
let warehouseId: string
let adminId: string
const tokens: Record<string, string> = {}

async function call(method: string, path: string, who: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
    method,
    headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  let json: any = null
  try { json = await res.json() } catch { /* not json */ }
  return { status: res.status, json }
}

/** A job's result, once its row is written (the live status is set before the row). */
async function resultOf(res: { status: number; json: any }): Promise<any> {
  expect(res.status).toBe(200)
  for (let i = 0; i < 400; i++) {
    const row: any = await BackgroundTask.findById(res.json.taskId).lean()
    if (row?.status === 'completed') return row.result
    if (row?.status === 'failed') throw new Error(`job failed: ${row.error}`)
    await Bun.sleep(25)
  }
  throw new Error('the job did not settle')
}

let seq = 100
type Doc = { type: string; direction: 'outgoing' | 'incoming' } & Record<string, unknown>
const SALE: Doc = { type: 'invoice', direction: 'outgoing' }
const CREDIT: Doc = { type: 'credit_note', direction: 'outgoing' }
const TILL: Doc = { type: 'cash_sale', direction: 'outgoing' }
/** Issued as a sale whatever its direction says. */
const TILL_SAYS_INCOMING: Doc = { type: 'cash_sale', direction: 'incoming' }
const BILL: Doc = { type: 'invoice', direction: 'incoming' }
const QUOTE: Doc = { type: 'proforma', direction: 'outgoing' }
const STORNO: Doc = { type: 'cash_storno', direction: 'outgoing' }
const PAID_STORNO: Doc = { type: 'payment_storno', direction: 'outgoing' }

function mapped(doc: Doc): Record<string, any> {
  return {
    contactId, issueDate: '2026-12-01', currency: 'EUR', exchangeRate: 1, reference: String(++seq), paymentMethod: 'bank_transfer',
    billingAddress: { street: '-', city: '-', postalCode: '-', country: 'BG' },
    lines: [{ productId, description: 'Гайка М8', quantity: 1, unit: 'pcs', unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 2, lineTotal: 12, warehouseId }],
    subtotal: 10, taxTotal: 2, total: 12, tags: [], ...doc,
  }
}
const item = (doc: Doc, options: Record<string, unknown> = {}) => ({ fileId: `f-${seq + 1}`, mapped: mapped(doc), options: { adjustStock: false, ...options } })
const commit = async (who: string, target: ImportTarget, items: unknown[]) =>
  (await resultOf(await call('POST', '/doc-import/commit', who, { target, items }))).results as any[]
const saved = (reference: string) => Invoice.countDocuments({ orgId, reference })

/** An analyzed document of the store, as the Files app keeps it: every invoice's target is `sales_invoice`. */
async function stored(doc: Doc, target: ImportTarget = 'sales_invoice'): Promise<{ id: string; reference: string }> {
  const m = mapped(doc)
  const row: any = await DocFile.create({
    orgId, docType: 'invoice', docNumber: m.reference, docDate: '2026-12-01', originalName: `${m.reference}.pdf`, currentPath: `${m.reference}.pdf`,
    currentChecksum: m.reference, mimeType: 'application/pdf', size: 1, uploadedBy: adminId, status: 'analyzed', analysis: { target, mapped: m },
  } as any)
  return { id: String(row._id), reference: m.reference }
}

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(createApiApp()) as any
  const org = await createTestOrg({ slug: 'import-document-rights' } as any)
  orgId = String(org._id)
  warehouseId = String((await createTestWarehouse(org._id, { isDefault: true, name: 'Main' } as any))._id)
  productId = String((await createTestProduct(org._id, { name: 'Гайка М8', sku: 'GM8' } as any))._id)
  contactId = String((await createTestContact(org._id))._id)
  const signer: any = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
  const admin = await createTestUser(org._id, { role: 'admin', username: 'idr-admin', email: 'admin@idr.test' } as any)
  adminId = String(admin._id)
  tokens.admin = await signer.decorator.jwt.sign(await tokenize(admin))
  for (const [key, caps] of Object.entries(ROLE_CAPS)) {
    const person = await createTestUser(org._id, { role: 'member', username: `idr-${key}`, email: `${key}@idr.test` } as any)
    const role: any = await Role.create({ orgId, name: key, caps, isBuiltin: false, edited: true, version: 1 } as any)
    await User.updateOne({ _id: person._id }, { $set: { roleId: role._id } }).exec()
    tokens[key] = await signer.decorator.jwt.sign(await tokenize(await User.findById(person._id) as any))
  }
}, 120_000)

afterAll(teardownTestDB)

describe('the import dialog: each item of a commit is held to what it is', () => {
  const cases: Array<[who: string, target: ImportTarget, own: Doc[], others: Array<[Doc, string, string[]]>]> = [
    ['buyer', 'bill', [BILL], [
      [SALE, 'sales_invoice', ['sales-docs.create', 'sales-docs.import']],
      [CREDIT, 'sales_invoice', ['sales-docs.create', 'sales-docs.import']],
      [TILL, 'cash_sale', ['sales-docs.create', 'sales-docs.import']],
      [TILL_SAYS_INCOMING, 'cash_sale', ['sales-docs.create', 'sales-docs.import']],
      [QUOTE, 'quote', ['proforma.create', 'sales-docs.import']],
      [STORNO, 'storno', ['cash-sales.storno', 'sales-docs.import']],
      [PAID_STORNO, 'storno', ['cash-sales.storno', 'sales-docs.import']],
    ]],
    ['seller', 'sales_invoice', [SALE, CREDIT, TILL], [[BILL, 'bill', ['bills.create']], [QUOTE, 'quote', ['proforma.create']], [STORNO, 'storno', ['cash-sales.storno']]]],
    ['seller', 'cash_sale', [TILL, SALE], [[BILL, 'bill', ['bills.create']]]],
  ]
  for (const [who, target, own, others] of cases) {
    it(`${who}, on the page of ${target}: its own are saved, the others refused by name`, async () => {
      const items = [...others.map(([d]) => item(d)), ...own.map(d => item(d))]
      const results = await commit(who, target, items)
      for (const [i, [, refused, capabilities]] of others.entries()) {
        const reference = items[i].mapped.reference
        expect(results[i]).toMatchObject({ fileId: items[i].fileId, ok: false, code: 'capability_required', refused, capabilities, reference })
        expect(results[i].error).toContain(reference)
        expect(await saved(reference)).toBe(0)
      }
      for (const [i] of own.entries()) {
        const at = others.length + i
        expect({ i, ok: results[at].ok, error: results[at].error }).toEqual({ i, ok: true, error: undefined })
        expect(await saved(items[at].mapped.reference)).toBe(1)
      }
    })
  }

  it('the page itself is asked as before: 403, and no job', async () => {
    for (const [who, target] of [['buyer', 'sales_invoice'], ['buyer', 'cash_sale'], ['buyer', 'movement'], ['seller', 'bill'], ['seller', 'movement'], ['storekeeper', 'bill']] as const) {
      const r = await call('POST', '/doc-import/commit', who, { target, items: [item(BILL)] })
      expect({ who, target, status: r.status, code: r.json?.code }).toEqual({ who, target, status: 403, code: 'capability_required' })
    }
  })

  it('a refused item makes no contact and tells nothing of a document already here', async () => {
    const { contactId: _none, ...sale } = mapped(SALE)
    const [made] = await commit('buyer', 'bill', [{ mapped: { ...sale, newContact: { type: 'customer', name: 'Нов Клиент ООД' } } }])
    expect(made.refused).toBe('sales_invoice')
    expect(await Contact.countDocuments({ orgId, name: 'Нов Клиент ООД' })).toBe(0)

    const here = item(SALE)
    const [first] = await commit('seller', 'sales_invoice', [here])
    expect(first.ok).toBe(true)
    const [again] = await commit('buyer', 'bill', [here])
    expect([again.refused, again.duplicate, again.id, again.number]).toEqual(['sales_invoice', undefined, undefined, undefined])
  })

  it('an administrator saves a purchase and a sale from either page', async () => {
    for (const target of ['bill', 'sales_invoice'] as const) {
      expect((await commit('admin', target, [item(BILL), item(SALE), item(TILL)])).map(r => r.ok)).toEqual([true, true, true])
    }
  })
})

/** What a movement import writes: one receipt into the warehouse. */
const receipt = (over: Record<string, unknown> = {}) => ({
  type: 'receipt', toWarehouseId: warehouseId, date: '2026-12-01', notes: `Доставки (stokrazp:${++seq})`, marker: `stokrazp:${seq}`,
  lines: [{ productId, productName: 'Гайка М8', quantity: 1, unitCost: 1 }], totalAmount: 1, newProducts: [], ...over,
})

describe('a kind the save would cast into another one is refused before it is read', () => {
  const said = (field: string) => ({ ok: false, code: 'document_unreadable', refused: 'unreadable', error: expect.stringContaining(`its ${field} is not one`) })

  it('type and direction: an object, an array, a word of another case, nothing at all; from any page, an administrator too', async () => {
    const wrong: Array<[Record<string, unknown>, string]> = [
      [{ type: 'invoice', direction: { _id: 'incoming' } }, 'direction'],
      [{ type: 'invoice', direction: ['incoming'] }, 'direction'],
      [{ type: 'invoice', direction: 'Incoming' }, 'direction'],
      [{ type: 'invoice', direction: undefined }, 'direction'],
      [{ type: { _id: 'cash_storno' }, direction: 'outgoing' }, 'type'],
      [{ type: { _id: 'proforma' }, direction: 'outgoing' }, 'type'],
      [{ type: ['cash_sale'], direction: 'outgoing' }, 'type'],
      [{ type: 'Proforma', direction: 'outgoing' }, 'type'],
      [{ type: undefined, direction: 'outgoing' }, 'type'],
      [{ type: 'receipt', direction: 'outgoing' }, 'type'],
    ]
    for (const [who, target] of [['seller', 'sales_invoice'], ['seller', 'cash_sale'], ['buyer', 'bill'], ['admin', 'bill']] as const) {
      const items = wrong.map(([doc]) => item(doc as Doc, { convert: true }))
      const results = await commit(who, target, items)
      expect(results).toMatchObject(wrong.map(([, field], i) => ({ ...said(field), reference: items[i].mapped.reference })))
      expect(await Invoice.countDocuments({ orgId, reference: { $in: items.map(i => i.mapped.reference) } })).toBe(0)
    }
  })

  it('a stock document, its second movement and its warehouses the same; a plain one is booked', async () => {
    const before = await StockMovement.countDocuments({ orgId })
    const items = [
      { mapped: receipt({ type: { _id: 'dispatch' } }) }, { mapped: receipt({ type: 'invoice' }) },
      { mapped: receipt(), extraMovements: [receipt({ type: { _id: 'dispatch' } })] }, { mapped: receipt({ toWarehouseId: { _id: warehouseId } }) },
    ]
    expect(await commit('storekeeper', 'movement', items)).toMatchObject([said('type'), said('type'), said('type'), said('toWarehouseId')])
    expect(await StockMovement.countDocuments({ orgId })).toBe(before)
    expect(await commit('storekeeper', 'movement', [{ mapped: receipt() }])).toMatchObject([{ ok: true }])
  })

  it('a number or a contact given as an object is not taken either', async () => {
    const results = await commit('admin', 'bill', [{ mapped: { ...mapped(BILL), reference: { _id: '900900' } } }, { mapped: { ...mapped(BILL), contactId: { _id: contactId } } }])
    expect(results).toMatchObject([said('reference'), said('contactId')])
    expect(results[0].reference).toBeUndefined()
    expect(await saved('900900')).toBe(0)
  })

  it('nor one given in an array, which the save would cast to its one element', async () => {
    const bills = [{ reference: ['900901'] }, { contactId: [contactId] }, { marker: ['stokrazp:1'] }].map(over => ({ mapped: { ...mapped(BILL), ...over } }))
    expect(await commit('admin', 'bill', bills)).toMatchObject([said('reference'), said('contactId'), said('marker')])
    expect(await saved('900901')).toBe(0)
    const notes = [{ marker: ['stokrazp:2'] }, { fromWarehouseId: [warehouseId] }, { toWarehouseId: [warehouseId] }].map(over => ({ mapped: receipt(over) }))
    expect(await commit('storekeeper', 'movement', notes)).toMatchObject([said('marker'), said('fromWarehouseId'), said('toWarehouseId')])
  })
})

describe('another org\'s records', () => {
  let theirs: Record<'contactId' | 'productId' | 'warehouseId' | 'orderId' | 'fileId', string>
  const file = async (org: unknown) => String((await FileModel.create({
    orgId: org, uploadedBy: adminId, originalName: 'a.pdf', storagePath: `a-${++seq}.pdf`, storageProvider: 'local', mimeType: 'application/pdf', size: 1, module: 'doc-import',
  } as any) as any)._id)

  beforeAll(async () => {
    const other = await createTestOrg({ slug: 'import-rights-other' } as any)
    const order: any = await Order.collection.insertOne({ orgId: other._id, orderNumber: 'O-1' } as any)
    theirs = {
      contactId: String((await createTestContact(other._id))._id), productId: String((await createTestProduct(other._id, { name: 'Чужд', sku: 'X1' } as any))._id),
      warehouseId: String((await createTestWarehouse(other._id, { name: 'Чужд' } as any))._id), orderId: String(order.insertedId), fileId: await file(other._id),
    }
  })

  it('named as contact, article, warehouse or order: nothing is saved, on a purchase, a till day and a stock document', async () => {
    const line = (over: Record<string, unknown>) => ({ lines: [{ ...mapped(BILL).lines[0], ...over }] })
    const naming: Array<[string, Record<string, unknown>]> = [
      ['contactId', { contactId: theirs.contactId }], ['lines.productId', line({ productId: theirs.productId })], ['lines.productId', line({ productId: { _id: theirs.productId } })],
      ['lines.warehouseId', line({ warehouseId: theirs.warehouseId })], ['orderId', { orderId: theirs.orderId }], ['orderId', { orderId: { _id: theirs.orderId } }],
    ]
    for (const doc of [BILL, TILL]) {
      const items = naming.filter(([path]) => doc === BILL || path !== 'orderId').map(([path, over]) => [path, { mapped: { ...mapped(doc), ...over }, options: { adjustStock: false } }] as const)
      const results = await commit('admin', 'bill', items.map(([, i]) => i))
      expect(results).toMatchObject(items.map(([path]) => ({ ok: false, error: `${path}: not a record of this organization` })))
      expect(await Invoice.countDocuments({ orgId, reference: { $in: items.map(([, i]) => i.mapped.reference) } })).toBe(0)
    }
    const before = await StockMovement.countDocuments({ orgId })
    const stock = await commit('admin', 'movement', [
      { mapped: receipt({ contactId: theirs.contactId }) }, { mapped: receipt({ toWarehouseId: theirs.warehouseId }) },
      { mapped: receipt({ lines: [{ productId: theirs.productId, productName: 'x', quantity: 1, unitCost: 1 }] }) },
    ])
    expect(stock.map(r => r.ok)).toEqual([false, false, false])
    expect(await StockMovement.countDocuments({ orgId })).toBe(before)
  })

  it('a file: the document is saved and only a file of its own org is tied to it', async () => {
    const own = await file(orgId)
    const [a, b, c] = await commit('buyer', 'bill', [{ ...item(BILL), fileId: theirs.fileId }, { ...item(BILL), fileId: own }]).then(async r => [...r, ...await commit('storekeeper', 'movement', [{ mapped: receipt(), fileId: theirs.fileId }])])
    expect([a.ok, b.ok, c.ok]).toEqual([true, true, true])
    const [foreign, mine] = [await FileModel.findById(theirs.fileId).lean() as any, await FileModel.findById(own).lean() as any]
    expect([foreign.entityType, foreign.entityId]).toEqual([undefined, undefined])
    expect([mine.entityType, String(mine.entityId)]).toEqual(['invoice', b.id])
  })
})

describe('what else an item names', () => {
  it('an order named by a line alone counts as one named by the document', async () => {
    const m = mapped(BILL)
    m.lines[0].orderRef = { orderId: '64b0000000000000000000ab' }
    expect(await commit('both', 'bill', [{ mapped: m }])).toMatchObject([{ ok: false, refused: 'order', capabilities: ['orders.view'], reference: m.reference }])
    expect(await saved(m.reference)).toBe(0)
  })

  it('a stock note\'s marker on a purchase finds no stock note, and hides no purchase already here', async () => {
    const note: any = receipt()
    expect(await commit('storekeeper', 'movement', [{ mapped: note }])).toMatchObject([{ ok: true }])
    const bill = { mapped: { ...mapped(BILL), marker: note.marker } }
    const [first] = await commit('buyer', 'bill', [bill])
    expect(first).toMatchObject({ ok: true })
    expect(await commit('buyer', 'bill', [bill])).toMatchObject([{ ok: false, duplicate: true, id: first.id }])
    expect(await commit('storekeeper', 'movement', [{ mapped: note }])).toMatchObject([{ ok: false, duplicate: true }])
  })

  it('an order: only with the orders, as POST /invoices; without one the same document is saved', async () => {
    const order = { orderId: '64b000000000000000000001', orderGroupId: '64b000000000000000000002' }
    const items = [item({ ...BILL, ...order }), item(BILL)]
    const results = await commit('both', 'bill', items)
    expect(results[0]).toMatchObject({ ok: false, refused: 'order', capabilities: ['orders.view'] })
    expect(results[1].ok).toBe(true)
    expect(await saved(items[0].mapped.reference)).toBe(0)
  })

  it('a stock note: a purchase of a role without sales claims none, and the note stays free', async () => {
    const note: any = await StockMovement.create({
      orgId, movementNumber: 'MOV-IDR-1', type: 'dispatch', status: 'completed', date: new Date('2026-12-01'), fromWarehouseId: warehouseId,
      notes: 'Прехвърляне (sklrazp:0000777)', lines: [{ productId, quantity: 1, unitCost: 1, totalCost: 1 }], totalAmount: 1, createdBy: adminId,
    } as any)
    const stockSource = { marker: 'sklrazp:777', docNumber: '777' }
    const [refused] = await commit('buyer', 'bill', [item(BILL, { stockSource })])
    expect(refused).toMatchObject({ ok: false, refused: 'stock_note', capabilities: ['sales-docs.create'] })
    expect((await StockMovement.findById(note._id).lean() as any).invoiceId).toBeUndefined()

    const [sale] = await commit('seller', 'sales_invoice', [item(SALE, { stockSource })])
    expect(sale.ok).toBe(true)
    expect(String((await StockMovement.findById(note._id).lean() as any).invoiceId)).toBe(sale.id)
  })
})

describe('convert asks by the draft an id names', () => {
  const draft = async (doc: Doc) => {
    const row: any = await createTestInvoice(orgId as any, contactId as any, { ...mapped(doc), status: 'draft', invoiceNumber: `DR-${seq}` } as any)
    return String(row._id)
  }
  const convert = (who: string, target: ImportTarget | undefined, ids: string[]) =>
    call('POST', '/doc-import/convert', who, { ...(target ? { target } : {}), ids, adjustStock: false })

  for (const [who, target, own, other, refused] of [
    ['buyer', 'bill', BILL, SALE, 'sales_invoice'],
    ['buyer', undefined, BILL, SALE, 'sales_invoice'],
    ['buyer', 'bill', BILL, QUOTE, 'quote'],
    ['seller', 'sales_invoice', SALE, BILL, 'bill'],
    ['seller', 'cash_sale', SALE, BILL, 'bill'],
  ] as const) {
    it(`${who}, target ${target}: a ${refused} draft stays a draft, its own is issued`, async () => {
      const [no, yes] = [await draft(other), await draft(own)]
      const r = await convert(who, target, [no, yes])
      expect(r.status).toBe(200)
      // Of a kind the role does not read: neither its number nor its kind.
      expect(r.json.results[0]).toEqual({ id: no, ok: false, error: 'not found' })
      expect(r.json.results[1]).toMatchObject({ id: yes, ok: true })
      expect(r.json.converted).toBe(1)
      expect((await Invoice.findById(no).lean() as any).status).toBe('draft')
      expect((await Invoice.findById(yes).lean() as any).status).not.toBe('draft')
    })
  }

  it('a draft it reads and may not issue is named; one it may issue and does not read is not found', async () => {
    const [sale, bill] = [await draft(SALE), await draft(BILL)]
    expect((await convert('clerk', 'sales_invoice', [bill])).json.results).toMatchObject([{ id: bill, ok: false, code: 'capability_required', refused: 'bill', reference: expect.any(String) }])
    for (const target of ['sales_invoice', 'bill'] as const) expect((await convert('blind', target, [sale])).json.results).toEqual([{ id: sale, ok: false, error: 'not found' }])
    expect((await Invoice.findById(sale).lean() as any).status).toBe('draft')
    expect((await convert('blind', 'bill', [bill])).json.results).toMatchObject([{ id: bill, ok: true }])
  })

  it('an id of nothing is not found, as before', async () => {
    expect((await convert('buyer', 'bill', ['64b0000000000000000000ff'])).json.results[0]).toMatchObject({ ok: false, error: 'not found' })
  })
})

describe('the older door the import scripts use, /bills/import', () => {
  /** What the reader makes of a text, said by a stand-in: `ours` is the supplier of a sale. */
  async function drafted(who: string, supplier: string, customer: string) {
    const [number, was] = [`70${seq++}`, config.ocr.serverUrl]
    const party = (company_id: string) => ({ name: `Фирма ${company_id}`, company_id })
    const reader = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json({
      extraction: { document_number: number, issue_date: '2026-10-20', currency: 'EUR', supplier: party(supplier), customer: party(customer),
        line_items: [{ description: 'Болт', quantity: 1, unit_price: 10, total: 10 }], net_total: 10, vat_total: 2, gross_total: 12 },
      validation: { status: 'valid', checks: [] }, model: 'test', engine: 'test',
    }) })
    config.ocr.serverUrl = `http://127.0.0.1:${reader.port}`
    try {
      const { created } = await resultOf(await call('POST', '/bills/import/draft', who, { warehouseId, items: [{ fileId: '64b0000000000000000000aa', text: 'x' }] }))
      return { said: created[0], saved: await Invoice.countDocuments({ orgId, reference: number }) }
    } finally {
      config.ocr.serverUrl = was
      reader.stop(true)
    }
  }

  it('a sale read from the text is not saved for who has purchases alone; a purchase is, and an administrator saves both', async () => {
    const [ours, theirs] = ['123456786', '831826092']
    await Org.updateOne({ _id: orgId }, { $set: { taxNumber: ours } })
    const people = await Contact.countDocuments({ orgId })
    const sale = await drafted('buyer', ours, theirs)
    // The refusal comes before a contact is made.
    expect(await Contact.countDocuments({ orgId })).toBe(people)
    expect([sale.saved, sale.said.invoiceId, /is a sales document: importing one is not part of your role/.test(sale.said.error)]).toEqual([0, undefined, true])
    expect(await drafted('buyer', theirs, ours)).toMatchObject({ saved: 1, said: { direction: 'incoming' } })
    expect(await drafted('admin', ours, theirs)).toMatchObject({ saved: 1, said: { direction: 'outgoing' } })
  })

  it('a sales draft stays a draft, the purchase beside it is received', async () => {
    const row = async (doc: Doc) => String((await createTestInvoice(orgId as any, contactId as any, { ...mapped(doc), status: 'draft', invoiceNumber: `DR-B-${seq}` } as any) as any)._id)
    const [no, yes] = [await row(SALE), await row(BILL)]
    const { json } = await call('POST', '/bills/import/convert', 'buyer', { invoiceIds: [no, yes], adjustStock: false })
    expect(json.results).toEqual([{ invoiceId: no, ok: false, error: 'not found' }, expect.objectContaining({ invoiceId: yes, ok: true })])
    expect((await Invoice.findById(no).lean() as any).status).toBe('draft')
  })
})

describe('the Files app asks the same, by the document and not by its stored target', () => {
  it('a batch: the purchase is refused by name and stays analyzed, the sale is booked', async () => {
    const [bill, sale] = [await stored(BILL), await stored(SALE)]
    const { results } = await resultOf(await call('POST', '/files/commit-batch', 'seller', { docFileIds: [bill.id, sale.id], adjustStock: false }))
    const of = (id: string) => results.find((r: any) => r.docFileId === id)
    expect(of(bill.id)).toMatchObject({ ok: false, code: 'capability_required', refused: 'bill', reference: bill.reference })
    expect(of(sale.id)).toMatchObject({ ok: true })
    expect([await saved(bill.reference), await saved(sale.reference)]).toEqual([0, 1])
    expect((await DocFile.findById(bill.id).lean() as any).status).toBe('analyzed')
    expect((await DocFile.findById(sale.id).lean() as any).status).toBe('committed')
  })

  it('one document: a sale kept under the target of a bill is refused to who has purchases alone', async () => {
    const [sale, bill] = [await stored(SALE, 'bill'), await stored(BILL, 'bill')]
    expect(await resultOf(await call('POST', `/files/${sale.id}/commit`, 'buyer', { adjustStock: false }))).toMatchObject({ ok: false, refused: 'sales_invoice', reference: sale.reference })
    expect(await resultOf(await call('POST', `/files/${bill.id}/commit`, 'buyer', { adjustStock: false }))).toMatchObject({ ok: true })
    expect([await saved(sale.reference), await saved(bill.reference)]).toEqual([0, 1])
  })
})

describe('nobody of the built-in roles loses an import', () => {
  it('whoever may import into a page imports a sale, a till day, a purchase and a quote from it; a storno only who makes one', () => {
    const reach: Record<string, string> = {}
    for (const { key } of ROLE_TEMPLATES) {
      const user = { access: templateGrant(key) }
      const pages = (['sales_invoice', 'cash_sale', 'bill'] as const).filter(target => !targetRefusal(user, target))
      const orders = { orderId: '64b000000000000000000001' }
      for (const target of pages) {
        for (const doc of [SALE, CREDIT, TILL, BILL, QUOTE, { ...BILL, ...orders }]) expect({ key, target, doc, refused: itemRefusal(user, target, { mapped: doc, options: { stockSource: {} } }) }).toEqual({ key, target, doc, refused: null })
      }
      if (!targetRefusal(user, 'movement')) expect(itemRefusal(user, 'movement', { mapped: { type: 'receipt' } })).toBeNull()
      reach[key] = [...pages, ...(targetRefusal(user, 'movement') ? [] : ['movement'])].join(' ') + (pages.length && !itemRefusal(user, pages[0], { mapped: STORNO }) ? ' +storno' : '')
    }
    expect(reach).toEqual({
      admin: 'sales_invoice cash_sale bill movement +storno',
      manager: 'sales_invoice cash_sale bill movement +storno',
      accountant: 'sales_invoice cash_sale bill',
      sales: 'sales_invoice cash_sale bill',
      warehouse_manager: 'movement',
      hr_manager: '', seller: '', sales_consultant: '', member: '', nra_auditor: '',
    })
  })
})
