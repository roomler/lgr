import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, DocFile, Invoice, StockMovement } from 'db/models'
import { changeDocumentParty } from 'services/biz/document/party-change'
import { Refused } from 'services/biz/document/refused'
import { commitDocFile, storedAnalyses } from 'services/biz/files/doc-pipeline.service'
import { reconcileDocFile } from 'services/biz/files/doc-reconcile.service'
import { createBillFromReceipts } from 'services/biz/receipt-bill.service'
import { isStaleBooking } from 'services/biz/files/doc-store.service'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { bookable, unanswered } from '../../../web/src/modules/files/reconcile-others'
import { delivery, fileOf, next, paper, said, send, supplier, world, type World } from '../helpers/import-papers'
import { booked, version } from '../helpers/import-shop'
import { setupTestDB, teardownTestDB } from '../setup'

/**
 * FR-20.133, #1713 and #1714: a row of Files says what it booked itself (`committedIds`). A changed delivery is compared with
 * that alone, and another movement of its number that nobody can tell apart is named, for a person to say whose it is. A file
 * in the row of a booking that a person moved to another supplier is asked about before anything is booked.
 */
beforeAll(setupTestDB)
afterAll(teardownTestDB)

const number = () => String(3000760000 + Number(next()))
const plan = (w: World, id: string, opts: Record<string, unknown> = {}) => reconcileDocFile(w.orgId, w.uid, id, opts as any) as Promise<any>
const deltas = (p: any) => p.deltas.map((d: any) => d.delta)
const asked = (p: any) => (p.others ?? []).map((o: any) => o.id)
/** Another delivery of the number, booked beside a row of Files. */
const beside = async (w: World, n: string, quantity: number, from: Record<string, unknown> = {}) => {
  const r = await send(w, 'movement', delivery(w, n, from, quantity), { allowDuplicate: true })
  expect(r.ok).toBe(true)
  return r.id!
}
const change = (w: World, id: string, v: number, quantity: number, n: string) => version(id, v, [['Болт', quantity, 2]], n)

describe('a changed delivery is compared with what its own row booked (#1713)', () => {
  it('10 booked, 7 of the same number without a supplier, then 12: +2, the other one named, and nothing booked before a person says whose it is', async () => {
    const w = await world(), n = number(), id = await booked(w, [['Болт', 10, 2]], { number: n }), other = await beside(w, n, 7)
    await change(w, id, 2, 12, n)
    const p = await plan(w, id)
    expect([deltas(p), asked(p)]).toEqual([[2], [other]])
    const m: any = await StockMovement.findById(other).lean()
    expect(p.bookedMovements).not.toContain(m.movementNumber)
    expect(p.others).toEqual([{ id: other, number: m.movementNumber, date: new Date('2026-12-10').toISOString(), supplier: null, quantity: 7, articles: 1, whose: null }])

    const unanswered = await plan(w, id, { execute: true })
    expect([unanswered.executed, unanswered.blocked, unanswered.bookedNow]).toEqual([false, true, undefined])
    expect(await w.level()).toEqual([117, 2])
    const done = await plan(w, id, { execute: true, theirs: [other] })
    expect([done.executed, done.verified, deltas(done)]).toEqual([true, true, [2]])
    expect(await w.level()).toEqual([119, 2])
    expect((await DocFile.findById(id).lean() as any).committedIds.map(String)).not.toContain(other)
  })

  it('#1764: the same goods in the new version, beside another movement: nothing to book, and the answer settles it', async () => {
    const w = await world(), n = number(), id = await booked(w, [['Болт', 10, 2]], { number: n }), other = await beside(w, n, 7), before = await w.level()
    await change(w, id, 2, 10, n)
    const p = await plan(w, id), stale = async () => isStaleBooking(await DocFile.findById(id).lean() as any)
    expect([p.deltas, asked(p), bookable(p), unanswered(p), await stale()]).toEqual([[], [other], true, true, true])
    const said = await plan(w, id, { theirs: [other] })
    expect([said.deltas, bookable(said), unanswered(said)]).toEqual([[], true, false])
    expect((await plan(w, id, { execute: true, theirs: [other] })).executed).toBe(true)
    expect([await w.level(), await stale()]).toEqual([before, false])
  })

  it('the person says it is this document’s: it counts, it is kept, and is not asked about again', async () => {
    const w = await world(), n = number(), id = await booked(w, [['Болт', 10, 2]], { number: n }), other = await beside(w, n, 7)
    await change(w, id, 2, 12, n)
    const p = await plan(w, id, { mine: [other] })
    expect([deltas(p), p.others.map((o: any) => o.whose)]).toEqual([[-5], ['mine']])
    expect((await plan(w, id, { execute: true, mine: [other] })).verified).toBe(true)
    expect(await w.level()).toEqual([112, 2])
    expect((await DocFile.findById(id).lean() as any).committedIds.map(String)).toContain(other)
    await change(w, id, 3, 13, n)
    const again = await plan(w, id)
    expect([deltas(again), asked(again)]).toEqual([[1], []])
  })

  it('what an earlier reconcile of the row booked is its own', async () => {
    const w = await world(), n = number(), id = await booked(w, [['Болт', 10, 2]], { number: n })
    await change(w, id, 2, 12, n)
    expect((await plan(w, id, { execute: true })).verified).toBe(true)
    const other = await beside(w, n, 7)
    await change(w, id, 3, 15, n)
    const p = await plan(w, id)
    expect([deltas(p), asked(p)]).toEqual([[3], [other]])
    expect((await plan(w, id, { execute: true, theirs: [other] })).verified).toBe(true)
    expect(await w.level()).toEqual([122, 2])
  })

  it('one that came in after the plan was read is asked about before it is booked', async () => {
    const w = await world(), n = number(), id = await booked(w, [['Болт', 10, 2]], { number: n }), one = await beside(w, n, 7)
    await change(w, id, 2, 12, n)
    expect(asked(await plan(w, id))).toEqual([one])
    const two = await beside(w, n, 3)
    const late = await plan(w, id, { execute: true, theirs: [one] })
    expect([late.executed, late.blocked, late.others.filter((o: any) => !o.whose).map((o: any) => o.id)]).toEqual([false, true, [two]])
    expect(await w.level()).toEqual([120, 2])
  })

  it('no question where there is nothing to tell: another supplier’s, another row’s own, a draft, one taken back; and no other movement is counted by its id', async () => {
    const w = await world(), n = number()
    await supplier(w, 'ТЕСТ СЕНТЕР ЕООД', '555555551')
    const id = await booked(w, [['Болт', 10, 2]], { number: n })
    await beside(w, n, 50, { contactId: w.b })
    const row = await fileOf(w, 'movement', delivery(w, n, {}, 7))
    expect((await commitDocFile(w.orgId, w.uid, row.id, { allowDuplicate: true })).ok).toBe(true)
    await StockMovement.updateOne({ _id: await beside(w, n, 3) }, { $set: { status: 'draft' } })
    await StockMovement.updateOne({ _id: await beside(w, n, 4) }, { $set: { reversedBy: w.uid } })
    const stranger = await beside(w, number(), 30)
    await change(w, id, 2, 12, n)
    const p = await plan(w, id, { mine: [stranger] })
    expect([deltas(p), asked(p)]).toEqual([[2], []])
  })

  it('a row that does not say what it booked: the one booking of its number is its own; of two, a person says which', async () => {
    const w = await world(), n = number(), id = await booked(w, [['Болт', 10, 2]], { number: n })
    const own = String((await DocFile.findById(id).lean() as any).committedIds[0])
    await DocFile.updateOne({ _id: id }, { $set: { committedIds: [] } })
    await change(w, id, 2, 12, n)
    const alone = await plan(w, id)
    expect([deltas(alone), asked(alone), alone.unrecorded]).toEqual([[2], [], undefined])

    const other = await beside(w, n, 7), two = await plan(w, id)
    expect([asked(two), two.unrecorded]).toEqual([[own, other], true])
    expect((await plan(w, id, { execute: true })).executed).toBe(false)
    expect(await w.level()).toEqual([117, 2])
    expect(deltas(await plan(w, id, { mine: [own], theirs: [other] }))).toEqual([2])
    expect((await plan(w, id, { execute: true, mine: [own], theirs: [other] })).verified).toBe(true)
    expect(await w.level()).toEqual([119, 2])
    // It says it from now on.
    expect((await DocFile.findById(id).lean() as any).committedIds.map(String)).toContain(own)
  })
})

type Make = (w: World, n: string, from: Record<string, unknown>, quantity?: number) => any
const BILLS: Array<[string, string, Make]> = (['invoice', 'credit_note', 'debit_note'] as const).map(type => [type, 'sales_invoice', (w, n, from, q) => paper(w, n, from, { type }, q)])
const KINDS: Array<[string, string, Make]> = [['delivery', 'movement', delivery], ...BILLS]
const OWN = [false, true, true, 'import_supplier_unsure', 'ownUnsure']
const count = (w: World, target: string) => (target === 'movement' ? StockMovement : Invoice as any).countDocuments({ orgId: w.orgId })
/** Another file in the row, analysed. */
async function upload(w: World, row: string, target: string, mapped: any) {
  const { fileId } = await fileOf(w, target, mapped)
  await DocFile.updateOne({ _id: row }, { $set: { fileId, version: 2, currentChecksum: 'c2', status: 'analyzed', 'analysis.mapped': mapped } })
  return commitDocFile(w.orgId, w.uid, row) as Promise<any>
}
/** The supplier of a booking, as a person changes it: a bill's own, and a delivery's with the bill made from it. */
async function moves(w: World, target: string, id: string, contactId: string) {
  const bill = target === 'movement' ? String((await createBillFromReceipts(w.orgId, { id: w.uid } as any, { movementIds: [id], contactId: String((await StockMovement.findById(id).lean() as any).contactId) } as any))._id) : id
  const r = await changeDocumentParty(w.orgId, bill, contactId, w.uid)
  expect(r instanceof Refused).toBe(false)
  for (let i = 0; i < 100 && !await AuditLog.exists({ orgId: w.orgId, entityId: (await (target === 'movement' ? StockMovement : Invoice as any).findById(id))._id, 'changes.field': 'contactId' }); i++) await Bun.sleep(20)
}

describe('a file in the row of a booking a person moved to another supplier (#1714)', () => {
  for (const [kind, target, make] of KINDS) {
    it(`${kind}: 5, moved, then a corrected scan of 7: asked, the booking named, nothing booked`, async () => {
      const w = await world(), n = next(), file = await fileOf(w, target, make(w, n, { contactId: w.a }))
      const first: any = await commitDocFile(w.orgId, w.uid, file.id)
      await moves(w, target, first.id, w.b)
      const level = await w.level(), documents = await count(w, target)
      const r = await upload(w, file.id, target, make(w, n, { contactId: w.a }, 7))
      expect([said(r), r.id]).toEqual([OWN, first.id])
      expect(warningKey(r.error)!.params).toEqual({ number: first.issuedNumber ?? first.number, differs: `supplier name, company number, ${target === 'movement' ? 'goods' : 'total'}` })
      expect([(await file.row()).status, await count(w, target), await w.level()]).toEqual(['analyzed', documents, level])
      // A third supplier's, or one only named: the row's booking was moved, so it is asked about too.
      const c = await supplier(w, 'Гама АД', '333333339')
      expect(said(await upload(w, file.id, target, make(w, n, { contactId: c }, 9)))).toEqual(OWN)
      expect(said(await upload(w, file.id, target, make(w, n, { contactName: 'Делта' }, 9)))).toEqual(OWN)
      // What the booking says now is its own, and is here.
      expect(said(await upload(w, file.id, target, make(w, n, { contactId: w.b }, 7))).slice(0, 4)).toEqual([false, true, false, undefined])
      expect(await count(w, target)).toBe(documents)
      // Who compared the two books it.
      expect((await commitDocFile(w.orgId, w.uid, file.id, { allowDuplicate: true })).ok).toBe(true)
    })

    it(`${kind}: moved where the trail does not say so, and named before another document of the paper’s own supplier`, async () => {
      const w = await world(), n = next(), file = await fileOf(w, target, make(w, n, { contactId: w.a }))
      const first: any = await commitDocFile(w.orgId, w.uid, file.id)
      await (target === 'movement' ? StockMovement : Invoice as any).updateOne({ _id: first.id }, { $set: { contactId: w.b } })
      expect((await send(w, target, make(w, n, { contactId: w.a }, 3), { allowDuplicate: true })).ok).toBe(true)
      const r = await upload(w, file.id, target, make(w, n, { contactId: w.a }, 7))
      expect([said(r), r.id, (await file.row()).status]).toEqual([OWN, first.id, 'analyzed'])
    })

    it(`${kind}: a booking made before the row kept its supplier is known by the trail`, async () => {
      const w = await world(), n = next(), file = await fileOf(w, target, make(w, n, { contactId: w.a }))
      const first: any = await commitDocFile(w.orgId, w.uid, file.id)
      await DocFile.updateOne({ _id: file.id }, { $unset: { committedContactId: 1 } })
      await moves(w, target, first.id, w.b)
      expect(said(await upload(w, file.id, target, make(w, n, { contactId: w.a }, 7)))).toEqual(OWN)
    })

    it(`${kind}: nobody moved it, so another supplier’s paper of its number is booked without a question`, async () => {
      const w = await world(), n = next(), file = await fileOf(w, target, make(w, n, { contactId: w.a }))
      const first: any = await commitDocFile(w.orgId, w.uid, file.id)
      const second = await upload(w, file.id, target, make(w, n, { contactId: w.b }, 7))
      expect([second.ok, second.id === first.id]).toEqual([true, false])
    })
  }

  // A number of digits stands in ours too (BILL-1001); with one that has a letter, only the row leads to the bill.
  for (const [kind, target, make] of BILLS) for (const letter of ['', 'А-']) {
    it(`${kind} ${letter || 'of digits'}: its number and its total both corrected: asked, also where the supplier is the same`, async () => {
      const w = await world(), n = `${letter}${next()}`, file = await fileOf(w, target, make(w, n, { contactId: w.a }))
      const first: any = await commitDocFile(w.orgId, w.uid, file.id)
      await Invoice.updateOne({ _id: first.id }, { $set: { reference: `Ф-${n}`, total: 72 } })
      for (const from of [w.a, w.b]) {
        const r = await upload(w, file.id, target, make(w, n, { contactId: from }, 7))
        expect([said(r), r.id]).toEqual([OWN, first.id])
      }
      // Of the past: a voided one is nobody's.
      await Invoice.updateOne({ _id: first.id }, { $set: { status: 'voided' } })
      expect((await upload(w, file.id, target, make(w, n, { contactId: w.a }, 7))).ok).toBe(true)
    })
  }

  it('the review says it before the import, and does not pre-select the file', async () => {
    const w = await world(), n = number(), a = await supplier(w, 'ТЕСТ СЕНТЕР ЕООД', '555555551')
    const id = await booked(w, [['Болт', 5, 2]], { number: n })
    const [m]: any[] = await StockMovement.find({ orgId: w.orgId }).lean()
    expect(String(m.contactId)).toBe(a)
    await StockMovement.updateOne({ _id: m._id }, { $set: { contactId: w.b } })
    await version(id, 2, [['Болт', 7, 2]], n)
    const { analyzeDocFilesBatch } = await import('services/biz/files/doc-pipeline.service')
    await analyzeDocFilesBatch(w.orgId, w.uid, [id])
    const [r] = await storedAnalyses(w.orgId, { docFileIds: [id] }) as any[]
    expect([r.recommended, r.duplicate, r.reconcilable, r.warnings.map((t: string) => warningKey(t)?.key)]).toEqual([false, true, true, ['ownUnsure']])
    // The way it says: the row's booking is what the corrected scan is compared with.
    expect(deltas(await plan(w, id))).toEqual([2])
  })
})
