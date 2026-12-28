import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mongoose } from 'db/connection'
import { AuditLog, DocFile, Invoice, StockMovement, User } from 'db/models'
import jwt from '@elysiajs/jwt'
import { Elysia } from 'elysia'
import { config } from 'config'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { tokenize } from 'services/biz/auth.service'
import { deleteDocFiles } from 'services/biz/files/doc-delete.service'
import { analyzeDocFilesBatch, commitDocFile, letGoDocFile, storedAnalyses } from 'services/biz/files/doc-pipeline.service'
import { reconcileDocFile } from 'services/biz/files/doc-reconcile.service'
import { isStaleBooking } from 'services/biz/files/doc-store.service'
import { createBillFromReceipts } from 'services/biz/receipt-bill.service'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { captureRejection } from '../helpers/capture-rejection'
import { delivery, next, send, supplier, world, type World } from '../helpers/import-papers'
import { createTestUser, createTestWarehouse } from '../helpers/factories'
import { moved, note, stored, version } from '../helpers/import-shop'
import { setupTestDB, teardownTestDB } from '../setup'

/**
 * FR-20.133, #1763: a delivery somebody entered in Movements by hand, and its paper in Files. Whichever comes second is asked
 * about before it is booked, and the question names the other one.
 */
beforeAll(setupTestDB)
afterAll(teardownTestDB)

const number = () => String(3000810000 + Number(next()))
const PAPER = 'ТЕСТ СЕНТЕР ЕООД', DAY = new Date('2026-08-27')
/** A receipt entered by hand, booked, of the day of the paper (`note`). */
const byHand = async (w: World, over: Record<string, unknown>, quantity = 10, unitCost = 2) =>
  String((await moved(w, 'Болт', quantity, { type: 'receipt', fromWarehouseId: undefined, toWarehouseId: w.warehouseId, date: DAY, ...over }, { unitCost, totalCost: quantity * unitCost }) as any).id)
const scan = async (w: World, n: string, quantity = 10, from = PAPER) => {
  const id = await stored(w, [['Болт', quantity, 2]], n)
  await DocFile.updateOne({ _id: id }, { $set: { extractedText: note([['Болт', quantity, 2]], n, from) } })
  await analyzeDocFilesBatch(w.orgId, w.uid, [id])
  return id
}
const question = (r: any) => [r.ok, r.code, warningKey(String(r.error))?.key]
const ASKED = [false, 'import_supplier_unsure', 'handAlike'], ASKED_DIFFERS = [...ASKED.slice(0, 2), 'handUnsure']

describe('a delivery entered by hand, then scanned', () => {
  it('its number in the reference: asked in the review and at the import, naming the movement, and nothing is booked', async () => {
    const w = await world(), a = await supplier(w, PAPER, '555555551'), n = number()
    const hand = await byHand(w, { reference: n, contactId: a }), before = await w.level()
    const id = await scan(w, n), m: any = await StockMovement.findById(hand).lean()
    const [row]: any = await storedAnalyses(w.orgId, { docFileIds: [id] })
    expect([row.recommended, row.warnings.some((x: string) => x.includes(m.movementNumber))]).toEqual([false, true])
    const r: any = await commitDocFile(w.orgId, w.uid, id)
    expect([question(r), r.number, await w.level()]).toEqual([ASKED, m.movementNumber, before])
    expect((await DocFile.findById(id).lean() as any).status).toBe('analyzed')
  })

  it('its number in words in the note, by nobody, and other goods: asked too', async () => {
    const w = await world(), n = number()
    await byHand(w, { notes: `Доставка по фактура № ${n}/27.08.2026 г., получена от Иван` }, 7)
    expect(question(await commitDocFile(w.orgId, w.uid, await scan(w, n)))).toEqual(ASKED_DIFFERS)
  })
})

describe('whose it is, as #1700 asks', () => {
  it('the paper’s supplier is not on file, and the delivery names one of another name: asked, whatever its day and goods', async () => {
    const w = await world(), a = await supplier(w, PAPER, '555555551'), n = number(), before = await w.level()
    await byHand(w, { reference: n, contactId: a, date: new Date('2026-08-20') }, 7)
    const r: any = await commitDocFile(w.orgId, w.uid, await scan(w, n, 10, 'ТЕСТ НЕПОЗНАТ ООД'))
    expect([question(r), await w.level()]).toEqual([ASKED_DIFFERS, [before[0]! + 7, 2]])
    for (const what of ['supplier not on file', 'supplier name', 'date', 'goods']) expect(String(r.error)).toContain(what)
  })

  it('a number of up to three digits: asked where the day or the goods agree too, and never otherwise; four digits need neither', async () => {
    const other = new Date('2026-08-20')
    for (const [n, over, quantity, asks] of [['123', { date: other }, 7, false], ['123', {}, 7, true], ['123', { date: other }, 10, true], ['0000123', { date: other }, 7, false], ['1234', { date: other }, 7, true]] as const) for (const named of [false, true]) {
      const w = await world(), a = await supplier(w, PAPER, '555555551')
      await byHand(w, { reference: n, ...over, ...(named ? { contactId: a } : {}) }, quantity)
      const id = await scan(w, n)
      // The reader of this layout takes four digits; a model reads a shorter one.
      await DocFile.updateOne({ _id: id }, { $set: { 'analysis.mapped.marker': `stokrazp:${n}` } })
      const r: any = await commitDocFile(w.orgId, w.uid, id)
      expect([n, over, quantity, named, r.ok]).toEqual([n, over, quantity, named, !asks])
    }
  })
})

const answered = (w: World, id: string, opts: Record<string, unknown>) => commitDocFile(w.orgId, w.uid, id, opts) as Promise<any>
const plan = (w: World, id: string, opts: Record<string, unknown> = {}) => reconcileDocFile(w.orgId, w.uid, id, opts as any) as Promise<any>
const rowOf = (id: string) => DocFile.findById(id).lean() as Promise<any>
const movementOf = (id: string) => StockMovement.findById(id).lean() as Promise<any>

describe('it is the same delivery', () => {
  it('the scan is kept with that movement, nothing is booked, and another copy of the paper is here already', async () => {
    const w = await world(), n = number(), hand = await byHand(w, { reference: n, notes: 'от Иван' }), before = await w.level(), count = await StockMovement.countDocuments({ orgId: w.orgId })
    const id = await scan(w, n), r = await answered(w, id, { same: hand })
    expect([r.ok, r.kept, r.differs, r.id]).toEqual([true, true, false, hand])
    expect([await w.level(), await StockMovement.countDocuments({ orgId: w.orgId })]).toEqual([before, count])
    const row = await rowOf(id)
    expect([row.status, row.committedIds.map(String), isStaleBooking(row), (await movementOf(hand)).notes]).toEqual(['committed', [hand], false, `от Иван (stokrazp:${n})`])
    const copy = await scan(w, `${Number(n) + 5000}`)
    await DocFile.updateOne({ _id: copy }, { $set: { extractedText: note([['Болт', 10, 2]], n, PAPER) } })
    await analyzeDocFilesBatch(w.orgId, w.uid, [copy], { force: true })
    expect([warningKey(String((await answered(w, copy, {})).error))?.key, await w.level()]).toEqual(['duplicateBooked', before])
  })

  it('what the paper says otherwise goes through the plan, once, and a new version of it after that', async () => {
    const w = await world(), n = number(), hand = await byHand(w, { reference: n }, 7), id = await scan(w, n, 10)
    const r = await answered(w, id, { same: hand })
    expect([r.ok, r.differs, (await storedAnalyses(w.orgId, { docFileIds: [id] }) as any)[0].reconcilable, await w.level()]).toEqual([true, true, true, [107, 2]])
    const p = await plan(w, id)
    expect([p.deltas.map((d: any) => [d.bookedNet, d.newNet, d.delta]), p.others]).toEqual([[[7, 10, 3]], undefined])
    expect((await plan(w, id, { execute: true })).verified).toBe(true)
    expect([await w.level(), isStaleBooking(await rowOf(id)), (await plan(w, id)).deltas]).toEqual([[110, 2], false, []])
    await version(id, 2, [['Болт', 12, 2]], n)
    await analyzeDocFilesBatch(w.orgId, w.uid, [id])
    expect([(await rowOf(id)).analysis.duplicate?.hand, (await plan(w, id)).deltas.map((d: any) => d.delta)]).toEqual([undefined, [2]])
    expect((await letGoDocFile(w.orgId, w.uid, id) as any).code).toBe('hand_reconciled')
    // Removed with all it booked: the difference goes back, the delivery entered by hand stays.
    const gone = await deleteDocFiles(w.orgId, w.uid, [id], { execute: true, force: true })
    expect([gone.deleted, gone.reversals!.length, await w.level(), (await movementOf(hand)).reversedBy, (await movementOf(hand)).notes]).toEqual([[n], 1, [107, 2], undefined, ''])
  })

  it('another price is said by the plan', async () => {
    const w = await world(), n = number(), hand = await byHand(w, { reference: n }, 10, 3), id = await scan(w, n)
    expect(question(await answered(w, id, {}))).toEqual(ASKED_DIFFERS)
    expect((await answered(w, id, { same: hand })).differs).toBe(true)
    const p = await plan(w, id)
    expect([p.deltas, p.statedCosts > 0 || p.warnings.length > 0]).toEqual([[], true])
  })

  it('taken back: the delivery is as it was entered, and the paper is asked about again', async () => {
    const w = await world(), n = number(), hand = await byHand(w, { reference: n, notes: 'от Иван' }), id = await scan(w, n)
    await answered(w, id, { same: hand })
    expect((await letGoDocFile(w.orgId, w.uid, id))?.ok).toBe(true)
    const row = await rowOf(id)
    expect([(await movementOf(hand)).notes, row.committedIds, row.handIds, row.status, await w.level()]).toEqual(['от Иван', [], undefined, 'extracted', [110, 2]])
    await analyzeDocFilesBatch(w.orgId, w.uid, [id])
    expect(question(await answered(w, id, {}))).toEqual(ASKED_DIFFERS)
    expect((await answered(w, id, { same: hand })).ok).toBe(true)
  })

  it('refused: a draft, one taken back since, one that the question does not name, a second file at the same moment', async () => {
    const w = await world(), n = number(), hand = await byHand(w, { reference: n }), stranger = await byHand(w, { reference: 'x' }), id = await scan(w, n)
    expect((await answered(w, id, { same: stranger })).code).toBe('hand_gone')
    await StockMovement.updateOne({ _id: hand }, { $set: { status: 'draft' } })
    expect((await answered(w, id, { same: hand })).code).toBe('hand_draft')
    await StockMovement.updateOne({ _id: hand }, { $set: { status: 'completed' } })
    const copy = await scan(w, `${Number(n) + 5000}`)
    await DocFile.updateOne({ _id: copy }, { $set: { analysis: (await rowOf(id)).analysis } })
    const both = await Promise.all([answered(w, id, { same: hand }), answered(w, copy, { same: hand })])
    expect(both.filter(r => r.ok).length).toBe(1)
    expect((await letGoDocFile(w.orgId, w.uid, both[0]!.ok ? id : copy))?.ok).toBe(true)
    await StockMovement.updateOne({ _id: hand }, { $set: { reversedBy: w.uid } })
    await analyzeDocFilesBatch(w.orgId, w.uid, [id], { force: true })
    expect((await answered(w, id, { same: hand })).code).toBe('hand_gone')
  })
})

describe('#1770: one paper received by hand in parts', () => {
  /** A paper of 10 of which 6 and `second` came by hand, one after the other. */
  async function parts(second = 4, over: Record<string, unknown> = {}) {
    const w = await world(), n = number(), a = await byHand(w, { reference: n, notes: 'първа' }, 6), b = await byHand(w, { reference: `ф-ра ${n}`, ...over }, second)
    return { w, n, a, b, id: await scan(w, n, 10), came: 100 + 6 + second }
  }
  const at = async (w: World) => (await w.level())[0]
  const marks = async (...ids: string[]) => Promise.all(ids.map(async i => String((await movementOf(i)).notes ?? '').includes('stokrazp:')))

  it('said to be this delivery together: kept with both, no difference, and both are let go of', async () => {
    const { w, a, b, id, came } = await parts(), r = await answered(w, id, { same: [a, b] })
    expect([r.ok, r.kept, r.differs, r.ids]).toEqual([true, true, false, [a, b]])
    const row = await rowOf(id)
    expect([row.committedIds.map(String), row.handIds.map(String), isStaleBooking(row), await marks(a, b), await at(w)]).toEqual([[a, b], [a, b], false, [true, true], came])
    const p = await plan(w, id)
    expect([p.deltas, p.others]).toEqual([[], undefined])
    expect((await letGoDocFile(w.orgId, w.uid, id))?.ok).toBe(true)
    expect([(await movementOf(a)).notes, (await movementOf(b)).notes, (await rowOf(id)).handIds, await at(w)]).toEqual(['първа', '', undefined, came])
  })

  it('only one is said to be it, whichever: the plan asks about the other before a difference is booked, and counts it', async () => {
    for (const first of [0, 1]) {
      const { w, a, b, id, came } = await parts(), one = [a, b][first]!, other = [b, a][first]!
      expect((await answered(w, id, { same: one })).differs).toBe(true)
      const p = await plan(w, id)
      expect(p.others.map((o: any) => [o.id, o.whose, o.hand])).toEqual([[other, null, true]])
      const refused = await plan(w, id, { execute: true })
      expect([refused.blocked, refused.executed, await at(w)]).toEqual([true, false, came])
      expect((await plan(w, id, { mine: [other] })).deltas).toEqual([])
      expect(await marks(other)).toEqual([false])
      const done = await plan(w, id, { mine: [other], execute: true })
      expect([done.executed, done.verified, done.bookedNow, await at(w), isStaleBooking(await rowOf(id)), await marks(other)]).toEqual([true, true, [], came, false, [true]])
      expect([new Set((await rowOf(id)).handIds.map(String)), (await plan(w, id)).others]).toEqual([new Set([a, b]), undefined])
      expect((await letGoDocFile(w.orgId, w.uid, id))?.ok).toBe(true)
      expect([await marks(a, b), await at(w)]).toEqual([[false, false], came])
    }
  })

  it('the parts are less than the paper: the difference alone is booked, and a removal takes only that back', async () => {
    const { w, a, b, id } = await parts(3)
    expect((await answered(w, id, { same: [a, b] })).differs).toBe(true)
    expect((await plan(w, id, { execute: true })).verified).toBe(true)
    expect(await at(w)).toBe(110)
    const gone = await deleteDocFiles(w.orgId, w.uid, [id], { execute: true, force: true })
    expect([gone.reversals!.length, await at(w), (await movementOf(a)).reversedBy, (await movementOf(b)).reversedBy, await marks(a, b)]).toEqual([1, 109, undefined, undefined, [false, false]])
  })

  it('a part counted in the plan, beside a difference: a removal leaves its goods in stock too', async () => {
    const { w, a, b, id } = await parts(3)
    await answered(w, id, { same: a })
    expect([(await plan(w, id, { mine: [b], execute: true })).bookedNow.length, await at(w)]).toEqual([1, 110])
    await deleteDocFiles(w.orgId, w.uid, [id], { execute: true, force: true })
    expect([await at(w), (await movementOf(b)).reversedBy, await marks(a, b)]).toEqual([109, undefined, [false, false]])
  })

  it('said once to be another delivery, at the import or in the plan: it is not asked about again', async () => {
    const { w, n, a, b, id } = await parts()
    await answered(w, id, { same: a, another: [b] })
    const p = await plan(w, id)
    expect([p.others, p.deltas.map((d: any) => d.delta)]).toEqual([undefined, [4]])
    const two = await parts()
    await answered(two.w, two.id, { same: two.a })
    expect((await plan(two.w, two.id, { theirs: [two.b], execute: true })).bookedNow.length).toBe(1)
    for (const [x, number, nr] of [[w, n, id], [two.w, two.n, two.id]] as const) {
      await version(nr, 2, [['Болт', 12, 2]], number)
      expect((await plan(x, nr)).others).toBeUndefined()
    }
    // Let go of, everything is asked anew.
    expect((await letGoDocFile(w.orgId, w.uid, id))?.ok).toBe(true)
    expect((await rowOf(id)).handApart).toBeUndefined()
    await analyzeDocFilesBatch(w.orgId, w.uid, [id])
    expect((await answered(w, id, {})).hand.length).toBe(2)
  })

  it('a real shortage, one receipt by hand: its difference, and no question', async () => {
    const w = await world(), n = number(), hand = await byHand(w, { reference: n }, 6), id = await scan(w, n, 10)
    await answered(w, id, { same: hand })
    const p = await plan(w, id)
    expect([p.others, p.deltas.map((d: any) => d.delta), p.warnings.map((x: string) => warningKey(x)?.key)]).toEqual([undefined, [4], []])
  })

  it('all or none: with one that is a draft, or taken back since, no other is kept with', async () => {
    for (const [change, code] of [[{ status: 'draft' }, 'hand_draft'], [{ reversedBy: '64b000000000000000000001' }, 'hand_gone']] as const) {
      const { w, a, b, id } = await parts()
      await StockMovement.updateOne({ _id: b }, { $set: change })
      expect((await answered(w, id, { same: [a, b] })).code).toBe(code)
      expect([await marks(a, b), (await rowOf(id)).committedIds]).toEqual([[false, false], []])
    }
  })

  it('one of them is changed at that very moment: no other is kept with, and in the plan nothing is booked', async () => {
    const { w, a, b, id } = await parts(3), updateOne = StockMovement.updateOne
    /** Somebody else's change of `b`, right as the first of the marks is written. */
    const changeMeanwhile = () => {
      (StockMovement as any).updateOne = function (this: any, ...args: any[]) {
        StockMovement.updateOne = updateOne
        const change = StockMovement.collection.updateOne({ _id: new mongoose.Types.ObjectId(b) } as any, { $inc: { revision: 1 } } as any)
        return change.then(() => updateOne.apply(this, args as any))
      }
    }
    try {
      changeMeanwhile()
      expect((await answered(w, id, { same: [a, b] })).code).toBe('hand_gone')
      expect([await marks(a, b), (await rowOf(id)).handIds]).toEqual([[false, false], undefined])
      await answered(w, id, { same: a })
      changeMeanwhile()
      const said = await captureRejection(plan(w, id, { mine: [b], execute: true }))
      expect([!!said, await at(w), await marks(b)]).toEqual([true, 109, [false]])
    } finally {
      StockMovement.updateOne = updateOne
    }
    expect((await plan(w, id, { mine: [b], execute: true })).verified).toBe(true)
    expect(await at(w)).toBe(110)
  })

  it('a part that is not confirmed is named by the plan, and does not hold it up', async () => {
    const { w, a, b, id } = await parts()
    await StockMovement.updateOne({ _id: b }, { $set: { status: 'draft' } })
    await answered(w, id, { same: a })
    const p = await plan(w, id), m = await movementOf(b)
    expect([p.others, p.warnings.map((x: string) => warningKey(x))]).toEqual([undefined, [{ key: 'handPartDraft', params: { number: m.movementNumber } }]])
    expect((await plan(w, id, { mine: [b] })).deltas.map((d: any) => d.delta)).toEqual([4])
  })

  it('of another supplier, of another organisation, or never named by the question: no part of it', async () => {
    const { w, n, a, id } = await parts(), foreign = await world(), theirs = await byHand(foreign, { reference: n }, 4), stranger = await byHand(w, { reference: 'x' }, 4)
    for (const x of [theirs, stranger]) expect((await answered(w, id, { same: [a, x] })).code).toBe('hand_gone')
    await answered(w, id, { same: a })
    for (const x of [theirs, stranger]) expect((await plan(w, id, { mine: [x], execute: true })).blocked).toBe(true)
    expect([await marks(theirs, stranger), (await rowOf(id)).handIds.map(String)]).toEqual([[false, false], [a]])
  })
})

describe('it is another delivery', () => {
  it('booked on the person’s word, and only about the one that was asked', async () => {
    const w = await world(), n = number(), one = await byHand(w, { reference: n }, 7), id = await scan(w, n)
    const two = await byHand(w, { notes: `ф-ра ${n}` }, 3)
    expect((await answered(w, id, { another: [one] })).number).toBe((await movementOf(two)).movementNumber)
    expect((await answered(w, id, { another: [one, two] })).ok).toBe(true)
    expect(await w.level()).toEqual([120, 2])
    await version(id, 2, [['Болт', 12, 2]], n)
    expect((await plan(w, id)).deltas.map((d: any) => d.delta)).toEqual([2])
  })
})

describe('beside another paper of the number that cannot be told apart', () => {
  it('the delivery entered by hand is asked about first, then the other one, and nothing is booked between', async () => {
    const w = await world(), n = number(), hand = await byHand(w, { reference: n }), other = await send(w, 'movement', delivery(w, n, {}, 7), { allowDuplicate: true })
    expect(other.ok).toBe(true)
    const id = await scan(w, n), before = await w.level(), first = await answered(w, id, {})
    expect([question(first), first.hand.map((h: any) => h.id)]).toEqual([ASKED_DIFFERS, [hand]])
    const second = await answered(w, id, { another: [hand] })
    expect([second.ok, warningKey(String(second.error))?.key, second.hand, second.id]).toEqual([false, 'paperUnsure', undefined, other.id])
    expect((await answered(w, id, { same: hand })).kept).toBe(true)
    expect(await w.level()).toEqual(before)
  })
})

describe('nothing is asked', () => {
  const quiet: Array<[string, (w: World, n: string) => Promise<unknown>]> = [
    ['a longer number', (w, n) => byHand(w, { reference: `${n}1`, notes: `фактура 1${n}` })],
    ['another supplier’s of the number', async (w, n) => byHand(w, { reference: n, contactId: await supplier(w, 'ТЕСТ ДРУГ ЕАД', '444444447') }, 7)],
    ['one cancelled', async (w, n) => StockMovement.updateOne({ _id: await byHand(w, { reference: n }, 7) }, { $set: { status: 'cancelled' } })],
    ['one taken back', async (w, n) => StockMovement.updateOne({ _id: await byHand(w, { reference: n }, 7) }, { $set: { reversedBy: w.uid } })],
    ['one of another time of the year', (w, n) => byHand(w, { reference: n, date: new Date('2026-03-01') })],
    ['goods that leave', (w, n) => moved(w, 'Болт', 1, { reference: n, date: DAY })],
    ['an order’s number', (w, n) => byHand(w, { notes: `по поръчка № ${n}` })],
  ]
  for (const [what, make] of quiet) it(what, async () => {
    const w = await world(), n = number()
    await supplier(w, PAPER, '555555551')
    await make(w, n)
    expect((await answered(w, await scan(w, n), {})).ok).toBe(true)
  })
})

describe('what stands on the delivery entered by hand', () => {
  it('a bill made from it: asked, kept, and the bill stays as it is', async () => {
    const w = await world(), a = await supplier(w, PAPER, '555555551'), n = number(), hand = await byHand(w, { reference: n, contactId: a })
    await createBillFromReceipts(w.orgId, { id: w.uid } as any, { movementIds: [hand], contactId: a } as any)
    const bill: any = await Invoice.findOne({ orgId: w.orgId }).lean(), id = await scan(w, n)
    expect((await answered(w, id, { same: hand })).ok).toBe(true)
    expect([String((await movementOf(hand)).invoiceId), (await Invoice.findById(bill._id).lean() as any).total, await w.level()]).toEqual([String(bill._id), bill.total, [110, 2]])
  })
  it('it is in another warehouse: the question says so, and the plan books nothing', async () => {
    const w = await world(), n = number(), other = String((await createTestWarehouse(w.org._id, { name: 'Втори' } as any))._id)
    const hand = await byHand(w, { reference: n, toWarehouseId: other }), id = await scan(w, n)
    expect(String((await answered(w, id, {})).error)).toContain('warehouse')
    expect((await answered(w, id, { same: hand })).ok).toBe(true)
    await version(id, 2, [['Болт', 12, 2]], n)
    expect((await plan(w, id, { execute: true })).otherStore).toEqual({ booked: 'Втори', named: 'Main' })
  })
})

describe('a receipt entered by hand whose number Files has booked', () => {
  const draft = async (w: World, over: Record<string, unknown>, quantity = 10) => {
    const m: any = await StockMovement.create({ orgId: w.orgId, movementNumber: `SM-H${next()}`, type: 'receipt', status: 'draft', date: DAY, toWarehouseId: w.warehouseId, lines: [{ productId: w.ids['Болт'], quantity, unitCost: 2, totalCost: quantity * 2 }], totalAmount: quantity * 2, createdBy: w.uid, ...over })
    return String(m._id)
  }
  it('confirmed: asked, naming the booked one, and nothing moves; said to be another delivery, it is booked', async () => {
    const w = await world(), n = number()
    const admin: any = await createTestUser(w.org._id, { role: 'admin', username: 'boss' } as any), app = new Elysia().use(movementController)
    const token = await (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt.sign(await tokenize((await User.findById(admin._id).exec())!))
    const confirm = async (id: string, body = {}) => { const r = await app.handle(new Request(`http://localhost/org/${w.orgId}/warehouse/movement/${id}/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) })); return [r.status, await r.json()] as [number, any] }
    const paper = await scan(w, n), booked: any = await answered(w, paper, {}), before = await w.level()
    const id = await draft(w, { notes: `фактура ${n}` }), [status, said] = await confirm(id)
    expect([status, said.code, said.deliveries.map((d: any) => d.id)]).toEqual([409, 'delivery_booked', [booked.id]])
    expect([await w.level(), (await movementOf(id)).status]).toEqual([before, 'draft'])
    expect([(await confirm(id, { anotherDelivery: true }))[0], await w.level()]).toEqual([200, [120, 2]])
    expect((await confirm(await draft(w, { reference: `${n}1` })))[0]).toBe(200)
    expect((await confirm(await draft(w, { reference: n, contactId: w.b })))[0]).toBe(409)
    // #1770: the first part came by hand, and the paper brought the rest: a second part entered now is asked about beside both.
    const m = number(), first = await byHand(w, { reference: m }, 6), whole = await scan(w, m, 10)
    await answered(w, whole, { same: first })
    await plan(w, whole, { execute: true })
    expect((await confirm(await draft(w, { reference: m }, 4)))[1].deliveries.map((d: any) => d.quantity)).toEqual([6, 4])
  })
})

describe('#1764: a booking that named no supplier and was given one since', () => {
  it('a corrected scan of another supplier on file is asked about; one of the same is not', async () => {
    for (const [from, asks] of [['ТЕСТ ДРУГ ЕАД', true], ['Бета ООД', false]] as const) {
      const w = await world(), n = number(), id = await scan(w, n, 5, 'ТЕСТ НЕПОЗНАТ ООД'), r: any = await answered(w, id, {})
      await supplier(w, 'ТЕСТ ДРУГ ЕАД', '444444447')
      // A person makes the bill of it, and names its supplier there: `receipt-bill.service` writes it on the movement and in the trail.
      await createBillFromReceipts(w.orgId, { id: w.uid } as any, { movementIds: [r.id], contactId: w.b } as any)
      for (let i = 0; i < 50 && !await AuditLog.exists({ orgId: w.orgId, entityType: 'stock_movement', 'changes.field': 'contactId' }); i++) await Bun.sleep(20)
      await version(id, 2, [['Болт', 7, 2]], n)
      await DocFile.updateOne({ _id: id }, { $set: { extractedText: note([['Болт', 7, 2]], n, from) } })
      await analyzeDocFilesBatch(w.orgId, w.uid, [id])
      const again: any = await answered(w, id, {})
      expect([from, again.ok, warningKey(String(again.error))?.key === 'ownUnsure', await w.level()]).toEqual([from, false, asks, [105, 2]])
    }
  })
})
