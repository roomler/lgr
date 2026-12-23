import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { CostLayer, DocFile, Org, StockMovement } from 'db/models'
import { initializeCostLayers } from 'services/biz/costing.service'
import { reviewFor } from 'services/biz/doc-import/cost-view'
import { deleteDocFiles } from 'services/biz/files/doc-delete.service'
import { analyzeDocFile, commitDocFile, commitDocFilesBatch } from 'services/biz/files/doc-pipeline.service'
import { reconcileDocFile } from 'services/biz/files/doc-reconcile.service'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { captureRejection } from '../helpers/capture-rejection'
import { createTestUser } from '../helpers/factories'
import { booked, keys, modelReads, shop, stored, version, type FileLine, type Shop } from '../helpers/import-shop'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'

/**
 * #1602: a document of Files after its first booking: its new versions, its removal, two people at once. Every figure from
 * 10 on hand at 0.40, so a document that is gone leaves [10, 0.4] and nothing in the ledger.
 */
let stopModel: () => void
beforeAll(async () => { await setupTestDB(); stopModel = modelReads() }, 60_000)
afterAll(async () => { stopModel(); await teardownTestDB() })
afterEach(async () => { await clearCollections() })

const B = 'ТЕСТ БОЛТ', G = 'ТЕСТ ГАЙКА'
const start = async () => { const s = await shop({ books: true }); await s.article(B, 0.4); await s.article(G, 1); return s }
const reconcile = (s: Shop, id: string, opts: Record<string, unknown> = {}, by: any = s.uid) => reconcileDocFile(s.orgId, by, id, { execute: true, ...opts })
const remove = (s: Shop, id: string, opts: Record<string, unknown> = {}) => deleteDocFiles(s.orgId, s.uid, [id], { rollback: true, execute: true, ...opts })
const state = async (s: Shop) => [await s.level(B), await s.inventory()]
const live = (s: Shop) => StockMovement.find({ orgId: s.orgId, status: 'completed' }).sort({ _id: 1 }).lean() as Promise<any[]>
const free: FileLine = [B, 1, 5, 0]
/** Its price and its value do not agree: the cost of 2 it states is not certain, and the average stays. */
const unsure = (quantity: number, cost: number): FileLine => [B, quantity, cost * 10, +(quantity * cost).toFixed(2)]
/** What `lines` alone would have made of the average, and of the ledger. */
const alone = (stated: Array<[number, number]>, kept = 0) => {
  const quantity = 10 + kept + stated.reduce((t, [q]) => t + q, 0), worth = stated.reduce((t, [q, c]) => t + q * c, 0) + kept * 0.4
  return [[quantity, +((4 + worth) / quantity).toFixed(4)], +worth.toFixed(2)]
}
const person = async (s: Shop, caps: string[]): Promise<any> => {
  const u: any = await createTestUser(s.org._id, { role: 'member', username: `p-${caps.length}`, email: `p${caps.length}@1602.test` } as any)
  return { id: String(u._id), orgId: s.orgId, role: 'member', permissions: [], access: { caps: new Set(['files.view', 'files.manage', 'movements.view', 'movements.create', 'products.view', ...caps]) } }
}

describe('a new version, line by line of an article', () => {
  const cases: Array<[string, FileLine[], FileLine[], unknown[]]> = [
    ['a misread price beside a free line', [[B, 10, 20], free], [[B, 10, 2], free], alone([[10, 2]], 1)],
    ['a misread price, and a free line that is new', [[B, 10, 20]], [[B, 10, 2], free], alone([[10, 2]], 1)],
    ['a free line that is gone', [[B, 10, 20], free], [[B, 10, 2]], alone([[10, 2]])],
    ['one of two prices gone', [[B, 10, 2], [B, 5, 3]], [[B, 10, 2]], alone([[10, 2]])],
    ['one of two prices changed', [[B, 10, 2], [B, 5, 3]], [[B, 10, 2], [B, 5, 4]], alone([[10, 2], [5, 4]])],
    ['two prices that add up to the same', [[B, 10, 2], [B, 10, 4]], [[B, 10, 1], [B, 10, 5]], alone([[10, 1], [10, 5]])],
    ['now free', [[B, 10, 20]], [[B, 10, 20, 0]], alone([], 10)],
    ['now not certain', [[B, 10, 20]], [unsure(10, 2)], alone([], 10)],
    ['all of it gone', [[B, 10, 20], free], [[G, 1, 1]], [[10, 0.4], 1]],
  ]
  for (const [name, first, second, want] of cases) {
    it(`${name}: as if it alone had been booked, once; removed, as before it`, async () => {
      const s = await start()
      const id = await booked(s, first)
      await version(id, 2, second)
      expect((await reconcile(s, id)).verified).toBe(true)
      expect(await state(s)).toEqual(want)
      expect((await reconcile(s, id)).bookedNow).toEqual([])
      expect(await state(s)).toEqual(want)
      await remove(s, id)
      expect(await state(s)).toEqual([[10, 0.4], 0])
    })
  }

  it('says how many go back at which cost, and against the average as it is without them', async () => {
    const s = await start()
    const id = await booked(s, [[B, 10, 20]])
    await version(id, 2, [[B, 8, 2], free])
    const { warnings } = await reconcileDocFile(s.orgId, s.uid, id)
    expect(warnings!.map(w => warningKey(w))).toEqual([
      { key: 'costTakenBack', params: { text: B, quantity: '10', was: '20', comes: '8', is: '2' } },
      { key: 'costJump', params: { text: B, cost: '2', average: '0.4' } },
      { key: 'keptFree', params: { text: B, average: '0.4' } },
    ])
  })
})

describe('removed after a new version', () => {
  const versions: Array<[string, FileLine[]]> = [
    ['another price', [[B, 10, 3]]], ['more goods', [[B, 12, 2]]], ['fewer goods', [[B, 8, 2]]], ['more, at another price', [[B, 15, 1]]], ['its line gone', [[G, 1, 1]]],
  ]
  for (const [name, lines] of versions) {
    it(`${name}: everything the document booked goes back`, async () => {
      const s = await start()
      const id = await booked(s, [[B, 10, 2]])
      await version(id, 2, lines)
      await reconcile(s, id)
      const plan = (await deleteDocFiles(s.orgId, s.uid, [id], { rollback: true }))
      expect([plan.plans[0]!.provenanceMismatch, plan.plans[0]!.movements.map(m => m.action)]).toEqual([false, (await live(s)).map(() => 'reverse')])
      const impact = plan.stockImpact.find(i => i.name === B)
      expect(impact?.after ?? 10).toBe(10)
      const were = (await live(s)).map(m => String(m._id))
      const gone = await remove(s, id)
      expect(gone.deleted).toEqual(['3000702001'])
      const now = await live(s)
      for (const m of now.filter(x => were.includes(String(x._id)))) expect(now.find(x => String(x._id) === String(m.reversedBy))?.reversalOf).toEqual(m._id)
      expect([await state(s), await s.level(G)]).toEqual([[[10, 0.4], 0], [10, 1]])
    })
  }

  it('a version nobody reconciled keeps the guard: nothing is taken back, or with the tick all of it', async () => {
    for (const force of [false, true]) {
      const s = await start()
      const id = await booked(s, [[B, 10, 2]])
      await version(id, 2, [[B, 12, 2]])
      await reconcile(s, id)
      await version(id, 3, [[B, 1, 2]])
      const gone = await remove(s, id, { force })
      expect([gone.plans[0]!.provenanceMismatch, gone.reversals!.length]).toEqual([true, force ? 2 : 0])
      expect(await state(s)).toEqual(force ? [[10, 0.4], 0] : alone([[12, 2]]))
    }
  })

  it('a movement reverted by hand is not taken back again, and a draft is cancelled', async () => {
    const s = await start(), id = await booked(s, [[B, 10, 2]])
    const [m] = await live(s)
    await StockMovement.updateOne({ _id: m._id }, { $set: { reversedBy: m._id } })
    expect((await remove(s, id)).plans[0]!.movements.map(x => x.action)).toEqual(['already_reversed'])
    expect(await s.level(B)).toEqual([20, 1.2])
    const t = await start(), draft = await stored(t, [[B, 10, 2]])
    await analyzeDocFile(t.orgId, t.uid, draft)
    await commitDocFile(t.orgId, t.uid, draft, { adjustStock: false })
    const gone = await remove(t, draft)
    expect([gone.reversals, gone.stockImpact, await state(t)]).toEqual([[], [], [[10, 0.4], 0]])
    expect((await StockMovement.find({ orgId: t.orgId }).lean()).map((x: any) => x.status)).toEqual(['cancelled'])
  })

  it('leaves the bookings of another document with the same number', async () => {
    const s = await start()
    const id = await booked(s, [[B, 10, 2]])
    await version(id, 2, [[B, 12, 2]])
    await reconcile(s, id)
    const other: any = await DocFile.create({ orgId: s.orgId, docType: 'transfer_note', docNumber: '3000702001', docDate: '2026-08-27', originalName: 'sklrazp_3000702001.pdf', currentPath: 'x', currentChecksum: 'o', mimeType: 'application/pdf', size: 1, uploadedBy: s.uid, status: 'uploaded' } as any)
    expect((await remove(s, String(other._id))).reversals).toEqual([])
    expect(await state(s)).toEqual(alone([[12, 2]]))
  })
})

describe('an article in layers, or at a standard cost', () => {
  for (const method of ['fifo', 'lifo', 'standard']) {
    const priced = async () => {
      const s = await start()
      await Org.updateOne({ _id: s.org._id }, { $set: { 'settings.inventory.defaultCostingMethod': method } })
      if (method !== 'standard') { await initializeCostLayers(s.orgId, s.ids[B]!); await CostLayer.updateMany({ orgId: s.orgId }, { $set: { receivedAt: new Date('2026-01-01') } }) }
      return { s, id: await booked(s, [[B, 10, 2]]) }
    }
    const layers = async (s: Shop) => (await CostLayer.find({ orgId: s.orgId, remainingQuantity: { $gt: 0 } }).sort({ receivedAt: 1 }).lean()).map((l: any) => `${l.remainingQuantity}@${l.unitCost}`)

    it(`${method}: another price books nothing and says so; other quantities and a removal as before #1602, each once`, async () => {
      const { s, id } = await priced()
      const before = [await state(s), await layers(s)]
      await version(id, 2, [[B, 10, 3]])
      expect(keys((await reconcileDocFile(s.orgId, s.uid, id)).warnings)).toEqual(['costNotBooked'])
      for (let i = 0; i < 2; i++) {
        const r = await reconcile(s, id)
        expect([r.verified, r.bookedNow, keys(r.warnings)]).toEqual([true, [], ['costNotBooked']])
        expect([await state(s), await layers(s)]).toEqual(before)
      }
      await version(id, 3, [[B, 8, 3]])
      expect([(await reconcile(s, id)).bookedNow!.length, (await reconcile(s, id)).bookedNow!.length]).toEqual([1, 0])
      const [, fewer] = await live(s)
      expect([fewer.type, fewer.lines[0].quantity, (await s.level(B))[0]]).toEqual(['adjustment', 2, 18])
      await remove(s, id)
      expect((await s.level(B))[0]).toBe(10)
      expect((await live(s)).slice(2).map(m => m.type)).toEqual(['adjustment', 'adjustment'])
      // ⚠ As before #1602: an adjustment posts no journal entry, so the receipt's stands.
      expect(await s.inventory()).toBe(20)
      if (method !== 'standard') expect((await CostLayer.find({ orgId: s.orgId }).lean()).reduce((t: number, l: any) => t + l.remainingQuantity, 0)).toBe(10)
    })
  }
})

describe('a reconcile that did not finish', () => {
  it('books all of it or nothing', async () => {
    const s = await start()
    const id = await booked(s, [[B, 10, 2]])
    await version(id, 2, [[B, 10, 3]])
    const real = StockMovement.create.bind(StockMovement)
    ;(StockMovement as any).create = (d: any, ...rest: any[]) => { if ((Array.isArray(d) ? d[0] : d)?.type === 'return') throw new Error('stopped'); return (real as any)(d, ...rest) }
    const error = await captureRejection(reconcile(s, id))
    ;(StockMovement as any).create = real
    expect([(error as Error)?.message, await state(s)]).toEqual(['stopped', alone([[10, 2]])])
    await reconcile(s, id)
    expect(await state(s)).toEqual(alone([[10, 3]]))
  })

  it('left by an earlier release with its return a draft: the next run puts it right, at the goods’ own cost', async () => {
    const s = await start()
    const id = await booked(s, [[B, 10, 2]])
    await version(id, 2, [[B, 10, 3]])
    await reconcile(s, id)
    // As it stood when the server stopped between the two: the receipt booked, the return a draft.
    const back: any = await StockMovement.findOne({ orgId: s.orgId, type: 'return' })
    const { StockLevel } = await import('db/models')
    await StockMovement.updateOne({ _id: back._id }, { $set: { status: 'draft' } })
    await StockLevel.updateOne({ orgId: s.orgId, productId: s.ids[B] }, { $set: { quantity: 30, avgCost: 1.8 } })
    const r = await reconcile(s, id)
    expect([r.verified, r.bookedNow!.length, await state(s)]).toEqual([true, 1, alone([[10, 3]])])
    expect((await StockMovement.findById(back._id).lean() as any).status).toBe('cancelled')
  })
})

describe('v1 not certain and kept, v2 certain', () => {
  it('says that the average did not take the first price, and takes the new one by the same tick', async () => {
    const s = await start()
    const id = await booked(s, [unsure(10, 2)])
    expect(await state(s)).toEqual(alone([], 10))
    await version(id, 2, [[B, 10, 2]])
    const preview: any = await reconcileDocFile(s.orgId, s.uid, id)
    expect([preview.deltas, preview.statedCosts, preview.warnings.map((w: string) => warningKey(w))]).toEqual([[], 1, [{ key: 'costNotTaken', params: { text: B, quantity: '10', average: '0.4', cost: '2' } }]])
    const ticked: any = await reconcileDocFile(s.orgId, s.uid, id, { takeStatedCosts: true })
    expect([ticked.deltas.map((d: any) => d.change), ticked.statedCosts, keys(ticked.warnings)]).toEqual([['cost'], 1, ['costTakenBack', 'costJump']])
    const kept = await reconcile(s, id)
    expect([kept.bookedNow, keys(kept.warnings), await state(s)]).toEqual([[], ['costNotTaken'], alone([], 10)])
    await reconcile(s, id, { takeStatedCosts: true })
    expect(await state(s)).toEqual(alone([[10, 2]]))
    expect((await reconcile(s, id)).bookedNow).toEqual([])
  })

  it('a cost that is still not certain is taken by the tick, and stays taken without it', async () => {
    const s = await start()
    const id = await booked(s, [unsure(10, 2)])
    await version(id, 2, [unsure(12, 3)])
    await reconcile(s, id, { takeStatedCosts: true })
    expect(await state(s)).toEqual(alone([[12, 3]]))
    expect((await reconcile(s, id)).bookedNow).toEqual([])
  })

  it('a role that sees no costs is offered no tick, takes nothing by it, and reads no figure', async () => {
    const s = await start(), keeper = await person(s, [])
    const id = await booked(s, [unsure(10, 2)])
    await version(id, 2, [[B, 10, 2]])
    const seen: any = reviewFor(keeper, await reconcileDocFile(s.orgId, keeper, id) as any, 'movement')
    expect([seen.statedCosts, keys(seen.warnings)]).toEqual([undefined, ['costNotTakenWithheld']])
    expect(seen.warnings.join().replaceAll(B, '')).not.toMatch(/0\.4|\b2\b/)
    expect((await reconcile(s, id, { takeStatedCosts: true }, keeper)).bookedNow).toEqual([])
    expect(await state(s)).toEqual(alone([], 10))
  })
})

describe('two people at one document at once', () => {
  const BUSY = /is being booked, reconciled or removed right now/
  /** Exactly one of them did it; what the other was told. */
  const told = (answers: string[]) => { expect(answers.filter(a => !a)).toHaveLength(answers.length - 1); return answers.find(Boolean) }
  const outcome = async (p: Promise<any>): Promise<string> => { try { const r = await p; return r.warnings?.find((w: string) => BUSY.test(w) || /DocFile not found/.test(w)) ?? (r.ok === false ? r.error : '') } catch (e) { return (e as Error).message } }

  it('a reconcile twice', async () => {
    const s = await start(), id = await booked(s, [[B, 10, 2]])
    await version(id, 2, [[B, 10, 3]])
    expect(told(await Promise.all([outcome(reconcile(s, id)), outcome(reconcile(s, id))]))).toMatch(BUSY)
    expect(await state(s)).toEqual(alone([[10, 3]]))
  })
  it('a removal twice', async () => {
    const s = await start(), id = await booked(s, [[B, 10, 2]])
    // The other is told that somebody has it in hand, or, a moment later, that it is gone.
    expect(told(await Promise.all([outcome(remove(s, id)), outcome(remove(s, id))]))).toMatch(/right now|DocFile not found/)
    expect(await live(s)).toHaveLength(2)
    expect(await state(s)).toEqual([[10, 0.4], 0])
  })
  it('a commit twice, one by one and in a batch', async () => {
    const s = await start(), id = await stored(s, [[B, 10, 2]])
    await analyzeDocFile(s.orgId, s.uid, id)
    expect(told(await Promise.all([outcome(commitDocFile(s.orgId, s.uid, id)), outcome(commitDocFilesBatch(s.orgId, s.uid, [id]).then(r => r[0]))]))).toMatch(BUSY)
    expect(await state(s)).toEqual(alone([[10, 2]]))
    // Once more, later: refused as here already, and still the document that booked it.
    expect((await commitDocFile(s.orgId, s.uid, id))!.duplicate).toBe(true)
    expect((await DocFile.findById(id).lean() as any).status).toBe('committed')
  })
  it('a reconcile and a removal', async () => {
    const s = await start(), id = await booked(s, [[B, 10, 2]])
    await version(id, 2, [[B, 10, 3]])
    const [r, d] = await Promise.all([outcome(reconcile(s, id)), outcome(remove(s, id, { force: true }))])
    expect(told([r!, d!])).toMatch(BUSY)
    expect(await state(s)).toEqual(d ? alone([[10, 3]]) : [[10, 0.4], 0])
  })
  it('the document is free again after a run, also after one that failed, and after ten minutes in any case', async () => {
    const s = await start(), id = await stored(s, [[B, 10, 2]])
    expect((await captureRejection(commitDocFile(s.orgId, s.uid, id)) as Error).message).toMatch(/Analyze/)
    await analyzeDocFile(s.orgId, s.uid, id)
    await DocFile.updateOne({ _id: id }, { $set: { claimedUntil: new Date(Date.now() + 60_000) } }, { strict: false })
    expect((await commitDocFile(s.orgId, s.uid, id))!.ok).toBe(false)
    await DocFile.updateOne({ _id: id }, { $set: { claimedUntil: new Date(Date.now() - 1) } }, { strict: false })
    expect((await commitDocFile(s.orgId, s.uid, id))!.ok).toBe(true)
  })
})

describe('any document', () => {
  const DOCUMENTS = Number(process.env.VERSIONS_DOCUMENTS) || 200
  it(`${DOCUMENTS} of them, one to three lines of one article, up to three new versions, then removed`, async () => {
    // A fixed seed: the same documents every run.
    let x = Number(process.env.VERSIONS_SEED) || 1602
    const rnd = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648 }
    const int = (from: number, to: number) => from + Math.floor(rnd() * (to - from + 1))
    const line = (): FileLine => { const q = int(1, 30), c = int(2, 900) / 100, kind = rnd(); return kind < 0.55 ? [B, q, c] : kind < 0.75 ? [B, q, c, 0] : unsure(q, c) }
    const lines = () => Array.from({ length: int(1, 3) }, line)
    const s = await start(), bad: unknown[] = []
    for (let n = 0; n < DOCUMENTS; n++) {
      const number = String(3000800000 + n), history: unknown[] = []
      const agree = async (step: string, quantity: number) => {
        const [q, average] = await s.level(B) as number[], moved = await live(s)
        const worth = moved.reduce((t, m) => t + (m.toWarehouseId ? 1 : -1) * m.lines.reduce((u: number, l: any) => u + l.quantity * l.resolvedUnitCost, 0), 0)
        const ledger = await s.inventory()
        if (q !== 10 + quantity || Math.abs(q * average! - 4 - worth) > 0.01 || Math.abs(ledger - worth) > 0.03) bad.push({ n, step, history, level: [q, average], worth, ledger })
      }
      let now = lines()
      const sum = () => now.reduce((t, l) => t + l[1], 0)
      history.push(now)
      const id = await booked(s, now, { number, takeStatedCosts: rnd() < 0.2 })
      await agree('booked', sum())
      for (let v = 2, last = 1 + int(0, 3); v <= last; v++) {
        now = lines()
        const take = rnd() < 0.3
        history.push([take ? 'tick' : '', now])
        await version(id, v, now, number)
        const r = await reconcile(s, id, { takeStatedCosts: take })
        if (!r.verified) bad.push({ n, v, history, unverified: r.warnings })
        await agree(`version ${v}`, sum())
        const again = await reconcile(s, id)
        if (again.bookedNow?.length) bad.push({ n, v, history, twice: again })
      }
      await remove(s, id)
      const end = await s.level(B)
      if (end[0] !== 10 || end[1] !== 0.4 || await s.inventory()) bad.push({ n, step: 'removed', history, end, ledger: await s.inventory() })
      await StockMovement.deleteMany({ orgId: s.orgId })
      const { JournalEntry, StockLevel } = await import('db/models')
      await JournalEntry.deleteMany({ orgId: s.orgId })
      await StockLevel.updateOne({ orgId: s.orgId, productId: s.ids[B] }, { $set: { quantity: 10, avgCost: 0.4 } })
      if (bad.length > 3) break
    }
    expect(bad).toEqual([])
  }, 600_000)
})
