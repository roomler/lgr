import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import type { Elysia } from 'elysia'
import { LEVEL_DECIMALS } from 'config/price-precision'
import { lineNet } from 'config/pos-totals'
import { redactMovement } from 'config/access'
import { CostLayer, Invoice, JournalEntry, Org, Product, StockLevel, StockMovement } from 'db/models'
import { getContactLedger } from 'services/biz/contact-ledger.service'
import { cameSince } from 'services/biz/files/doc-average'
import { reverseInvoiceStockMovement } from 'services/biz/invoicing.service'
import { createNumberedMovement } from 'services/biz/movement-number'
import { revertMovement } from 'services/biz/movement-revert.service'
import { postMovementValuation } from 'services/biz/postings/post-entries'
import { getSupplierFacts } from 'services/biz/product-suppliers.service'
import { confirmMovement } from 'services/biz/warehouse.service'
import { getRepos } from 'services/context'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { createTestContact, createTestProduct, createTestWarehouse } from '../helpers/factories'
import { TODAY, line } from '../helpers/receipt-world'
import { forgetDevices, tillApp, tillWorld, type TillWorld } from '../helpers/till-world'

/**
 * #1822: a voided bill's goods leave at what they came in at, and the average is as if the bill had never been. Taken out at
 * the average, 10 at a misread 30.00 left the 100 beside them at 4.55 instead of 2.00.
 *
 * NOTE: no `.rejects` / `.resolves` (the Bun-on-Windows deadlock in the Known Issues table).
 */

let app: Elysia
beforeAll(async () => { await setupTestDB(); app = tillApp() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() })

const cents = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const INV = 'a'.repeat(24), COGS = 'b'.repeat(24)

interface Shop extends TillWorld { second: any; supplier: any; customer: any }
/** The article at `quantity` pieces of 2.00 in the first warehouse, none in the second. */
async function shop(quantity: number, product: Record<string, unknown> = {}): Promise<Shop> {
  const w = await tillWorld(app, { device: false, stock: quantity })
  const second = await createTestWarehouse(w.org._id, { name: 'Втори', code: 'WH2' } as any)
  await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.inventory.defaultInventoryAccountId': INV, 'settings.inventory.defaultCOGSAccountId': COGS, 'settings.inventory.allowNegativeStock': true } })
  await StockLevel.updateOne({ orgId: w.org._id, productId: w.product._id }, { $set: { avgCost: 2 } })
  if (Object.keys(product).length) {
    await Product.updateOne({ _id: w.product._id }, { $set: product })
  }
  return {
    ...w, second,
    supplier: await createTestContact(w.oid, { companyName: 'Доставчик ООД', type: 'supplier' } as any),
    customer: await createTestContact(w.oid, { companyName: 'Клиент ООД', type: 'customer' } as any),
  }
}

const off = (w: Shop, quantity: number, price: number, discount = 0, extra: Record<string, unknown> = {}) => {
  const net = quantity * price * (1 - discount / 100)
  return line(w, quantity, price, 20, { discount, taxAmount: net * 0.2, lineTotal: net * 1.2, ...extra })
}
/** The header an honest client sends: `whole` is the discount of the whole bill, in money. */
function header(lines: any[], whole = 0) {
  const each = lines.map(l => lineNet(l.quantity, l.unitPrice, l.discount ?? 0, false))
  const subtotal = cents(each.reduce((s, l) => s + l.base, 0)), discountTotal = cents(each.reduce((s, l) => s + l.discount, 0) + whole)
  const taxTotal = cents((subtotal - discountTotal) * 0.2)
  return { lines, subtotal, discountTotal, taxTotal, total: cents(subtotal - discountTotal + taxTotal) }
}
async function issue(w: Shop, body: Record<string, unknown>): Promise<string> {
  const incoming = body.direction === 'incoming'
  const made = await w.call('POST', '/invoices', {
    type: 'invoice', contactId: String((incoming ? w.supplier : w.customer)._id), issueDate: TODAY(), dueDate: TODAY(), currency: 'EUR', paymentMethod: 'bank_transfer', ...body,
  })
  expect([made.status, made.json?.message]).toEqual([200, undefined])
  const id = String(made.json.invoice.id)
  const issued = await w.call('POST', `/invoices/${id}/${incoming ? 'receive' : 'send'}`, incoming ? { acknowledgeOverlap: true } : {})
  expect([issued.status, issued.json?.message]).toEqual([200, undefined])
  return id
}
const bill = (w: Shop, lines: any[], whole = 0, extra: Record<string, unknown> = {}) => issue(w, { direction: 'incoming', ...header(lines, whole), ...extra })
const sale = (w: Shop, quantity: number, extra: Record<string, unknown> = {}) => issue(w, { direction: 'outgoing', ...header([off(w, quantity, 10, 0, extra)]) })
const put = async (w: Shop, id: string, body: Record<string, unknown>) => {
  const r = await w.call('PUT', `/invoices/${id}`, body)
  expect([r.status, r.json?.message]).toEqual([200, undefined])
}
const voidIt = async (w: Shop, id: string) => {
  const r = await w.call('POST', `/invoices/${id}/void`, {})
  expect([r.status, r.json?.message]).toEqual([200, undefined])
}
/** Goods received by hand, with no document. */
async function receipt(w: Shop, quantity: number, cost: number, warehouse: any = w.warehouse): Promise<string> {
  const m = await createNumberedMovement(getRepos(), w.orgId, {
    type: 'receipt', status: 'draft', date: new Date(), toWarehouseId: String(warehouse._id), createdBy: String(w.user._id), totalAmount: quantity * cost,
    lines: [{ productId: String(w.product._id), quantity, unitCost: cost, totalCost: quantity * cost }],
  } as any)
  await confirmMovement(String(m.id))
  return String(m.id)
}
const level = async (w: Shop, warehouse: any = w.warehouse, productId: unknown = w.product._id): Promise<[number, number]> => {
  const l: any = await StockLevel.findOne({ orgId: w.org._id, productId, warehouseId: warehouse._id }).lean().exec()
  return [l?.quantity ?? 0, +Number(l?.avgCost ?? 0).toFixed(6)]
}
const movements = (id: string) => StockMovement.find({ invoiceId: id }).sort({ _id: 1 }).lean().exec() as Promise<any[]>

describe('a purchase bill is voided', () => {
  it('⚠ the average is as if it had never been, whatever its price', async () => {
    for (const [quantity, price] of [[10, 3], [10, 30], [1000, 3], [400, 0.5], [10, 0]] as const) {
      const w = await shop(100)
      await voidIt(w, await bill(w, [off(w, quantity, price)]))
      expect([quantity, price, await level(w)]).toEqual([quantity, price, [100, 2]])
      forgetDevices(); await clearCollections()
    }
  })

  it('with discounts, two lines of the article, two warehouses and another currency', async () => {
    const w = await shop(100)
    await receipt(w, 5, 7, w.second)
    const to = { warehouseId: String(w.second._id) }
    await voidIt(w, await bill(w, [off(w, 10, 30, 10), off(w, 4, 0), off(w, 6, 11, 0, to)], 20))
    expect([await level(w), await level(w, w.second)]).toEqual([[100, 2], [5, 7]])
    await voidIt(w, await bill(w, [off(w, 10, 30)], 0, { currency: 'USD', exchangeRate: 0.9 }))
    expect(await level(w)).toEqual([100, 2])
  })

  it('⚠ with nothing on the shelf, or less, the average of before comes back', async () => {
    for (const [there, average] of [[0, 2], [-5, 2]] as const) {
      const w = await shop(there)
      await voidIt(w, await bill(w, [off(w, 10, 30)]))
      expect(await level(w)).toEqual([there, average])
      // Two of them, one inside the other: neither leaves its price behind.
      const first = await bill(w, [off(w, 10, 30)]), then = await bill(w, [off(w, 10, 3)])
      await voidIt(w, first)
      expect(await level(w)).toEqual([there + 10, 3])
      await voidIt(w, then)
      expect(await level(w)).toEqual([there, average])
      forgetDevices(); await clearCollections()
    }
  })

  it('⚠ booked below zero, with a receipt since: what the receipt alone would have made', async () => {
    const w = await shop(-5)
    const id = await bill(w, [off(w, 10, 3)])
    await receipt(w, 10, 30)
    await voidIt(w, id)
    expect(await level(w)).toEqual([5, 30])
  })

  it('some of it sold since: as a receipt by hand that is reverted', async () => {
    for (const [there, quantity, price, sold] of [[100, 10, 30, 50], [100, 10, 30, 105], [0, 10, 30, 4], [20, 40, 0.5, 30]] as const) {
      const w = await shop(there), v = await shop(there)
      const id = await bill(w, [off(w, quantity, price)]), by = await receipt(v, quantity, price)
      await sale(w, sold); await sale(v, sold)
      await voidIt(w, id); await revertMovement(v.orgId, by, String(v.user._id))
      expect(await level(w)).toEqual(await level(v))
      expect((await level(w))[0]).toBe(there - sold)
      forgetDevices(); await clearCollections()
    }
  })

  it('sold from and taken back since: nothing left, so the average of before comes back', async () => {
    const w = await shop(0)
    const id = await bill(w, [off(w, 10, 30)])
    await voidIt(w, await sale(w, 4))
    await voidIt(w, id)
    expect(await level(w)).toEqual([0, 2])
  })

  it('two voids at once take the goods out once', async () => {
    const w = await shop(100)
    const id = await bill(w, [off(w, 10, 30)])
    const doc = (await getRepos().invoices.findOne({ id, orgId: w.orgId }))!
    const ends = await Promise.allSettled([1, 2].map(() => reverseInvoiceStockMovement(doc, String(w.user._id))))
    expect(ends.some(e => e.status === 'fulfilled')).toBe(true)
    expect([await level(w), (await movements(id)).length]).toEqual([[100, 2], 2])
  })

  it('an average somebody set meanwhile is not worked out again', async () => {
    const w = await shop(0)
    const id = await bill(w, [off(w, 10, 30)])
    await StockLevel.updateOne({ orgId: w.org._id, productId: w.product._id }, { $set: { avgCost: 7 } })
    await voidIt(w, id)
    expect(await level(w)).toEqual([0, 7])
  })

  it('a line below zero goes back in at what it left at', async () => {
    const w = await shop(100)
    await voidIt(w, await bill(w, [off(w, 10, 30), off(w, -4, 30)]))
    expect(await level(w)).toEqual([100, 2])
    // Sold from since, so by its own cost alone: 56 at 2.0909 less 10 at 3.00, and 4 more at the 2.0909 they left at.
    const id = await bill(w, [off(w, 10, 3), off(w, -4, 3)])
    await sale(w, 50)
    await voidIt(w, id)
    expect(await level(w)).toEqual([50, 1.909091])
  })

  it('booked before a booking kept what it found: its own cost all the same, and an empty shelf stays as it was left', async () => {
    const w = await shop(100)
    const old = { $unset: { 'lines.$[].levelBefore': 1 } }
    const id = await bill(w, [off(w, 10, 30)])
    await StockMovement.updateMany({ invoiceId: id }, old, { strict: false })
    await voidIt(w, id)
    expect(await level(w)).toEqual([100, 2])
    const other = await bill(w, [off(w, 5, 9, 0, { warehouseId: String(w.second._id) })])
    await StockMovement.updateMany({ invoiceId: other }, old, { strict: false })
    await voidIt(w, other)
    expect(await level(w, w.second)).toEqual([0, 9])
  })

  it('a void of more than is there is refused, in one warehouse of two, and moves nothing at all', async () => {
    const w = await shop(100)
    const id = await bill(w, [off(w, 10, 30), off(w, 10, 30, 0, { warehouseId: String(w.second._id) })])
    await sale(w, 5, { warehouseId: String(w.second._id) })
    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.inventory.allowNegativeStock': false } })
    const was = [await level(w), await level(w, w.second)]
    const r = await w.call('POST', `/invoices/${id}/void`, {})
    expect([r.status, String(r.json.message).startsWith('Insufficient stock')]).toEqual([400, true])
    expect([await level(w), await level(w, w.second)]).toEqual(was)
    expect((await movements(id)).some(m => m.reversedBy || m.reversalOf)).toBe(false)
  })

  it('a void cut short once the goods were out takes nothing out again', async () => {
    const w = await shop(100)
    const id = await bill(w, [off(w, 10, 30)])
    await voidIt(w, id)
    await Invoice.updateOne({ _id: id }, { $set: { status: 'received' } })
    await voidIt(w, id)
    expect(await level(w)).toEqual([100, 2])
    expect(await movements(id)).toHaveLength(2)
  })
})

describe('the other documents that take back what they brought', () => {
  it("a customer's credit note that is voided: its goods leave at what they came back at", async () => {
    const w = await shop(100)
    const sold = await sale(w, 10)
    await receipt(w, 10, 13)
    expect(await level(w)).toEqual([100, 3.1])
    const note = await issue(w, { type: 'credit_note', direction: 'outgoing', relatedInvoiceId: sold, ...header([off(w, 10, 10)]) })
    expect(await level(w)).toEqual([110, 3])
    await voidIt(w, note)
    expect(await level(w)).toEqual([100, 3.1])
  })

  it("a sale and a supplier's credit note that are voided come back at what they left at, as before", async () => {
    const w = await shop(100)
    const sold = await sale(w, 10)
    await receipt(w, 10, 13)
    await voidIt(w, sold)
    expect(await level(w)).toEqual([110, 3])
    const of = await bill(w, [off(w, 10, 6, 0, { warehouseId: String(w.second._id) })])
    const back = await issue(w, { type: 'credit_note', direction: 'incoming', relatedInvoiceId: of, ...header([off(w, 10, 6)]) })
    await receipt(w, 100, 5)
    expect(await level(w)).toEqual([200, 4])
    await voidIt(w, back)
    expect(await level(w)).toEqual([210, +((200 * 4 + 30) / 210).toFixed(6)])
    for (const id of [sold, back]) expect((await movements(id)).some(m => m.reversedBy || m.reversalOf)).toBe(false)
  })

  it('⚠ an edit takes an article, or a warehouse, off a bill that found the shelf empty', async () => {
    const w = await shop(0)
    const nut: any = await createTestProduct(w.org._id, { name: 'Гайка' } as any)
    const other = off(w, 1, 1, 0, { productId: String(nut._id) })
    const id = await bill(w, [off(w, 10, 30), other])
    await put(w, id, header([other]))
    expect(await level(w)).toEqual([0, 2])
    const moved = await bill(w, [off(w, 10, 30)])
    await put(w, moved, header([off(w, 10, 30, 0, { warehouseId: String(w.second._id) })]))
    expect([await level(w), await level(w, w.second)]).toEqual([[0, 2], [10, 30]])
  })

  it('⚠ a bill edited and then voided: what it found first, not what the edit left', async () => {
    const w = await shop(-5)
    const id = await bill(w, [off(w, 10, 30)])
    await receipt(w, 10, 4)
    await put(w, id, header([off(w, 10, 3)]))
    expect(await level(w)).toEqual([15, +((5 * 3 + 10 * 4) / 15).toFixed(6)])
    await voidIt(w, id)
    expect(await level(w)).toEqual([5, 4])
  })
})

describe('who reads the mark', () => {
  it("the books: the void's entry is the bill's, swapped, also after an edit", async () => {
    for (const edited of [false, true]) {
      const w = await shop(100)
      const id = await bill(w, [off(w, 10, 30)])
      const [came] = await movements(id)
      const post = (m: any) => postMovementValuation({ orgId: w.orgId, movementId: String(m._id) })
      const entryOf = async (entryId: string | null) => (await JournalEntry.findById(entryId).lean().exec()) as any
      const first = await entryOf(await post(came))
      expect([first.totalDebit, first.totalCredit]).toEqual([300, 300])
      if (edited) await put(w, id, header([off(w, 10, 3)]))
      await voidIt(w, id)
      const [, went] = await movements(id)
      const back = await entryOf(await post(went))
      const sides = (e: any) => e.lines.map((l: any) => [String(l.accountId), l.debit, l.credit]).sort()
      expect(sides(back)).toEqual(first.lines.map((l: any) => [String(l.accountId), l.credit, l.debit]).sort())
      expect([back.totalDebit, back.totalCredit]).toEqual([300, 300])
      forgetDevices(); await clearCollections()
    }
  })

  it('each movement names the other; the document keeps its own price on both, and no answer says what the level held', async () => {
    const w = await shop(100)
    const id = await bill(w, [off(w, 10, 30, 10)])
    await voidIt(w, id)
    const [came, went] = await movements(id)
    expect([String(came.reversedBy), String(went.reversalOf), went.type, String(went.contactId)]).toEqual([String(went._id), String(came._id), 'dispatch', String(w.supplier._id)])
    expect([went.lines[0].unitCost, went.lines[0].totalCost, went.lines[0].resolvedUnitCost, went.totalAmount]).toEqual([30, 300, 27, 300])
    expect(JSON.stringify(redactMovement({ all: true, caps: new Set() } as any, came))).not.toContain('levelBefore')
    expect((await getSupplierFacts(w.orgId, [String(w.product._id)]))[String(w.product._id)] ?? []).toEqual([])
    const ledger = JSON.stringify(await getContactLedger(w.orgId, String(w.supplier._id)))
    for (const m of [came, went]) expect(ledger).not.toContain(m.movementNumber)
  })

  it("a removal in Files: a bill's price is a cost somebody stated, the average's figure or not, until the bill is voided", async () => {
    const w = await shop(10)
    const id = await bill(w, [off(w, 10, 2)]), pid = String(w.product._id)
    const since = async () => (await cameSince(w.orgId, w.warehouse._id, new Map([[pid, Date.now() - 60_000]]), [])).get(pid)
    expect(await since()).toEqual({ any: true, receipt: true })
    await voidIt(w, id)
    expect(await since()).toEqual({ any: true, receipt: false })
  })

  it('an article in layers: the layers as ever, and no mark, whose entry would say another cost', async () => {
    const w = await shop(0, { costingMethod: 'fifo' })
    await receipt(w, 10, 2)
    const id = await bill(w, [off(w, 10, 30)])
    await voidIt(w, id)
    expect(await level(w)).toEqual([10, 2])
    const layers: any[] = await CostLayer.find({ orgId: w.org._id }).lean().exec()
    expect(layers.reduce((s, l) => s + l.remainingQuantity, 0)).toBe(10)
    const [came, went] = await movements(id)
    expect([came.reversedBy, went.reversalOf, went.lines[0].costingMethod, went.lines[0].resolvedUnitCost]).toEqual([undefined, undefined, 'fifo', 2])
  })
})

// ── Random orders, against a plain model ──

function random(seed: number) {
  let s = seed
  const next = () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296 }
  return { next, one: <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]! }
}
interface Goods { warehouse: 0 | 1; quantity: number; cost: number }
/** What stands: a document's goods, in the place where it first came in, as they are now. */
interface Standing { id: string; kind: 'bill' | 'receipt' | 'sale'; goods: Goods[] }
interface Held { quantity: number; average: number }

/** The average of what stands, from the beginning: a value over a quantity, and with nothing there what comes in says it. */
function model(start: Held, all: Standing[], warehouse: 0 | 1): Held {
  let { quantity, average } = start
  for (const d of all) for (const g of d.goods) {
    if (g.warehouse !== warehouse) continue
    if (d.kind === 'sale') { quantity -= g.quantity; continue }
    average = quantity > 0 ? (quantity * average + g.quantity * g.cost) / (quantity + g.quantity) : g.cost
    quantity += g.quantity
  }
  return { quantity, average }
}

const PRICES = [0, 0.5, 1.2345, 3, 30] as const
const FULL = Number(process.env.AVERAGE_RUNS ?? 14)

/** One bill as a person may write it: its lines, and what its goods cost by hand. */
function writeBill(w: Shop, r: ReturnType<typeof random>, warehouses: number) {
  const said = Array.from({ length: r.one([1, 1, 2]) }, () => ({
    warehouse: (warehouses > 1 && r.next() < 0.4 ? 1 : 0) as 0 | 1, quantity: r.one([1, 4, 10, 2.5]), price: r.one(PRICES), discount: r.one([0, 0, 10, 100]),
  }))
  const worth = said.map(l => l.quantity * l.price * (1 - l.discount / 100)), sum = worth.reduce((a, b) => a + b, 0)
  const whole = r.next() < 0.3 ? cents(sum * 0.1) : 0
  const foreign = r.next() < 0.25
  const lines = said.map(l => off(w, l.quantity, l.price, l.discount, { warehouseId: String((l.warehouse ? w.second : w.warehouse)._id) }))
  const rate = foreign ? 0.9 : 1
  return {
    body: { ...header(lines, whole), ...(foreign ? { currency: 'USD', exchangeRate: rate } : { currency: 'EUR', exchangeRate: 1 }) },
    said, whole, sum, rate,
  }
}

async function run(seed: number, sales: boolean): Promise<{ voids: number; sold: number }> {
  const r = random(seed), start: Held = { quantity: r.one([100, 7, 0, -6]), average: 2 }
  const w = await shop(start.quantity), warehouses = r.one([1, 2])
  const starts: [Held, Held] = [start, { quantity: 0, average: 0 }]
  let all: Standing[] = []
  const story: string[] = [`seed ${seed}: ${start.quantity} at 2`]
  const now = async (): Promise<[Held, Held]> => {
    const of = async (wh: any): Promise<Held> => {
      const l: any = await StockLevel.findOne({ orgId: w.org._id, productId: w.product._id, warehouseId: wh._id }).lean().exec()
      return { quantity: l?.quantity ?? 0, average: l?.avgCost ?? 0 }
    }
    return [await of(w.warehouse), await of(w.second)]
  }
  /** What a bill's goods cost is the bill's own; the plain sum of them is checked against its total. */
  const goodsOf = async (id: string, b: ReturnType<typeof writeBill>): Promise<Goods[]> => {
    const own = (await movements(id)).filter(m => m.type === 'receipt' && !m.reversedBy)
    const goods = own.flatMap(m => m.lines.map((l: any) => ({ warehouse: String(m.toWarehouseId) === String(w.second._id) ? 1 : 0, quantity: l.quantity, cost: l.resolvedUnitCost ?? l.unitCost }) as Goods))
    const worth = goods.reduce((s, g) => s + g.quantity * g.cost, 0)
    expect(Math.abs(worth - (b.sum - b.whole) * b.rate)).toBeLessThan(0.02)
    return goods
  }
  const done = { voids: 0, sold: 0 }
  for (let step = 0; step < 12; step++) {
    const bills = all.filter(d => d.kind === 'bill'), sold = all.filter(d => d.kind === 'sale')
    const act = r.next(), before = await now()
    let left: Standing | undefined
    if (act < 0.35 || !all.length) {
      const b = writeBill(w, r, warehouses), id = await issue(w, { direction: 'incoming', ...b.body })
      all.push({ id, kind: 'bill', goods: await goodsOf(id, b) }); story.push(`bill ${JSON.stringify(all.at(-1)!.goods)}`)
    } else if (act < 0.5) {
      const g: Goods = { warehouse: warehouses > 1 && r.next() < 0.4 ? 1 : 0, quantity: r.one([3, 10]), cost: r.one([1, 5]) }
      all.push({ id: await receipt(w, g.quantity, g.cost, g.warehouse ? w.second : w.warehouse), kind: 'receipt', goods: [g] }); story.push(`receipt ${JSON.stringify(g)}`)
    } else if (sales && act < 0.65) {
      const g: Goods = { warehouse: 0, quantity: r.one([2, 8]), cost: 0 }
      all.push({ id: await sale(w, g.quantity), kind: 'sale', goods: [g] }); story.push(`sale ${g.quantity}`)
    } else if (sales && act < 0.7 && sold.length) {
      const d = r.one(sold); await voidIt(w, d.id); all = all.filter(x => x !== d); story.push(`void sale ${JSON.stringify(d.goods)}`)
    } else if (act < 0.82 && bills.length) {
      const d = r.one(bills), b = writeBill(w, r, warehouses)
      // The warehouses it names stay: goods it moves elsewhere come in there anew, after the rest.
      const at = new Set(d.goods.map(g => g.warehouse))
      if (new Set(b.said.map(l => l.warehouse)).size !== at.size || b.said.some(l => !at.has(l.warehouse))) continue
      await put(w, d.id, b.body); d.goods = await goodsOf(d.id, b); story.push(`edit ${JSON.stringify(d.goods)}`)
    } else if (bills.length) {
      const d = r.one(bills); await voidIt(w, d.id); left = d; done.voids++; story.push(`void ${JSON.stringify(d.goods)}`)
    }
    const held = await now()
    const since = left ? all.slice(all.indexOf(left) + 1).some(d => d.kind === 'sale') : false
    if (left) all = all.filter(d => d !== left)
    for (const at of [0, 1] as const) {
      const is = held[at], want = model(starts[at], all, at), told = `${story.join('\n')}\nwarehouse ${at}: ${JSON.stringify(is)}, right ${JSON.stringify(want)}`
      expect([told, +is.quantity.toFixed(LEVEL_DECIMALS)]).toEqual([told, +want.quantity.toFixed(LEVEL_DECIMALS)])
      expect([told, Number.isFinite(is.average) && is.average >= 0]).toEqual([told, true])
      if (!sales || at === 1) expect([told, Math.abs(is.average - want.average) < 1e-5]).toEqual([told, true])
      if (left && since && at === 0) {
        // Sold since: what a reverted receipt does, line by line, whatever stood before.
        let { quantity, average } = before[0]
        for (const g of left.goods) if (g.warehouse === 0) {
          const worth = quantity * average - g.quantity * g.cost
          quantity -= g.quantity
          if (quantity > 1e-9 && worth > 0) average = worth / quantity
        }
        expect([told, Math.abs(is.average - average) < 1e-5]).toEqual([told, true])
        done.sold++
      }
    }
  }
  return done
}

describe('random orders of bills, receipts, edits, discounts and voids, against a plain model', () => {
  it('nothing sold: after every step both warehouses are as if what was voided had never been', async () => {
    let voids = 0
    for (let seed = 1; seed <= FULL; seed++) { voids += (await run(seed, false)).voids; forgetDevices(); await clearCollections() }
    expect(voids).toBeGreaterThan(FULL)
  }, 280_000)

  it('with sales, and sales voided: the quantity always, and the average of a bill sold from since as a reverted receipt', async () => {
    let sold = 0
    for (let seed = 101; seed <= 100 + FULL; seed++) { sold += (await run(seed, true)).sold; forgetDevices(); await clearCollections() }
    expect(sold).toBeGreaterThan(3)
  }, 280_000)
})
