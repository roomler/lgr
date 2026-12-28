import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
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
