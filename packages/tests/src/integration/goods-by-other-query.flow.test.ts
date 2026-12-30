import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { mongoose } from 'db/connection'
import { Invoice, StockMovement } from 'db/models'
import { MARKED, NOT_MARKED_PLAINLY, goodsByOther } from 'services/biz/doc-import/hand-delivery'
import { setupTestDB, teardownTestDB } from '../setup'

/**
 * #1828: the look for a removed paper's goods read every receipt of Files whole, and dropped them in the code. The query leaves
 * them out now, and answers as the code did: asked of random notes and of random movements, with the query's part and without.
 */
beforeAll(async () => { await setupTestDB() })
afterAll(teardownTestDB)

/** A row of its own dice: a run that fails says which seed, and that seed fails again. */
const SEED = Number(process.env.LGR_TEST_SEED) || Math.floor(Math.random() * 1e9)
let state = SEED
const dice = (n: number) => { state = (state * 1664525 + 1013904223) % 4294967296; return Math.floor((state / 4294967296) * n) }
const pick = <T>(of: readonly T[]): T => of[dice(of.length)]!
const oid = () => new mongoose.Types.ObjectId()
const T0 = new Date('2026-12-10T10:00:00Z').getTime(), HOUR = 3_600_000

const MARKS = ['doc:', 'reconcile:', 'docdelete:', 'stokrazp:', 'corr:', 'sklrazp:', 'sklisk:', 'storeOperations:', 'Stokrazp:', 'doc', 'stokrazp :', 'corr：']
/** What stands before a mark: a sign, a letter or a digit of any alphabet, a combining sign, a line's end, half of a pair. */
const BEFORE = ['', ' ', '(', '-', '_', '/', ':', '@', '[', '^', '`', '{', '~', '\n', '\t', 'a', 'Z', '7', 'ж', 'Ж', 'ß', 'é', 'e\u0301', '„', '—', '\u00a0', '№', '٣', '½', '漢', '🔩', '\u200b', '\ufeff', '$', '\\']
const WORDS = ['Доставки — 2026-12-10', 'Болтове', 'по ф-ра 12', 'by hand', '', 'mydoc: x', 'ръчно']
const note = (): string | null | undefined => {
  if (dice(12) === 0) return pick([undefined, null, ''])
  return Array.from({ length: 1 + dice(3) }, () => `${pick(WORDS)}${pick(BEFORE)}${dice(3) ? pick(MARKS) : ''}${pick(['', '3000702001', ')'])}`).join(pick(['', ' ', '\n']))
}
let seq = 0
const movement = (orgId: any, over: Record<string, unknown>) => ({
  _id: oid(), orgId, movementNumber: `SM-2026-${String(++seq).padStart(6, '0')}`, type: 'receipt', status: 'completed', date: new Date(T0), lines: [], totalAmount: 0, createdAt: new Date(T0), updatedAt: new Date(T0), ...over,
})
const left = (rows: any[]) => rows.filter(m => !MARKED.test(String(m.notes ?? ''))).map(m => String(m._id)).sort()

describe(`seed ${SEED}`, () => {
  it('of 6000 random notes, what the query and the code leave is what the code alone leaves; the plain marks never come', async () => {
    const orgId = oid(), rows = Array.from({ length: 6000 }, () => movement(orgId, { notes: note() }))
    await StockMovement.collection.insertMany(rows as any[])
    const found: any[] = await StockMovement.find({ orgId, notes: NOT_MARKED_PLAINLY } as any).lean()
    expect(left(found)).toEqual(left(rows))
    const plain = rows.filter(m => /(?:^|[ (])(?:doc|stokrazp|corr):/.test(String(m.notes ?? '')))
    expect([plain.length > 30, plain.filter(m => found.some(f => String(f._id) === String(m._id))).length]).toEqual([true, 0])
  }, 60_000)

  it('of random movements, the look answers the same with the query\'s part and without it', async () => {
    const find = StockMovement.find.bind(StockMovement)
    let asked = 0
    for (let world = 0; world < 60; world++) {
      const orgId = oid(), org = String(orgId), wh = oid(), articles = [oid(), oid(), oid()]
      const lines = (n = 1 + dice(3)) => Array.from({ length: n }, () => ({ productId: pick(articles), quantity: pick([1, 2, 5, 7, 10, -3]), unitCost: 3, totalCost: 3 }))
      const invoices = [['received', 'incoming'], ['voided', 'incoming'], ['sent', 'outgoing']].map(([status, direction], i) => ({ _id: oid(), orgId, invoiceNumber: `I-${world}-${i}`, status, direction, createdAt: new Date(T0), updatedAt: new Date(T0) }))
      await Invoice.collection.insertMany(invoices as any[])
      const into = dice(3) > 0, paper = articles.slice(0, 1 + dice(3)).map(productId => ({ productId: String(productId), quantity: pick([1, 2, 5, 7, 10]) }))
      const back = movement(orgId, { ...(into ? { toWarehouseId: wh } : { type: 'dispatch', fromWarehouseId: wh }), notes: 'Искане (sklisk:77)', lines: paper.map(l => ({ ...l, productId: new mongoose.Types.ObjectId(l.productId) })), reversedAt: new Date(T0 + 2 * HOUR) })
      const others = Array.from({ length: 1 + dice(8) }, () => {
        const type = pick(['receipt', 'receipt', 'dispatch', 'adjustment', 'transfer']), goesIn = type === 'receipt' || (type !== 'dispatch' && dice(2) === 0)
        return movement(orgId, {
          type, ...(goesIn ? { toWarehouseId: wh } : { fromWarehouseId: wh }), notes: dice(2) ? note() : pick(['ръчно', undefined]), lines: lines(), createdAt: new Date(T0 + (dice(400) - 200) * HOUR),
          status: dice(8) ? 'completed' : 'cancelled', ...(dice(8) ? {} : { reversedBy: oid() }), ...(dice(4) ? {} : { invoiceId: pick(invoices)._id }),
        })
      })
      await StockMovement.collection.insertMany([back, ...others] as any[])
      const mapped = [{ type: into ? 'receipt' : 'dispatch', date: new Date(T0), marker: 'sklisk:77', ...(into ? { toWarehouseId: String(wh) } : { fromWarehouseId: String(wh) }), lines: paper }] as any
      const look = async () => (await goodsByOther(org, mapped, [back])).map((m: any) => m.movementNumber)
      const now = await look()
      let without = 0
      const spy = spyOn(StockMovement, 'find').mockImplementation(((q: any, ...rest: any[]) => {
        if (q?.notes === NOT_MARKED_PLAINLY) { without++; const { notes: _notes, ...whole } = q; return find(whole, ...rest) }
        return find(q, ...rest)
      }) as any)
      try { expect([world, now]).toEqual([world, await look()]) } finally { spy.mockRestore() }
      expect(without).toBeGreaterThan(0)
      if (now.length) asked++
    }
    // The random worlds ask in some, and in some do not.
    expect([asked > 5, asked < 58]).toEqual([true, true])
  }, 60_000)
})
