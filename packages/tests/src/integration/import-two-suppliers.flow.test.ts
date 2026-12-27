import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Contact, DocFile, File as FileModel, Invoice, StockMovement } from 'db/models'
import { analyzeDocuments } from 'services/biz/doc-import/analyze'
import { commitDocuments } from 'services/biz/doc-import/commit'
import { alreadyHere } from 'services/biz/doc-import/standing'
import { duplicateFor, duplicateResultFor } from 'services/biz/doc-import/duplicate-view'
import { commitDocFile, storedAnalyses } from 'services/biz/files/doc-pipeline.service'
import { reconcileDocFile } from 'services/biz/files/doc-reconcile.service'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { createTestContact } from '../helpers/factories'
import { booked, shop, version, type Shop } from '../helpers/import-shop'
import { setupTestDB, teardownTestDB } from '../setup'

/**
 * #1700 (FR-20.133): two suppliers number their documents alike. A document received is looked for by its number AND its
 * sender: another supplier's is another document and is booked, the same supplier's is here already, and where the two
 * cannot be told apart a person is asked: neither the same paper twice, nor a bill nobody sees again.
 */
beforeAll(setupTestDB)
afterAll(teardownTestDB)

interface World extends Shop { a: string; b: string }
async function world(): Promise<World> {
  const s = await shop()
  for (const n of ['Болт', 'Гайка']) await s.article(n, 2, 100)
  return { ...s, a: await supplier(s, 'Алфа ЕООД', '111111113'), b: await supplier(s, 'Бета ООД', '222222226') }
}
const supplier = async (s: Shop, companyName: string, taxNumber?: string) =>
  String((await createTestContact(s.org._id, { companyName, type: 'supplier', taxNumber, vatNumber: undefined } as any))._id)

let seq = 1000
const next = () => String(++seq)
const paper = (w: World, number: string, from: Record<string, unknown>, over: Record<string, unknown> = {}, quantity = 5): any => ({
  type: 'invoice', direction: 'incoming', reference: number, issueDate: '2026-12-10', currency: 'EUR', exchangeRate: 1, paymentMethod: 'bank_transfer', tags: ['ocr-import'],
  lines: [{ productId: w.ids['Болт'], warehouseId: w.warehouseId, description: 'Болт', quantity, unit: 'pcs', unitPrice: 10, discount: 0, taxRate: 20, taxAmount: quantity * 2, lineTotal: quantity * 12 }],
  subtotal: quantity * 10, taxTotal: quantity * 2, total: quantity * 12, billingAddress: { street: '-', city: '-', postalCode: '-', country: '-' }, ...from, ...over,
})
const delivery = (w: World, number: string, from: Record<string, unknown>, quantity = 5): any => ({
  type: 'receipt', date: '2026-12-10', toWarehouseId: w.warehouseId, marker: `stokrazp:${number}`, notes: `Стокова разписка — 2026-12-10 (stokrazp:${number})`, reference: `stokrazp_${number}`,
  lines: [{ productId: w.ids['Болт'], productName: 'Болт', quantity, unitCost: 2 }], totalAmount: quantity * 2, newProducts: [], ...from,
})
const send = async (w: World, target: any, mapped: any, options: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) =>
  (await commitDocuments(w.orgId, w.uid, target, [{ mapped: structuredClone(mapped), options: { convert: true, ...options }, ...rest }]))[0]!
const said = (r: any) => [r.ok, !!r.duplicate, !!r.unfinished, r.code, warningKey(String(r.error ?? ''))?.key]
const ASKED = [false, true, true, 'import_supplier_unsure', 'supplierUnsure']
const HERE = [false, true, false, undefined, 'duplicateIssued']

async function fileOf(w: World, target: string, mapped: any) {
  const file = await FileModel.create({ orgId: w.orgId, module: 'files', originalName: 'd.pdf', storagePath: 'd.pdf', filename: 'd.pdf', mimeType: 'application/pdf', size: 1, uploadedBy: w.uid } as any)
  const row: any = await DocFile.create({ size: 1, mimeType: 'application/pdf', currentPath: 'd.pdf', docDate: '2026-12-10', orgId: w.orgId, fileId: file._id, originalName: 'd.pdf', docNumber: next(), docType: target === 'movement' ? 'goods_receipt' : 'invoice', status: 'analyzed', isActive: true, version: 1, currentChecksum: 'c', uploadedBy: w.uid, analysis: { target, mapped } } as any)
  return { id: String(row._id), fileId: String(file._id), row: () => DocFile.findById(row._id).lean() as Promise<any> }
}

describe('two suppliers, one number', () => {
  const KINDS: Array<[string, string, (w: World, n: string, from: Record<string, unknown>) => any]> = [
    ['a bill', 'bill', (w, n, from) => paper(w, n, from)],
    ['a credit note received', 'bill', (w, n, from) => paper(w, n, from, { type: 'credit_note' })],
    ['a debit note received', 'bill', (w, n, from) => paper(w, n, from, { type: 'debit_note' })],
    ['a delivery received', 'movement', (w, n, from) => delivery(w, n, from)],
  ]
  for (const [name, target, make] of KINDS) {
    for (const order of ['A first', 'B first']) {
      it(`${name}, ${order}: each is booked, and each is found again as its own`, async () => {
        const w = await world(), n = next(), ids = order === 'A first' ? [w.a, w.b] : [w.b, w.a]
        const one = make(w, n, { contactId: ids[0] }), two = make(w, n, { contactId: ids[1] })
        const first = await send(w, target, one)
        expect(first.ok).toBe(true)
        expect(await alreadyHere(w.orgId, target as any, two)).toEqual({})
        const file = await fileOf(w, target === 'bill' ? 'sales_invoice' : target, two)
        const second: any = await commitDocFile(w.orgId, w.uid, file.id)
        expect([second.ok, second.error]).toEqual([true, undefined])
        expect((await file.row()).status).toBe('committed')
        expect(second.id).not.toBe(first.id)
        // Again: each names its own.
        const again = [await send(w, target, one), await send(w, target, two)]
        expect(again.map(r => [r.ok, r.duplicate, r.unfinished, r.id])).toEqual([[false, true, undefined, first.id], [false, true, undefined, second.id]])
      })
    }
  }

  it('a draft of one and a document of the other: the draft is named to its own supplier only', async () => {
    const w = await world(), n = next()
    const draft = await send(w, 'bill', paper(w, n, { contactId: w.b }), { convert: false })
    expect((await send(w, 'bill', paper(w, n, { contactId: w.a }))).ok).toBe(true)
    const r = await send(w, 'bill', paper(w, n, { contactId: w.b }))
    expect([r.id, r.code]).toEqual([draft.id, 'import_draft'])
  })

  it('the second takes the next number of our bills and keeps its own as the reference', async () => {
    const w = await world(), n = next()
    const [a, b] = [await send(w, 'bill', paper(w, n, { contactId: w.a })), await send(w, 'bill', paper(w, n, { contactId: w.b }))]
    expect(a.issuedNumber).toBe(`BILL-${n}`)
    expect(b.issuedNumber).toMatch(/^BILL-2026-\d+$/)
    const rows: any[] = await Invoice.find({ orgId: w.orgId }).sort({ _id: 1 }).lean()
    expect(rows.map(r => [r.reference, r.status, String(r.contactId)])).toEqual([[n, 'received', w.a], [n, 'received', w.b]])
    expect(await w.level()).toEqual([110, 2.7273])
  })

  it('of the past: the second takes a number of the history series', async () => {
    const w = await world(), n = next(), history = { history: true }
    const [a, b] = [await send(w, 'bill', paper(w, n, { contactId: w.a }), history), await send(w, 'bill', paper(w, n, { contactId: w.b }), history)]
    expect([a.issuedNumber, b.issuedNumber]).toEqual([`BILLH-${n}`, 'BILLH-2026-00001'])
  })

  it('one that a person keyed by hand, under a number of ours, is asked its supplier too', async () => {
    const w = await world(), n = next()
    await Invoice.create({ ...paper(w, n, { contactId: w.a }), orgId: w.orgId, invoiceNumber: 'BILL-2026-00900', status: 'received', dueDate: new Date(), createdBy: w.uid, amountDue: 60, totalBase: 60 } as any)
    expect(said(await send(w, 'bill', paper(w, n, { contactId: w.a })))).toEqual(HERE)
    expect((await send(w, 'bill', paper(w, n, { contactId: w.b }))).ok).toBe(true)
  })

  it('a credit note names the invoice of its own supplier', async () => {
    const w = await world(), n = next()
    const [a, b] = [await send(w, 'bill', paper(w, n, { contactId: w.a })), await send(w, 'bill', paper(w, n, { contactId: w.b }))]
    for (const [from, id] of [[w.a, a.id], [w.b, b.id]]) {
      const r = await send(w, 'bill', paper(w, next(), { contactId: from }, { type: 'credit_note', relatedReference: n }))
      expect(String((await Invoice.findById(r.id).lean() as any).relatedInvoiceId)).toBe(id!)
    }
    const other = await supplier(w, 'Гама АД', '333333339')
    const r = await send(w, 'bill', paper(w, next(), { contactId: other }, { type: 'credit_note', relatedReference: n }))
    expect((await Invoice.findById(r.id).lean() as any).relatedInvoiceId).toBeUndefined()
  })

  it('a document we issue is found by its number alone', async () => {
    const w = await world(), n = next(), sale = { direction: 'outgoing' }
    expect((await send(w, 'sales_invoice', paper(w, n, { contactId: w.a }, sale))).ok).toBe(true)
    expect(said(await send(w, 'sales_invoice', paper(w, n, { contactId: w.b }, sale)))).toEqual(HERE)
  })
})

describe('the same supplier, read another way', () => {
  it('by its ЕИК or VAT number, on two contacts or on none yet', async () => {
    const w = await world(), n = next(), twice = await supplier(w, 'Алфа Груп', 'BG111111113')
    expect((await send(w, 'bill', paper(w, n, { contactId: w.a }))).ok).toBe(true)
    for (const from of [{ contactId: twice }, { newContact: { type: 'supplier', name: 'Алфа', eik: '111 111 113' } }, { newContact: { type: 'supplier', name: 'Алфа', vat: 'BG111111113' } }, { newContact: { type: 'supplier', name: 'Алфа', eik: '1111111130001' } }]) {
      expect(said(await send(w, 'bill', paper(w, n, from)))).toEqual(HERE)
    }
    expect(await Invoice.countDocuments({ orgId: w.orgId })).toBe(1)
  })
})

describe('a supplier that is not known for sure is asked about', () => {
  const total = { total: 99, subtotal: 82.5, taxTotal: 16.5 }
  const cases: Array<[string, (w: World) => Promise<Record<string, unknown>>]> = [
    ['no supplier read', async () => ({})],
    ['a name alone, on no contact', async () => ({ contactName: 'Делта', newContact: { type: 'supplier', name: 'Делта' } })],
    ['the name of the first with another number: one of the two is misread', async () => ({ newContact: { type: 'supplier', name: 'АЛФА  - ЕООД', eik: '111111118' } })],
    ['another name and number, on no contact, and the same total', async () => ({ newContact: { type: 'supplier', name: 'А1фл', eik: '111111118' }, total: 60 })],
    ['the first entered twice, once without a number', async w => ({ contactId: await supplier(w, 'Алфа') })],
    ['another contact without a number, and the same total', async w => ({ contactId: await supplier(w, 'Омега'), total: 60 })],
    ['the contact guessed from a part of its name', async w => ({ contactId: w.a, contactGuess: w.a })],
  ]
  for (const [name, from] of cases) {
    it(name, async () => {
      const w = await world(), n = next(), first = await send(w, 'bill', paper(w, n, { contactId: w.a }))
      const mapped = paper(w, n, {}, { ...total, ...await from(w) })
      expect((await alreadyHere(w.orgId, 'bill', mapped)).duplicate?.number).toBe(first.issuedNumber!)
      const file = await fileOf(w, 'sales_invoice', mapped)
      await DocFile.updateOne({ _id: file.id }, { $set: { 'analysis.duplicate': (await alreadyHere(w.orgId, 'bill', mapped)).duplicate } })
      const [row] = await storedAnalyses(w.orgId, { docFileIds: [file.id] }) as any[]
      expect([row.recommended, row.duplicate, row.warnings.map((t: string) => warningKey(t)?.key)]).toEqual([false, true, ['supplierUnsureHere']])
      expect(said(await commitDocFile(w.orgId, w.uid, file.id))).toEqual(ASKED)
      // It is neither booked nor gone from the list.
      expect([(await file.row()).status, await Invoice.countDocuments({ orgId: w.orgId })]).toEqual(['analyzed', 1])
      // A person who has compared the two books it.
      const r: any = await commitDocFile(w.orgId, w.uid, file.id, { allowDuplicate: true })
      expect([r.ok, !!r.issuedNumber, (await file.row()).status]).toEqual([true, true, 'committed'])
    })
  }

  it('the document in the system names no supplier', async () => {
    const w = await world(), n = next()
    await send(w, 'bill', paper(w, n, {}), { convert: false })
    expect(said(await send(w, 'bill', paper(w, n, { contactId: w.b })))).toEqual(ASKED)
  })

  it('clearly another: a name and a number on no contact yet, another total', async () => {
    const w = await world(), n = next()
    await send(w, 'bill', paper(w, n, { contactId: w.a }))
    const r = await send(w, 'bill', paper(w, n, { newContact: { type: 'supplier', name: 'Делта', eik: '444444442' } }, total))
    expect(r.ok).toBe(true)
    expect(await Contact.countDocuments({ orgId: w.orgId, taxNumber: '444444442' })).toBe(1)
  })

  it('its own booking is its own, whoever sent it: a file that was not stamped is stamped', async () => {
    const w = await world()
    for (const [target, mapped] of [['sales_invoice', paper(w, next(), {})], ['movement', { ...delivery(w, next(), {}) }]] as const) {
      const file = await fileOf(w, target, mapped)
      expect((await send(w, target, mapped, {}, { fileId: file.fileId })).ok).toBe(true)
      const r: any = await commitDocFile(w.orgId, w.uid, file.id)
      expect([r.ok, r.duplicate, (await file.row()).status]).toEqual([true, undefined, 'committed'])
    }
  })

  it('the analysis marks a contact found by a part of its name', async () => {
    const w = await world(), n = next()
    const read = async (name: string, number: string) => (await analyzeDocuments(w.orgId, 'bill', [{ fileId: 'f', filename: 'f.pdf', text: `ФАКТУРА ${number}`, draft: { extraction: { document_number: number, issue_date: '2026-12-11', currency: 'EUR', supplier: { name }, customer: { name }, line_items: [{ description: 'Болт', quantity: 1, unit_price: 9, total: 9 }] }, validation: { status: 'valid', checks: [] }, model: 's', engine: 's' } as any }], { warehouseId: w.warehouseId }))[0]!
    await Contact.create({ orgId: w.orgId, type: 'both', companyName: 'Сигма Трейд ЕООД' } as any)
    const [part, whole] = [await read('Сигма', n), await read('Сигма Трейд ЕООД', n)].map(d => d.mapped as any)
    expect([!!part.contactId, part.contactGuess === part.contactId, whole.contactId === part.contactId, whole.contactGuess]).toEqual([true, true, true, undefined])
  })

  it('a role that does not read bills is asked without the number', () => {
    const seller = { id: 'u', role: 'x', capabilities: [] } as any, error = 'a document with this number is here, and it could not be told whether its supplier is the same'
    const mapped = { type: 'invoice', direction: 'incoming' }
    expect(duplicateFor(seller, { duplicate: { id: '1', number: 'BILL-7', reason: error }, mapped }, 'bill').duplicate as any).toEqual({ reason: error })
    const r = duplicateResultFor(seller, 'bill', mapped, { duplicate: true, unfinished: true, code: 'import_supplier_unsure', id: '1', ids: ['1'], number: 'BILL-7', error: `${error} — BILL-7` } as any)
    expect(r).toEqual({ duplicate: true, unfinished: true, code: 'import_supplier_unsure', error } as any)
  })
})

describe('a delivery whose supplier was not read', () => {
  it('with the same goods of the same day is the same paper; with others it is asked about', async () => {
    const w = await world(), n = next()
    expect((await send(w, 'movement', delivery(w, n, {}))).ok).toBe(true)
    expect(said(await send(w, 'movement', delivery(w, n, {})))).toEqual([false, true, false, undefined, 'duplicateBooked'])
    for (const other of [delivery(w, n, {}, 7), delivery(w, n, { contactId: w.a }, 7), { ...delivery(w, n, {}), date: '2026-11-10' }]) {
      const file = await fileOf(w, 'movement', other)
      expect(said(await commitDocFile(w.orgId, w.uid, file.id))).toEqual(ASKED)
      expect((await file.row()).status).toBe('analyzed')
    }
    expect(await w.level()).toEqual([105, 2])
  })

  it('the same goods, but the paper prints another partner than the movement\'s: it is asked about', async () => {
    const w = await world(), n = next()
    expect((await send(w, 'movement', delivery(w, n, { contactId: w.a }))).ok).toBe(true)
    expect(said(await send(w, 'movement', delivery(w, n, { contactName: 'АЛФА' })))[4]).toBe('duplicateBooked')
    for (const from of [{ contactName: 'Делта' }, { contactId: w.b, contactGuess: w.b }]) expect(said(await send(w, 'movement', delivery(w, n, from)))).toEqual(ASKED)
  })

  it('a number that only begins another one is no document of it', async () => {
    const w = await world()
    expect((await send(w, 'movement', delivery(w, '88001', { contactId: w.a }))).ok).toBe(true)
    expect((await send(w, 'movement', delivery(w, '8800', { contactId: w.a }))).ok).toBe(true)
  })

  it('a note of our own is found by its number alone', async () => {
    const w = await world(), n = next()
    const own = (quantity: number) => ({ ...delivery(w, n, {}, quantity), type: 'adjustment', toWarehouseId: undefined, fromWarehouseId: w.warehouseId, marker: `sklisk:${n}`, notes: `Искане — 2026-12-10 (sklisk:${n})` })
    expect((await send(w, 'movement', own(5))).ok).toBe(true)
    expect(said(await send(w, 'movement', own(7)))).toEqual([false, true, false, undefined, 'duplicateBooked'])
  })

  it('a new version of a delivery is compared with its own bookings, not with another supplier\'s of its number', async () => {
    const w = await world(), number = '3000702001'
    const own = await supplier(w, 'ТЕСТ СЕНТЕР ЕООД', '555555551')
    const id = await booked(w, [['Болт', 10, 2]], { number })
    expect(String((await StockMovement.findOne({ orgId: w.orgId }).lean() as any).contactId)).toBe(own)
    expect((await send(w, 'movement', delivery(w, number, { contactId: w.b }, 50))).ok).toBe(true)
    await version(id, 2, [['Болт', 12, 2]], number)
    const plan: any = await reconcileDocFile(w.orgId, w.uid, id, {} as any)
    expect(plan.deltas.map((d: any) => d.delta)).toEqual([2])
  })
})

describe('what covers a document of goods (N1, N3 of the review of #1692)', () => {
  const pair = (w: World, n: string) => {
    const plus = { ...delivery(w, n, { contactId: w.a }), notes: `Стокова разписка — 2026-12-10 (stokrazp:${n}) (+)` }
    const minus = { ...delivery(w, n, { contactId: w.a }, 3), type: 'adjustment', toWarehouseId: undefined, fromWarehouseId: w.warehouseId, notes: `Стокова разписка — 2026-12-10 (stokrazp:${n}) (−)` }
    return { plus, minus }
  }
  const stand = (w: World, m: any, over: Record<string, unknown>) => StockMovement.create({ ...m, orgId: w.orgId, movementNumber: `SM-T-${next()}`, createdBy: w.uid, lines: m.lines.map((l: any) => ({ ...l, totalCost: 1 })), ...over } as any)
  const ago = (id: unknown, minutes: number) => StockMovement.collection.updateOne({ _id: id as any }, { $set: { createdAt: new Date(Date.now() - minutes * 60_000), updatedAt: new Date(Date.now() - minutes * 60_000) } })

  it('a movement a person booked with other goods does not cover the import\'s draft', async () => {
    const w = await world(), n = next(), m = delivery(w, n, { contactId: w.a })
    await send(w, 'movement', { ...delivery(w, n, { contactId: w.a }, 1), notes: `Липса по ${m.notes}` })
    await ago((await stand(w, m, { status: 'draft' }))._id, 5)
    expect(said(await send(w, 'movement', m))).toEqual([false, true, true, 'import_unfinished', 'partDraft'])
  })

  it('a side cancelled before the other was booked was no word about it; one cancelled after it was', async () => {
    const w = await world()
    for (const [cancelled, key] of [[600, 'partMovement'], [0, 'duplicateBooked']] as const) {
      const n = next(), { plus, minus } = pair(w, n)
      await ago((await stand(w, minus, { status: 'cancelled' }))._id, cancelled)
      expect((await send(w, 'movement', plus, { allowDuplicate: true })).ok).toBe(true)
      expect(said(await send(w, 'movement', plus, {}, { extraMovements: [minus] }))[4]).toBe(key)
    }
  })
})
