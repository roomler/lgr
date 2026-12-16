import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import {
  createTestOrg,
  createTestProduct,
  createTestWarehouse,
  createTestContact,
  createTestInvoice,
} from '../helpers/factories'
import { captureRejection, expectRejection } from '../helpers/capture-rejection'
import { ProductSupplier, StockLevel, StockMovement } from 'db/models'
import { reportById, validateParams, ReportRefusal, ReportParamError, listReportsFor, XLSX_ROW_CAP } from 'services/biz/report-registry'
import { ReportFilterRefusal } from 'services/biz/report-filters'
import type { Types } from 'mongoose'
import { mongoose } from 'db/connection'

/**
 * FR-34 (#1324) — „Рентабилност", the handler on seeded documents (slice A): every dimension, a cash sale with no
 * customer, a cash sale invoiced to a customer, a credit note, a claimed stock note, the supplier of the last delivery
 * before the sale (and the preferred and none fallbacks), and the reconciliation with warehouse operations' sales.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues): `captureRejection`.
 */

beforeAll(async () => { await setupTestDB() })
afterAll(async () => { await teardownTestDB() })
afterEach(async () => { await clearCollections() })

const MAY = { preset: 'custom', from: '2026-05-01', to: '2026-05-31' }
const entry = () => reportById('profitability')!
const run = (orgId: string, params: Record<string, any>, extra: Record<string, any> = {}) =>
  entry().handler!({ orgId, params: validateParams(entry(), { period: MAY, ...params }), output: 'table', ...extra })
const ops = (orgId: string, params: Record<string, any>) => {
  const wo = reportById('warehouse-operations')!
  return wo.handler!({ orgId, params: validateParams(wo, { operation: 'sales', period: MAY, ...params }), output: 'table' })
}

let seq = 0
const day = (d: string) => new Date(`${d}T10:00:00`)

async function movement(orgId: Types.ObjectId, over: Record<string, any>) {
  return StockMovement.create({ orgId, movementNumber: `SM-${++seq}`, status: 'completed', createdBy: orgId, ...over } as any)
}

/** A sales line of an invoice: what the claims and the claimed-note price read. */
const invLine = (productId: unknown, quantity: number, unitPrice: number) => ({
  productId, description: 'x', quantity, unit: 'pcs', unitPrice, discount: 0, taxRate: 20,
  taxAmount: 0, lineTotal: quantity * unitPrice,
})

/**
 * The seeded month (May 2026). Expected, per article (quantity / revenue / cost):
 *   bolt 16 / 80 / 32    nut 5 / 15.5 / 5    glue 2 / 20 / 6    tape 1 / 4 / 1     total 24 / 119.5 / 44
 * per customer: A 13 / 57.5 / 23, B 6 / 28 / 10, none 5 / 34 / 11
 * per supplier: supA 10 / 50 / 20, supB 11 / 45.5 / 17, supC 2 / 20 / 6, none 1 / 4 / 1
 */
async function seed() {
  const org = await createTestOrg()
  const orgId = org._id as Types.ObjectId
  const wh = (await createTestWarehouse(orgId))._id
  const custA = await createTestContact(orgId, { companyName: 'Alpha Ltd', tags: ['vip'] } as any)
  const custB = await createTestContact(orgId, { companyName: 'Beta Ltd', tags: [] } as any)
  const supA = await createTestContact(orgId, { type: 'supplier', companyName: 'Sup A', tags: [] } as any)
  const supB = await createTestContact(orgId, { type: 'supplier', companyName: 'Sup B', tags: ['eu'] } as any)
  const supC = await createTestContact(orgId, { type: 'supplier', companyName: 'Sup C', tags: ['eu', 'local'] } as any)
  const bolt = await createTestProduct(orgId, { sku: 'BOLT', name: 'Bolt', tags: ['metal', 'small'] } as any)
  const nut = await createTestProduct(orgId, { sku: 'NUT', name: 'Nut', tags: ['metal'] } as any)
  const glue = await createTestProduct(orgId, { sku: 'GLUE', name: 'Glue', tags: [] } as any)
  const tape = await createTestProduct(orgId, { sku: 'TAPE', name: 'Tape', tags: [] } as any)

  // ── Deliveries ──
  // Bolt: a bill of supplier A in April, then a receipt of B on 15.05 that no bill holds.
  await createTestInvoice(orgId, supA._id as Types.ObjectId, {
    direction: 'incoming', type: 'invoice', status: 'received', issueDate: day('2026-04-01'), lines: [invLine(bolt._id, 100, 1)],
  } as any)
  await movement(orgId, {
    type: 'receipt', date: day('2026-05-15'), toWarehouseId: wh, contactId: supB._id,
    lines: [{ productId: bolt._id, quantity: 50, unitCost: 2, totalCost: 100 }],
  })
  // Nut: a bill of B on 01.05. Glue: a bill of A only after its sale, and C is its preferred supplier. Tape: none.
  await createTestInvoice(orgId, supB._id as Types.ObjectId, {
    direction: 'incoming', type: 'invoice', status: 'paid', issueDate: day('2026-05-01'), lines: [invLine(nut._id, 40, 1)],
  } as any)
  await createTestInvoice(orgId, supA._id as Types.ObjectId, {
    direction: 'incoming', type: 'invoice', status: 'received', issueDate: day('2026-05-30'), lines: [invLine(glue._id, 10, 3)],
  } as any)
  // A draft bill is no delivery.
  await createTestInvoice(orgId, supA._id as Types.ObjectId, {
    direction: 'incoming', type: 'invoice', status: 'draft', issueDate: day('2026-05-02'), lines: [invLine(nut._id, 40, 1)],
  } as any)
  await ProductSupplier.create({ orgId, productId: glue._id, supplierId: supC._id, preferred: true } as any)

  // ── Sales ──
  // 1. An invoice to A on 10.05: bolt costed by its layers, nut by its resolved unit cost.
  const inv1 = await createTestInvoice(orgId, custA._id as Types.ObjectId, { type: 'invoice', status: 'sent', issueDate: day('2026-05-10') } as any)
  await movement(orgId, {
    type: 'dispatch', date: day('2026-05-10'), fromWarehouseId: wh, invoiceId: inv1._id,
    lines: [
      { productId: bolt._id, quantity: 10, unitCost: 5, totalCost: 50, costAllocations: [{ totalCost: 20 }] },
      { productId: nut._id, quantity: 4, unitCost: 2.5, totalCost: 10, resolvedUnitCost: 1 },
    ],
  })
  // 2. A cash sale with no customer on 12.05: glue and tape at their resolved unit costs.
  const cs1 = await createTestInvoice(orgId, undefined as any, { type: 'cash_sale', status: 'paid', contactId: undefined, issueDate: day('2026-05-12') } as any)
  await movement(orgId, {
    type: 'dispatch', date: day('2026-05-12'), fromWarehouseId: wh, invoiceId: cs1._id,
    lines: [
      { productId: glue._id, quantity: 2, unitCost: 10, totalCost: 20, resolvedUnitCost: 3 },
      { productId: tape._id, quantity: 1, unitCost: 4, totalCost: 4, resolvedUnitCost: 1 },
    ],
  })
  // 3. A cash sale with no customer on 20.05, 4 of its 6 bolts invoiced to B afterwards (FR-23); a draft claim of
  //    the other 2 is no document and takes nothing.
  const cs2 = await createTestInvoice(orgId, undefined as any, { type: 'cash_sale', status: 'paid', contactId: undefined, issueDate: day('2026-05-20') } as any)
  await movement(orgId, {
    type: 'dispatch', date: day('2026-05-20'), fromWarehouseId: wh, invoiceId: cs2._id,
    lines: [{ productId: bolt._id, quantity: 6, unitCost: 5, totalCost: 30, resolvedUnitCost: 2 }],
  })
  const ref = { cashSaleId: cs2._id, number: 'CS-2', issueDate: day('2026-05-20') }
  await createTestInvoice(orgId, custB._id as Types.ObjectId, { type: 'invoice', status: 'paid', issueDate: day('2026-05-21'), cashSaleRef: ref, lines: [invLine(bolt._id, 4, 5)] } as any)
  await createTestInvoice(orgId, custA._id as Types.ObjectId, { type: 'invoice', status: 'draft', issueDate: day('2026-05-21'), cashSaleRef: ref, lines: [invLine(bolt._id, 2, 5)] } as any)
  // 4. A credit note to A on 25.05: one nut comes back.
  const cn = await createTestInvoice(orgId, custA._id as Types.ObjectId, { type: 'credit_note', status: 'sent', issueDate: day('2026-05-25') } as any)
  await movement(orgId, {
    type: 'return', date: day('2026-05-25'), toWarehouseId: wh, invoiceId: cn._id,
    lines: [{ productId: nut._id, quantity: 1, unitCost: 2.5, totalCost: 2.5, resolvedUnitCost: 1 }],
  })
  // 5. A stock note of 27.05 at cost, which B's invoice of 28.05 was made from (FR-22.61): sold at the invoice's 4.
  const inv3 = await createTestInvoice(orgId, custB._id as Types.ObjectId, {
    type: 'invoice', status: 'sent', issueDate: day('2026-05-28'), lines: [invLine(nut._id, 2, 4)],
    stockSource: { marker: 'dispatch:note', detectedBy: 'manual', movementIds: [] },
  } as any)
  await movement(orgId, {
    type: 'dispatch', date: day('2026-05-27'), fromWarehouseId: wh, invoiceId: inv3._id, contactId: custB._id,
    lines: [{ productId: nut._id, quantity: 2, unitCost: 1, totalCost: 2, resolvedUnitCost: 1 }],
  })
  // Out of the month, and a draft: neither counts.
  await movement(orgId, {
    type: 'dispatch', date: day('2026-06-02'), fromWarehouseId: wh,
    lines: [{ productId: bolt._id, quantity: 99, unitCost: 5, totalCost: 495 }],
  })
  await movement(orgId, {
    type: 'dispatch', status: 'draft', date: day('2026-05-05'), fromWarehouseId: wh,
    lines: [{ productId: bolt._id, quantity: 99, unitCost: 5, totalCost: 495 }],
  })

  const id = (d: any) => String(d._id)
  return {
    orgId: String(orgId),
    p: { bolt: id(bolt), nut: id(nut), glue: id(glue), tape: id(tape) },
    c: { A: id(custA), B: id(custB), supA: id(supA), supB: id(supB), supC: id(supC) },
  }
}

const figures = (r: any) => ({ quantity: r.quantity, revenue: r.revenue, cost: r.cost })
const byKey = (rows: any[], key: string) => Object.fromEntries(rows.map(r => [String(r[key]), figures(r)]))

describe('profitability — the figures and the wire (FR-34.3, .7)', () => {
  it('groups by article by default: the base rows carry the article only, the dict names it', async () => {
    const s = await seed()
    const res = await run(s.orgId, {})

    expect(res.meta!.groupBy).toEqual(['product'])
    for (const r of res.rows) expect(Object.keys(r).sort()).toEqual(['cost', 'productId', 'quantity', 'revenue'])
    expect(byKey(res.rows, 'productId')).toEqual({
      [s.p.bolt]: { quantity: 16, revenue: 80, cost: 32 },
      [s.p.nut]: { quantity: 5, revenue: 15.5, cost: 5 },
      [s.p.glue]: { quantity: 2, revenue: 20, cost: 6 },
      [s.p.tape]: { quantity: 1, revenue: 4, cost: 1 },
    })
    expect(res.totals).toEqual({ quantity: 24, revenue: 119.5, cost: 44, profit: 75.5 })
    expect(res.meta!.dict.products[s.p.bolt]).toEqual({ name: 'Bolt', sku: 'BOLT', unit: 'pcs', tags: ['metal', 'small'] })
    expect(res.meta!.dict.contacts).toEqual({})
    // Every line has its cost: no fallback to name.
    expect(res.meta!.costBasis).toBeUndefined()
    expect(res.meta!.cap).toBe(XLSX_ROW_CAP)
    expect(res.meta!.truncated).toBe(false)
    expect(res.columns.map(c => [c.key, c.fieldGroup ?? null])).toEqual([
      ['quantity', null], ['revenue', null], ['cost', 'costs'], ['profit', 'costs'], ['margin', 'costs'],
    ])
  })

  it('reconciles with warehouse operations\' sales per article, for the period and for a warehouse', async () => {
    const s = await seed()
    const profit = await run(s.orgId, {})
    const sales = await ops(s.orgId, {})
    const mine = byKey(profit.rows, 'productId')
    expect(Object.keys(mine).sort()).toEqual(sales.rows.map(r => r.productId).sort())
    for (const r of sales.rows) {
      expect(mine[r.productId]).toEqual({ quantity: r.quantity, revenue: r.value, cost: r.cost })
    }
    expect(profit.totals).toEqual({ quantity: sales.totals!.quantity, revenue: sales.totals!.value, cost: sales.totals!.cost, profit: sales.totals!.profit })

    const other = String((await createTestWarehouse(new mongoose.Types.ObjectId(s.orgId)))._id)
    expect((await run(s.orgId, { warehouseId: other })).rows).toEqual([])
    expect((await ops(s.orgId, { warehouseId: other })).rows).toEqual([])
  })

  it('a line with neither layers nor a resolved cost is costed at its warehouse\'s average cost, and the meta says so', async () => {
    const s = await seed()
    const orgId = new mongoose.Types.ObjectId(s.orgId)
    const tape = new mongoose.Types.ObjectId(s.p.tape)
    const shop = (await createTestWarehouse(orgId))._id
    const store = (await createTestWarehouse(orgId))._id
    // The article's average differs per warehouse; the line reads its own side's.
    await StockLevel.create({ orgId, productId: tape, warehouseId: shop, quantity: 10, availableQuantity: 10, avgCost: 1.5 } as any)
    await StockLevel.create({ orgId, productId: tape, warehouseId: store, quantity: 10, availableQuantity: 10, avgCost: 9 } as any)
    // A sale of 3 from the shop (3 × 1.5 = 4.5), one from a warehouse with no level (0), and a return of 1 into the
    // shop (−1.5): the return's warehouse is its to-warehouse, the store is neither's.
    await movement(orgId, {
      type: 'dispatch', date: day('2026-05-14'), fromWarehouseId: shop, toWarehouseId: store,
      lines: [{ productId: tape, quantity: 3, unitCost: 4, totalCost: 12 }],
    })
    await movement(orgId, {
      type: 'dispatch', date: day('2026-05-14'), fromWarehouseId: new mongoose.Types.ObjectId(),
      lines: [{ productId: tape, quantity: 1, unitCost: 4, totalCost: 4 }],
    })
    await movement(orgId, {
      type: 'return', date: day('2026-05-16'), fromWarehouseId: store, toWarehouseId: shop,
      lines: [{ productId: tape, quantity: 1, unitCost: 4, totalCost: 4 }],
    })
    const res = await run(s.orgId, {})
    expect(res.meta!.costBasis).toBe('product_avg')
    expect(res.meta!.costBasisLines).toBe(3)
    // The seeded sale (1 at 4, cost 1), then 3 − 1 + 1 more at 4: cost 1 + 4.5 + 0 − 1.5.
    expect(byKey(res.rows, 'productId')[s.p.tape]).toEqual({ quantity: 4, revenue: 16, cost: 4 })
    // Warehouse operations' sales read the same cost: the builder is one.
    expect(byKey((await ops(s.orgId, {})).rows.map(r => ({ ...r, revenue: r.value })), 'productId')[s.p.tape]).toEqual({ quantity: 4, revenue: 16, cost: 4 })
    // Only the lines with no cost of their own moved: every other article is as seeded.
    expect(byKey(res.rows, 'productId')[s.p.bolt]).toEqual({ quantity: 16, revenue: 80, cost: 32 })
  })

  it('a credit note subtracts, and the document types narrow as in warehouse operations', async () => {
    const s = await seed()
    const credit = await run(s.orgId, { docTypes: ['credit_note'] })
    expect(byKey(credit.rows, 'productId')).toEqual({ [s.p.nut]: { quantity: -1, revenue: -2.5, cost: -1 } })
    const cash = await run(s.orgId, { docTypes: ['cash_sale'] })
    expect(cash.totals).toEqual({ quantity: 9, revenue: 54, cost: 19, profit: 35 })
  })

  it('sells a claimed stock note at its invoice\'s price, on the note\'s own day', async () => {
    const s = await seed()
    const res = await run(s.orgId, { groupBy: ['client', 'product'], period: { preset: 'custom', from: '2026-05-27', to: '2026-05-27' } })
    expect(res.rows).toEqual([{ clientId: s.c.B, productId: s.p.nut, quantity: 2, revenue: 8, cost: 2 }])
  })
})

describe('profitability — the client (FR-34.4)', () => {
  it('a cash sale with no customer is null; one invoiced to a customer is the invoice\'s, by the share invoiced', async () => {
    const s = await seed()
    const res = await run(s.orgId, { groupBy: ['client'] })
    for (const r of res.rows) expect(Object.keys(r).sort()).toEqual(['clientId', 'cost', 'quantity', 'revenue'])
    expect(byKey(res.rows, 'clientId')).toEqual({
      [s.c.A]: { quantity: 13, revenue: 57.5, cost: 23 },
      [s.c.B]: { quantity: 6, revenue: 28, cost: 10 },
      null: { quantity: 5, revenue: 34, cost: 11 },
    })
    expect(res.rows.find(r => r.clientId === null)!.clientId).toBeNull()
    expect(res.totals).toEqual({ quantity: 24, revenue: 119.5, cost: 44, profit: 75.5 })
    expect(res.meta!.dict.contacts[s.c.A]).toEqual({ name: 'Alpha Ltd', tags: ['vip'] })
    expect(res.meta!.dict.products).toEqual({})
  })

  it('splits the invoiced cash sale\'s line between the customer and the till', async () => {
    const s = await seed()
    const res = await run(s.orgId, { groupBy: ['product', 'client'], docTypes: ['cash_sale'] })
    const bolt = res.rows.filter(r => r.productId === s.p.bolt)
    expect(byKey(bolt, 'clientId')).toEqual({
      [s.c.B]: { quantity: 4, revenue: 20, cost: 8 },
      null: { quantity: 2, revenue: 10, cost: 4 },
    })
  })

  it('clientTag reads the customer: the dict carries its tags', async () => {
    const s = await seed()
    const res = await run(s.orgId, { groupBy: ['clientTag', 'productTag'] })
    for (const r of res.rows) expect(Object.keys(r).sort()).toEqual(['clientId', 'cost', 'productId', 'quantity', 'revenue'])
    expect(res.meta!.dict.contacts[s.c.B].tags).toEqual([])
    expect(res.meta!.groupBy).toEqual(['clientTag', 'productTag'])
  })
})

describe('profitability — the supplier (FR-34.4)', () => {
  it('is the last delivery\'s party on or before the sale, else the preferred, else none', async () => {
    const s = await seed()
    const res = await run(s.orgId, { groupBy: ['supplier'] })
    for (const r of res.rows) expect(Object.keys(r).sort()).toEqual(['cost', 'quantity', 'revenue', 'supplierId'])
    expect(byKey(res.rows, 'supplierId')).toEqual({
      // Bolt of 10.05: the April bill (the receipt of 15.05 came after it).
      [s.c.supA]: { quantity: 10, revenue: 50, cost: 20 },
      // Bolt of 20.05 (the receipt of 15.05), and every nut (the bill of 01.05; the draft bill is none).
      [s.c.supB]: { quantity: 11, revenue: 45.5, cost: 17 },
      // Glue: no delivery before its sale (the bill of 30.05 is after it): its preferred supplier.
      [s.c.supC]: { quantity: 2, revenue: 20, cost: 6 },
      // Tape: none.
      null: { quantity: 1, revenue: 4, cost: 1 },
    })
    expect(res.meta!.dict.contacts[s.c.supC]).toEqual({ name: 'Sup C', tags: ['eu', 'local'] })
  })

  it('product × supplier: one base row per distinct pair', async () => {
    const s = await seed()
    const res = await run(s.orgId, { groupBy: ['product', 'supplierTag'] })
    const bolt = res.rows.filter(r => r.productId === s.p.bolt)
    expect(byKey(bolt, 'supplierId')).toEqual({
      [s.c.supA]: { quantity: 10, revenue: 50, cost: 20 },
      [s.c.supB]: { quantity: 6, revenue: 30, cost: 12 },
    })
  })

  it('every dimension at once: the base rows are distinct triples that add up to the total', async () => {
    const s = await seed()
    const res = await run(s.orgId, { groupBy: ['supplierTag', 'clientTag', 'productTag', 'client', 'supplier', 'product'] })
    const keys = res.rows.map(r => `${r.productId}|${r.clientId}|${r.supplierId}`)
    expect(new Set(keys).size).toBe(keys.length)
    const sum = (k: string) => +res.rows.reduce((t, r) => t + r[k], 0).toFixed(2)
    expect({ quantity: sum('quantity'), revenue: sum('revenue'), cost: sum('cost') }).toEqual({ quantity: 24, revenue: 119.5, cost: 44 })
    expect(res.totals!.profit).toBe(75.5)
  })
})

describe('profitability — tags (FR-34.5)', () => {
  it('a line under two tags is one base row: the totals are the distinct lines\', never doubled', async () => {
    const s = await seed()
    const res = await run(s.orgId, { groupBy: ['productTag'] })
    // The rows stay per article; the tree puts bolt under both „metal" and „small" and computes each node over the
    // distinct rows under it. The server's part: one row per article, its tags in the dict, the distinct total.
    expect(res.rows.filter(r => r.productId === s.p.bolt)).toHaveLength(1)
    expect(res.meta!.dict.products[s.p.bolt].tags).toEqual(['metal', 'small'])
    expect(res.meta!.dict.products[s.p.nut].tags).toEqual(['metal'])
    expect(res.meta!.dict.products[s.p.glue].tags).toEqual([])
    expect(res.totals!.revenue).toBe(119.5)
  })
})

describe('profitability — the filters (FR-34.20, .21)', () => {
  it('productFilter: the articles chosen and the Products list\'s filters narrow every dimension', async () => {
    const s = await seed()
    const chosen = await run(s.orgId, { groupBy: ['client'], productFilter: { ids: [s.p.bolt, s.p.tape] } })
    // Bolt: A 10 at 50 / 20, B 4 of the cash sale's 6, the till 2; tape: the till.
    expect(byKey(chosen.rows, 'clientId')).toEqual({
      [s.c.A]: { quantity: 10, revenue: 50, cost: 20 },
      [s.c.B]: { quantity: 4, revenue: 20, cost: 8 },
      null: { quantity: 3, revenue: 14, cost: 5 },
    })
    expect(chosen.totals).toEqual({ quantity: 17, revenue: 84, cost: 33, profit: 51 })
    // The list's own search, ANDed with the articles chosen.
    const searched = await run(s.orgId, { productFilter: { search: 'BOLT', ids: [s.p.bolt, s.p.nut] } })
    expect(byKey(searched.rows, 'productId')).toEqual({ [s.p.bolt]: { quantity: 16, revenue: 80, cost: 32 } })
    // A supplier filter reads FR-28's suppliers: B was bought nuts and bolts from.
    const bySupplier = await run(s.orgId, { productFilter: { supplierId: s.c.supB } })
    expect(Object.keys(byKey(bySupplier.rows, 'productId')).sort()).toEqual([s.p.bolt, s.p.nut].sort())
  })

  it('productFilter: a supplier filter is refused to a caller who does not read bills (capability_required)', async () => {
    const s = await seed()
    const caller = { id: 'u', role: 'member', access: { all: false, caps: new Set(['movements.view', 'products.view', 'products.costs']) } }
    for (const productFilter of [{ supplierId: s.c.supB }, { noSupplier: 'true' }]) {
      const err = await captureRejection(run(s.orgId, { productFilter }, { caller, sees: { bills: false, costs: true } }))
      expectRejection(err, ReportFilterRefusal)
      expect(err).toMatchObject({ statusCode: 403, body: { code: 'capability_required', capabilities: ['bills.view'] } })
    }
    // The articles chosen are no incoming-document data.
    const ok = await run(s.orgId, { productFilter: { ids: [s.p.nut] } }, { caller, sees: { bills: false, costs: true } })
    expect(ok.totals!.quantity).toBe(5)
  })

  it('contactFilter: the EFFECTIVE customer, so an invoiced-away cash sale counts for the invoice\'s customer', async () => {
    const s = await seed()
    // B: the note of 27.05 (2 nuts at 4) and 4 of the 6 bolts the cash sale of 20.05 sold, invoiced to B afterwards.
    const onlyB = await run(s.orgId, { groupBy: ['product'], contactFilter: { ids: [s.c.B] } })
    expect(byKey(onlyB.rows, 'productId')).toEqual({
      [s.p.bolt]: { quantity: 4, revenue: 20, cost: 8 },
      [s.p.nut]: { quantity: 2, revenue: 8, cost: 2 },
    })
    expect(onlyB.totals).toEqual({ quantity: 6, revenue: 28, cost: 10, profit: 18 })
    // Grouped by client too: the same lines, all under B.
    expect(byKey((await run(s.orgId, { groupBy: ['client'], contactFilter: { ids: [s.c.B] } })).rows, 'clientId'))
      .toEqual({ [s.c.B]: { quantity: 6, revenue: 28, cost: 10 } })
    // The Contacts list's own search.
    expect((await run(s.orgId, { groupBy: ['client'], contactFilter: { search: 'Alpha' } })).totals)
      .toEqual({ quantity: 13, revenue: 57.5, cost: 23, profit: 34.5 })
  })

  it('contactFilter: noClient decides the lines with no customer (include / only / exclude)', async () => {
    const s = await seed()
    // No customer: what the till kept, the cash sale of 12.05 and the 2 bolts of 20.05 nobody invoiced.
    const only = await run(s.orgId, { groupBy: ['product'], contactFilter: { noClient: 'only' } })
    expect(only.totals).toEqual({ quantity: 5, revenue: 34, cost: 11, profit: 23 })
    expect(byKey(only.rows, 'productId')[s.p.bolt]).toEqual({ quantity: 2, revenue: 10, cost: 4 })
    const exclude = await run(s.orgId, { groupBy: ['client'], contactFilter: { noClient: 'exclude' } })
    expect(Object.keys(byKey(exclude.rows, 'clientId')).sort()).toEqual([s.c.A, s.c.B].sort())
    expect(exclude.totals).toEqual({ quantity: 19, revenue: 85.5, cost: 33, profit: 52.5 })
    const withTill = await run(s.orgId, { groupBy: ['client'], contactFilter: { ids: [s.c.B], noClient: 'include' } })
    expect(byKey(withTill.rows, 'clientId')).toEqual({
      [s.c.B]: { quantity: 6, revenue: 28, cost: 10 },
      null: { quantity: 5, revenue: 34, cost: 11 },
    })
    // An empty filter is everybody, the till included.
    expect((await run(s.orgId, { contactFilter: {} })).totals!.revenue).toBe(119.5)
  })
})

describe('profitability — parameters and access (FR-34.4, .6)', () => {
  it('refuses a dimension twice, and an unknown one', async () => {
    const s = await seed()
    expectRejection(await captureRejection(run(s.orgId, { groupBy: ['product', 'product'] })), ReportParamError)
    expectRejection(await captureRejection(Promise.resolve().then(() => validateParams(entry(), { groupBy: ['warehouse'] }))), ReportParamError)
  })

  it('keeps the order the caller chose', () => {
    const out = validateParams(entry(), { groupBy: ['supplier', 'client', 'product'] })
    expect(out.groupBy).toEqual(['supplier', 'client', 'product'])
  })

  it('refuses a supplier dimension to a caller who does not read bills (capability_required)', async () => {
    const s = await seed()
    for (const dim of ['supplier', 'supplierTag']) {
      const err = await captureRejection(run(s.orgId, { groupBy: ['product', dim] }, { sees: { bills: false, costs: true } }))
      expectRejection(err, ReportRefusal)
      expect(err.refusal).toMatchObject({ statusCode: 403, body: { code: 'capability_required', capabilities: ['bills.view'] } })
    }
    // The other dimensions answer as for anybody.
    expect((await run(s.orgId, { groupBy: ['client', 'productTag'] }, { sees: { bills: false, costs: true } })).totals!.revenue).toBe(119.5)
  })

  it('the catalog offers the supplier dimensions only with bills, and the report only with the cost figures', () => {
    const groupByOf = (user: any) => listReportsFor(user).find(r => r.id === 'profitability')?.params.find(p => p.key === 'groupBy')?.options?.map(o => o.value)
    // FR-34.31: the Reports app and the report's own capability, on top of what it shows.
    const grant = (...caps: string[]) => ({ id: 'u', role: 'member', access: { all: false, caps: new Set(['reports.view', 'reports-inventory.profitability', ...caps]) } })
    expect(groupByOf(grant('movements.view', 'products.costs', 'bills.view'))).toEqual(['product', 'productTag', 'client', 'clientTag', 'supplier', 'supplierTag'])
    expect(groupByOf(grant('movements.view', 'products.costs'))).toEqual(['product', 'productTag', 'client', 'clientTag'])
    expect(groupByOf(grant('movements.view'))).toBeUndefined()
  })
})
