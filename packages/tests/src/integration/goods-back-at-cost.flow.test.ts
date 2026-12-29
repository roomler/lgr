import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import type { Elysia } from 'elysia'
import { lineNet } from 'config/pos-totals'
import { Invoice, JournalEntry, Org, Product, StockLevel, StockMovement } from 'db/models'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { buildDailyDigest } from 'services/biz/digest/daily-digest.service'
import { cameSince } from 'services/biz/files/doc-average'
import { createInvoiceStockMovement } from 'services/biz/invoicing.service'
import { createNumberedMovement } from 'services/biz/movement-number'
import { postMovementValuation } from 'services/biz/postings/post-entries'
import { reportById, validateParams } from 'services/biz/report-registry'
import { confirmMovement } from 'services/biz/warehouse.service'
import { getRepos } from 'services/context'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { createTestContact, createTestProduct, createTestWarehouse } from '../helpers/factories'
import { TODAY, line } from '../helpers/receipt-world'
import { forgetDevices, tillApp, tillWorld, type TillWorld } from '../helpers/till-world'

/**
 * #1826: a line below zero on a sale brings its goods back at what they cost, never at 0.
 * #1827: goods taken back after so much was sold that their value is gone leave at the average, and the books say the same.
 *
 * NOTE: no `.rejects` / `.resolves` (the Bun-on-Windows deadlock in the Known Issues table).
 */

let app: Elysia
beforeAll(async () => { await setupTestDB(); app = tillApp().use(movementController) as any }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
const clean = async () => { forgetDevices(); await clearCollections() }
afterEach(clean)

const cents = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const INV = 'a'.repeat(24), COGS = 'b'.repeat(24)

interface Shop extends TillWorld { second: any; supplier: any; customer: any; start: number }
/** The article at `quantity` pieces of 2.00 in the first warehouse, none in the second. The books start with that value. */
async function shop(quantity: number, average = 2, product: Record<string, unknown> = {}): Promise<Shop> {
  const w = await tillWorld(app, { device: false, stock: quantity })
  const second = await createTestWarehouse(w.org._id, { name: 'Втори', code: 'WH2' } as any)
  await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.inventory.defaultInventoryAccountId': INV, 'settings.inventory.defaultCOGSAccountId': COGS, 'settings.inventory.allowNegativeStock': true } })
  await StockLevel.updateOne({ orgId: w.org._id, productId: w.product._id }, { $set: { avgCost: average } })
  await Product.updateOne({ _id: w.product._id }, { $set: { purchasePrice: 0, ...product } })
  return {
    ...w, second, start: quantity * average,
    supplier: await createTestContact(w.oid, { companyName: 'Доставчик ООД', type: 'supplier' } as any),
    customer: await createTestContact(w.oid, { companyName: 'Клиент ООД', type: 'customer' } as any),
  }
}
const ln = (w: Shop, quantity: number, price: number, extra: Record<string, unknown> = {}) =>
  line(w, quantity, price, 20, { discount: 0, taxAmount: quantity * price * 0.2, lineTotal: quantity * price * 1.2, ...extra })
function header(lines: any[]) {
  const subtotal = cents(lines.reduce((s, l) => s + lineNet(l.quantity, l.unitPrice, 0, false).base, 0)), taxTotal = cents(subtotal * 0.2)
  return { lines, subtotal, discountTotal: 0, taxTotal, total: cents(subtotal + taxTotal) }
}
let postAtOnce = true
async function issue(w: Shop, direction: 'incoming' | 'outgoing', lines: any[]): Promise<string> {
  const incoming = direction === 'incoming'
  const made = await w.call('POST', '/invoices', {
    type: 'invoice', direction, contactId: String((incoming ? w.supplier : w.customer)._id), issueDate: TODAY(), dueDate: TODAY(), currency: 'EUR', paymentMethod: 'bank_transfer', ...header(lines),
  })
  expect([made.status, made.json?.message]).toEqual([200, undefined])
  const id = String(made.json.invoice.id)
  const issued = await w.call('POST', `/invoices/${id}/${incoming ? 'receive' : 'send'}`, { acknowledgeOverlap: true })
  expect([issued.status, issued.json?.message]).toEqual([200, undefined])
  if (postAtOnce) await books(w)
  return id
}
const bill = (w: Shop, ...lines: any[]) => issue(w, 'incoming', lines)
const sale = (w: Shop, ...lines: any[]) => issue(w, 'outgoing', lines)
const ok = (r: { status: number; json: any }) => expect([r.status, r.json?.message]).toEqual([200, undefined])
const put = async (w: Shop, id: string, lines: any[]) => ok(await w.call('PUT', `/invoices/${id}`, header(lines)))
const voidIt = async (w: Shop, id: string) => ok(await w.call('POST', `/invoices/${id}/void`, {}))
/** Goods received by hand, through the page's own requests. */
async function receipt(w: Shop, ...lines: Array<[number, number]>): Promise<string> {
  const made = await w.call('POST', '/warehouse/movement', {
    type: 'receipt', date: TODAY(), toWarehouseId: String(w.warehouse._id), totalAmount: 0,
    lines: lines.map(([quantity, cost]) => ({ productId: String(w.product._id), quantity, unitCost: cost, totalCost: quantity * cost })),
  })
  ok(made)
  const id = String(made.json.stockMovement.id ?? made.json.stockMovement._id)
  ok(await w.call('POST', `/warehouse/movement/${id}/confirm`, { anotherDelivery: true }))
  return id
}
const revert = async (w: Shop, id: string) => ok(await w.call('POST', `/warehouse/movement/${id}/revert`, {}))
const level = async (w: Shop, warehouse: any = w.warehouse): Promise<[number, number]> => {
  const l: any = await StockLevel.findOne({ orgId: w.org._id, productId: w.product._id, warehouseId: warehouse._id }).lean().exec()
  return [l?.quantity ?? 0, +Number(l?.avgCost ?? 0).toFixed(4)]
}
const movements = (id: string) => StockMovement.find({ invoiceId: id }).sort({ _id: 1 }).lean().exec() as Promise<any[]>
/** The stock account once every movement has its entry, with what the shop started at; every entry balances. */
async function books(w: Shop): Promise<number> {
  for (const m of await StockMovement.find({ orgId: w.org._id, status: 'completed' }).sort({ _id: 1 }).lean()) await postMovementValuation({ orgId: w.orgId, movementId: String(m._id) })
  let sum = w.start
  for (const e of await JournalEntry.find({ orgId: w.org._id }).lean<any[]>()) {
    expect(Math.abs(e.lines.reduce((s: number, l: any) => s + l.debit - l.credit, 0))).toBeLessThan(0.005)
    for (const l of e.lines) {
      expect(Math.min(l.debit, l.credit)).toBeGreaterThanOrEqual(0)
      if (String(l.accountId) === INV) sum += l.debit - l.credit
    }
  }
  return cents(sum)
}
const stock = async (w: Shop) => cents((await StockLevel.find({ orgId: w.org._id }).lean<any[]>()).reduce((s, l) => s + l.quantity * l.avgCost, 0))
const same = async (w: Shop) => expect(Math.abs(await books(w) - await stock(w))).toBeLessThan(0.02)

describe('a line below zero on a sale (#1826)', () => {
  it('⚠ brings its goods back at the average that stands, and the entry with them', async () => {
    for (const lines of [[-20], [-50], [30, -20], [-20, 30]]) {
      const w = await shop(100)
      const id = await sale(w, ...lines.map(q => ln(w, q, 10)))
      const net = lines.reduce((s, q) => s + q, 0)
      expect([lines, await level(w)]).toEqual([lines, [100 - net, 2]])
      expect([lines, await books(w)]).toEqual([lines, (100 - net) * 2])
      const back = (await movements(id))[0].lines.find((l: any) => l.quantity < 0)
      expect([back.unitCost, back.resolvedUnitCost, back.costingMethod]).toEqual([10, 2, 'wac'])
      await clean()
    }
  })

  it('⚠ at what the article was last sold out at, where a bill moved the average since', async () => {
    const w = await shop(120)
    await sale(w, ln(w, 20, 10))
    await bill(w, ln(w, 100, 3))
    expect(await level(w)).toEqual([200, 2.5])
    await sale(w, ln(w, -20, 10))
    // As if the 20 had never left: 120 at 2.00 and 100 at 3.00.
    expect(await level(w)).toEqual([220, 2.4545])
    await same(w)
  })

  it('⚠ never at what a voided bill took out, nor at what a voided sale did', async () => {
    const w = await shop(100)
    await voidIt(w, await bill(w, ln(w, 10, 30)))
    await sale(w, ln(w, -20, 10))
    expect(await level(w)).toEqual([120, 2])
    await same(w)
  })

  it('from another warehouse of the same document: at what that one took them out at', async () => {
    const w = await shop(100)
    await StockLevel.create({ orgId: w.org._id, productId: w.product._id, warehouseId: w.second._id, quantity: 10, availableQuantity: 10, reservedQuantity: 0, avgCost: 5 } as any)
    w.start += 50
    const to = { warehouseId: String(w.second._id) }
    await sale(w, ln(w, -10, 10, to), ln(w, 10, 10))
    expect([await level(w), await level(w, w.second)]).toEqual([[90, 2], [20, 3.5]])
    await same(w)
  })

  it('⚠ on an empty shelf and below zero: the average that stands there, else what the article is bought at', async () => {
    for (const [there, average, bought, right] of [[0, 2, 3, 2], [-5, 2, 3, 2], [0, 0, 3, 3], [10, 0, 0, 0]] as const) {
      const w = await shop(there, average, { purchasePrice: bought })
      const id = await sale(w, ln(w, -20, 10))
      expect([there, average, await level(w)]).toEqual([there, average, [there + 20, right]])
      await same(w)
      await voidIt(w, id)
      expect([there, average, await level(w)]).toEqual([there, average, [there, right]])
      await clean()
    }
  })

  it('⚠ voided, the goods leave at what they came back at', async () => {
    const w = await shop(120)
    await sale(w, ln(w, 20, 10))
    await bill(w, ln(w, 100, 3))
    const id = await sale(w, ln(w, -20, 10))
    await voidIt(w, id)
    expect(await level(w)).toEqual([200, 2.5])
    expect(await books(w)).toBe(500)
  })

  it('⚠ voided from a shelf that holds less than went back: what comes in goes first, and no value is lost', async () => {
    const w = await shop(100)
    const id = await sale(w, ln(w, -20, 10), ln(w, 30, 10))
    await sale(w, ln(w, 85, 10))
    await bill(w, ln(w, 5, 10))
    expect(await level(w)).toEqual([10, 6])
    await voidIt(w, id)
    expect(await level(w)).toEqual([20, 4])
    await same(w)
  })

  it('⚠ by an edit of an issued invoice, and an edit of another line moves nothing', async () => {
    const w = await shop(120)
    await sale(w, ln(w, 20, 10))
    await bill(w, ln(w, 100, 3))
    const other = await createTestProduct(w.org._id, { name: 'Гайка', sku: 'Гайка' } as any)
    const its = (q: number) => ln(w, q, 1, { productId: String(other._id), description: 'Гайка' })
    const id = await sale(w, its(1))
    await put(w, id, [its(1), ln(w, -20, 10)])
    expect(await level(w)).toEqual([220, 2.4545])
    // A sale since at another cost, and the document saved again for its other line.
    await sale(w, ln(w, 20, 10))
    await put(w, id, [its(2), ln(w, -20, 10)])
    expect(await level(w)).toEqual([200, 2.4545])
    await put(w, id, [its(2)])
    expect((await level(w))[0]).toBe(180)
    expect((await level(w))[1]).toBeCloseTo((200 * (540 / 220) - 40) / 180, 3)
  })

  it('a till day and a dispatch the import books', async () => {
    const w = await shop(100)
    const id = await sale(w, ln(w, 1, 10))
    const day: any = await Invoice.findById(id).lean()
    const { _id, ...rest } = day
    const made = await Invoice.create({ ...rest, invoiceNumber: 'CRS-1', type: 'cash_sale', lines: day.lines.map((l: any) => ({ ...l, quantity: -20 })) })
    await createInvoiceStockMovement({ ...(made.toObject() as any), id: String(made._id), orgId: w.orgId }, String(w.user._id), undefined, { allowNegative: true })
    expect(await level(w)).toEqual([119, 2])
    const m = await createNumberedMovement(getRepos(), w.orgId, {
      type: 'dispatch', status: 'draft', date: new Date(), fromWarehouseId: String(w.warehouse._id), createdBy: String(w.user._id), totalAmount: -10,
      lines: [{ productId: String(w.product._id), quantity: -1, unitCost: 10, totalCost: -10 }],
    } as any)
    await confirmMovement(String(m.id))
    expect(await level(w)).toEqual([120, 2])
    await same(w)
  })

  it('⚠ one booked before this says no cost: taken back, it moves no average, nor what was sold beside it', async () => {
    for (const how of ['void', 'edit'] as const) {
      const w = await shop(100)
      const id = await sale(w, ln(w, 30, 10), ln(w, -20, 10))
      const m: any = (await movements(id))[0]
      await StockMovement.updateOne({ _id: m._id }, { $set: { 'lines.1.resolvedUnitCost': 10 }, $unset: { 'lines.1.costingMethod': 1 } })
      if (how === 'void') await voidIt(w, id)
      else await put(w, id, [ln(w, 10, 10)])
      expect([how, await level(w)]).toEqual([how, [how === 'void' ? 100 : 90, 2]])
      await clean()
    }
  })
})

describe('goods taken back after their value was sold (#1827)', () => {
  for (const at of ['at once', 'after the void']) it(`⚠ a voided bill, its entry made ${at}: they leave at the average, and the books hold what the shelf does`, async () => {
    postAtOnce = at === 'at once'
    // [sold, the bill's lines, the average after the void]
    for (const [sold, lines, average] of [
      [50, [[10, 30]], 4.5455], [79, [[100, 3]], 0.119], [90, [[100, 3]], 2.5], [85, [[90, 0.1], [10, 30]], 2.545], [85, [[10, 30], [90, 0.1]], 2.545],
      [100, [[10, 30]], 4.5455], [105, [[10, 30]], 4.5455], [500, [[400, 0.5]], 0.8],
    ] as Array<[number, Array<[number, number]>, number]>) {
      const w = await shop(100)
      const id = await bill(w, ...lines.map(([q, p]) => ln(w, q, p)))
      await sale(w, ln(w, sold, 10))
      await voidIt(w, id)
      const [quantity, avg] = await level(w)
      expect([sold, lines, quantity, avg]).toEqual([sold, lines, 100 - sold, average])
      await same(w)
      const [first, mirror] = await movements(id)
      expect([String(first.reversedBy), String(mirror.reversalOf)]).toEqual([String(mirror._id), String(first._id)])
      await clean()
    }
    postAtOnce = true
  })

  it('⚠ a reverted receipt, of one line and of two', async () => {
    for (const [sold, lines, average] of [[50, [[10, 30]], 4.5455], [10, [[10, 30]], 1.7172], [85, [[90, 0.1], [10, 30]], 2.545], [85, [[10, 30], [90, 0.1]], 2.545]] as Array<[number, Array<[number, number]>, number]>) {
      const w = await shop(100)
      const id = await receipt(w, ...lines)
      await sale(w, ln(w, sold, 10))
      await revert(w, id)
      expect([sold, lines, await level(w)]).toEqual([sold, lines, [100 - sold, average]])
      await same(w)
      await clean()
    }
  })

  it('⚠ a reverted receipt states its own price, and the purchases come to nothing', async () => {
    for (const sold of [10, 50]) {
      const w = await shop(100)
      const id = await receipt(w, [10, 30])
      await sale(w, ln(w, sold, 10))
      await revert(w, id)
      const report = reportById('warehouse-operations')!
      const rows = await report.handler!({ orgId: w.orgId, params: validateParams(report, { period: { preset: 'custom', from: TODAY(), to: TODAY() }, operation: 'purchases' }) } as any) as any
      const all = (Array.isArray(rows) ? rows : rows.rows) as any[]
      expect([sold, all.reduce((n, r) => n + r.value, 0), (await buildDailyDigest(w.orgId, TODAY())).materials.loaded.totalValue]).toEqual([sold, 0, 0])
      await same(w)
      await clean()
    }
  })

  it('⚠ two lines of one article on an empty shelf, partly sold: taken back below zero, no line is left in the average', async () => {
    for (const lines of [[[10, 1], [10, 30]], [[10, 30], [10, 1]]] as Array<Array<[number, number]>>) {
      const w = await shop(0)
      const id = await receipt(w, ...lines)
      await sale(w, ln(w, 5, 10))
      await revert(w, id)
      expect([lines, await level(w)]).toEqual([lines, [-5, 15.5]])
      await same(w)
      await clean()
    }
  })

  it('⚠ a bill whose goods were edited: the books keep no more apart than they were', async () => {
    const w = await shop(100)
    const id = await bill(w, ln(w, 10, 3))
    await books(w)
    await put(w, id, [ln(w, 10, 30)])
    await sale(w, ln(w, 50, 10))
    await voidIt(w, id)
    expect(await level(w)).toEqual([50, 4.5455])
    await same(w)
  })

  it('⚠ a receipt by hand reverted on an empty shelf gives the average back', async () => {
    for (const there of [0, -5]) {
      const w = await shop(there)
      // Without accounts: a receipt with its entry is not edited.
      await Org.updateOne({ _id: w.org._id }, { $unset: { 'settings.inventory.defaultInventoryAccountId': 1 } })
      const id = await receipt(w, [10, 30])
      await revert(w, id)
      expect([there, await level(w)]).toEqual([there, [there, 2]])
      const again = await receipt(w, [10, 30])
      ok(await w.call('PUT', `/warehouse/movement/${again}`, { type: 'receipt', date: TODAY(), toWarehouseId: String(w.warehouse._id), revision: 0, totalAmount: 0, lines: [{ productId: String(w.product._id), quantity: 10, unitCost: 3, totalCost: 30 }] }))
      expect((await level(w))[1]).toBe(3)
      await revert(w, again)
      expect([there, await level(w)]).toEqual([there, [there, 2]])
      await clean()
    }
  })

  it('⚠ a receipt by hand at the average it found still states its cost to a removal in Files', async () => {
    const w = await shop(10, 20)
    const from = Date.now() - 1000
    await receipt(w, [10, 20])
    const since = await cameSince(w.orgId, w.warehouse._id, new Map([[String(w.product._id), from]]), [])
    expect(since.get(String(w.product._id))).toEqual({ any: true, receipt: true })
  })

  it('⚠ a bill voided counts neither as sold nor as delivered', async () => {
    for (const marked of [true, false]) {
      const w = await shop(100)
      await sale(w, ln(w, 5, 10))
      await bill(w, ln(w, 7, 3))
      const id = await bill(w, ln(w, 10, 30))
      await voidIt(w, id)
      // As one voided before #1822 stands: its goods went out by a dispatch that names nothing.
      if (!marked) await StockMovement.updateMany({ invoiceId: id }, { $unset: { reversalOf: 1, reversedBy: 1 } })
      const run = async (report: string, params: Record<string, unknown>) => (await reportById(report)!.handler!({ orgId: w.orgId, params: validateParams(reportById(report)!, { period: { preset: 'custom', from: TODAY(), to: TODAY() }, ...params }), output: 'table' } as any)).rows as any[]
      const of = (rows: any[], ...keys: string[]) => rows.map(r => keys.map(k => r[k]))
      expect(of(await run('warehouse-operations', { operation: 'sales' }), 'quantity', 'value', 'cost')).toEqual([[5, 50, 10]])
      expect(of(await run('warehouse-operations', { operation: 'purchases' }), 'quantity', 'value')).toEqual([[7, 21]])
      expect((await run('profitability', { groupBy: ['product'] })).map(r => [r.quantity, r.revenue, r.cost])).toEqual([[5, 50, 10]])
      const digest = await buildDailyDigest(w.orgId, TODAY())
      expect([digest.materials.sold.totalValue, digest.materials.loaded.totalValue]).toEqual([50, 21])
      await clean()
    }
  })
})

/**
 * Orders drawn at random, against a plain model of one shelf: what comes in is weighed in, what leaves leaves at the average,
 * what is taken back takes its own cost with it, or the average where goods left since and no value would remain.
 */
describe('random orders against a plain model (#1826, #1827)', () => {
  const rng = (seed: number) => () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  interface Act { kind: 'bill' | 'receipt' | 'sale'; id: string; net: number; worth: number; lines: Array<[number, number]>; gone?: boolean }
  const seeds = Number(process.env.RANDOM_ORDERS ?? 8), from = Number(process.env.RANDOM_FROM ?? 1000)

  it('⚠ quantity, average and books, step by step', async () => {
    const seen = { steps: 0, back: 0, backMoved: 0, undone: 0, dry: 0 }
    const out: unknown[] = []
    for (let seed = from; seed < from + seeds; seed++) {
      const random = rng(seed), pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)]!
      const w = await shop(100)
      let q = 100, a = 2, ledger = 200
      const acts: Act[] = [], told: string[] = []
      const comes = (n: number, c: number) => { a = q > 0 ? (q * a + n * c) / (q + n) : c; q += n; ledger += n * c }
      for (let step = 0; step < 14; step++) {
        const open = acts.filter(x => !x.gone)
        const kind = process.env.RANDOM_ORDINARY ? pick(['bill', 'bill', 'receipt', 'sale', 'sale'] as const) : pick(['bill', 'receipt', 'sale', 'sale', 'back', 'back', 'undo', 'undo', 'undo'] as const)
        if (kind === 'undo') {
          if (!open.length) continue
          const x = pick(open)
          await (x.kind === 'receipt' ? revert(w, x.id) : voidIt(w, x.id))
          x.gone = true
          seen.undone++
          told.push(`undo ${x.kind} ${JSON.stringify(x.lines)}`)
          if (x.kind === 'sale') for (const [n, c] of [...x.lines].sort((m, o) => o[0] - m[0])) {
            if (n > 0) comes(n, c)
            else {
              const left = q + n, worth = q * a + n * c
              const dry = x.net > 0 && (q - x.net <= 1e-6 || q * a - x.worth <= 1e-6)
              if (dry) { ledger += n * a; seen.dry++ } else { if (left > 0 && worth > 0) a = worth / left; ledger += n * c }
              q = left
            }
          }
          else {
            const since = acts.slice(acts.indexOf(x) + 1).some(s => !s.gone && s.kind === 'sale' && s.lines.some(l => l[0] > 0))
            const left = q - x.net, worth = q * a - x.worth
            if ((left <= 1e-6 || worth <= 1e-6) && since && Math.abs(x.net * a - x.worth) > 1e-6) { ledger -= x.net * a; seen.dry++ } else { if (left > 1e-6 && worth > 1e-6) a = worth / left; ledger -= x.worth }
            q = left
          }
        } else if (kind === 'bill' || kind === 'receipt') {
          const lines = Array.from({ length: 1 + Math.floor(random() * 2) }, () => [1 + Math.floor(random() * 60), pick([0.1, 0.5, 1.7, 2, 3, 30])] as [number, number])
          const id = kind === 'bill' ? await bill(w, ...lines.map(([n, p]) => ln(w, n, p))) : await receipt(w, ...lines)
          if (kind === 'receipt') await books(w)
          for (const [n, p] of lines) comes(n, p)
          acts.push({ kind, id, lines, net: lines.reduce((s, l) => s + l[0], 0), worth: lines.reduce((s, l) => s + l[0] * l[1], 0) })
          told.push(`${kind} ${JSON.stringify(lines)}`)
        } else {
          // Never to 0 or below: there a level holds no value, and the single cases above say what happens.
          const n = 1 + Math.floor(random() * Math.max(1, q * 0.9 - 1))
          if (n >= q) continue
          const quantities = kind === 'sale' ? [n] : pick([[-n], [-n, Math.ceil(n / 2)], [n, -Math.ceil(n / 3)]])
          const sold = [...acts].reverse().find(x => !x.gone && x.kind === 'sale' && x.lines.some(l => l[0] > 0))
          const c = quantities.some(m => m > 0) ? a : sold?.lines.find(l => l[0] > 0)?.[1] ?? a
          const id = await sale(w, ...quantities.map(m => ln(w, m, 10)))
          if (kind === 'back') { seen.back++; if (Math.abs(c - a) > 1e-6) seen.backMoved++ }
          for (const m of quantities) if (m < 0) comes(-m, c); else { ledger -= m * a; q -= m }
          const lines = quantities.map(m => [m, m < 0 ? c : a] as [number, number])
          acts.push({ kind: 'sale', id, lines, net: -quantities.reduce((s, m) => s + m, 0), worth: -lines.reduce((s, l) => s + l[0] * l[1], 0) })
          told.push(`sale ${JSON.stringify(quantities)}`)
        }
        seen.steps++
        const at = `${seed}/${step}: ${told.join('; ')}`
        const [quantity, average] = await level(w), booked = await books(w)
        out.push([seed, step, quantity, average, booked])
        expect([at, quantity]).toEqual([at, q])
        if (q <= 0) break
        expect([at, Math.abs(average - a) < 1e-3 * Math.max(1, a)]).toEqual([at, true])
        // A cent for the rounding of each entry.
        expect([at, booked, cents(ledger), Math.abs(booked - ledger) < 0.02 * (step + 2)]).toEqual([at, booked, cents(ledger), true])
        expect([at, Math.abs(booked - await stock(w)) < 0.02 * (step + 2)]).toEqual([at, true])
      }
      await clean()
    }
    if (process.env.RANDOM_OUT) await Bun.write(process.env.RANDOM_OUT, JSON.stringify({ seen, out }))
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(process.env.RANDOM_ORDINARY ? -1 : 0)
  }, 1_200_000)
})
