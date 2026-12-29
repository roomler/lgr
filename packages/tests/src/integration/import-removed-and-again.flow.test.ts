import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { config } from 'config'
import { DocFile, File as FileModel, Product, StockMovement } from 'db/models'
import { duplicateFor } from 'services/biz/doc-import/duplicate-view'
import { storeDocument } from 'services/biz/files/doc-store.service'
import { WARNING_KEYS, warningKey } from 'ui-shared/composables/docWarningText'
import { KINDS, closeFilesPage, filesPage, openFilesPage, receiptOf, type Page, type Row } from '../helpers/files-page'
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
    for (const [over, says] of [[{ reference: N, date: new Date('2026-12-10') }, 'handUnsure'], [{}, 'enteredSince']] as const) {
      const { s } = await takenBack()
      const hand: any = await StockMovement.findById(await byHand(s, 10, over)).lean()
      expect(key((await s.enter(receiptOf(N, PAPER))).said)).toEqual([false, hand.movementNumber, says])
      expect(await s.level()).toEqual(BOOKED)
    }
  })

  it('undone by the removal, and the goods entered by hand since, without the number: asked; other goods, or before it: booked', async () => {
    for (const [quantity, before, asks] of [[10, false, true], [9, false, false], [10, true, false]] as const) {
      const s = await filesPage(), { id } = await s.enter(receiptOf(N, PAPER))
      if (before) await byHand(s, quantity)
      await s.remove([id])
      if (!before) await byHand(s, quantity)
      const { said } = await s.enter(receiptOf(N, PAPER))
      expect([said.ok, asks && key(said)[2], (await s.level())[0]]).toEqual([!asks, asks && 'enteredSince', 100 + quantity + (asks ? 0 : 10)])
    }
  })

  it('a stock note undone by the removal, and its goods taken out by hand since: asked', async () => {
    const s = await filesPage(), note = await KINDS.transfer_note!(N), { id, said } = await s.enter(note)
    await s.remove([id])
    const { type }: any = await StockMovement.findById(said.id).lean()
    await moved(s, 'Болт', 10, { type })
    expect([key((await s.enter(note)).said)[2], (await s.level())[0]]).toEqual(['enteredSince', 90])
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
})

describe('a newer version that comes while the document is removed', () => {
  const during = async (rollback: boolean) => {
    const s = await filesPage(), { id } = await s.enter(receiptOf(N, PAPER)), newer = receiptOf(N, [['Болт', 17, 3]])
    // In the moment after the plan is made and before the row goes.
    const real = DocFile.findOne.bind(DocFile)
    let came = false
    const spy = spyOn(DocFile, 'findOne').mockImplementation(((filter: any, ...rest: any[]) => {
      if (!filter?.currentChecksum || came) return real(filter, ...rest)
      came = true
      const query = real(filter, ...rest), lean = query.lean.bind(query)
      ;(query as any).lean = async () => {
        const bytes = new TextEncoder().encode(newer.bytes as string)
        await storeDocument(s.orgId, s.uid, { name: newer.name, type: 'application/pdf', size: bytes.length, arrayBuffer: async () => bytes.buffer as ArrayBuffer })
        return lean()
      }
      return query
    }) as any)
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
  for (const k of ['takenBack', 'enteredSince', 'takenBackHere', 'numberTaken', 'numberStaysTaken', 'documentNewerBooked', 'fileDamaged', 'fileNotTrashed']) expect(WARNING_KEYS).toContain(k)
})
