import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { redactMovement } from 'config/access'
import { listProjection } from 'config/list-rows'
import { mongoose } from 'db/connection'
import { StockLevel, StockMovement, Warehouse } from 'db/models'
import { deleteDocFiles } from 'services/biz/files/doc-delete.service'
import { analyzeDocFile, commitDocFile } from 'services/biz/files/doc-pipeline.service'
import { reconcileDocFile } from 'services/biz/files/doc-reconcile.service'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { captureRejection } from '../helpers/capture-rejection'
import { createTestStockLevel, createTestWarehouse } from '../helpers/factories'
import { booked, keys, modelReads, moved, receipt, shop, stored, version, type FileLine, type Shop } from '../helpers/import-shop'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'

/**
 * #1602: a document of Files whose article was at 0 or below when its goods came in. The level then has no value the average
 * could be worked out from again: the booking keeps on its line what it found, a removal gives that back, and a new version is
 * worth what it alone would have made of it. And the store of a document is the one its goods were booked in.
 */
let stopModel: () => void
beforeAll(async () => { await setupTestDB(); stopModel = modelReads() }, 60_000)
afterAll(async () => { stopModel(); await teardownTestDB() })
afterEach(async () => { await clearCollections() })

const B = 'ТЕСТ БОЛТ', G = 'ТЕСТ ГАЙКА'
const start = async (quantity = 0) => { const s = await shop({ books: true }); await s.article(B, 0.4, quantity); await s.article(G, 1); return s }
const reconcile = (s: Shop, id: string, opts: Record<string, unknown> = {}) => reconcileDocFile(s.orgId, s.uid, id, { execute: true, ...opts })
const remove = (s: Shop, id: string, opts: Record<string, unknown> = {}) => deleteDocFiles(s.orgId, s.uid, [id], { rollback: true, execute: true, ...opts })
const free = (quantity: number): FileLine => [B, quantity, 5, 0]
const unsure = (quantity: number, cost: number): FileLine => [B, quantity, cost * 10, +(quantity * cost).toFixed(2)]
const said = (warnings: string[] | undefined) => keys(warnings).filter(k => k === 'averageUnknown')
const movements = (s: Shop) => StockMovement.find({ orgId: s.orgId }).sort({ _id: 1 }).lean() as Promise<any[]>
/** As a release before the field booked it. */
const forget = (s: Shop) => StockMovement.updateMany({ orgId: s.orgId }, { $unset: { 'lines.$[].levelBefore': 1 } }, { strict: false })

describe('an article that was at 0 or below, removed', () => {
  for (const quantity of [0, -5]) {
    it(`${quantity} @ 0.40: the average it had is given back`, async () => {
      const s = await start(quantity), id = await booked(s, [[B, 10, 20]])
      expect(await s.level(B)).toEqual([quantity + 10, 20])
      const gone = await remove(s, id)
      expect([await s.level(B), await s.inventory(), said(gone.warnings)]).toEqual([[quantity, 0.4], 0, []])
    })
  }

  it('several lines, versions and a sale in between: the average the first of them found', async () => {
    const s = await start(3), id = await booked(s, [[B, 10, 20], free(2)])
    await moved(s, B, 5)
    await version(id, 2, [[B, 8, 2], [B, 1, 7]])
    await reconcile(s, id)
    await remove(s, id)
    expect(await s.level(B)).toEqual([-2, 0.4])
  })

  it('another receipt with a cost came in since: the average that one made stands', async () => {
    const s = await start(), id = await booked(s, [[B, 10, 20]])
    await moved(s, B, 10); await receipt(s, B, 5, 2)
    expect(await s.level(B)).toEqual([5, 2])
    await remove(s, id)
    expect(await s.level(B)).toEqual([-5, 2])
    // Also where the reversal itself passes below 0 and in again.
    const t = await start(), it2 = await booked(t, [[B, 10, 20]])
    await version(it2, 2, [[B, 8, 20]]); await reconcile(t, it2)
    await receipt(t, B, 2, 5); await moved(t, B, 12)
    const stands = (await t.level(B))[1]
    await remove(t, it2)
    expect(await t.level(B)).toEqual([-10, stands!])
  })

  it('what is no receipt with a cost gives it back too: a sale taken back, a free line of another document, a receipt reverted', async () => {
    const s = await start(), id = await booked(s, [[B, 10, 20]])
    await moved(s, B, 4)
    await moved(s, B, 4, { type: 'return', fromWarehouseId: undefined, toWarehouseId: s.warehouseId }, { resolvedUnitCost: 20 })
    const other = await booked(s, [free(3)], { number: '3000702002' })
    await moved(s, B, 3)
    await remove(s, id)
    expect([await s.level(B), !!other]).toEqual([[0, 0.4], true])
  })

  it('goods remain: the weighted way, as before', async () => {
    const s = await start(), id = await booked(s, [[B, 10, 20]])
    await receipt(s, B, 10, 2)
    await remove(s, id)
    expect(await s.level(B)).toEqual([10, 2])
  })

  it('goods remain with no value left: the average cannot be put back, and that is said', async () => {
    const s = await start(10), id = await booked(s, [[B, 10, 20]])
    await moved(s, B, 5)
    const gone = await remove(s, id)
    expect((await s.level(B))[0]).toBe(5)
    expect(gone.warnings!.map(w => warningKey(w)).filter(k => k?.key === 'averageUnknown')).toEqual([{ key: 'averageUnknown', params: { number: '3000702001', names: B } }])
  })

  it('booked before the field: as before, and the removal says that the average should be looked at', async () => {
    const s = await start(), id = await booked(s, [[B, 10, 20], [G, 1, 1]])
    await forget(s)
    const gone = await remove(s, id)
    expect([await s.level(B), await s.level(G)]).toEqual([[0, 20], [10, 1]])
    expect(gone.warnings!.map(w => warningKey(w)).filter(k => k?.key === 'averageUnknown')).toEqual([{ key: 'averageUnknown', params: { number: '3000702001', names: B } }])
    expect(gone.deleted).toEqual(['3000702001'])
  })

  it('what the booking kept goes into no answer and no list', async () => {
    const s = await start(), id = await booked(s, [[B, 10, 20]])
    const [m] = await movements(s)
    expect([m.lines[0].levelBefore, !!id]).toEqual([{ quantity: 0, avgCost: 0.4 }, true])
    for (const grant of [{ all: true, caps: new Set() }, null, { caps: new Set(['movements.view']) }, { caps: new Set(['movements.view', 'products.costs']) }] as any[]) expect(JSON.stringify(redactMovement(grant, m))).not.toContain('levelBefore')
    expect(Object.keys(listProjection('movements', 'list')!)).toContain('lines.levelBefore')
  })
})

describe('an article that was at 0 or below, a new version', () => {
  const cases: Array<[string, number, FileLine[], FileLine[], number, number]> = [
    ['now free', 0, [[B, 10, 20]], [free(10)], 0.4, 4],
    ['8 and 2 free', 0, [[B, 10, 20]], [[B, 8, 20], free(2)], 16.08, 160.8],
    ['another price', 0, [[B, 10, 20]], [[B, 10, 2]], 2, 20],
    ['another price, from below 0', -5, [[B, 10, 20]], [[B, 10, 2]], 2, 20],
    ['two prices, from below 0', -5, [[B, 10, 20]], [[B, 8, 20], [B, 4, 2]], 9.7143, 168],
    ['free, from below 0', -5, [[B, 10, 20]], [free(10)], 0.4, 4],
    ['now not certain', 0, [[B, 10, 20]], [unsure(10, 2)], 0.4, 4],
    ['fewer than were missing', -5, [[B, 10, 20]], [[B, 3, 2]], 2, 6],
  ]
  for (const [name, quantity, first, second, average, ledger] of cases) {
    it(`${name}: as if it alone had been booked, once; removed, as before it`, async () => {
      const s = await start(quantity), id = await booked(s, first)
      await version(id, 2, second)
      const want = [[quantity + second.reduce((t, l) => t + l[1], 0), average], ledger], state = async () => [await s.level(B), await s.inventory()]
      expect([(await reconcile(s, id)).verified, ...await state()]).toEqual([true, ...want])
      expect([(await reconcile(s, id)).bookedNow, ...await state()]).toEqual([[], ...want])
      await remove(s, id)
      expect(await state()).toEqual([[quantity, 0.4], 0])
    })
  }

  it('sold in between, also more than there was: the average is the new version’s', async () => {
    for (const [quantity, sold] of [[0, 4], [3, 14]] as const) {
      const s = await start(quantity), id = await booked(s, [[B, 10, 20]])
      await moved(s, B, sold)
      await version(id, 2, [[B, 10, 2]])
      expect((await reconcile(s, id)).verified).toBe(true)
      expect(await s.level(B)).toEqual([quantity + 10 - sold, +((quantity * 0.4 + 20) / (quantity + 10)).toFixed(4)])
    }
  })

  it('goods remain, sold at the wrong cost: said, and never verified over it', async () => {
    const s = await start(10), id = await booked(s, [[B, 10, 20]])
    await moved(s, B, 12)
    await version(id, 2, [[B, 10, 2]])
    const r = await reconcile(s, id)
    expect([r.verified, keys(r.warnings).includes('averageOff')]).toEqual([false, true])
  })

  it('sold out, and more: the level has nothing left to weigh with, and the average is what this version alone makes it', async () => {
    const s = await start(3), id = await booked(s, [[B, 7, 30]])
    await moved(s, B, 23)
    await version(id, 2, [[B, 25, 2]])
    const r = await reconcile(s, id)
    expect([r.verified, keys(r.warnings).includes('averageOff'), await s.level(B)]).toEqual([true, false, [5, 1.8286]])
  })

  it('another receipt since: what is there weighs in, and goods that keep the average keep that one', async () => {
    const s = await start(), id = await booked(s, [[B, 10, 20]])
    await receipt(s, B, 10, 2)
    await version(id, 2, [free(10)])
    expect([(await reconcile(s, id)).verified, await s.level(B)]).toEqual([true, [20, 2]])
  })

  it('goods that come in between the comparison and the booking: nothing is booked, and once more it is right', async () => {
    const s = await start(), id = await booked(s, [[B, 10, 20]])
    await version(id, 2, [free(10)])
    const real = mongoose.startSession
    ;(mongoose as any).startSession = async (...a: any[]) => { (mongoose as any).startSession = real; await receipt(s, B, 10, 2); return (real as any).apply(mongoose, a) }
    const error = await captureRejection(reconcile(s, id)) as Error
    ;(mongoose as any).startSession = real
    expect([warningKey(error.message)?.key, await s.level(B)]).toEqual(['stockBusy', [20, 11]])
    expect([(await reconcile(s, id)).verified, await s.level(B)]).toEqual([true, [20, 2]])
  })

  it('an article that never had an average keeps the cost it came in at, and that is said', async () => {
    const s = await shop({ books: true }); await s.article(B)
    const id = await booked(s, [[B, 10, 20]])
    await version(id, 2, [free(10)])
    const r = await reconcile(s, id)
    expect([r.bookedNow, r.warnings!.map(w => warningKey(w))]).toEqual([[], [{ key: 'costStays', params: { text: B, quantity: '10', cost: '20' } }]])
    expect([await s.level(B), await s.inventory()]).toEqual([[10, 20], 200])
    await remove(s, id)
    expect(await s.level(B)).toEqual([0, 0])
  })
})

describe('the store of a document', () => {
  const two = async (name = 'Two', over: Record<string, unknown> = {}) => {
    const s = await start(10), w = String((await createTestWarehouse(s.org._id, { name, ...over } as any))._id)
    await createTestStockLevel(s.org._id, s.ids[B] as any, w as any, { quantity: 10, avgCost: 0.4 } as any)
    return { s, w }
  }
  it('a new version that names another of the stores is not booked: it says so, with the way', async () => {
    const { s, w } = await two(), id = await booked(s, [[B, 10, 20]])
    await version(id, 2, [[B, 12, 2]], undefined, 'Two')
    for (const execute of [false, true]) {
      const r = await reconcile(s, id, { execute, force: true })
      expect([r.executed, r.blocked, r.bookedNow, r.otherStore]).toEqual([false, true, undefined, { booked: 'Main', named: 'Two' }])
    }
    expect([await s.level(B), await s.level(B, w)]).toEqual([[20, 10.2], [10, 0.4]])
    await remove(s, id, { force: true })
    expect([await s.level(B), await s.level(B, w), await s.inventory()]).toEqual([[10, 0.4], [10, 0.4], 0])
    // The way it names, with its second tick: the marker of the goods that went back still reads as a booking of this number.
    const again = await stored(s, [[B, 12, 2]], undefined, 'Two')
    await analyzeDocFile(s.orgId, s.uid, again)
    expect((await commitDocFile(s.orgId, s.uid, again))!.duplicate).toBe(true)
    expect((await commitDocFile(s.orgId, s.uid, again, { allowDuplicate: true }))!.ok).toBe(true)
    expect([await s.level(B), await s.level(B, w)]).toEqual([[10, 0.4], [22, 1.2727]])
  })

  it('a name that matches none, for the store was renamed since, is the store of the booking', async () => {
    const { s, w } = await two(), id = await booked(s, [[B, 10, 20]], { store: 'Two' })
    await Warehouse.updateOne({ _id: w }, { $set: { name: 'Three' } })
    await StockLevel.updateOne({ orgId: s.orgId, warehouseId: s.warehouseId, productId: s.ids[B] }, { $set: { avgCost: 7 } })
    await version(id, 2, [[B, 10, 2], free(1)], undefined, 'Two')
    const r = await reconcile(s, id)
    expect([r.verified, await s.level(B), await s.level(B, w)]).toEqual([true, [10, 7], [21, +(24.4 / 21).toFixed(4)]])
    await remove(s, id)
    expect([await s.level(B), await s.level(B, w)]).toEqual([[10, 7], [10, 0.4]])
  })

  it('goods an earlier release booked in two stores go back each where they were put', async () => {
    const { s, w } = await two(), id = await booked(s, [[B, 10, 2]])
    await version(id, 2, [[B, 12, 2]]); await reconcile(s, id)
    // As a release before this one left it: the second version's goods in the store it named.
    const [, second] = await movements(s)
    await StockMovement.updateOne({ _id: second._id }, { $set: { toWarehouseId: w } })
    await StockLevel.updateOne({ orgId: s.orgId, warehouseId: s.warehouseId, productId: s.ids[B] }, { $set: { quantity: 20, avgCost: 1.2 } })
    await StockLevel.updateOne({ orgId: s.orgId, warehouseId: w, productId: s.ids[B] }, { $set: { quantity: 12, avgCost: 8 / 12 } })
    await version(id, 3, [[B, 1, 2]])
    expect([(await reconcile(s, id)).blocked, await s.level(B)]).toEqual([true, [20, 1.2]])
    await remove(s, id, { force: true })
    expect([await s.level(B), await s.level(B, w)]).toEqual([[10, 0.4], [10, 0.4]])
  })
})

describe('any document, from any stock', () => {
  const DOCUMENTS = Number(process.env.VERSIONS_DOCUMENTS) || 300
  /**
   * What is expected is worked out here from the figures of the versions, by the two rules of an average (goods that come in
   * weigh in; at 0 or below they are the average), never by the code that is tested. The last version alone, as if it had come
   * in first, wherever the level has no value to weigh with; else what the level is worth, less the old version, and the new.
   */
  it(`${DOCUMENTS} of them, one to four lines of two articles, up to three versions, some sold in between, then removed`, async () => {
    let x = Number(process.env.VERSIONS_SEED) || 1602
    const rnd = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648 }
    const int = (from: number, to: number) => from + Math.floor(rnd() * (to - from + 1)), pick = <T>(of: readonly T[]) => of[int(0, of.length - 1)]!
    const NAMES = [B, G], AVERAGES = [0.4, 7.35]
    type L = { a: number; q: number; c: number; kind: 'sure' | 'free' | 'unsure' }
    const line = (): L => ({ a: rnd() < 0.75 ? 0 : 1, q: int(1, 25), c: rnd() < 0.5 ? pick([2, 20, 0.45, 3.17, 41.9]) : int(3, 4000) / 100, kind: pick(['sure', 'sure', 'sure', 'free', 'unsure'] as const) })
    // Not by one factor on every line: that is a discount, and certain.
    const paper = (l: L, i: number): FileLine => (l.kind === 'sure' ? [NAMES[l.a]!, l.q, l.c] : l.kind === 'free' ? [NAMES[l.a]!, l.q, l.c, 0] : [NAMES[l.a]!, l.q, +(l.c * (10 - 2 * i)).toFixed(2), +(l.q * l.c).toFixed(2)])
    const s = await shop({ books: true }), bad: unknown[] = [], seen = { versions: 0, sold: 0, off: 0, atZero: 0, below: 0 }
    for (const [a, name] of NAMES.entries()) await s.article(name, AVERAGES[a], 0)
    const level = async (a: number) => { const l: any = await StockLevel.findOne({ orgId: s.orgId, productId: s.ids[NAMES[a]!] }).lean(); return { q: Number(l.quantity), avg: Number(l.avgCost) } }
    const { JournalEntry } = await import('db/models')
    for (let n = 0; n < DOCUMENTS && bad.length < 4; n++) {
      const number = String(3000800000 + n), tick = n % 2 === 0, history: unknown[] = [], from = [pick([-7, 0, 0, 10, 3]), pick([-2, 0, 3, 40])]
      if (from.includes(0)) seen.atZero++
      if (from.some(q => q < 0)) seen.below++
      for (const a of [0, 1]) await StockLevel.updateOne({ orgId: s.orgId, productId: s.ids[NAMES[a]!] }, { $set: { quantity: from[a], avgCost: AVERAGES[a] } })
      const sold = [0, 0], hand = from.map((q, a) => ({ q, avg: AVERAGES[a]!, off: false, found: undefined as number | undefined }))
      const costOf = (l: L) => (l.kind === 'sure' || (l.kind === 'unsure' && tick) ? l.c : AVERAGES[l.a]!)
      const goods = (lines: L[], a: number) => lines.filter(l => l.a === a), worth = (lines: L[]) => lines.reduce((t, l) => t + l.q * costOf(l), 0)
      const parts = (lines: L[]) => JSON.stringify(lines.map(l => [costOf(l), l.q]).sort())
      /** What this version makes of the level that `was` left, by hand. */
      const turn = (a: number, was: L[], now: L[]) => {
        const h = hand[a]!, [old, next] = [goods(was, a), goods(now, a)], left = h.q + next.reduce((t, l) => t + l.q, 0) - old.reduce((t, l) => t + l.q, 0)
        if (parts(old) === parts(next)) return
        const first = h.found ??= h.q
        if (first <= 0 || h.q <= 0 || left <= 0) {
          let q = first, avg = AVERAGES[a]!
          for (const l of next) { avg = q > 0 ? (q * avg + l.q * costOf(l)) / (q + l.q) : costOf(l); q += l.q }
          h.avg = avg
        } else {
          const value = h.q * h.avg - worth(old) + worth(next)
          if (value > 0.001) h.avg = value / left
          else h.off = true
        }
        h.q = left
      }
      const check = async (step: string, told: string[]) => {
        for (const a of [0, 1]) {
          const h = hand[a]!, got = await level(a), off = told.some(w => /goods were sold since|could not be put back/.test(w) && w.includes(NAMES[a]!))
          if (h.off) seen.off++
          if (off !== h.off) bad.push({ n, step, a, tick, from, off, hand: { ...h }, got, history })
          if (Math.abs(got.q - h.q) > 1e-6 || (!h.off && Math.abs(got.avg - h.avg) * Math.max(1, Math.abs(h.q)) > 0.011)) bad.push({ n, step, a, tick, from, hand: { ...h }, got, history })
        }
      }
      const ledger = async (step: string) => {
        const all = await movements(s), total = all.filter(m => m.status === 'completed').reduce((t, m) => t + (m.toWarehouseId ? 1 : -1) * m.lines.reduce((u: number, l: any) => u + l.quantity * l.resolvedUnitCost, 0), 0)
        if (Math.abs(await s.inventory() - total) > 0.05) bad.push({ n, step, ledger: await s.inventory(), total, history })
      }
      let now = Array.from({ length: int(1, 4) }, line)
      history.push(now)
      const id = await booked(s, now.map(paper), { number, takeStatedCosts: tick })
      for (const a of [0, 1]) turn(a, [], now)
      await check('booked', [])
      for (let v = 2, last = 1 + int(0, 3); v <= last; v++) {
        if (rnd() < 0.35) { const a = int(0, 1), q = int(1, 30); await moved(s, NAMES[a]!, q); sold[a]! += q; hand[a]!.q -= q; seen.sold++; history.push({ sold: q, a }) }
        const was = now
        now = rnd() < 0.5 ? was.map(l => ({ ...l })) : Array.from({ length: int(1, 4) }, line)
        if (now.length === was.length) { const l = pick(now), what = rnd(); if (what < 0.35) l.c = pick([2, 20, 0.45, 41.9]); else if (what < 0.6) l.q = int(1, 25); else if (what < 0.8) l.kind = pick(['sure', 'free', 'unsure'] as const); else l.a = 1 - l.a }
        // Without the tick a cost that a person has taken before, or that waits for one, is another test's.
        if (!tick) for (const l of now) if (l.kind === 'unsure') l.c = int(5000, 9999) / 100
        history.push(now); seen.versions++
        await version(id, v, now.map(paper), number)
        const r = await reconcile(s, id, { takeStatedCosts: tick })
        const waits = !tick && !!r.statedCosts, off = (r.warnings ?? []).some(w => /goods were sold since/.test(w))
        if (r.verified === off) bad.push({ n, v, verified: r.verified, off, warnings: r.warnings, history })
        const again = n % 4 < 2 ? await reconcile(s, id, { takeStatedCosts: tick }) : null
        if (again?.bookedNow?.length) bad.push({ n, v, twice: again, history })
        // What waits for a person is told and not booked: this version is then not what is on the books.
        if (waits) { now = was; break }
        for (const a of [0, 1]) turn(a, was, now)
        await check(`version ${v}`, r.warnings ?? [])
        // An average that was said to be off stays off: nothing of it can be worked out by hand any more.
        if (off) break
      }
      await ledger('before the removal')
      const gone = await remove(s, id)
      for (const a of [0, 1]) {
        const h = hand[a]!, got = await level(a), left = from[a]! - sold[a]!, value = h.q * h.avg - worth(goods(now, a))
        // Nothing of it left: the average it had. Else what the level is worth without it, and where that is nothing, it is said.
        const want = left <= 0 || !sold[a] ? AVERAGES[a]! : value > 0.001 ? value / left : null
        const told = (gone.warnings ?? []).some(w => /could not be put back/.test(w) && w.includes(NAMES[a]!))
        if (Math.abs(got.q - left) > 1e-6 || (!h.off && (told !== (want === null) || (want !== null && Math.abs(got.avg - want) * Math.max(1, left) > 0.011)))) bad.push({ n, step: 'removed', a, tick, from, hand: { ...h }, got, left, want, told, history })
      }
      if (!sold.some(Boolean) && Math.abs(await s.inventory()) > 0.005) bad.push({ n, step: 'removed', ledger: await s.inventory(), history })
      await StockMovement.deleteMany({ orgId: s.orgId }); await JournalEntry.deleteMany({ orgId: s.orgId })
    }
    expect(bad).toEqual([])
    // It met what it is for.
    if (DOCUMENTS >= 300) for (const [what, times] of Object.entries(seen)) expect([what, times >= (what === 'off' ? 1 : 10)]).toEqual([what, true])
  }, 900_000)
})
