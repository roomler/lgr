import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { config } from 'config'
import { DocFile, File as FileModel, InventoryCount, Invoice, Product, StockMovement } from 'db/models'
import { completeInventoryCount } from 'services/biz/inventory-count-complete.service'
import { duplicateFor } from 'services/biz/doc-import/duplicate-view'
import { storeDocument } from 'services/biz/files/doc-store.service'
import * as trashing from 'services/biz/files/doc-trash'
import { WARNING_KEYS, warningKey } from 'ui-shared/composables/docWarningText'
import { KINDS, closeFilesPage, filesPage, openFilesPage, pdf, receiptOf, type Page, type Row } from '../helpers/files-page'
import { supplier } from '../helpers/import-papers'
import { moved } from '../helpers/import-shop'
import { setupTestDB, teardownTestDB } from '../setup'

/**
 * #1818: a paper whose document was removed, uploaded and imported again, by the requests of the Files page. Reversed by the removal,
 * its earlier booking is not in the way; however else it meets one, nothing is booked twice.
 */
beforeAll(async () => { await setupTestDB(); openFilesPage() })
afterAll(async () => { closeFilesPage(); await teardownTestDB() })

const N = '3000702001', PAPER: Row[] = [['Болт', 10, 3]]
const key = (r: any) => [r.ok, r.number, warningKey(String(r.error))?.key]
const BOOKED = [110, 2.0909], FULL = [100, 2]
const last = async (s: Page): Promise<any> => StockMovement.findOne({ orgId: s.orgId }).sort({ _id: -1 }).lean()
/** Reverted in Movements, by the page's request. */
const revert = (s: Page, id: string) => s.call('POST', `/warehouse/movement/${id}/revert`)
/** A receipt entered by hand, booked. */
const byHand = async (s: Page, quantity = 10, over: Record<string, unknown> = {}) => String((await moved(s, 'Болт', quantity, { type: 'receipt', fromWarehouseId: undefined, toWarehouseId: s.warehouseId, ...over }, { unitCost: 3, totalCost: quantity * 3 }) as any).id)

describe('each kind of document, removed and entered again from its paper', () => {
  for (const [kind, paper] of Object.entries(KINDS)) for (const rollback of [true, false]) {
    it(`${kind}, its bookings ${rollback ? 'undone' : 'kept'}: stock, average, balance and number are those of the paper, once`, async () => {
      const s = await filesPage(), one = await paper(N)
      const first = await s.enter(one)
      expect([kind, first.said.ok, first.said.error, first.row.error]).toEqual([kind, true, undefined, undefined])
      const once = await s.stands(), removed = await s.remove([first.id], { rollback })
      const { said } = await s.enter(one), now = await s.stands()
      if (rollback && kind === 'sales_invoice') {
        // Its number is the voided one's for good. Said before the removal, and at the import, which keeps nothing.
        expect([removed.plans[0].warnings.map((w: string) => warningKey(w)?.key), key(said), now[0], now[3]]).toEqual([['numberStaysTaken'], [false, undefined, 'numberTaken'], FULL, 0])
        return
      }
      // A void takes a bill's goods out at the average, from wherever it is done: not this removal's own.
      if (rollback && kind === 'bill') { expect((now[0] as number[])[1]).toBe(2.1736); (once[0] as number[])[1] = 2.1736 }
      expect([said.ok, now]).toEqual([rollback, once])
      // Kept, the refusal names the booking that stands; undone, the paper has one of its own.
      expect(String(first.said.issuedNumber).includes(said.number)).toBe(!rollback)
    })
  }

  it('three times over, and with other quantities: always the last paper alone', async () => {
    const s = await filesPage()
    for (const quantity of [10, 7, 10]) {
      const { id, said } = await s.enter(receiptOf(N, [['Болт', quantity, 3]]))
      expect([said.ok, (await s.level())[0]]).toEqual([true, 100 + quantity])
      await s.remove([id])
      expect(await s.level()).toEqual(FULL)
    }
  })
})

/** A receipt entered by hand of the paper's goods and others beside them. */
const byHandBoth = (s: Page) => byHand(s, 10, { lines: [{ productId: s.ids['Болт'], quantity: 10, unitCost: 3, totalCost: 30 }, { productId: s.ids['Гайка'], quantity: 5, unitCost: 2, totalCost: 10 }] })

describe('an earlier booking that is still in the way', () => {
  /** Booked, the file removed with its bookings kept, and the movement reverted in Movements. */
  const takenBack = async () => {
    const s = await filesPage(), { id, said } = await s.enter(receiptOf(N, PAPER))
    await s.remove([id], { rollback: false })
    await revert(s, said.id)
    expect(await s.level()).toEqual(FULL)
    return { s, number: said.number as string }
  }

  it('reverted by hand: refused in words of its own, the document stays in the list, and is booked once with „Allow duplicates"', async () => {
    const { s, number } = await takenBack(), { id, row, said } = await s.enter(receiptOf(N, PAPER))
    expect([row.recommended, row.committable, row.warnings.map((w: string) => warningKey(w)?.key)]).toEqual([false, true, ['takenBack']])
    expect([key(said), await s.level(), (await s.doc(id)).status]).toEqual([[false, number, 'takenBack'], FULL, 'analyzed'])
    expect((await s.book([id], { allowDuplicate: true }))[0].ok).toBe(true)
    expect(await s.level()).toEqual(BOOKED)
  })

  it('reverted by hand, and entered by hand since: with the number the delivery is asked about, without it the goods are', async () => {
    for (const [over, says] of [[{ reference: N, date: new Date('2026-12-10') }, 'handUnsure'], [{}, 'goodsByOther']] as const) {
      const { s } = await takenBack()
      const hand: any = await StockMovement.findById(await byHand(s, 10, over)).lean()
      expect(key((await s.enter(receiptOf(N, PAPER))).said)).toEqual([false, hand.movementNumber, says])
      expect(await s.level()).toEqual(BOOKED)
    }
  })

  it('a stock note undone by the removal, and its goods taken out by hand since: asked', async () => {
    const s = await filesPage(), note = await KINDS.transfer_note!(N), { id, said } = await s.enter(note)
    await s.remove([id])
    const { type }: any = await StockMovement.findById(said.id).lean()
    await moved(s, 'Болт', 10, { type })
    expect([key((await s.enter(note)).said)[2], (await s.level())[0]]).toEqual(['goodsByOther', 90])
  })

  it('imported again since: that one is in the way, and is the one that is named', async () => {
    const s = await filesPage(), a = await s.enter(receiptOf(N, PAPER))
    await s.remove([a.id])
    const b = await s.enter(receiptOf(N, PAPER))
    await s.remove([b.id], { rollback: false })
    expect(key((await s.enter(receiptOf(N, PAPER))).said)).toEqual([false, b.said.number, 'duplicateBooked'])
    expect(await s.level()).toEqual(BOOKED)
  })

  it('of a correction only one side was reverted by hand: the side that stands is named', async () => {
    const s = await filesPage(), paper = await KINDS.correction!(N), { id, said } = await s.enter(paper)
    await s.remove([id], { rollback: false })
    const [plus, minus]: any[] = await StockMovement.find({ orgId: s.orgId }).sort({ _id: 1 }).lean()
    await revert(s, String(plus._id))
    expect([said.ok, key((await s.enter(paper)).said)]).toEqual([true, [false, minus.movementNumber, 'duplicateBooked']])
    // A second removal has nothing to take back, and what a person took back is still asked about.
    await revert(s, String(minus._id))
    expect(key((await s.enter(paper)).said)[2]).toBe('takenBack')
  })

  it('what the removal took back was brought in again by hand: in the way', async () => {
    const s = await filesPage()
    await Product.updateOne({ _id: s.ids['Болт'] }, { $set: { costingMethod: 'standard', standardCost: 3 } })
    const { id, said } = await s.enter(receiptOf(N, PAPER))
    await s.remove([id])
    // An article at a standard cost goes back by an adjustment, which is no reversal and can be taken back itself.
    const back = await last(s)
    expect([said.ok, back.type, back.reversalOf]).toEqual([true, 'adjustment', undefined])
    await Product.updateOne({ _id: s.ids['Болт'] }, { $unset: { costingMethod: 1, standardCost: 1 } })
    await revert(s, String(back._id))
    const before = await s.level()
    expect([before[0], (await s.enter(receiptOf(N, PAPER))).said.ok, await s.level()]).toEqual([110, false, before])
  })

  it('a role that reads no stock movements is told so without the number', () => {
    const reason = 'booked before, and taken back by hand'
    const cut = duplicateFor({ id: 'x', capabilities: [] } as any, { target: 'movement', mapped: {}, duplicate: { reason, number: 'SM-1' } } as any)
    expect([cut.duplicate as any, warningKey(reason)?.key]).toEqual([{ reason }, 'takenBackHere'])
  })
})

describe('undone by the removal, and the same goods in stock by another way', () => {
  const correction = (s: Page, quantity: number, name = 'Болт') => moved(s, name, quantity, { type: 'adjustment', fromWarehouseId: undefined, toWarehouseId: s.warehouseId }, { unitCost: 3, totalCost: quantity * 3 })
  /** A stock count that found so many more, or less, of each than the system says, completed as its page does. */
  const count = async (s: Page, found: Record<string, number>) => {
    const lines = await Promise.all(Object.entries(found).map(async ([name, more]) => { const [has] = await s.level(name) as [number]; return { productId: s.ids[name], systemQuantity: has, countedQuantity: has + more, variance: more, varianceCost: more * 3 } }))
    const c = await InventoryCount.create({ orgId: s.orgId, countNumber: `IC-${Math.random()}`, warehouseId: s.warehouseId, date: new Date(), type: 'full', status: 'in_progress', lines, createdBy: s.uid } as any)
    expect(await completeInventoryCount(s.orgId, String(c._id), { id: s.uid })).toHaveProperty('completed.status', 'completed')
  }
  const bill = async (s: Page) => { const b = await s.enter(await KINDS.bill!('0000009001')); expect(b.said.ok).toBe(true); return b }
  const nothing = async () => {}
  type Act = (s: Page) => Promise<unknown>
  const two: Row[] = [['Болт', 10, 3], ['Гайка', 4, 3]]

  // Before the removal, too: what a document doubled is the reason why somebody removes it. In front of its booking, between, or behind its removal.
  for (const [how, paper, first, between, after] of [
    ['by hand, before it was booked', PAPER, byHand, nothing, nothing],
    ['by hand with the supplier and the day', PAPER, (s: Page) => byHand(s, 10, { contactId: s.contactId, date: new Date('2026-12-10') }), nothing, nothing],
    ['by hand, while it was booked', PAPER, nothing, byHand, nothing],
    ['by hand, after the removal', PAPER, nothing, nothing, byHand],
    ['the supplier\'s bill, before the removal', PAPER, nothing, bill, nothing],
    ['the supplier\'s bill, after it', PAPER, nothing, nothing, bill],
    ['a correction, before', PAPER, s => correction(s, 10), nothing, nothing],
    ['a correction, after', PAPER, nothing, nothing, s => correction(s, 10)],
    ['a count that found them, and less of another article', PAPER, nothing, nothing, s => count(s, { Болт: 10, Гайка: -3 })],
    ['a count that found them but for one', PAPER, nothing, nothing, s => count(s, { Болт: 9 })],
    ['a delivery by hand with other goods beside them', PAPER, nothing, byHandBoth, nothing],
    ['in two parts, after', PAPER, nothing, nothing, async (s) => { await byHand(s, 6); await byHand(s, 4) }],
    ['one part before and one after, and another delivery between', PAPER, s => byHand(s, 6), s => byHand(s, 5), s => byHand(s, 4)],
    ['a part by hand and the rest by a correction', PAPER, nothing, nothing, async (s) => { await correction(s, 4); await byHand(s, 6) }],
    ['one piece short', PAPER, s => byHand(s, 9), nothing, nothing],
    ['more of them than the paper says', PAPER, nothing, nothing, s => byHand(s, 11)],
    ['two that do not make it up', PAPER, nothing, nothing, async (s) => { await byHand(s, 6); await byHand(s, 3) }],
    ['one of its two articles, and less of the other', two, s => count(s, { Болт: 10, Гайка: -4 }), nothing, nothing],
    ['each article by a receipt of its own', two, nothing, nothing, async (s) => { await byHand(s, 10); await moved(s, 'Гайка', 4, { type: 'receipt', fromWarehouseId: undefined, toWarehouseId: s.warehouseId }) }],
  ] as Array<[string, Row[], Act, Act, Act]>) it(`${how}: asked, never ticked, and nothing is booked`, async () => {
    const s = await filesPage()
    await first(s)
    const { id, said } = await s.enter(receiptOf(N, paper))
    expect(said.ok).toBe(true)
    await between(s)
    await s.remove([id])
    await after(s)
    const right = await s.level(), again = await s.enter(receiptOf(N, paper))
    expect([again.row.recommended, again.row.committable, again.row.warnings.map((w: string) => warningKey(w)?.key)]).toEqual([false, true, ['goodsByOther']])
    expect([again.said.ok, warningKey(again.said.error)?.key, await s.level(), (await s.doc(again.id)).status]).toEqual([false, 'goodsByOther', right, 'analyzed'])
    // A person who says that it is another delivery is heard.
    expect((await s.book([again.id], { allowDuplicate: true }))[0].ok).toBe(true)
  })

  // Such a paper is removed because the delivery was not what it says, and the goods are entered by hand as they came.
  it('a long delivery entered as it came: asked while half of its articles or more came by hand, and the receipt with most of them is named first', async () => {
    const s = await filesPage(), names = Array.from({ length: 20 }, (_, i) => `Артикул ${i + 1}`)
    for (const name of names) await s.article(name, 3, 100)
    const paper = receiptOf(N, names.map(name => [name, 10, 3])), { id } = await s.enter(paper)
    await s.remove([id])
    const enter = (lines: Array<[string, number]>) => byHand(s, 0, { lines: lines.map(([name, quantity]) => ({ productId: s.ids[name], quantity, unitCost: 3, totalCost: quantity * 3 })) })
    const number = async (movement: string) => (await StockMovement.findById(movement).lean() as any).movementNumber as string
    const asks = async (...by: string[]) => {
      const again = await s.enter(paper), numbers = await Promise.all(by.map(number))
      expect([again.row.recommended, key(again.said), await s.level(names[0])]).toEqual([false, [false, numbers.join(', '), 'goodsByOther'], [110, 3]])
      await s.remove([again.id])
    }
    const one = await enter([[names[0]!, 10]])
    const { row, said, id: booked } = await s.enter(paper)
    expect([row.recommended, said.error]).toEqual([true, undefined])
    await s.remove([booked])
    const nine = await enter(names.slice(1, 10).map(name => [name, 9]))
    await asks(nine, one)
    await revert(s, nine)
    await enter(names.slice(1, 9).map(name => [name, 10]))
    expect((await s.enter(paper)).said.error).toBeUndefined()
  })

  it('the paper comes corrected, and what stands by hand is what it said before: asked', async () => {
    const s = await filesPage()
    await byHand(s, 10)
    const { id } = await s.enter(receiptOf(N, PAPER))
    await s.remove([id])
    const { said } = await s.enter(receiptOf(N, [['Болт', 12, 3]]))
    expect([key(said)[2], await s.level()]).toEqual(['goodsByOther', BOOKED])
  })

  it('another supplier\'s paper of the removed number is no corrected one: booked', async () => {
    const s = await filesPage()
    await byHand(s, 10)
    await supplier(s, 'Бета ООД', '175074752')
    await s.remove([(await s.enter(receiptOf(N, PAPER))).id])
    const { row, said } = await s.enter(pdf(`stokrazp_${N}`, 'СТОКОВА РАЗПИСКА', { document_number: N, supplier: { name: 'Бета ООД', company_id: '175074752' }, line_items: [{ description: 'Гайка', quantity: 5, unit: 'бр', unit_price: 4, prices: { 'Цена': 4 }, total: 20 }], net_total: 20 }))
    expect([row.warnings.map((w: string) => warningKey(w)?.key), said.error, await s.level('Гайка')]).toEqual([[], undefined, [105, 2.0952]])
  })

  it('in parts: all of them are named, and only them', async () => {
    const s = await filesPage(), { id } = await s.enter(receiptOf(N, PAPER))
    await s.remove([id])
    const of: string[] = []
    for (const q of [6, 5, 4]) of.push((await StockMovement.findById(await byHand(s, q)).lean() as any).movementNumber)
    expect((await s.enter(receiptOf(N, PAPER))).said.number).toBe(`${of[0]}, ${of[2]}`)
  })

  // Nothing of these has the paper's goods in stock: it is booked, as it was before anybody asked.
  for (const [how, first, after, paper = PAPER] of [
    ['a delivery of long before', async (s) => { const m: any = await StockMovement.findById(await byHand(s)); await StockMovement.collection.updateOne({ _id: m._id }, { $set: { createdAt: new Date(Date.now() - 200 * 86_400_000) } }) }, nothing],
    ['a count that found less', nothing, s => count(s, { Болт: -10 })],
    ['the paper of another number', nothing, async (s) => { expect((await s.enter(receiptOf('3000702999', PAPER))).said.ok).toBe(true) }],
    ['a bill that was voided: its goods are out again', nothing, async (s) => { const b = await bill(s); await s.call('POST', `/invoices/${b.said.id}/void`, { reason: 'x' }) }],
    ['goods of a sale that came back while it stands', nothing, async (s) => { const b = await s.enter(await KINDS.sales_invoice!('0000009002')); await byHand(s, 10, { invoiceId: b.said.id }) }],
    ['a sale that was voided: its goods were sold from here', nothing, async (s) => { const b = await s.enter(await KINDS.sales_invoice!('0000009002')); await s.call('POST', `/invoices/${b.said.id}/void`, { reason: 'x' }) }],
  ] as Array<[string, Act, Act, Row[]?]>) it(`${how}: not asked`, async () => {
    const s = await filesPage()
    await first(s)
    const { id } = await s.enter(receiptOf(N, paper))
    await s.remove([id])
    await after(s)
    const [was] = await s.level() as [number], again = await s.enter(receiptOf(N, paper))
    expect([again.row.recommended, again.said.error, (await s.level())[0]]).toEqual([true, undefined, was + 10])
  })
})

describe('a document that lost to a booking which was taken back since', () => {
  /** A second paper of the number, that lost: as live leaves it, and as two exports of one day do. */
  const lost = async (s: Page) => {
    const first = await s.enter(receiptOf(N, PAPER))
    await s.remove([first.id], { rollback: false })
    const second = await s.enter(receiptOf(N, PAPER))
    expect([second.said.ok, (await s.doc(second.id)).status]).toEqual([false, 'superseded'])
    expect((await s.review([second.id]))[0].committable).toBe(false)
    return { id: second.id, booked: first.said.id as string }
  }

  it('by a removal, also one of before this: it can be ticked and imported', async () => {
    const s = await filesPage(), { id, booked } = await lost(s)
    // The state live leaves: the movement was reversed by the removal, and the document is „superseded".
    await DocFile.updateOne({ _id: id }, { $set: { committedIds: [booked], committedTarget: 'movement' } })
    const held: any = await DocFile.findById(id).lean()
    await s.remove([id], { force: true })
    await DocFile.create({ ...held, committedIds: [] } as any)
    const [row] = await s.review([id])
    expect([row.committable, row.duplicate, row.status]).toEqual([true, false, 'analyzed'])
    expect((await s.analyze([id]))[0].committable).toBe(true)
    expect([(await s.book([id]))[0].ok, await s.level(), (await s.doc(id)).supersededBy]).toEqual([true, BOOKED, undefined])
  })

  it('by hand: it can be ticked, and is asked about', async () => {
    const s = await filesPage(), { id, booked } = await lost(s)
    await revert(s, booked)
    const [row] = await s.review([id])
    expect([row.committable, row.recommended, row.warnings.map((w: string) => warningKey(w)?.key)]).toEqual([true, false, ['takenBack']])
    expect([key((await s.book([id]))[0])[2], (await s.book([id], { allowDuplicate: true }))[0].ok, await s.level()]).toEqual(['takenBack', true, BOOKED])
  })

  /** A file of this kind that lost to the booking of another. */
  const lostTo = async (s: Page, kind: string) => {
    const one = await KINDS[kind]!(N), a = await s.enter(one)
    await s.remove([a.id], { rollback: false })
    const b = await s.enter(one)
    expect([kind, a.said.ok, (await s.doc(b.id)).status]).toEqual([kind, true, 'superseded'])
    return { id: b.id, won: a.said.id as string, number: String((await s.doc(b.id)).supersededBy) }
  }
  const voided = (id: string) => Invoice.updateOne({ _id: id }, { $set: { status: 'voided' } })
  const shown = (r: any) => [r.committable, r.recommended, r.warnings.map((w: string) => warningKey(w)?.key).filter((k?: string) => k !== 'direction'), warningKey(String(r.error))?.key]

  for (const [how, kind, away] of [
    ['a bill voided in Invoicing', 'bill', (s, won) => s.call('POST', `/invoices/${won}/void`, { reason: 'x' })],
    ['a till day voided', 'cash_register', (_s, won) => voided(won)],
    ['a delivery whose mark a person took out of its note', 'goods_receipt', (_s, won) => StockMovement.updateOne({ _id: won }, { $set: { notes: 'x' }, $unset: { reference: 1 } })],
  ] as Array<[string, string, (s: Page, won: string) => Promise<unknown>]>) it(`${how}: it can be ticked, is never ticked by itself, and says why; a tick books it`, async () => {
    const s = await filesPage(), { id, won, number } = await lostTo(s, kind)
    await away(s, won)
    const asks = [true, false, ['replacedSince'], undefined]
    const [row] = await s.review([id])
    expect([shown(row), row.warnings[0]]).toEqual([asks, expect.stringContaining(`(${number})`)])
    // Said again by „Process", by one that reads the file anew, and as it is opened later.
    expect([shown((await s.analyze([id]))[0]), shown((await s.analyze([id], true))[0]), shown((await s.review([id]))[0])]).toEqual([asks, asks, asks])
    const [said] = await s.book([id])
    expect([said.ok, said.error]).toEqual([true, undefined])
  })

  it('a sales invoice voided: its number stays taken, so it is not offered, and says why; nor is its paper uploaded anew', async () => {
    const s = await filesPage(), { id, won } = await lostTo(s, 'sales_invoice')
    await s.call('POST', `/invoices/${won}/void`, { reason: 'x' })
    const taken = [false, false, [], 'numberTaken']
    for (const rows of [await s.review([id]), await s.analyze([id]), await s.analyze([id], true), await s.review([id])]) expect(shown(rows[0])).toEqual(taken)
    await s.remove([id], { force: true })
    const { row, said } = await s.enter(await KINDS.sales_invoice!(N))
    expect([shown(row), key(said)]).toEqual([taken, [false, undefined, 'numberTaken']])
  })

  it('a role that may not read what replaced it is told so without the number', () => {
    const reason = 'replaced by another booking, which was voided or changed since'
    const cut = duplicateFor({ id: 'x', capabilities: [] } as any, { target: 'bill', mapped: {}, duplicate: true, warnings: [`${reason} (BILL-1)`] } as any)
    expect([cut.warnings as any, warningKey(reason)?.key]).toEqual([[reason], 'replacedSinceHere'])
  })
})

describe('a newer version that comes while the document is removed', () => {
  const during = async (rollback: boolean) => {
    const s = await filesPage(), { id } = await s.enter(receiptOf(N, PAPER)), newer = receiptOf(N, [['Болт', 17, 3]])
    const real = trashing.removeDocument
    const spy = spyOn(trashing, 'removeDocument').mockImplementationOnce(async (...a: Parameters<typeof real>) => {
      const bytes = new TextEncoder().encode(newer.bytes as string)
      await storeDocument(s.orgId, s.uid, { name: newer.name, type: 'application/pdf', size: bytes.length, arrayBuffer: async () => bytes.buffer as ArrayBuffer })
      return real(...a)
    })
    try { return { s, id, done: await s.remove([id], { rollback }) } } finally { spy.mockRestore() }
  }

  it('with „Undo bookings": what was booked is taken back and forgotten, and the newer one is imported', async () => {
    const { s, id, done } = await during(true)
    expect([done.warnings.map((w: string) => warningKey(w)?.key), await s.level(), (await s.doc(id)).committedIds ?? []]).toEqual([['documentNewer'], FULL, []])
    await s.analyze([id])
    expect([(await s.book([id]))[0].ok, (await s.level())[0]]).toEqual([true, 117])
  })

  it('without it: the goods are not said to be taken back, the row keeps its booking, and the difference is offered', async () => {
    const { s, id, done } = await during(false)
    expect([done.warnings.map((w: string) => warningKey(w)?.key), (await s.level())[0], (await s.doc(id)).committedIds.length]).toEqual([['documentNewerBooked'], 110, 1])
    const [row] = await s.analyze([id])
    expect([row.staleBooking, row.reconcilable]).toEqual([true, true])
    expect([(await s.book([id]))[0].ok, (await s.level())[0]]).toEqual([false, 110])
  })
})

describe('the row of the upload, where the file of a removed document was damaged or gone', () => {
  const at = (stored: string) => join(config.upload.dir, ...stored.split('/'))
  const opens = async (id: unknown) => { const f: any = await FileModel.findById(id).lean(); return existsSync(at(f.storagePath)) ? readFileSync(at(f.storagePath), 'utf8') : 'nothing' }

  for (const [what, spoil, says, after] of [
    ['damaged', (p: string) => writeFileSync(p, 'damaged'), 'fileDamaged', 'damaged'],
    ['gone', (p: string) => rmSync(p), 'fileNotTrashed', 'nothing'],
  ] as const) {
    it(`${what}: it leaves the place, and the next paper of that name is not opened by it`, async () => {
      const s = await filesPage(), id = await s.upload(receiptOf(N, PAPER)), doc = await s.doc(id)
      spoil(at(doc.currentPath))
      const done = await s.remove([id])
      expect([done.warnings.map((w: string) => warningKey(w)?.key), await opens(doc.fileId), existsSync(at(doc.currentPath))]).toEqual([[says], after, false])
      const next = await s.doc(await s.upload(receiptOf(N, [['Болт', 4, 3]])))
      expect([next.currentPath, await opens(doc.fileId)]).toEqual([doc.currentPath, after])
    })
  }

  it('another paper lies there: it stays, and the row does not open it', async () => {
    const s = await filesPage(), id = await s.upload(receiptOf(N, PAPER)), doc = await s.doc(id)
    writeFileSync(at(doc.currentPath), 'another')
    const other: any = await FileModel.create({ ...(await FileModel.findById(doc.fileId).lean() as any), _id: undefined, sha256: undefined })
    const done = await s.remove([id])
    expect([done.warnings.map((w: string) => warningKey(w)?.key), await opens(other._id), await opens(doc.fileId)]).toEqual([['fileNotTrashed'], 'another', 'nothing'])
  })
})

it('each of the new words has its row', () => {
  for (const k of ['takenBack', 'goodsByOther', 'takenBackHere', 'replacedSince', 'replacedSinceHere', 'numberTaken', 'numberStaysTaken', 'documentNewerBooked', 'fileDamaged', 'fileNotTrashed']) expect(WARNING_KEYS).toContain(k)
})
