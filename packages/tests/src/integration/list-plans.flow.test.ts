import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'

import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { Account, Contact, Employee, Invoice, Product, ProductCategory, StockLevel, StockMovement, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { DRAFTS_INDEX, LIST_SORTS, putsDraftsFirst, type ListSortId } from 'config/list-sorts'
import { dropUnreadTextIndexes, TEXT_INDEX_COLLECTIONS } from 'migrations/migrations/0016-drop-unread-text-indexes'

/**
 * FR-30 slice A (#795): a list reads a page, not the organization's collection.
 *
 * FR-30.1: the default query of the Products, Sales invoices, Bills, Stock levels and Movements lists, as the grids
 * send it, and with their usual filters, has no in-memory sort and reads at most five times the page size.
 * FR-30.2: every sort a list declares as index-served (`config/list-sorts`) passes the same test, in both orders; a
 * `sortBy` the list does not declare runs its default sort. FR-30.3: the contact ledger's cash-sale rule reads the
 * invoices of that contact only. FR-30.4: the text indexes are gone from the schemas, and the migration drops them.
 * #1296: under the number a page is read in two parts, the drafts and then the rest, and each passes the same test off
 * its own index: the drafts' partial one, and the number's.
 *
 * Measured as the audit measured it: the database's profiler, on the real routes. A plan does not depend on the
 * size, so the fixture is small (FR-30.28); what matters is that it is several pages deep, so a plan that reads the
 * collection reads far more than five pages.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const oid = () => new mongoose.Types.ObjectId()
const PAGE = 10
const READ_BUDGET = PAGE * 5
/** The documents that are drafts: five sales invoices and a credit note, a bill (244), a proforma (498). */
const DRAFTS_AT = [0, 61, 122, 183, 244, 305, 366, 498]

let app: Elysia
let orgId: string
let token = ''
let warehouseA: mongoose.Types.ObjectId
let ledgerContact: mongoose.Types.ObjectId

const db = () => mongoose.connection.db!

async function get(path: string): Promise<{ status: number; json: any }> {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, { headers: { authorization: `Bearer ${token}` } }))
  let json: any = null
  try { json = await res.json() } catch { /* not json */ }
  return { status: res.status, json }
}

interface Profiled { op: string; ns: string; command: any; docsExamined?: number; keysExamined?: number; hasSortStage?: boolean; planSummary?: string; nreturned?: number }

/** The operations a call ran on `collection`, read off the profiler (level 2, this database only). */
async function profiled(collection: string, run: () => Promise<unknown>): Promise<Profiled[]> {
  await db().command({ profile: 0 })
  await db().collection('system.profile').drop().catch(() => {})
  await db().command({ profile: 2 })
  try {
    await run()
  } finally {
    await db().command({ profile: 0 })
  }
  const ns = `${db().databaseName}.${collection}`
  return (await db().collection('system.profile').find({ ns }).toArray()) as unknown as Profiled[]
}

type PageOp = Profiled & { status: number; collection: string }

/**
 * The page's `find`s of a list call: the ones with a limit (the count and the lookups after the page have none). One,
 * or under the number one for each part of the page it read (#1296: the drafts, then the rest). With the call's counts
 * (`countDocuments` is an aggregate that matches and groups).
 */
async function pageOps(collection: string, path: string): Promise<{ finds: PageOp[]; counts: Profiled[] }> {
  let status = 0
  const ops = await profiled(collection, async () => { status = (await get(path)).status })
  return {
    finds: ops.filter((o) => o.command?.find === collection && o.command?.limit).map((o) => ({ ...o, status, collection })),
    counts: ops.filter((o) => o.command?.aggregate === collection && o.command?.pipeline?.some((st: any) => st.$group)),
  }
}

/** The page's one `find`, for a list read in one part. */
async function pageFind(collection: string, path: string): Promise<PageOp> {
  const { finds } = await pageOps(collection, path)
  expect({ path, finds: finds.length }).toEqual({ path, finds: 1 })
  return finds[0]!
}

/** The part of a page a `find` read (#1296): the drafts (its filter asks for them), or the rest. */
const partOf = (op: Profiled): 'drafts' | 'rest' => (op.command?.filter?.status === 'draft' ? 'drafts' : 'rest')

/**
 * FR-30.1's test for a page read in parts (#1296): the parts named, and no other, each off its index with no in-memory
 * sort, reading at most five pages past what it skips (a deep page costs what it skips, as every page always did).
 */
async function servedInParts(path: string, finds: PageOp[], indexes: Partial<Record<'drafts' | 'rest', string>>) {
  expect({ path, parts: finds.map(partOf).sort() }).toEqual({ path, parts: Object.keys(indexes).sort() })
  for (const op of finds) {
    const part = partOf(op)
    await servedFromIndex(`${path} [${part}]`, { ...op, docsExamined: (op.docsExamined ?? Infinity) - (op.command?.skip ?? 0) }, indexes[part]!)
  }
}

/** The profiler names an index by its keys (`IXSCAN { orgId: 1, createdAt: -1 }`); the tables name it by its name. */
async function scanOf(collection: string, index: string): Promise<string> {
  const found = (await db().collection(collection).indexes()).find((i) => i.name === index)
  expect({ collection, index, declared: !!found }).toEqual({ collection, index, declared: true })
  return `IXSCAN { ${Object.entries(found!.key).map(([k, v]) => `${k}: ${v}`).join(', ')} }`
}

/** FR-30.1's test: no in-memory sort, at most five pages read, through the index named. */
async function servedFromIndex(path: string, op: PageOp, index: string) {
  expect({ path, status: op.status }).toEqual({ path, status: 200 })
  const scan = await scanOf(op.collection, index)
  expect({ path, sortInMemory: !!op.hasSortStage, plan: op.planSummary?.includes(scan) ? index : op.planSummary })
    .toEqual({ path, sortInMemory: false, plan: index })
  expect({ path, withinBudget: (op.docsExamined ?? Infinity) <= READ_BUDGET ? true : op.docsExamined })
    .toEqual({ path, withinBudget: true })
}

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  const org = await createTestOrg({ slug: 'list-plans' } as any)
  orgId = String(org._id)
  const admin = await createTestUser(org._id, { role: 'admin', username: 'admin', email: 'admin@list-plans.test' } as any)
  token = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(admin._id).exec())!))

  // Another org's rows beside ours, as on any server: the indexes start with the org.
  const other = oid()
  const at = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 3_600_000)
  warehouseA = oid()
  const warehouseB = oid()
  const contacts = Array.from({ length: 12 }, () => oid())
  ledgerContact = contacts[0]!

  // 400 articles; one in eight deactivated, which the grid's default ("active") leaves out.
  const products = Array.from({ length: 400 }, (_, i) => ({
    _id: oid(), orgId: org._id, sku: `S-${String(i).padStart(4, '0')}`, name: `Article ${(i * 7919) % 400}`, nameLower: `article ${(i * 7919) % 400}`,
    category: `Cat ${i % 5}`, type: 'goods', unit: 'pcs', sellingPrice: i, isActive: i % 8 !== 0, priceTiers: [], tags: [],
    createdAt: at(i), updatedAt: at(i),
  }))
  await Product.collection.insertMany([...products, ...products.slice(0, 50).map((p) => ({ ...p, _id: oid(), orgId: other }))] as any[])

  // Two stock levels an article, one in each of two warehouses.
  const levels = products.flatMap((p, i) => [warehouseA, warehouseB].map((w, k) => ({
    _id: oid(), orgId: org._id, productId: p._id, warehouseId: w, quantity: (i + k) % 9, reservedQuantity: 0, availableQuantity: (i + k) % 9, avgCost: 1,
    createdAt: at(2 * i + k), updatedAt: at(2 * i + k),
  })))
  await StockLevel.collection.insertMany(levels as any[])

  // 500 documents in the shape of a shop-year: four in five outgoing (sales invoices with their notes, a cash sale
  // and a proforma now and then), one in five a bill. Some invoices were issued for a cash sale of a contact. A few are
  // drafts, numbered as drafts are (#1296): six sales documents, a bill and a proforma.
  const OUT_TYPES = ['invoice', 'invoice', 'invoice', 'invoice', 'invoice', 'invoice', 'credit_note', 'cash_sale', 'proforma', 'invoice']
  const STATUSES = ['sent', 'paid', 'partially_paid', 'overdue']
  const invoices = Array.from({ length: 500 }, (_, i) => {
    const incoming = i % 5 === 4
    const type = incoming ? 'invoice' : OUT_TYPES[i % OUT_TYPES.length]
    const contactId = contacts[i % contacts.length]
    const draft = DRAFTS_AT.includes(i)
    return {
      _id: oid(), orgId: org._id, direction: incoming ? 'incoming' : 'outgoing', type, status: draft ? 'draft' : STATUSES[Math.floor(i / 5) % STATUSES.length],
      invoiceNumber: `${draft ? 'DRF-' : ''}${incoming ? 'BILL' : 'INV'}-${String(i).padStart(6, '0')}`, contactId, currency: 'EUR',
      issueDate: at(i), dueDate: at(i + 720), subtotal: i, taxTotal: i / 5, total: i * 1.2, amountPaid: 0, amountDue: i * 1.2,
      lines: [], payments: [], tags: [],
      ...(!incoming && type === 'invoice' && i % 3 === 0 ? { cashSaleRef: { cashSaleId: oid(), contactId } } : {}),
      createdAt: at(i), updatedAt: at(i),
    }
  })
  await Invoice.collection.insertMany([...invoices, ...invoices.slice(0, 50).map((d) => ({ ...d, _id: oid(), orgId: other }))] as any[])

  // 300 movements, dated out of the order they were made in (an import brings old ones).
  const MOVE_TYPES = ['receipt', 'dispatch', 'transfer', 'adjustment']
  const movements = Array.from({ length: 300 }, (_, i) => ({
    _id: oid(), orgId: org._id, movementNumber: `SM-2026-${String(i).padStart(5, '0')}`, type: MOVE_TYPES[i % 4], status: i % 43 ? 'confirmed' : 'draft',
    date: at((i * 37) % 300), toWarehouseId: warehouseA, fromWarehouseId: i % 4 === 2 ? warehouseB : undefined, lines: [], totalAmount: i,
    createdAt: at(i), updatedAt: at(i),
  }))
  await StockMovement.collection.insertMany(movements as any[])
})

afterAll(async () => {
  await db().command({ profile: 0 }).catch(() => {})
  await teardownTestDB()
})

/**
 * Each list's grid query today: what its view sends when it opens (`usePaginatedTable` / `useProductList`). `drafts`:
 * the page opens on the drafts (#1296), read off their partial index, and the rest off `index`.
 */
const DEFAULT_QUERIES: Array<{ list: string; collection: string; path: string; index: string; drafts?: true }> = [
  { list: 'Products', collection: 'products', path: `/warehouse/product?page=0&size=${PAGE}&sortBy=name&sortOrder=asc&isActive=true`, index: 'orgId_1_name_1' },
  { list: 'Sales invoices', collection: 'invoices', path: `/invoices?page=0&size=${PAGE}&sortBy=number&sortOrder=desc&direction=outgoing&types=invoice,credit_note,debit_note`, index: 'orgId_1_direction_1_invoiceNumber_1', drafts: true },
  { list: 'Bills', collection: 'invoices', path: `/invoices?page=0&size=${PAGE}&sortBy=number&sortOrder=desc&direction=incoming&types=invoice,credit_note,debit_note`, index: 'orgId_1_direction_1_invoiceNumber_1', drafts: true },
  // By the article's name: the page is a page of articles, read by name; their levels are read below.
  { list: 'Stock levels', collection: 'products', path: `/warehouse/stock-level?page=0&size=${PAGE}&sortBy=productName&sortOrder=asc`, index: 'orgId_1_name_1' },
  { list: 'Movements', collection: 'stockmovements', path: `/warehouse/movement?page=0&size=${PAGE}&sortBy=number&sortOrder=desc`, index: 'orgId_1_movementNumber_1', drafts: true },
]

/** A list page's plans: its one `find` off `index`; or (`drafts`, #1296) the drafts off their partial index, the rest off `index`. */
async function servedPage(collection: string, path: string, index: string, drafts?: boolean) {
  if (!drafts) return servedFromIndex(path, await pageFind(collection, path), index)
  await servedInParts(path, (await pageOps(collection, path)).finds, { drafts: DRAFTS_INDEX, rest: index })
}

describe('FR-30.1: a list opens on a page, not on the collection', () => {
  for (const q of DEFAULT_QUERIES) {
    it(`${q.list}: the grid's first page`, async () => {
      await servedPage(q.collection, q.path, q.index, q.drafts)
    })
  }

  it('and through the API with no sort named (each list\'s own default)', async () => {
    const cases: Array<[string, string, string, boolean?]> = [
      ['products', `/warehouse/product?size=${PAGE}`, 'orgId_1_name_1'],
      ['invoices', `/invoices?size=${PAGE}&direction=outgoing`, 'orgId_1_direction_1_invoiceNumber_1', true],
      ['products', `/warehouse/stock-level?size=${PAGE}`, 'orgId_1_name_1'],
      ['stockmovements', `/warehouse/movement?size=${PAGE}`, 'orgId_1_movementNumber_1', true],
    ]
    for (const [collection, path, index, drafts] of cases) await servedPage(collection, path, index, drafts)
  })

  it('with the lists\' usual filters', async () => {
    const cases: Array<[string, string, string, boolean?]> = [
      // A warehouse chosen on Stock levels.
      ['products', `/warehouse/stock-level?page=0&size=${PAGE}&sortBy=productName&sortOrder=asc&warehouseId=${warehouseA}`, 'orgId_1_name_1'],
      // A type, and a status, chosen on Movements: a status that is not the draft keeps no draft, one read as before.
      ['stockmovements', `/warehouse/movement?page=0&size=${PAGE}&sortBy=number&sortOrder=desc&status=confirmed`, 'orgId_1_movementNumber_1'],
      ['stockmovements', `/warehouse/movement?page=0&size=${PAGE}&sortBy=number&sortOrder=desc&type=receipt`, 'orgId_1_movementNumber_1', true],
      // A type, with the list sorted by its day: no place for the drafts.
      ['stockmovements', `/warehouse/movement?page=0&size=${PAGE}&sortBy=date&sortOrder=desc&type=receipt`, 'orgId_1_type_1_date_-1'],
      // Open documents on Sales invoices (every status but the draft), and the plain invoices.
      ['invoices', `/invoices?page=0&size=${PAGE}&sortBy=number&sortOrder=desc&direction=outgoing&types=invoice,credit_note,debit_note&status=sent,paid,partially_paid,overdue`, 'orgId_1_direction_1_invoiceNumber_1'],
      ['invoices', `/invoices?page=0&size=${PAGE}&sortBy=number&sortOrder=desc&direction=outgoing&types=invoice`, 'orgId_1_direction_1_invoiceNumber_1', true],
      // Deactivated articles included (the list's "All").
      ['products', `/warehouse/product?page=0&size=${PAGE}&sortBy=name&sortOrder=asc`, 'orgId_1_name_1'],
    ]
    for (const [collection, path, index, drafts] of cases) await servedPage(collection, path, index, drafts)
  })

  it('a list of one type and no direction (Proforma, Offers, the register in Reports) is read through its type', async () => {
    // Not by the direction's index, which cannot order it: its documents only, sorted in memory (`config/list-sorts`).
    const scan = await scanOf('invoices', 'orgId_1_type_1_issueDate_-1')
    const cases: Array<[string, Record<string, unknown>]> = [
      [`/invoices?page=0&size=${PAGE}&sortBy=number&sortOrder=desc&type=proforma`, { type: 'proforma' }],
      [`/invoices?page=0&size=${PAGE}&sortBy=number&sortOrder=desc&types=cash_sale,cash_storno`, { type: { $in: ['cash_sale', 'cash_storno'] } }],
    ]
    // #1296: its drafts first, each part read through an index that bounds it and sorted in memory: the rest through
    // the type, the drafts through an index of the drafts (theirs, or `{ orgId, status }`), the organization's few.
    const orgDrafts = await Invoice.countDocuments({ orgId, status: 'draft' })
    for (const [path, filter] of cases) {
      const { finds, counts } = await pageOps('invoices', path)
      const ofType = await Invoice.countDocuments({ orgId, ...filter })
      const draftsOfType = await Invoice.countDocuments({ orgId, ...filter, status: 'draft' })
      expect({ path, parts: finds.map(partOf).sort() }).toEqual({ path, parts: draftsOfType ? ['drafts', 'rest'] : ['rest'] })
      for (const op of finds) {
        expect({ path, status: op.status, sortInMemory: !!op.hasSortStage, sort: op.command.sort }).toEqual({ path, status: 200, sortInMemory: true, sort: { invoiceNumber: -1 } })
        if (partOf(op) === 'rest') {
          expect({ path, plan: op.planSummary?.includes(scan) ? 'type' : op.planSummary, read: op.docsExamined }).toEqual({ path, plan: 'type', read: ofType })
        } else {
          expect({ path, plan: /status: 1/.test(op.planSummary ?? '') ? 'drafts' : op.planSummary, read: op.docsExamined! <= orgDrafts }).toEqual({ path, plan: 'drafts', read: true })
        }
      }
      // The drafts are counted for the page's window on every page: that count reads the drafts too, never the type.
      const draftCount = counts.find((c) => c.command.pipeline?.[0]?.$match?.status === 'draft')
      expect({ path, plan: /status: 1/.test(draftCount?.planSummary ?? '') ? 'drafts' : draftCount?.planSummary, read: (draftCount?.docsExamined ?? Infinity) <= orgDrafts })
        .toEqual({ path, plan: 'drafts', read: true })
    }
  })
})

/** The path of a list for a sort, with the filters its grid always sends. */
const LIST_PATHS: Record<ListSortId, { collection: string; path: (sort: string, order: string) => string; also?: (sort: string, order: string) => string }> = {
  products: { collection: 'products', path: (s, o) => `/warehouse/product?page=0&size=${PAGE}&sortBy=${s}&sortOrder=${o}&isActive=true` },
  // Sales invoices, and Bills: one document in five.
  invoices: {
    collection: 'invoices',
    path: (s, o) => `/invoices?page=0&size=${PAGE}&sortBy=${s}&sortOrder=${o}&direction=outgoing&types=invoice,credit_note,debit_note`,
    also: (s, o) => `/invoices?page=0&size=${PAGE}&sortBy=${s}&sortOrder=${o}&direction=incoming&types=invoice,credit_note,debit_note`,
  },
  stockLevels: { collection: 'stocklevels', path: (s, o) => `/warehouse/stock-level?page=0&size=${PAGE}&sortBy=${s}&sortOrder=${o}` },
  movements: { collection: 'stockmovements', path: (s, o) => `/warehouse/movement?page=0&size=${PAGE}&sortBy=${s}&sortOrder=${o}` },
}

describe('FR-30.2: a list sorts only as it declares', () => {
  for (const list of Object.keys(LIST_SORTS) as ListSortId[]) {
    it(`${list}: every index-served sort reads a page, in both orders`, async () => {
      const { collection, path, also } = LIST_PATHS[list]
      for (const [key, { served, field }] of Object.entries(LIST_SORTS[list].keys)) {
        if (!('index' in served)) continue
        // #1296: under the number, the drafts' part off their own index, the rest's off the key's.
        const drafts = (list === 'invoices' || list === 'movements') && putsDraftsFirst(list, field)
        for (const order of ['asc', 'desc']) {
          for (const p of [path(key, order), ...(also ? [also(key, order)] : [])]) await servedPage(collection, p, served.index, drafts)
        }
      }
    })
  }

  it('a sort the list does not declare runs the default sort, which reads a page', async () => {
    const cases: Array<[ListSortId, string, string]> = [
      // A field the row adds after the page; and a field of the lines. (The contact's name is a key since 2026-12-12.)
      ['invoices', 'contactEmail', 'orgId_1_direction_1_invoiceNumber_1'],
      ['invoices', 'lines.productId', 'orgId_1_direction_1_invoiceNumber_1'],
      // (Stock levels' default is its article's name, read off the articles: the suite below.)
      ['products', 'priceTiers', 'orgId_1_name_1'],
      ['movements', 'lines', 'orgId_1_movementNumber_1'],
    ]
    for (const [list, key, index] of cases) {
      const { collection, path } = LIST_PATHS[list]
      const { finds } = await pageOps(collection, path(key, 'asc'))
      const spec = LIST_SORTS[list]
      const field = spec.keys[spec.defaultKey]!.field
      // The default of the documents and the movements is their number: the drafts first (#1296).
      const drafts = (list === 'invoices' || list === 'movements') && putsDraftsFirst(list, field)
      if (drafts) await servedInParts(path(key, 'asc'), finds, { drafts: DRAFTS_INDEX, rest: index })
      else await servedFromIndex(path(key, 'asc'), finds[0]!, index)
      for (const op of finds) {
        expect({ list, key, sort: op.command.sort }).toEqual({ list, key, sort: { [field]: spec.defaultOrder === 'asc' ? 1 : -1 } })
      }
    }
  })

  it('a list asked for no sort answers by the number, the highest first; a sort the grid names wins', async () => {
    // Owner, 2026-12-08. A sort the grid names, the old default among them, still comes as asked. Owner, 2026-12-15
    // (#1296): the drafts first, each part by the number.
    const sales = { orgId, direction: 'outgoing', type: { $in: ['invoice', 'credit_note', 'debit_note'] } }
    const numbers = (rows: any[]) => rows.map((d: any) => d.invoiceNumber ?? d.number)
    const draftsFirst = async (model: any, filter: Record<string, unknown>, sort: Record<string, -1 | 1>) => [
      ...await model.find({ ...filter, status: 'draft' }).sort(sort).lean(),
      ...await model.find({ ...filter, status: { $ne: 'draft' } }).sort(sort).lean(),
    ].slice(0, PAGE)
    const unasked = (await get(`/invoices?page=0&size=${PAGE}&direction=outgoing&types=invoice,credit_note,debit_note`)).json.invoices
    expect(numbers(unasked)).toEqual(numbers(await draftsFirst(Invoice, sales, { invoiceNumber: -1 })))
    expect(numbers(unasked).slice(0, 6).every((n: string) => n.startsWith('DRF-'))).toBe(true)
    const oldest = (await get(LIST_PATHS.invoices.path('createdAt', 'asc'))).json.invoices
    expect(numbers(oldest)).toEqual(numbers(await Invoice.find(sales).sort({ createdAt: 1 }).limit(PAGE).lean()))
    expect(numbers(oldest)).not.toEqual(numbers(unasked))
    // The movements are dated out of the order they were numbered in: the API's old default, the day, is another order.
    const moved = (rows: any[]) => rows.map((m: any) => m.number ?? m.movementNumber)
    const byNumber = (await get(`/warehouse/movement?page=0&size=${PAGE}`)).json.stockMovements
    expect(moved(byNumber)).toEqual(moved(await draftsFirst(StockMovement, { orgId }, { movementNumber: -1 })))
    const byDay = (await get(LIST_PATHS.movements.path('date', 'desc'))).json.stockMovements
    expect(moved(byDay)).toEqual(moved(await StockMovement.find({ orgId }).sort({ date: -1 }).limit(PAGE).lean()))
    expect(moved(byDay)).not.toEqual(moved(byNumber))
  })

  it('the sorts no index serves are the ones written down, each with its reason', () => {
    const unindexed = Object.fromEntries((Object.keys(LIST_SORTS) as ListSortId[]).map((list) => [
      list,
      Object.entries(LIST_SORTS[list].keys).filter(([, k]) => !('index' in k.served)).map(([key]) => key).sort(),
    ]))
    // A new key here is a decision (FR-30.2): an index, or a reason the filtered rows are few enough. `_id` is on
    // every list for what reads the whole list in pages (the suite below), and no grid offers it.
    expect(unindexed).toEqual({
      products: ['_id', 'isActive', 'minStockLevel', 'purchasePrice', 'sellingPrice', 'type', 'unit'],
      invoices: ['_id', 'amountDue', 'contactName', 'currency', 'reference', 'status', 'subtotal', 'taxTotal', 'total', 'type'],
      stockLevels: ['_id', 'productName', 'quantity'],
      movements: ['_id', 'contactName', 'fromWarehouseName', 'status', 'toWarehouseName', 'total'],
    })
    for (const list of Object.keys(LIST_SORTS) as ListSortId[]) {
      for (const [key, { served }] of Object.entries(LIST_SORTS[list].keys)) {
        const why = 'scan' in served ? served.scan : 'aggregate' in served ? served.aggregate : served.index
        expect({ list, key, why: why.length > 5 }).toEqual({ list, key, why: true })
      }
    }
  })
})

/**
 * #1296 (owner, 2026-12-15): under the number the drafts come first, and a page is read in two parts. Wherever a page
 * falls, each part it reads is a page off its own index: before the last draft the drafts' alone, on its page both, at
 * a page that ends exactly there the drafts' and then the rest's from its first row, past it the rest's alone from
 * where the drafts left it. The drafts are counted for the window off their index, never the list's.
 */
describe('#1296: the drafts first, each part of a page off its own index', () => {
  const LISTS = [
    {
      list: 'Sales invoices', collection: 'invoices', index: 'orgId_1_direction_1_invoiceNumber_1', model: Invoice as any,
      path: '/invoices?direction=outgoing&types=invoice,credit_note,debit_note',
      filter: () => ({ orgId, direction: 'outgoing', type: { $in: ['invoice', 'credit_note', 'debit_note'] } }),
    },
    { list: 'Movements', collection: 'stockmovements', index: 'orgId_1_movementNumber_1', model: StockMovement as any, path: '/warehouse/movement?', filter: () => ({ orgId }) },
  ]

  for (const l of LISTS) {
    it(`${l.list}: before, on, exactly at and past the last draft, in both orders`, async () => {
      const drafts: number = await l.model.countDocuments({ ...l.filter(), status: 'draft' })
      expect(drafts).toBeGreaterThan(2)
      for (const order of ['desc', 'asc']) {
        const at = (page: number, size: number) => `${l.path}&page=${page}&size=${size}&sortBy=number&sortOrder=${order}`
        const parts = async (page: number, size: number, indexes: Partial<Record<'drafts' | 'rest', string>>) => {
          const { finds } = await pageOps(l.collection, at(page, size))
          await servedInParts(at(page, size), finds, indexes)
          return finds
        }
        await parts(0, drafts - 1, { drafts: DRAFTS_INDEX })
        await parts(1, drafts - 1, { drafts: DRAFTS_INDEX, rest: l.index })
        await parts(0, drafts, { drafts: DRAFTS_INDEX })
        const next = await parts(1, drafts, { rest: l.index })
        expect({ order, skip: next[0]!.command.skip ?? 0 }).toEqual({ order, skip: 0 })
        const past = await parts(3, PAGE, { rest: l.index })
        expect({ order, skip: past[0]!.command.skip }).toEqual({ order, skip: 3 * PAGE - drafts })
      }
    })

    it(`${l.list}: its drafts are counted off their index, the total as before`, async () => {
      const { counts } = await pageOps(l.collection, `${l.path}&page=1&size=${PAGE}&sortBy=number&sortOrder=desc`)
      const drafts = counts.find((c) => c.command.pipeline?.[0]?.$match?.status === 'draft')
      const own: number = await l.model.countDocuments({ orgId, status: 'draft' })
      expect({ plan: drafts?.planSummary?.includes(await scanOf(l.collection, DRAFTS_INDEX)) || drafts?.planSummary?.includes(`COUNT_SCAN`) ? 'drafts' : drafts?.planSummary, read: (drafts?.docsExamined ?? Infinity) <= own })
        .toEqual({ plan: 'drafts', read: true })
      // The total: the list's filter as it was counted before, the drafts and the rest together.
      expect(counts.filter((c) => c.command.pipeline?.[0]?.$match?.status === undefined)).toHaveLength(1)
    })
  }
})

/**
 * Owner, 2026-12-08: the Stock levels list opens by its article's name, A to Z. A level carries no name, so a page is
 * read off the articles' name index, then only those articles' levels (`services/biz/stock-level-order`): FR-30.1's
 * page, where an aggregation looking the name up for every level read the organization's levels for each page.
 */
describe('Stock levels by the article\'s name (owner, 2026-12-08)', () => {
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  /** A row as the test compares it: the article's name and the warehouse. */
  const rowsOf = (json: any): string[] => json.stockLevels.map((l: any) => `${l.productName} @ ${l.warehouseId}`)
  /** The levels in the order expected: by the article's name, then the warehouse (an article's levels together). */
  async function expected(filter: Record<string, unknown>, order: 1 | -1): Promise<string[]> {
    const names = new Map((await Product.find({ orgId }, { name: 1 }).lean()).map((p: any) => [String(p._id), String(p.name)]))
    const nameOf = (l: any) => names.get(String(l.productId)) ?? ''
    return (await StockLevel.find({ orgId, ...filter }).lean())
      .sort((a: any, b: any) => cmp(nameOf(a), nameOf(b)) * order || cmp(String(a.warehouseId), String(b.warehouseId)))
      .map((l: any) => `${nameOf(l)} @ ${String(l.warehouseId)}`)
  }

  it('reads a page of articles off their name index, then only their levels', async () => {
    const levelsIndex = await scanOf('stocklevels', 'orgId_1_productId_1_warehouseId_1')
    for (const path of [
      `/warehouse/stock-level?page=0&size=${PAGE}&sortBy=productName&sortOrder=asc`,
      `/warehouse/stock-level?page=0&size=${PAGE}&sortBy=productName&sortOrder=desc`,
      `/warehouse/stock-level?page=0&size=${PAGE}&sortBy=productName&sortOrder=asc&warehouseId=${warehouseA}`,
      // A name the server looks up after the page, which the list does not declare: its default.
      `/warehouse/stock-level?page=0&size=${PAGE}&sortBy=warehouseName&sortOrder=desc`,
    ]) {
      await servedFromIndex(path, await pageFind('products', path), 'orgId_1_name_1')
      // The page's articles' levels, then the page's rows by id. (The count is the list's own, as before.)
      const reads = (await profiled('stocklevels', () => get(path))).filter((o) => o.command?.find === 'stocklevels')
      const examined = reads.reduce((n, o) => n + (o.docsExamined ?? Infinity), 0)
      expect({
        path,
        sortInMemory: reads.some((o) => !!o.hasSortStage),
        plans: reads.map((o) => (o.planSummary?.includes(levelsIndex) ? 'levels' : o.planSummary?.includes('IXSCAN { _id: 1 }') ? 'rows' : o.planSummary)),
        withinBudget: examined <= READ_BUDGET ? true : examined,
      }).toEqual({ path, sortInMemory: false, plans: ['levels', 'rows'], withinBudget: true })
    }
  })

  it('A to Z, an article\'s levels together, on every page to the last, and in "All"', async () => {
    const all = await expected({}, 1)
    expect(all.length).toBeGreaterThan(PAGE * 3)
    const last = Math.ceil(all.length / PAGE) - 1
    for (const page of [0, 1, 37, last]) {
      const { json } = await get(`/warehouse/stock-level?page=${page}&size=${PAGE}&sortBy=productName&sortOrder=asc`)
      expect({ page, rows: rowsOf(json), total: json.total }).toEqual({ page, rows: all.slice(page * PAGE, (page + 1) * PAGE), total: all.length })
    }
    // The API's own default, and "All" (here under the ceiling: every level).
    expect(rowsOf((await get(`/warehouse/stock-level?size=${PAGE}`)).json)).toEqual(all.slice(0, PAGE))
    expect(rowsOf((await get('/warehouse/stock-level?size=0')).json)).toEqual(all)
  })

  it('Z to A, and in one warehouse', async () => {
    const desc = await expected({}, -1)
    expect(rowsOf((await get(`/warehouse/stock-level?page=2&size=${PAGE}&sortBy=productName&sortOrder=desc`)).json)).toEqual(desc.slice(2 * PAGE, 3 * PAGE))
    const inA = await expected({ warehouseId: warehouseA }, 1)
    const { json } = await get(`/warehouse/stock-level?page=3&size=${PAGE}&sortBy=productName&sortOrder=asc&warehouseId=${warehouseA}`)
    expect({ rows: rowsOf(json), total: json.total }).toEqual({ rows: inA.slice(3 * PAGE, 4 * PAGE), total: inA.length })
  })

  it('a column\'s sort keeps winning', async () => {
    const op = await pageFind('stocklevels', `/warehouse/stock-level?page=0&size=${PAGE}&sortBy=createdAt&sortOrder=desc`)
    expect(op.command.sort).toEqual({ createdAt: -1 })
  })
})

/** Owner, 2026-12-08: the Contacts page, its dialog and a request that names no sort list by the company's name. */
describe('Contacts by the company\'s name (owner, 2026-12-08)', () => {
  const CONTACTS = 60
  /** Created in an order that is not the names' order. */
  const nameOf = (i: number) => `Фирма ${String((i * 37) % CONTACTS).padStart(2, '0')}`

  beforeAll(async () => {
    const at = (i: number) => new Date(Date.UTC(2026, 1, 1) + i * 3_600_000)
    const row = (org: mongoose.Types.ObjectId, i: number) => ({
      _id: oid(), orgId: org, type: ['customer', 'supplier', 'both'][i % 3], companyName: nameOf(i), companyNameLower: nameOf(i).toLowerCase(),
      isActive: true, tags: [], addresses: [], createdAt: at(i), updatedAt: at(i),
    })
    const ours = new mongoose.Types.ObjectId(orgId)
    await Contact.collection.insertMany([
      ...Array.from({ length: CONTACTS }, (_, i) => row(ours, i)),
      ...Array.from({ length: 10 }, (_, i) => row(oid(), i)),
    ] as any[])
  })

  it('reads a page off `{ orgId, companyName }`', async () => {
    for (const path of [
      // The Contacts page, and its dialog.
      `/invoicing/contact?page=0&size=${PAGE}&sortBy=companyName&sortOrder=asc&fields=list`,
      '/invoicing/contact?page=0&size=25&sortBy=companyName&sortOrder=asc&fields=list',
      // The pickers that name no sort.
      `/invoicing/contact?size=${PAGE}`,
      `/invoicing/contact?type=customer&size=${PAGE}&fields=list`,
    ]) await servedFromIndex(path, await pageFind('contacts', path), 'orgId_1_companyName_1')
  })

  it('A to Z, and a column\'s sort keeps winning', async () => {
    const names = (json: any) => json.contacts.map((c: any) => c.companyName)
    const byName = Array.from({ length: CONTACTS }, (_, i) => `Фирма ${String(i).padStart(2, '0')}`)
    expect(names((await get(`/invoicing/contact?size=${PAGE}`)).json)).toEqual(byName.slice(0, PAGE))
    expect(names((await get(`/invoicing/contact?page=5&size=${PAGE}`)).json)).toEqual(byName.slice(5 * PAGE, 6 * PAGE))
    const newest = Array.from({ length: 3 }, (_, k) => nameOf(CONTACTS - 1 - k))
    expect(names((await get('/invoicing/contact?size=3&sortBy=createdAt&sortOrder=desc')).json)).toEqual(newest)
    expect(names((await get('/invoicing/contact?size=3&sortBy=companyName&sortOrder=desc')).json)).toEqual(byName.slice(-3).reverse())
  })
})

/**
 * The import and audit tooling reads a WHOLE list over the API, in pages (`fetchAll` in `scripts/compare-stock-api.ts`,
 * `.claude/skills/daily-import/predict.ts` and seven more): `page=N&size=…&sortBy=_id&sortOrder=asc`, until a page
 * adds nothing. It asks for the id because pages need an order with no ties: rows whose sort keys are equal come in
 * whatever order the database finds them, which may differ for another skip, so a page can repeat a row and leave
 * another out, and nothing tells the reader (its loop just ends). Every list's default sort has ties (a name, the
 * moment a batch was inserted, a movement's day). The id is the one key every list has that has none.
 */
describe('a whole list read in pages by the id, as the import and audit tooling reads it', () => {
  const SIZE = 60

  /** `fetchAll` as the scripts have it: page after page, each row once, until a page adds nothing. */
  async function fetchAll(path: string, key: string): Promise<{ ids: string[]; total: number | undefined; pages: number }> {
    const ids: string[] = []
    const seen = new Set<string>()
    const sep = path.includes('?') ? '&' : '?'
    let total: number | undefined
    let pages = 0
    for (let page = 0; page < 50; page++) {
      const { status, json } = await get(`${path}${sep}page=${page}&size=${SIZE}&sortBy=_id&sortOrder=asc`)
      expect({ path, page, status }).toEqual({ path, page, status: 200 })
      const items: any[] = json[key] || []
      total = json.total
      let added = 0
      for (const it of items) { const id = String(it._id); if (!seen.has(id)) { seen.add(id); ids.push(id); added++ } }
      if (!items.length || !added) break
      pages++
    }
    return { ids, total, pages }
  }

  const idsOf = async (model: { find(f: any, p: any): any }, filter: Record<string, unknown>) =>
    ((await model.find(filter, { _id: 1 }).sort({ _id: 1 }).lean()) as Array<{ _id: unknown }>).map((d) => String(d._id))

  const WHOLE: Array<{ name: string; path: () => string; key: string; own: () => Promise<string[]> }> = [
    { name: 'Products', path: () => '/warehouse/product', key: 'products', own: () => idsOf(Product, { orgId }) },
    { name: 'Stock levels of a warehouse', path: () => `/warehouse/stock-level?warehouseId=${warehouseA}`, key: 'stockLevels', own: () => idsOf(StockLevel, { orgId, warehouseId: warehouseA }) },
    { name: 'Documents', path: () => '/invoices', key: 'invoices', own: () => idsOf(Invoice, { orgId }) },
    { name: 'Movements', path: () => '/warehouse/movement', key: 'stockMovements', own: () => idsOf(StockMovement, { orgId }) },
  ]

  for (const list of WHOLE) {
    it(`${list.name}: every row once, in the id's order, over several pages`, async () => {
      const own = await list.own()
      expect(own.length).toBeGreaterThan(SIZE * 3)
      const { ids, total, pages } = await fetchAll(list.path(), list.key)
      const ascending = ids.every((id, i) => i === 0 || ids[i - 1]! < id)
      expect({ list: list.name, rows: ids.length, total, pages, ascending, same: ids.join() === own.join() })
        .toEqual({ list: list.name, rows: own.length, total: own.length, pages: Math.ceil(own.length / SIZE), ascending: true, same: true })
    })
  }

  it('and the page query sorts by the id, in the order asked', async () => {
    for (const [collection, path] of [
      ['products', '/warehouse/product'], ['invoices', '/invoices'], ['stocklevels', '/warehouse/stock-level'], ['stockmovements', '/warehouse/movement'],
    ] as const) {
      const asc = await pageFind(collection, `${path}?page=1&size=${PAGE}&sortBy=_id&sortOrder=asc`)
      expect({ path, status: asc.status, sort: asc.command.sort }).toEqual({ path, status: 200, sort: { _id: 1 } })
      const desc = await pageFind(collection, `${path}?page=1&size=${PAGE}&sortBy=_id&sortOrder=desc`)
      expect({ path, status: desc.status, sort: desc.command.sort }).toEqual({ path, status: 200, sort: { _id: -1 } })
    }
  })
})

describe('FR-30.3: the contact ledger reads one contact\'s invoices', () => {
  it('the cash sales an invoice was issued for are read through their partial index', async () => {
    const ops = await profiled('invoices', async () => {
      expect((await get(`/invoicing/contact-ledger/${ledgerContact}`)).status).toBe(200)
    })
    const distinct = ops.filter((o) => o.command?.distinct === 'invoices' && o.command?.query?.['cashSaleRef.contactId'])
    expect(distinct).toHaveLength(1)
    const own = await Invoice.countDocuments({ orgId, 'cashSaleRef.contactId': ledgerContact })
    expect(own).toBeGreaterThan(0)
    expect({ plan: distinct[0]!.planSummary, examined: distinct[0]!.docsExamined })
      .toEqual({ plan: expect.stringContaining(await scanOf('invoices', 'orgId_1_cashSaleRef.contactId_1')), examined: own })
  })
})

describe('FR-30.4: the text indexes nothing reads', () => {
  const MODELS = [Account, Contact, Employee, Invoice, ProductCategory, Product, StockMovement]

  it('no schema declares one', () => {
    for (const model of MODELS) {
      const text = model.schema.indexes().filter(([keys]) => Object.values(keys).includes('text'))
      expect({ model: model.modelName, text }).toEqual({ model: model.modelName, text: [] })
    }
    expect(MODELS.map((m) => m.collection.collectionName).sort()).toEqual([...TEXT_INDEX_COLLECTIONS].sort())
  })

  it('the migration drops each one an existing database still has, by the name it has, and only those', async () => {
    // What a database built before FR-30 holds: the seven, under the names Mongoose gave them.
    const OLD: Record<string, Record<string, 'text'>> = {
      accounts: { name: 'text', code: 'text', description: 'text' },
      contacts: { companyName: 'text', firstName: 'text', lastName: 'text', email: 'text' },
      employees: { firstName: 'text', middleName: 'text', lastName: 'text', email: 'text' },
      invoices: { invoiceNumber: 'text', notes: 'text', reference: 'text' },
      productcategories: { name: 'text' },
      products: { name: 'text', sku: 'text', barcode: 'text', description: 'text', category: 'text' },
      stockmovements: { movementNumber: 'text', notes: 'text' },
    }
    const names = async (c: string) => (await db().collection(c).indexes()).map((i) => i.name).sort()
    const before: Record<string, string[]> = {}
    for (const [c, keys] of Object.entries(OLD)) {
      before[c] = await names(c).catch(() => [])
      await db().collection(c).createIndex(keys)
    }
    const logged: string[] = []
    try {
      await dropUnreadTextIndexes.up({ db: db() as any, log: (m) => logged.push(m), orgFilter: {} })
      expect(logged).toHaveLength(7)
      for (const c of Object.keys(OLD)) expect({ c, after: await names(c) }).toEqual({ c, after: before[c]!.length ? before[c] : ['_id_'] })
      // Idempotent: nothing left to drop, nothing dropped.
      await dropUnreadTextIndexes.up({ db: db() as any, log: (m) => logged.push(m), orgFilter: {} })
      expect(logged).toHaveLength(7)
    } finally {
      // Whatever happened, the next test file meets the schemas' indexes.
      for (const c of Object.keys(OLD)) {
        for (const i of await db().collection(c).indexes().catch(() => [])) if ((i.key as any)?._fts === 'text') await db().collection(c).dropIndex(i.name!)
      }
    }
  })
})

// The budgets of FR-30 §0 at the audit's fixture size (FR-30.28): about one shop-year, in an organization of its own
// beside the small one. It takes a while to build and measures a machine, so it is opt-in:
// `LGR_PERF=1 bun test packages/tests/src/integration/list-plans.flow.test.ts --env-file=.env.test --timeout 900000`.
// "Before" is the same data with this slice's indexes dropped (what every database had), "after" with them built.
const perf = process.env.LGR_PERF === '1' ? describe : describe.skip
perf('the budgets at shop-year size (opt-in: LGR_PERF=1)', () => {
  it('each list\'s first page, and one contact\'s ledger, before and after the indexes', async () => {
    const big = await createTestOrg({ slug: 'list-plans-big' } as any)
    const bigId = String(big._id)
    const t0 = Date.UTC(2025, 0, 1)
    const at = (i: number, n: number) => new Date(t0 + Math.floor((i * 365 * 86_400_000) / n))
    const warehouses = [oid(), oid()]
    const contacts = Array.from({ length: 620 }, () => oid())
    const tiers = Array.from({ length: 10 }, (_, k) => ({ name: `Цена ${k}`, percent: 10 * k, finalPrice: 1 + k, manualOverride: false }))
    const insert = async (c: { insertMany(d: any[], o?: any): Promise<unknown> }, docs: any[]) => {
      for (let i = 0; i < docs.length; i += 2000) await c.insertMany(docs.slice(i, i + 2000), { ordered: false })
    }

    const N_PRODUCTS = 23_050
    const products = Array.from({ length: N_PRODUCTS }, (_, i) => ({
      _id: oid(), orgId: big._id, sku: `P-${String(i).padStart(6, '0')}`, name: `БОЛТ DIN 933 M${(i % 30) + 3}x${(i % 200) + 10} ${i}`,
      nameLower: `болт din 933 m${(i % 30) + 3}x${(i % 200) + 10} ${i}`, category: `Категория ${i % 40}`, type: 'goods', unit: 'pcs',
      purchasePrice: 1, sellingPrice: 2, isActive: i % 20 !== 0, priceTiers: tiers, tags: [], description: 'Стомана, поцинкована, клас 8.8',
      createdAt: at(i, N_PRODUCTS), updatedAt: at(i, N_PRODUCTS),
    }))
    await insert(Product.collection, products)
    // 46 100 levels: two warehouses per article.
    await insert(StockLevel.collection, products.flatMap((p, i) => warehouses.map((w, k) => ({
      _id: oid(), orgId: big._id, productId: p._id, warehouseId: w, quantity: (i + k) % 50, reservedQuantity: 0, availableQuantity: (i + k) % 50, avgCost: 1,
      createdAt: at(2 * i + k, 2 * N_PRODUCTS), updatedAt: at(2 * i + k, 2 * N_PRODUCTS),
    }))))
    const N_INVOICES = 10_020
    const line = (i: number, k: number) => ({
      _id: oid(), productId: products[(i * 12 + k) % N_PRODUCTS]!._id, description: products[(i * 12 + k) % N_PRODUCTS]!.name, quantity: 1 + k, unit: 'pcs',
      unitPrice: 2.5, discount: 0, taxRate: 20, taxAmount: 0.5, lineTotal: 3, warehouseId: warehouses[0],
      priceExplanation: [{ type: 'base', label: 'Продажна цена', price: 2.5 }],
    })
    await insert(Invoice.collection, Array.from({ length: N_INVOICES }, (_, i) => {
      const incoming = i % 5 === 4
      const type = incoming ? 'invoice' : (['invoice', 'invoice', 'invoice', 'credit_note', 'cash_sale'] as const)[i % 5]!
      const contactId = contacts[i % contacts.length]!
      return {
        _id: oid(), orgId: big._id, direction: incoming ? 'incoming' : 'outgoing', type, status: ['sent', 'paid', 'overdue', 'draft'][i % 4],
        invoiceNumber: `${incoming ? 'BILL' : 'INV'}-${String(i).padStart(7, '0')}`, contactId, currency: 'EUR', issueDate: at(i, N_INVOICES), dueDate: at(i + 300, N_INVOICES),
        subtotal: 30, taxTotal: 6, total: 36, amountPaid: 0, amountDue: 36, lines: Array.from({ length: 12 }, (_, k) => line(i, k)), payments: [], tags: [],
        ...(!incoming && type === 'invoice' && i % 7 === 0 ? { cashSaleRef: { cashSaleId: oid(), contactId } } : {}),
        createdAt: at(i, N_INVOICES), updatedAt: at(i, N_INVOICES),
      }
    }))
    const N_MOVES = 5_000
    await insert(StockMovement.collection, Array.from({ length: N_MOVES }, (_, i) => ({
      _id: oid(), orgId: big._id, movementNumber: `SM-2025-${String(i).padStart(5, '0')}`, type: ['receipt', 'dispatch', 'transfer', 'adjustment'][i % 4],
      status: 'confirmed', date: at(i, N_MOVES), toWarehouseId: warehouses[0], totalAmount: 10,
      lines: Array.from({ length: 10 }, (_, k) => ({ _id: oid(), productId: products[(i * 10 + k) % N_PRODUCTS]!._id, quantity: 1, unitCost: 1, totalCost: 1 })),
      createdAt: at(i, N_MOVES), updatedAt: at(i, N_MOVES),
    })))
    const ledgerOf = contacts[7]!

    const CASES: Array<[string, string, string]> = [
      ['Products', 'products', `/warehouse/product?page=0&size=${PAGE}&sortBy=createdAt&sortOrder=desc&isActive=true`],
      ['Products by name (API)', 'products', `/warehouse/product?page=0&size=${PAGE}`],
      ['Sales invoices', 'invoices', `/invoices?page=0&size=${PAGE}&sortBy=createdAt&sortOrder=desc&direction=outgoing&types=invoice,credit_note,debit_note`],
      ['Sales by number', 'invoices', `/invoices?page=0&size=${PAGE}&sortBy=number&sortOrder=asc&direction=outgoing&types=invoice,credit_note,debit_note`],
      ['Bills', 'invoices', `/invoices?page=0&size=${PAGE}&sortBy=createdAt&sortOrder=desc&direction=incoming&types=invoice,credit_note,debit_note`],
      ['Stock levels', 'stocklevels', `/warehouse/stock-level?page=0&size=${PAGE}&sortBy=createdAt&sortOrder=desc`],
      ['Movements', 'stockmovements', `/warehouse/movement?page=0&size=${PAGE}&sortBy=createdAt&sortOrder=desc`],
      ['Movements by date', 'stockmovements', `/warehouse/movement?page=0&size=${PAGE}&sortBy=date&sortOrder=desc`],
    ]
    const NEW: Array<[string, string]> = [
      ['products', 'orgId_1_createdAt_-1'], ['products', 'orgId_1_name_1'],
      ['invoices', 'orgId_1_direction_1_createdAt_-1'], ['invoices', 'orgId_1_direction_1_invoiceNumber_1'], ['invoices', 'orgId_1_cashSaleRef.contactId_1'],
      ['stocklevels', 'orgId_1_createdAt_-1'], ['stockmovements', 'orgId_1_date_-1'], ['stockmovements', 'orgId_1_createdAt_-1'],
    ]
    const bigAdmin = await createTestUser(big._id, { role: 'admin', username: 'admin', email: 'admin@list-plans-big.test' } as any)
    const saved = { orgId, token }
    orgId = bigId
    token = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(bigAdmin._id).exec())!))
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!
    const timed = async (path: string) => {
      for (let k = 0; k < 2; k++) await get(path)
      const ms: number[] = []
      for (let k = 0; k < 7; k++) { const s = performance.now(); expect((await get(path)).status).toBe(200); ms.push(performance.now() - s) }
      return Math.round(median(ms) * 10) / 10
    }
    const measure = async () => {
      const rows: Record<string, { ms: number; read: number | undefined; sorted?: boolean; countMs?: number }> = {}
      for (const [name, collection, path] of CASES) {
        const ms = await timed(path)
        const ops = await profiled(collection, () => get(path))
        const page = ops.find((o) => o.command?.find === collection && o.command?.limit) as Profiled & { millis?: number }
        // The list's total, `countDocuments`: an aggregate that matches and counts.
        const count = ops.find((o) => o.command?.aggregate === collection && o.command?.pipeline?.some((st: any) => st.$group)) as Profiled & { millis?: number } | undefined
        rows[name] = { ms, read: page?.docsExamined, sorted: !!page?.hasSortStage, countMs: count?.millis }
      }
      const ledger = `/invoicing/contact-ledger/${ledgerOf}`
      const ms = await timed(ledger)
      const ops = await profiled('invoices', () => get(ledger))
      const distinct = ops.find((o) => o.command?.distinct === 'invoices' && o.command?.query?.['cashSaleRef.contactId'])
      const started = performance.now()
      for (let k = 0; k < 7; k++) await Invoice.distinct('cashSaleRef.cashSaleId', { orgId: big._id, type: 'invoice', 'cashSaleRef.contactId': ledgerOf, status: { $nin: ['draft'] } } as any).exec()
      rows['Contact ledger (whole route)'] = { ms, read: distinct?.docsExamined }
      rows['Contact ledger (its cash-sale read)'] = { ms: Math.round(((performance.now() - started) / 7) * 10) / 10, read: distinct?.docsExamined }
      return rows
    }
    try {
      const keys = new Map<string, any>()
      for (const [c, name] of NEW) {
        const found = (await db().collection(c).indexes()).find((i) => i.name === name)!
        keys.set(`${c}/${name}`, { key: found.key, ...(found.partialFilterExpression ? { partialFilterExpression: found.partialFilterExpression } : {}) })
        await db().collection(c).dropIndex(name)
      }
      const before = await measure()
      for (const [c, name] of NEW) {
        const { key, ...opts } = keys.get(`${c}/${name}`)
        await db().collection(c).createIndex(key, { name, ...opts })
      }
      const after = await measure()
      console.log('FR-30 slice A at shop-year size (median of 7 API calls; documents the page query read)')
      console.table(Object.fromEntries(Object.keys(before).map((k) => [k, {
        'before ms': before[k]!.ms, 'before read': before[k]!.read, 'before sort in memory': before[k]!.sorted,
        'after ms': after[k]!.ms, 'after read': after[k]!.read, 'after sort in memory': after[k]!.sorted, 'after: its total, ms': after[k]!.countMs,
      }])))
      for (const [name] of CASES) expect({ name, read: after[name]!.read! <= READ_BUDGET, sorted: after[name]!.sorted }).toEqual({ name, read: true, sorted: false })
    } finally {
      ;({ orgId, token } = saved)
    }
  })
})
