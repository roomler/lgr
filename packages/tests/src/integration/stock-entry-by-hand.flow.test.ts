import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import type { Elysia } from 'elysia'
import { AuditLog, FiscalPeriod, JournalEntry, PostingJob, StockMovement } from 'db/models'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { deleteDraftEntry } from 'services/biz/accounting.service'
import { heldEntries, runPosting } from 'services/biz/postings/posting.service'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { createTestWarehouse } from '../helpers/factories'
import { forgetDevices, tillApp } from '../helpers/till-world'
import { account, both, byHand, entries, held, issue, levels, listed, ok, receive, revert, settle, shelf, stockBooks, type Goods, type Received, type StockBooks } from '../helpers/stock-books-world'

/**
 * Where the stock account and the shelf moved apart by hand (#1881, #1885): goods returned by a movement without a document,
 * and the draft entry of received goods deleted by a person.
 *
 * NOTE: no `.rejects` / `.resolves` (the Bun-on-Windows deadlock in the Known Issues table).
 */

let app: Elysia
beforeAll(async () => { await setupTestDB(); app = tillApp().use(movementController) as any }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
const clean = async () => { forgetDevices(); await clearCollections() }
afterEach(clean)

const KINDS = ['bill', 'hand'] as const
const one = (quantity: number, cost: number): Goods[] => [[0, quantity, cost]]
const deleteEntry = async (w: StockBooks, at = 0) => expect(await deleteDraftEntry(w.orgId, String((await entries(w))[at]._id))).toBe(true)
const seen = async (w: StockBooks) => [...await both(w), await listed(w)]

describe('goods returned by hand (#1881)', () => {
  // 10 on the shelf at `at`, 5 returned with `typed` on the line.
  const ROWS: Array<{ it: string; at: number; typed: number; out?: boolean; ends: [number, number] }> = [
    { it: 'back at what the others cost', at: 2, typed: 2, ends: [30, 30] },
    { it: 'back at another cost', at: 2, typed: 3, ends: [35, 35] },
    { it: 'back at nothing', at: 2, typed: 0, ends: [20, 20] },
    { it: 'back beside goods that cost nothing', at: 0, typed: 3, ends: [15, 15] },
    { it: 'to the supplier, at the average whatever is typed', at: 2, typed: 3, out: true, ends: [10, 10] },
    { it: 'to the supplier, of goods that cost nothing', at: 0, typed: 3, out: true, ends: [0, 0] },
  ]
  for (const row of ROWS) {
    it(`⚠ ${row.it}: the entry books what the shelf moved by`, async () => {
      const w = await stockBooks(app)
      await byHand(w, 'receipt', one(10, row.at))
      const id = await byHand(w, 'return', one(5, row.typed), row.out)
      expect(await both(w)).toEqual(row.ends)
      if (row.at) {
        ok(await revert(w, id))
        expect(await both(w)).toEqual([20, 20])
      }
    })
  }
})

it('a return between two of our warehouses books nothing, as a transfer does (#1881)', async () => {
  const w = await stockBooks(app)
  await byHand(w, 'receipt', one(10, 2))
  const second = await createTestWarehouse(w.org._id, { name: 'Втори склад', code: 'W2' } as any)
  await byHand(w, 'return', one(5, 3), true, { toWarehouseId: String(second._id) })
  expect(await seen(w)).toEqual([20, 20, 'p20'])
})

it('⚠ a return that booked nothing, edited: what it is worth now is booked, and a revert takes it back (#1881)', async () => {
  // 10 at 2.00 in the first warehouse; the return as it was booked, then its edit.
  const EDITS: Array<{ it: string; typed: number; between?: boolean; edit: (w: StockBooks, second: string) => Record<string, unknown>; ends: number }> = [
    { it: 'in at 0, then its cost', typed: 0, edit: w => ({ lines: [{ productId: String(w.articles[0]._id), quantity: 5, unitCost: 2, totalCost: 10 }] }), ends: 30 },
    { it: 'in at 0, its quantity', typed: 0, edit: w => ({ lines: [{ productId: String(w.articles[0]._id), quantity: 4, unitCost: 0, totalCost: 0 }] }), ends: 20 },
    { it: 'between ours, then to the supplier', typed: 3, between: true, edit: () => ({ toWarehouseId: null }), ends: 10 },
    { it: 'between ours, then from a customer', typed: 3, between: true, edit: () => ({ fromWarehouseId: null }), ends: 35 },
  ]
  for (const row of EDITS) {
    const w = await stockBooks(app)
    await byHand(w, 'receipt', one(10, 2))
    const second = String((await createTestWarehouse(w.org._id, { name: 'Втори склад', code: 'W2' } as any))._id)
    const id = await byHand(w, 'return', one(5, row.typed), row.between, row.between ? { toWarehouseId: second } : {})
    expect([row.it, ...await both(w)]).toEqual([row.it, 20, 20])
    ok(await w.call('PUT', `/warehouse/movement/${id}`, row.edit(w, second)))
    // Booked by the edit itself, not by a run after it.
    expect([row.it, await account(w), await shelf(w)]).toEqual([row.it, row.ends, row.ends])
    ok(await revert(w, id))
    expect([row.it, ...await both(w)]).toEqual([row.it, 20, 20])
    await clean()
  }
})

describe('the draft entry of received goods deleted by hand (#1885)', () => {
  it('⚠ corrected, the goods get it anew once, and the banner says so, in closed books too; deleted again it stays out', async () => {
    for (const kind of KINDS) for (const autoPost of [false, true]) for (const closed of [false, true]) {
      const w = await stockBooks(app, { autoPost })
      const r = await receive(w, kind, one(10, 30))
      await settle(w)
      if (autoPost) await JournalEntry.updateMany({ orgId: w.org._id }, { $set: { status: 'draft' } })
      if (closed) await FiscalPeriod.updateMany({ orgId: w.org._id }, { $set: { status: 'closed' } })
      await deleteEntry(w)
      expect((await heldEntries(w.orgId)).held).toBe(0)
      ok(await r.correct(one(10, 3)))
      expect(await seen(w)).toEqual([30, 30, 'd30'])
      const banner = await heldEntries(w.orgId), number: string = (await StockMovement.findById(r.movementId).lean<any>()).movementNumber
      expect([banner.held, banner.byReason.made_again]).toEqual([1, 1])
      expect(banner.entries[0]).toMatchObject({ code: 'made_again', description: `Inventory receipt: ${number}` })
      // Its correction waits with it.
      ok(await r.correct(one(10, 4)))
      expect(await seen(w)).toEqual([40, 40, 'd30 d10'])
      await deleteEntry(w)
      ok(await r.correct(one(10, 5)))
      expect([await listed(w), await shelf(w), (await heldEntries(w.orgId)).held]).toEqual(['', 50, 0])
      ok(await r.undo())
      expect(await seen(w)).toEqual([0, 0, ''])
      await clean()
    }
  }, 120_000)

  it('⚠ deleted twice it stays out at 0 and back at a price, and where there are no posting jobs (a test copy)', async () => {
    for (const kind of KINDS) for (const autoPost of [false, true]) for (const jobs of [true, false]) {
      const w = await stockBooks(app, { autoPost })
      const r = await receive(w, kind, one(100, 3))
      await settle(w)
      await issue(w, false, one(40, 9))
      await receive(w, 'bill', one(60, 2))
      await settle(w)
      if (autoPost) await JournalEntry.updateMany({ orgId: w.org._id, sourceId: r.movementId }, { $set: { status: 'draft' } })
      if (!jobs) await PostingJob.deleteMany({ orgId: w.org._id })
      await deleteEntry(w)
      ok(await r.correct(one(100, 1.5)))
      expect(await deleteDraftEntry(w.orgId, String((await entries(w)).find(e => e.heldBack)._id))).toBe(true)
      const n = (await entries(w)).length
      for (const price of [0, 4]) ok(await r.correct(one(100, price)))
      await settle(w)
      expect([kind, autoPost, jobs, (await entries(w)).length]).toEqual([kind, autoPost, jobs, n])
      ok(await r.undo())
      const [books, goods] = await both(w)
      expect([kind, autoPost, jobs, books]).toEqual([kind, autoPost, jobs, goods])
      await clean()
    }
  }, 120_000)

  it('⚠ part sold, then taken back: what the goods took beyond what they came in at is in the books', async () => {
    for (const kind of KINDS) for (const autoPost of [false, true]) for (const corrected of [false, true]) for (const twice of [false, true]) {
      const w = await stockBooks(app, { autoPost })
      const r = await receive(w, kind, one(100, 3))
      await settle(w)
      await issue(w, false, one(40, 9))
      await receive(w, 'bill', one(60, 2))
      await settle(w)
      if (corrected) ok(await r.correct(one(100, 1)))
      if (autoPost) await JournalEntry.updateMany({ orgId: w.org._id, sourceId: r.movementId }, { $set: { status: 'draft' } })
      await deleteEntry(w)
      if (twice) {
        ok(await r.correct(one(100, 1.5)))
        const again = (await entries(w)).find(e => e.heldBack)
        expect(await deleteDraftEntry(w.orgId, String(again._id))).toBe(true)
        // Out of the books: no entry for this one, and what was sold of it is still kept.
        const n = (await entries(w)).length
        ok(await r.correct(one(100, 4)))
        expect((await entries(w)).length).toBe(n)
      }
      ok(await r.undo())
      const [books, goods] = await both(w)
      const last = (await entries(w)).at(-1)
      expect([last.description, last.status]).toEqual([expect.stringContaining('Inventory difference: '), autoPost ? 'posted' : 'draft'])
      expect([kind, autoPost, corrected, twice, books]).toEqual([kind, autoPost, corrected, twice, goods])
      await clean()
    }
  }, 120_000)
})

it('⚠ out of the books, corrected with part sold and nothing beside it: what the shelf did not take is still kept (#1885)', async () => {
  for (const kind of KINDS) {
    const w = await stockBooks(app, { autoPost: false })
    const r = await receive(w, kind, one(100, 3))
    await settle(w)
    await issue(w, false, one(40, 9))
    await settle(w)
    await deleteEntry(w)
    ok(await r.correct(one(100, 1)))
    const again = (await entries(w)).find(e => e.heldBack)
    expect(await deleteDraftEntry(w.orgId, String(again._id))).toBe(true)
    ok(await r.correct(one(100, 2)))
    await receive(w, 'bill', one(60, 2))
    ok(await r.undo())
    const [books, goods] = await both(w)
    expect([kind, books]).toEqual([kind, goods])
    await clean()
  }
})

describe('goods whose entry is still owed (#1885)', () => {
  it('⚠ corrected, then taken back: every entry has its line in the audit log, once', async () => {
    for (const kind of KINDS) {
      const w = await stockBooks(app)
      const r = await receive(w, kind, one(10, 30))
      ok(await r.correct(one(10, 3)))
      ok(await r.undo())
      expect(await seen(w)).toEqual([0, 0, 'p300 p270 p270 p300'])
      const names = (await entries(w)).map(e => e.entryNumber)
      // The void's posting stopped after the correction's reversal, and run again: nothing is said twice.
      await JournalEntry.deleteOne({ orgId: w.org._id, entryNumber: names[3] })
      await PostingJob.updateMany({ orgId: w.org._id }, { $set: { state: 'queued' }, $unset: { journalEntryId: 1 } })
      await StockMovement.updateMany({ orgId: w.org._id }, { $unset: { journalEntryId: 1 } })
      await settle(w)
      await Bun.sleep(200)
      const audited = await AuditLog.find({ orgId: w.org._id, entityType: 'journal_entry', action: 'auto_create' }).lean<any[]>()
      const again = (await entries(w)).map(e => e.entryNumber)
      expect(again.slice(0, 3)).toEqual(names.slice(0, 3))
      expect(audited.map(a => a.entityName).sort()).toEqual([...names, again[3]].sort())
      await clean()
    }
  })

  it('⚠ taken back while its own posting waits for its next try: both are made, and come to what the shelf says', async () => {
    for (const kind of KINDS) {
      const w = await stockBooks(app)
      const r = await receive(w, kind, one(100, 3))
      await issue(w, false, one(40, 9))
      await receive(w, 'bill', one(60, 2))
      ok(await r.undo())
      // The void's posting first: the goods' own failed once, and waits for its next try.
      for (const j of await PostingJob.find({ orgId: w.org._id, movementId: { $ne: r.movementId } }).sort({ _id: 1 }).lean<any[]>()) await runPosting(w.orgId, j.postingKey, { force: true })
      expect([kind, await account(w), await shelf(w)]).toEqual([kind, 50, 50])
      expect([kind, ...await both(w)]).toEqual([kind, 50, 50])
      await clean()
    }
  })
})

/** `STOCK_RUNS` and `STOCK_SEED` make it longer: `STOCK_RUNS=300` before a change of what a movement books. */
const RUNS = Number(process.env.STOCK_RUNS ?? 8), SEED = Number(process.env.STOCK_SEED ?? 1881)
it('⚠ in any order of receipts, corrections, sales, returns by hand, drafts deleted and what undoes them: account and shelf after every step', async () => {
  const wrong: string[] = [], count: Record<string, number> = {}
  for (let run = 0; run < RUNS; run++) {
    let seed = SEED + run * 7919
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n
    for (let i = 0; i < 5; i++) rnd(2)
    const w = await stockBooks(app, { autoPost: run % 2 === 0, articles: 2 })
    const price = () => (1 + rnd(3000)) / 100, tale: string[] = []
    // One article on two lines every other time.
    const goods = (): Goods[] => { const p = rnd(2); return [[p, 1 + rnd(20), price()], ...(rnd(2) ? [[rnd(3) ? p : 1 - p, 1 + rnd(20), price()] as Goods] : [])] }
    const receipts: Array<Received & { goods: Goods[] }> = [], returns: string[] = []
    for (let step = 0; step < 16; step++) {
      const what = rnd(12)
      let did = '', r = { status: 200, json: {} as any }
      const stood = (await levels(w)).map(l => `${l.quantity}@${l.avgCost.toFixed(2)}`).join(' ')
      if (what < 3 || !receipts.length) {
        const g = goods()
        did = 'receive'
        receipts.push({ ...await receive(w, KINDS[rnd(2)]!, g), goods: g })
      } else if (what < 5) {
        const x = receipts[rnd(receipts.length)]!
        const g = x.goods.map(([p, q, c]): Goods => [p, rnd(3) ? q : 1 + rnd(20), rnd(3) ? price() : c])
        did = 'correct'
        r = await x.correct(g)
        if (r.status === 200) x.goods = g
      } else if (what < 7) {
        const p = rnd(2), have = Math.floor(await held(w, p))
        if (have < 1) continue
        did = 'sell'
        await issue(w, false, [[p, 1 + rnd(have), 50]])
      } else if (what < 9) {
        const p = rnd(2), have = Math.floor(await held(w, p)), out = rnd(3) === 0
        if (out && have < 1) continue
        did = out ? 'return to the supplier' : 'return'
        returns.push(await byHand(w, 'return', out ? [[p, 1 + rnd(have), price()]] : goods(), out))
      } else if (what === 9 && returns.length) {
        const at = rnd(returns.length)
        did = 'revert a return'
        r = await revert(w, returns[at]!)
        if (r.status === 200) returns.splice(at, 1)
      } else if (what === 10) {
        const x = receipts[rnd(receipts.length)]!
        await settle(w)
        const m = await StockMovement.findById(x.movementId).lean<any>(), e = await JournalEntry.findOne({ _id: m.journalEntryId ?? w.org._id }).lean<any>()
        if (e?.status !== 'draft') continue
        did = 'delete the entry'
        expect(await deleteDraftEntry(w.orgId, String(e._id))).toBe(true)
      } else {
        const at = rnd(receipts.length)
        // ⚠ Never below zero: what comes onto such a level next loses there what it was short of, on the shelf alone (#1841,
        // "sold before it arrived"), and account and shelf are then apart by a rule of their own.
        const short = await Promise.all([0, 1].map(async p => await held(w, p) < receipts[at]!.goods.reduce((s, g) => s + (g[0] === p ? g[1] : 0), 0)))
        if (short.includes(true)) continue
        did = 'take back'
        r = await receipts[at]!.undo()
        if (r.status === 200) receipts.splice(at, 1)
      }
      did = r.status === 200 ? did : `${did}: ${r.json?.code}`
      count[did] = (count[did] ?? 0) + 1
      tale.push(did)
      await settle(w)
      // Goods whose entry a person took out are on the shelf and in no book: what they came to, with what the shelf kept.
      let missing = 0
      for (const x of receipts) {
        const m = await StockMovement.findById(x.movementId).select('+correctedBeyond').lean<any>()
        if (await JournalEntry.countDocuments({ orgId: w.org._id, sourceId: x.movementId })) continue
        missing += m.lines.reduce((s: number, l: any) => s + l.quantity * (l.resolvedUnitCost ?? l.unitCost), 0) + (m.correctedBeyond ?? 0)
      }
      const apart = await account(w) + missing - await shelf(w)
      if (Math.abs(apart) > 0.01 * (await entries(w)).length + 0.02) {
        wrong.push(`run ${run} step ${step} apart ${apart.toFixed(2)}, from ${stood}: ${tale.join(', ')}`)
        break
      }
    }
    await clean()
  }
  if (RUNS > 8) console.log(`>> seed ${SEED}, ${RUNS} runs, ${wrong.length} apart`, JSON.stringify(count))
  expect(wrong).toEqual([])
}, 3_600_000)
