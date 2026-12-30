import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import type { Elysia } from 'elysia'
import { lineNet } from 'config/pos-totals'
import { FiscalPeriod, FiscalYear, Invoice, JournalEntry, Org, PostingJob, Product, StockLevel, StockMovement } from 'db/models'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { voidJournalEntry } from 'services/biz/accounting.service'
import { runPosting } from 'services/biz/postings/posting.service'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { createTestContact } from '../helpers/factories'
import { TODAY, line } from '../helpers/receipt-world'
import { forgetDevices, tillApp, tillWorld, type TillWorld } from '../helpers/till-world'

/**
 * #1841, point 1: what received goods cost, corrected after their stock entry was made: the stock account follows the
 * shelf by an entry for the difference, the same for a bill and for a receipt typed by hand.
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
type Kind = 'bill' | 'hand'
const KINDS: Kind[] = ['bill', 'hand']

interface Shop extends TillWorld { supplier: any; customer: any; start: number }
interface Set { stock?: number; average?: number; accounts?: boolean; autoPost?: boolean }
async function shop({ stock = 0, average = 2, accounts = true, autoPost = true }: Set = {}): Promise<Shop> {
  const w = await tillWorld(app, { device: false, stock })
  await Org.updateOne({ _id: w.org._id }, { $set: {
    ...(accounts ? { 'settings.inventory.defaultInventoryAccountId': INV, 'settings.inventory.defaultCOGSAccountId': COGS } : {}),
    'settings.inventory.autoPostJournalEntries': autoPost, 'settings.inventory.allowNegativeStock': true,
  } })
  await StockLevel.updateOne({ orgId: w.org._id, productId: w.product._id }, { $set: { avgCost: average } })
  await Product.updateOne({ _id: w.product._id }, { $set: { purchasePrice: 0 } })
  return {
    ...w, start: stock * average,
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
const ok = (r: { status: number; json: any }) => expect([r.status, r.json?.message]).toEqual([200, undefined])
/** Every posting that is owed, made now, as the event after the commit does. */
async function settle(w: Shop) {
  for (const j of await PostingJob.find({ orgId: w.org._id, state: { $ne: 'done' } }).sort({ _id: 1 }).lean<any[]>()) expect(await runPosting(w.orgId, j.postingKey, { force: true })).toBe('done')
}
async function issue(w: Shop, direction: 'incoming' | 'outgoing', lines: any[], extra: Record<string, unknown> = {}): Promise<string> {
  const incoming = direction === 'incoming'
  const made = await w.call('POST', '/invoices', {
    type: 'invoice', direction, contactId: String((incoming ? w.supplier : w.customer)._id), issueDate: TODAY(), dueDate: TODAY(), currency: 'EUR', paymentMethod: 'bank_transfer', ...header(lines), ...extra,
  })
  ok(made)
  const id = String(made.json.invoice.id)
  ok(await w.call('POST', `/invoices/${id}/${incoming ? 'receive' : 'send'}`, { acknowledgeOverlap: true }))
  return id
}
const handLines = (w: Shop, lines: Array<[number, number]>) => lines.map(([quantity, cost]) => ({ productId: String(w.product._id), quantity, unitCost: cost, totalCost: quantity * cost }))
/** Goods received at a price, by a bill or by hand; what corrects them, and what takes them back. */
async function receive(w: Shop, kind: Kind, lines: Array<[number, number]>, date = TODAY()) {
  if (kind === 'bill') {
    const id = await issue(w, 'incoming', lines.map(([q, p]) => ln(w, q, p)))
    const m: any = await StockMovement.findOne({ invoiceId: id }).lean()
    return {
      id: String(m._id),
      correct: (...now: Array<[number, number]>) => w.call('PUT', `/invoices/${id}`, header(now.map(([q, p]) => ln(w, q, p)))),
      undo: () => w.call('POST', `/invoices/${id}/void`, {}),
    }
  }
  const made = await w.call('POST', '/warehouse/movement', { type: 'receipt', date, toWarehouseId: String(w.warehouse._id), totalAmount: 0, lines: handLines(w, lines) })
  ok(made)
  const id = String(made.json.stockMovement.id ?? made.json.stockMovement._id)
  ok(await w.call('POST', `/warehouse/movement/${id}/confirm`, { anotherDelivery: true }))
  return {
    id,
    correct: (...now: Array<[number, number]>) => w.call('PUT', `/warehouse/movement/${id}`, { lines: handLines(w, now) }),
    undo: () => w.call('POST', `/warehouse/movement/${id}/revert`, {}),
  }
}
const level = async (w: Shop): Promise<[number, number]> => {
  const l: any = await StockLevel.findOne({ orgId: w.org._id, productId: w.product._id, warehouseId: w.warehouse._id }).lean()
  return [l?.quantity ?? 0, +Number(l?.avgCost ?? 0).toFixed(4)]
}
const entries = (w: Shop) => JournalEntry.find({ orgId: w.org._id }).sort({ _id: 1 }).lean<any[]>()
/** The stock account with what the shop started at, drafts counted as if posted; every entry balances. */
async function account(w: Shop): Promise<number> {
  let sum = w.start
  for (const e of await entries(w)) {
    if (e.status === 'voided') continue
    expect(cents(e.lines.reduce((s: number, l: any) => s + l.debit - l.credit, 0))).toBe(0)
    for (const l of e.lines) {
      expect(Math.min(l.debit, l.credit)).toBe(0)
      expect(Math.max(l.debit, l.credit)).toBeGreaterThan(0)
      if (String(l.accountId) === INV) sum += l.debit - l.credit
    }
  }
  return cents(sum)
}
const shelf = async (w: Shop) => cents((await StockLevel.find({ orgId: w.org._id }).lean<any[]>()).reduce((s, l) => s + l.quantity * l.avgCost, 0))
const closeMonth = (w: Shop) => FiscalPeriod.updateMany({ orgId: w.org._id }, { $set: { status: 'closed' } }).exec()

/** `ends`: the level, the stock account, the shelf, and every entry by what it is in (posted, a draft) and its amount. */
interface Row { it: string; set?: Set; before: Array<[number, number]>; sold?: number; owed?: boolean; soldFirst?: number; to: Array<Array<[number, number]>>; undo?: boolean; ends: unknown[] }
const ROWS: Row[] = [
  { it: 'price down, nothing sold', set: { stock: 100 }, before: [[10, 30]], to: [[[10, 3]]], ends: ['110@2.0909', 230, 230, 'p300 p270'] },
  { it: 'price up, nothing sold', set: { stock: 100 }, before: [[10, 3]], to: [[[10, 30]]], ends: ['110@4.5455', 500, 500, 'p30 p270'] },
  { it: 'part sold, other stock beside it', set: { stock: 100 }, before: [[100, 3]], sold: 50, to: [[[100, 1]]], ends: ['150@1.1667', 175, 175, 'p300 p125 p200'] },
  { it: 'part sold, nothing beside it', before: [[100, 3]], sold: 40, to: [[[100, 1]]], ends: ['60@1', 60, 60, 'p300 p120 p120'] },
  { it: 'all sold since', before: [[100, 3]], sold: 100, to: [[[100, 1]]], ends: ['0@1', 0, 0, 'p300 p300'] },
  // 5 apart, as if it had come in at 3 from the start: the level below zero took the 5 sold at 2 for 3 (`moveLevel`).
  { it: 'sold before it arrived', set: { stock: 0 }, soldFirst: 5, before: [[10, 30]], to: [[[10, 3]]], ends: ['5@3', 20, 15, 'p10 p300 p270'] },
  { it: 'entry a draft', set: { stock: 100, autoPost: false }, before: [[10, 30]], to: [[[10, 3]]], ends: ['110@2.0909', 230, 230, 'd300 d270'] },
  { it: 'entry owed', set: { stock: 100 }, before: [[10, 30]], owed: true, to: [[[10, 3]]], ends: ['110@2.0909', 230, 230, 'p300 p270'] },
  { it: 'came in at 0, priced later', set: { stock: 100 }, before: [[10, 0.0001]], to: [[[10, 3]]], ends: ['110@2.0909', 230, 230, 'p30'] },
  { it: 'edited twice', set: { stock: 100 }, before: [[10, 30]], to: [[[10, 3]], [[10, 4.555]]], ends: ['110@2.2323', 245.55, 245.55, 'p300 p270 p15.55'] },
  { it: 'voided after the edit', set: { stock: 100 }, before: [[10, 30]], to: [[[10, 3]]], undo: true, ends: ['100@2', 200, 200, 'p300 p270 p270 p300'] },
  { it: 'all sold, then voided after the edit', before: [[100, 3]], sold: 100, to: [[[100, 1]]], undo: true, ends: ['-100@1', -100, -100, 'p300 p300 p100'] },
]

/** The story of one row: what the account and the shelf say at its end, and the answers of its edits. */
async function told(kind: Kind, row: Row) {
  const w = await shop(row.set)
  if (row.soldFirst) { await issue(w, 'outgoing', [ln(w, row.soldFirst, 10)]); await settle(w) }
  const r = await receive(w, kind, row.before)
  if (!row.owed) await settle(w)
  if (row.sold) { await issue(w, 'outgoing', [ln(w, row.sold, 10)]); await settle(w) }
  for (const to of row.to) ok(await r.correct(...to))
  await settle(w)
  if (row.undo) { ok(await r.undo()); await settle(w) }
  return { w, id: r.id, ends: [(await level(w)).join('@'), await account(w), await shelf(w), (await entries(w)).map(e => e.status[0] + e.totalDebit).join(' ')] }
}

describe('a price corrected after the stock entry was made (#1841)', () => {
  for (const kind of KINDS) for (const row of ROWS) {
    it(`⚠ ${kind}: ${row.it}`, async () => {
      const { ends } = await told(kind, row)
      expect(ends).toEqual(row.ends)
    })
  }

  it('⚠ an organization without stock accounts gets no entry, and its movement keeps not a byte of this', async () => {
    for (const kind of KINDS) {
      const { w, id } = await told(kind, { it: '', set: { stock: 100, accounts: false }, before: [[10, 30]], sold: 105, to: [[[10, 3]], [[12, 3]]], undo: true, ends: [] })
      expect([await JournalEntry.countDocuments({}), await PostingJob.countDocuments({})]).toEqual([0, 0])
      const m: any = await StockMovement.findById(id).select('+correctedBeyond').lean()
      expect([m.correctedBeyond, m.journalEntryId, m.revision]).toEqual([undefined, undefined, 2])
      expect((await level(w))[0]).toBe(-5)
      await clean()
    }
  })

  it('⚠ an entry and a shelf that stood apart before stay so, by as much; a save that changes nothing books nothing', async () => {
    for (const kind of KINDS) {
      const w = await shop({ stock: 100 })
      const r = await receive(w, kind, [[10, 30]])
      await settle(w)
      // As one corrected before this left it: the shelf at 30, the entry at 50.
      await JournalEntry.updateMany({ orgId: w.org._id }, { $set: { 'lines.0.debit': 500, 'lines.1.credit': 500, totalDebit: 500, totalCredit: 500 } })
      expect(await account(w) - await shelf(w)).toBe(200)
      ok(await r.correct([10, 30]))
      expect((await entries(w)).length).toBe(1)
      ok(await r.correct([10, 3]))
      expect([(await entries(w)).length, await account(w) - await shelf(w)]).toEqual([2, 200])
      await clean()
    }
  })

  it('⚠ the books of its day closed: the difference is booked today, and the entry stays; today closed too, the edit is refused and nothing moved', async () => {
    for (const kind of KINDS) {
      const w = await shop({ stock: 100 })
      const r = await receive(w, kind, [[10, 30]])
      await settle(w)
      const long = new Date(Date.now() - 400 * 86_400_000)
      await JournalEntry.updateMany({ orgId: w.org._id }, { $set: { date: long } })
      await FiscalYear.create({ orgId: w.org._id, name: 'Old', startDate: new Date(long.getTime() - 86_400_000 * 40), endDate: new Date(long.getTime() + 86_400_000 * 10), status: 'closed' } as any)
      ok(await r.correct([10, 3]))
      const [first, second] = await entries(w)
      expect([first.date, first.totalDebit, second.status, second.totalDebit, second.heldBack]).toEqual([long, 300, 'posted', 270, undefined])
      expect(second.date.toISOString().slice(0, 10)).toBe(TODAY())
      expect(second.postingKey).toBe(`corrected:${first._id}:1`)
      await closeMonth(w)
      const was = [await level(w), await account(w), (await entries(w)).length]
      const a = await r.correct([10, 5])
      expect([a.status, a.json?.code, a.json?.day]).toEqual([409, 'edit_entry_closed', long.toISOString().slice(0, 10)])
      expect([await level(w), await account(w), (await entries(w)).length]).toEqual(was)
      if (kind === 'bill') expect((await Invoice.findOne({ orgId: w.org._id }).lean<any>()).lines[0].unitPrice).toBe(3)
      // What moves no cost is taken.
      ok(await r.correct([10, 3]))
      await clean()
    }
  })

  it('⚠ an entry held for its closed books holds its correction with it', async () => {
    for (const kind of KINDS) {
      const w = await shop({ stock: 100 })
      const r = await receive(w, kind, [[10, 30]])
      await issue(w, 'outgoing', [ln(w, 1, 10)])
      await settle(w)
      const its: any = (await entries(w)).find(e => String(e.sourceId) === r.id)
      await JournalEntry.updateOne({ _id: its._id }, { $set: { status: 'draft', heldBack: { code: 'period_closed', reason: 'x', at: new Date() } } })
      await closeMonth(w)
      ok(await r.correct([10, 3]))
      const last: any = (await entries(w)).at(-1)
      expect([last.status, last.heldBack.code, String(last.heldBack.originalId), last.totalDebit]).toEqual(['draft', 'original_held', String(its._id), 270])
      await clean()
    }
  })

  it('⚠ its entry voided by hand takes the corrections with it, and their reversals; the goods are corrected without an entry from then on', async () => {
    const w = await shop({ stock: 100 })
    const r = await receive(w, 'hand', [[10, 30]])
    await settle(w)
    ok(await r.correct([10, 3]))
    ok(await r.correct([10, 4]))
    const [first] = await entries(w)
    await voidJournalEntry(String(first._id))
    expect((await entries(w)).map(e => e.status)).toEqual(['voided', 'voided', 'voided'])
    ok(await r.correct([10, 5]))
    expect((await entries(w)).length).toBe(3)
    await clean()

    const v = await shop({ stock: 100 })
    const b = await receive(v, 'bill', [[10, 30]])
    await settle(v)
    ok(await b.correct([10, 3]))
    ok(await b.undo())
    await settle(v)
    expect((await entries(v)).map(e => e.status)).toEqual(['posted', 'posted', 'posted', 'posted'])
    await voidJournalEntry(String((await entries(v))[0]._id))
    expect((await entries(v)).map(e => e.status)).toEqual(['voided', 'voided', 'voided', 'voided'])
  })

  it('⚠ no accounts to book on: said before the edit; an entry of two lines says them itself', async () => {
    for (const kind of KINDS) {
      const w = await shop({ stock: 100 })
      const r = await receive(w, kind, [[10, 30]])
      await settle(w)
      await Org.updateOne({ _id: w.org._id }, { $unset: { 'settings.inventory.defaultInventoryAccountId': 1, 'settings.inventory.defaultCOGSAccountId': 1 } })
      ok(await r.correct([10, 3]))
      expect(await account(w)).toBe(230)
      const [first] = await entries(w)
      await JournalEntry.updateOne({ _id: first._id }, { $set: { lines: [first.lines[0], ...[100, 200].map(credit => ({ ...first.lines[1], credit, baseCredit: credit }))] } })
      const a = await r.correct([10, 5])
      expect([a.status, a.json?.code, a.json?.entryNumber]).toEqual([409, 'edit_entry_accounts', first.entryNumber])
      expect([await level(w), await account(w)]).toEqual([[110, 2.0909], 230])
      await clean()
    }
  })

  it('⚠ a bill in dollars: its rate corrected, and a discount given, move the entry with the shelf', async () => {
    const w = await shop({ stock: 100 })
    const id = await issue(w, 'incoming', [ln(w, 10, 30)], { currency: 'USD', exchangeRate: 0.9 })
    await settle(w)
    expect([await account(w), await shelf(w)]).toEqual([470, 470])
    ok(await w.call('PUT', `/invoices/${id}`, { ...header([ln(w, 10, 30)]), currency: 'USD', exchangeRate: 0.8 }))
    expect([await account(w), await shelf(w)]).toEqual([440, 440])
    ok(await w.call('PUT', `/invoices/${id}`, { ...header([ln(w, 10, 20)]), currency: 'USD', exchangeRate: 0.8 }))
    expect([await account(w), await shelf(w)]).toEqual([360, 360])
    const half = { lines: [ln(w, 10, 20, { discount: 50, taxAmount: 20, lineTotal: 120 })], subtotal: 200, discountTotal: 100, taxTotal: 20, total: 120 }
    ok(await w.call('PUT', `/invoices/${id}`, { ...half, currency: 'USD', exchangeRate: 0.8 }))
    expect([await account(w), await shelf(w)]).toEqual([280, 280])
  })

  it('by hand: the day of an entry stays, and other movements with an entry are refused as before', async () => {
    const w = await shop({ stock: 100 })
    const r = await receive(w, 'hand', [[10, 30]])
    await settle(w)
    const other = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
    const a = await w.call('PUT', `/warehouse/movement/${r.id}`, { date: other, lines: handLines(w, [[10, 3]]) })
    expect([a.status, a.json?.code === 'date_leaves_number_year' || a.json?.code]).toEqual([a.status, a.json?.code === 'date_leaves_number_year' ? true : 'edit_entry_day'])
    expect(await account(w)).toBe(500)
    ok(await w.call('PUT', `/warehouse/movement/${r.id}`, { date: TODAY(), lines: handLines(w, [[10, 3]]) }))
    expect(await account(w)).toBe(230)
    // In no answer: it is a cost.
    expect(JSON.stringify((await w.call('GET', `/warehouse/movement/${r.id}`)).json)).not.toContain('correctedBeyond')
  })

  it('⚠ in any order of receipts, corrections, sales and voids, the account follows the shelf', async () => {
    let seed = 1841
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
    for (let run = 0; run < 4; run++) {
      const w = await shop({ stock: 50 })
      const live: Array<Awaited<ReturnType<typeof receive>> & { q: number }> = []
      let held = 50
      for (let step = 0; step < 22; step++) {
        const what = rnd(10), price = (1 + rnd(3000)) / 100
        if (what < 3 || !live.length) {
          const q = 1 + rnd(40)
          live.push({ ...await receive(w, KINDS[rnd(2)]!, [[q, price]]), q })
          held += q
        } else if (what < 6) {
          const r = live[rnd(live.length)]!, q = held - r.q > 0 && rnd(2) ? 1 + rnd(40) : r.q
          if (held - r.q + q < 0) continue
          ok(await r.correct([q, price]))
          held += q - r.q
          r.q = q
        } else if (what < 9) {
          if (held < 2) continue
          const q = 1 + rnd(held)
          await issue(w, 'outgoing', [ln(w, q, 10)])
          held -= q
        } else {
          const at = rnd(live.length), r = live[at]!
          if (held < r.q) continue
          ok(await r.undo())
          held -= r.q
          live.splice(at, 1)
        }
        if (rnd(3)) await settle(w)
      }
      await settle(w)
      expect((await level(w))[0]).toBe(held)
      const n = (await entries(w)).length
      expect([run, Math.abs(await account(w) - await shelf(w)) <= 0.01 * n]).toEqual([run, true])
      await clean()
    }
  }, 120_000)
})
