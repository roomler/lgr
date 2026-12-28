import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, DocFile, Invoice, StockMovement, User } from 'db/models'
import { convertDraftInvoice } from 'services/biz/doc-import/persist'
import { changeDocumentParty } from 'services/biz/document/party-change'
import { Refused } from 'services/biz/document/refused'
import { updateDocument } from 'services/biz/document/update-document.service'
import { commitDocFile } from 'services/biz/files/doc-pipeline.service'
import { editBookedMovement } from 'services/biz/movement-edit.service'
import { changeMovementParty } from 'services/biz/movement-party-change'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { ASKED, HERE, delivery, fileOf, next, paper, said, send, world, type World } from '../helpers/import-papers'
import { setupTestDB, teardownTestDB } from '../setup'

/**
 * #1700 (FR-20.133), after its second review: a person corrected the supplier or the number of a booked document, and the
 * same paper comes again. It is asked about: never booked a second time in silence, nor lost in it.
 */
beforeAll(setupTestDB)
afterAll(teardownTestDB)

type Make = (w: World, n: string, from: Record<string, unknown>, quantity?: number) => any
const BILLS: Array<[string, string, Make]> = (['invoice', 'credit_note', 'debit_note'] as const).map(type => [type, 'bill', (w, n, from, q) => paper(w, n, from, { type }, q)])
const KINDS: Array<[string, string, Make]> = [...BILLS, ['delivery', 'movement', delivery]]
const rowOf = (w: World, target: string, mapped: any) => fileOf(w, target === 'bill' ? 'sales_invoice' : target, mapped)
const differs = (r: any): string | undefined => warningKey(String(r.error ?? ''))?.params.differs
const count = async (w: World, target: string) => target === 'bill' ? Invoice.countDocuments({ orgId: w.orgId }) : StockMovement.countDocuments({ orgId: w.orgId })

/** The supplier, as a person changes it on a booked document. */
async function supplierBecomes(w: World, target: string, id: string, contactId: string) {
  const r = target === 'bill' ? await changeDocumentParty(w.orgId, id, contactId, w.uid) : await changeMovementParty(w.orgId, id, contactId, w.uid)
  expect(r instanceof Refused || r === null).toBe(false)
}
/** The form of a bill saved with these fields, its entry in the trail written. */
async function saved(w: World, id: string, body: Record<string, unknown>) {
  const user: any = await User.findById(w.uid).lean(), was = await AuditLog.countDocuments({ orgId: w.orgId, entityId: (await Invoice.findById(id))!._id })
  const r: any = await updateDocument({ orgId: w.orgId, id, user: { ...user, id: w.uid, orgId: w.orgId, role: 'admin' }, body, finishInterrupted: async () => {} })
  expect(r instanceof Refused ? r.body : 'saved').toBe('saved')
  for (let i = 0; i < 100 && await AuditLog.countDocuments({ orgId: w.orgId, entityId: (await Invoice.findById(id))!._id }) === was; i++) await Bun.sleep(20)
}
/** The number, in the form: a note names the invoice it corrects, or it is not saved. */
async function numberBecomes(w: World, id: string, reference: string) {
  const doc: any = await Invoice.findById(id).lean()
  const related = doc.type === 'invoice' ? undefined : await Invoice.create({ ...paper(w, next(), { contactId: String(doc.contactId) }, {}, 1), orgId: w.orgId, invoiceNumber: `BILL-2026-9${next()}`, status: 'received', dueDate: new Date(), createdBy: w.uid, amountDue: 12, totalBase: 12 } as any)
  await saved(w, id, { reference, ...(related ? { relatedInvoiceId: String(related._id) } : {}) })
  expect((await Invoice.findById(id).lean() as any).reference).toBe(reference)
}

describe('the supplier of a booked document corrected by a person (C1)', () => {
  for (const [kind, target, make] of KINDS) for (const order of ['A to B', 'B to A']) {
    it(`${kind}, ${order}: the same paper again is asked about, and as a new scan in its own row of Files too`, async () => {
      const w = await world(), n = next(), [was, is] = order === 'A to B' ? [w.a, w.b] : [w.b, w.a]
      const mapped = make(w, n, { contactId: was }), first = await send(w, target, mapped)
      await supplierBecomes(w, target, first.id!, is)
      const level = await w.level(), again = await send(w, target, mapped)
      expect([said(again), again.id, differs(again)]).toEqual([ASKED, first.id, 'supplier name, company number'])
      const file = await rowOf(w, target, mapped)
      expect(said(await commitDocFile(w.orgId, w.uid, file.id))).toEqual(ASKED)
      expect([(await file.row()).status, await count(w, target), await w.level()]).toEqual(['analyzed', 1, level])
      // What it says now is its own document, and is here.
      expect(said(await send(w, target, make(w, n, { contactId: is }))).slice(0, 4)).toEqual(HERE.slice(0, 4))
    })

    it(`${kind}, ${order}: in the row of Files that booked it, neither the paper nor another supplier's with its total is decided in silence`, async () => {
      const w = await world(), n = next(), [one, other] = order === 'A to B' ? [w.a, w.b] : [w.b, w.a]
      const file = await rowOf(w, target, make(w, n, { contactId: one }))
      expect((await commitDocFile(w.orgId, w.uid, file.id)).ok).toBe(true)
      // The same to a machine: the supplier corrected and the paper scanned again, or another's paper under the file name.
      const { fileId } = await rowOf(w, target, make(w, n, { contactId: other }))
      await DocFile.updateOne({ _id: file.id }, { $set: { fileId, version: 2, currentChecksum: 'c2', status: 'analyzed', 'analysis.mapped': make(w, n, { contactId: other }) } })
      expect(said(await commitDocFile(w.orgId, w.uid, file.id))).toEqual(ASKED)
      expect([(await file.row()).status, await count(w, target)]).toEqual(['analyzed', 1])
    })
  }
})

describe('two real suppliers with one number and one total', () => {
  for (const [kind, target, make] of KINDS) {
    it(`${kind}: asked too, since nothing tells it from a corrected one; a person who compared the two books it`, async () => {
      const w = await world(), n = next(), first = await send(w, target, make(w, n, { contactId: w.a })), other = make(w, n, { contactId: w.b })
      const r = await send(w, target, other)
      expect([said(r), r.id, differs(r)]).toEqual([ASKED, first.id, 'supplier name, company number'])
      expect((await send(w, target, other, { allowDuplicate: true })).ok).toBe(true)
      expect(said(await send(w, target, other)).slice(0, 4)).toEqual(HERE.slice(0, 4))
    })
  }
})

describe('the number of a booked document corrected by a person (C2)', () => {
  // A number of digits is in ours too (BILL-1001); one with a letter, or one whose number was taken, is in the trail alone.
  for (const [kind, target, make] of BILLS) for (const [name, of] of [
    ['digits to a letter', (n: string) => [n, `Ф-${n}`]], ['a letter to digits', (n: string) => [`Ф-${n}`, n]],
    ['another way to write it', (n: string) => [n, `${n}/10.12.2026`]], ['a digit misread', (n: string) => [n, `${n}7`]],
  ] as Array<[string, (n: string) => [string, string]]>) {
    it(`${kind}, ${name}: the same paper again is asked about, as a new scan too`, async () => {
      const w = await world(), [was, is] = of(next()), mapped = make(w, was, { contactId: w.a }), first = await send(w, target, mapped)
      await numberBecomes(w, first.id!, is)
      const level = await w.level(), documents = await count(w, target)
      for (const written of [was, ...(/^\d+$/.test(was) ? [was.padStart(10, '0')] : [])]) {
        const again = await send(w, target, make(w, written, { contactId: w.a }))
        expect([said(again), again.id, differs(again)]).toEqual([ASKED, first.id, 'the number in the system is another'])
      }
      const file = await rowOf(w, target, mapped)
      expect(said(await commitDocFile(w.orgId, w.uid, file.id))).toEqual(ASKED)
      expect([(await file.row()).status, await count(w, target), await w.level()]).toEqual(['analyzed', documents, level])
      expect(said(await send(w, target, make(w, is, { contactId: w.a })))).toEqual(HERE)
    })
  }

  it('a bill that took a number of ours, one keyed by hand, and one corrected before it was issued', async () => {
    const w = await world(), n = next()
    await send(w, 'bill', paper(w, n, { contactId: w.b }, {}, 7))
    const second = await send(w, 'bill', paper(w, n, { contactId: w.a }))
    expect(second.issuedNumber).toMatch(/^BILL-2026-\d+$/)
    await numberBecomes(w, second.id!, `Ф-${n}`)
    expect(said(await send(w, 'bill', paper(w, n, { contactId: w.a })))).toEqual(ASKED)

    const byHand = next(), keyed = await Invoice.create({ ...paper(w, byHand, { contactId: w.a }), orgId: w.orgId, invoiceNumber: 'BILL-2026-00900', status: 'received', dueDate: new Date(), createdBy: w.uid, amountDue: 60, totalBase: 60 } as any)
    await numberBecomes(w, String(keyed._id), `Ф-${byHand}`)
    expect(said(await send(w, 'bill', paper(w, byHand, { contactId: w.a })))).toEqual(ASKED)

    const early = next(), draft = await send(w, 'bill', paper(w, early, { contactId: w.a }), { convert: false })
    await numberBecomes(w, draft.id!, `Ф-${early}`)
    expect((await convertDraftInvoice(w.orgId, draft.id!, w.uid)).ok).toBe(true)
    expect(said(await send(w, 'bill', paper(w, early, { contactId: w.a })))).toEqual(ASKED)
  })

  it('a draft of the paper that waits is not issued beside it', async () => {
    const w = await world(), n = next(), first = await send(w, 'bill', paper(w, n, { contactId: w.a }))
    const draft = await send(w, 'bill', paper(w, n, { contactId: w.a }), { convert: false, allowDuplicate: true })
    await numberBecomes(w, first.id!, `Ф-${n}`)
    const r = await convertDraftInvoice(w.orgId, draft.id!, w.uid)
    expect([r.ok, r.code, warningKey(String(r.error))?.key]).toEqual([false, 'import_supplier_unsure', 'paperUnsure'])
  })

  it('its supplier corrected as well: asked', async () => {
    const w = await world()
    for (const n of [next(), `Ф-${next()}`]) {
      const first = await send(w, 'bill', paper(w, n, { contactId: w.a }))
      await numberBecomes(w, first.id!, `${n}/1`)
      await supplierBecomes(w, 'bill', first.id!, w.b)
      const again = await send(w, 'bill', paper(w, n, { contactId: w.a }))
      expect([said(again), differs(again)]).toEqual([ASKED, 'supplier name, company number, the number in the system is another'])
    }
  })

  it('another total under the number it had is another bill, and is booked', async () => {
    const w = await world()
    for (const n of [next(), `Ф-${next()}`]) {
      await numberBecomes(w, (await send(w, 'bill', paper(w, n, { contactId: w.a }))).id!, `${n}/1`)
      expect((await send(w, 'bill', paper(w, n, { contactId: w.a }, {}, 7))).ok).toBe(true)
    }
  })

  it('the number of a delivery stays: it is in the note of the import, which no edit changes', async () => {
    const w = await world(), n = next(), first = await send(w, 'movement', delivery(w, n, { contactId: w.a }))
    const refused = await editBookedMovement(w.orgId, first.id!, { notes: 'Стокова разписка Ф-1' }, w.uid).then(() => 'edited', (e: any) => e.code)
    expect(refused).toBe('edit_imported')
  })
})
