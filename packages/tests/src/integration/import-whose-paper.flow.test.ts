import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { DocFile, Invoice, StockMovement } from 'db/models'
import { convertDraftInvoice } from 'services/biz/doc-import/persist'
import { alreadyHere } from 'services/biz/doc-import/standing'
import { reviewFor } from 'services/biz/doc-import/cost-view'
import { analyzeDocFile, commitDocFile, storedAnalyses } from 'services/biz/files/doc-pipeline.service'
import { reconcileDocFile } from 'services/biz/files/doc-reconcile.service'
import { setContinuousSeries } from 'services/biz/sequence.service'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { ASKED, ASKED_WHOSE, HERE, delivery, fileOf, next, paper, said, send, supplier, world, type World } from '../helpers/import-papers'
import { booked, version } from '../helpers/import-shop'
import { setupTestDB, teardownTestDB } from '../setup'

/**
 * #1700 (FR-20.133), after its review: a paper is never booked twice with nobody told, and never lost with nobody told.
 * Each in both orders of arrival, for every kind it touches.
 */
beforeAll(setupTestDB)
afterAll(teardownTestDB)

type Make = (w: World, n: string, from: Record<string, unknown>, quantity?: number) => any
const BILLS: Array<[string, string, Make]> = (['invoice', 'credit_note', 'debit_note'] as const).map(type => [type, 'bill', (w, n, from, q) => paper(w, n, from, { type }, q)])
const KINDS: Array<[string, string, Make]> = [...BILLS, ['delivery', 'movement', delivery]]
const BOTH = ['as it came', 'the other way round'] as const
const HERE_AS = (target: string) => (target === 'bill' ? HERE : [...HERE.slice(0, 4), 'duplicateBooked'])
const differs = (r: any): string | undefined => warningKey(String(r.error ?? ''))?.params.differs
const documents = async (w: World) => await Invoice.countDocuments({ orgId: w.orgId }) + await StockMovement.countDocuments({ orgId: w.orgId, invoiceId: null })

describe('one supplier under two company numbers (B1)', () => {
  // Its name read right, and misread too: then its number is no sound ЕИК, and the document is the same.
  for (const wrong of ['АЛФА', 'Аифа Трейт']) for (const [kind, target, make] of KINDS) for (const order of BOTH) {
    it(`${kind}, the other contact is „${wrong}", ${order}: it is asked about`, async () => {
      const w = await world(), n = next(), misread = await supplier(w, wrong, '111111118')
      const [one, two] = order === BOTH[0] ? [misread, w.a] : [w.a, misread]
      expect((await send(w, target, make(w, n, { contactId: one }))).ok).toBe(true)
      const file = await fileOf(w, target === 'bill' ? 'sales_invoice' : target, make(w, n, { contactId: two }))
      const r = await commitDocFile(w.orgId, w.uid, file.id)
      expect(said(r)).toEqual(ASKED)
      expect(differs(r)).toContain('company number')
      expect([await documents(w), (await file.row()).status]).toEqual([1, 'analyzed'])
    })
  }

  it('the first import makes the wrong contact itself', async () => {
    const w = await world(), n = next()
    expect((await send(w, 'bill', paper(w, n, { newContact: { type: 'supplier', name: 'Алфа ЕООД', eik: '111111118' } }))).ok).toBe(true)
    expect(said(await send(w, 'bill', paper(w, n, { contactId: w.a })))).toEqual(ASKED)
    // Another total: the name alone still says that it may be one.
    expect(said(await send(w, 'bill', paper(w, n, { contactId: w.a }, {}, 7)))).toEqual(ASKED)
  })
})

describe('a draft whose paper is booked from another copy (B2)', () => {
  const issue = async (w: World, id: string) => said(await convertDraftInvoice(w.orgId, id, w.uid).then(r => ({ ...r, duplicate: !r.ok, unfinished: !!r.code })))
  for (const [kind, , make] of BILLS) for (const order of BOTH) {
    it(`${kind}, the draft ${order === BOTH[0] ? 'before' : 'after'} the booking: it is not issued`, async () => {
      const w = await world(), n = next(), mapped = make(w, n, { contactId: w.a })
      const steps = [{ convert: false, allowDuplicate: true }, { allowDuplicate: true }], done = []
      for (const options of order === BOTH[0] ? steps : steps.reverse()) done.push(await send(w, 'bill', mapped, options))
      const draft = done.find(r => !r.issuedNumber)!, level = await w.level()
      expect(await issue(w, draft.id!)).toEqual(HERE)
      expect([await w.level(), (await Invoice.findById(draft.id).lean() as any).status]).toEqual([level, 'draft'])
    })
  }

  it('the booking was keyed by hand, or its number is written with zeros', async () => {
    const w = await world()
    for (const [mine, theirs, number] of [['5001', '5001', 'BILL-2026-00900'], ['5002', '0000005002', 'BILL-0000005002'], ['0000005003', '5003', 'BILL-5003']]) {
      const draft = await send(w, 'bill', paper(w, mine!, { contactId: w.a }), { convert: false })
      await Invoice.create({ ...paper(w, theirs!, { contactId: w.a }), orgId: w.orgId, invoiceNumber: number, status: 'received', dueDate: new Date(), createdBy: w.uid, amountDue: 60, totalBase: 60 } as any)
      expect([mine, ...await issue(w, draft.id!)]).toEqual([mine, ...HERE])
    }
  })

  it('another supplier\'s document, or a number of our own series, is not in its way; one that cannot be told is', async () => {
    const w = await world(), n = next(), other = next()
    await send(w, 'bill', paper(w, n, { contactId: w.b }, {}, 7))
    await Invoice.create({ ...paper(w, 'X-1', { contactId: w.a }, {}, 7), orgId: w.orgId, invoiceNumber: `BILL-${other}`, status: 'received', dueDate: new Date(), createdBy: w.uid, amountDue: 84, totalBase: 84 } as any)
    for (const number of [n, other]) {
      const r = await convertDraftInvoice(w.orgId, (await send(w, 'bill', paper(w, number, { contactId: w.a }), { convert: false })).id!, w.uid)
      expect([r.ok, /^BILL-2026-\d+$/.test(r.invoiceNumber ?? '')]).toEqual([true, true])
    }
    const last = next()
    await send(w, 'bill', paper(w, last, { contactId: w.a }))
    const unread = await send(w, 'bill', paper(w, last, {}), { convert: false, allowDuplicate: true })
    expect(await issue(w, unread.id!)).toEqual(ASKED)
    // Another name whose number is no sound ЕИК: the total says whether it may be the same paper.
    const misread = await supplier(w, 'Омега', '333333330')
    const [alike, unlike] = [await send(w, 'bill', paper(w, last, { contactId: misread }), { convert: false, allowDuplicate: true }), await send(w, 'bill', paper(w, last, { contactId: misread }, {}, 7), { convert: false, allowDuplicate: true })]
    expect(await issue(w, alike.id!)).toEqual(ASKED)
    expect((await convertDraftInvoice(w.orgId, unlike.id!, w.uid)).ok).toBe(true)
  })
})

describe('a corrected paper uploaded again (B3)', () => {
  for (const onFile of [false, true]) for (const [was, is] of [[10, 12], [12, 10]] as const) {
    it(`a delivery of ${was}, then ${is}, its supplier ${onFile ? '' : 'not '}on file: it is its own booking, to be reconciled`, async () => {
      const w = await world(), number = String(3000750000 + Number(next()))
      if (onFile) await supplier(w, 'ТЕСТ СЕНТЕР ЕООД', '555555551')
      const id = await booked(w, [['Болт', was, 2]], { number })
      await version(id, 2, [['Болт', is, 2]], number)
      await analyzeDocFile(w.orgId, w.uid, id)
      const [r] = await storedAnalyses(w.orgId, { docFileIds: [id] }) as any[]
      expect([r.staleBooking, r.reconcilable, r.warnings.map((t: string) => warningKey(t)?.key).filter((k: string) => /Unsure/.test(k))]).toEqual([true, true, []])
      expect(said(await commitDocFile(w.orgId, w.uid, id))).toEqual(HERE_AS('movement'))
      const plan: any = await reconcileDocFile(w.orgId, w.uid, id, {} as any)
      expect(plan.deltas.map((d: any) => d.delta)).toEqual([is - was])
      expect(await w.level()).toEqual([100 + was, 2])
    })
  }

  for (const [kind, target, make] of KINDS) {
    it(`${kind}: the row's new version is its own, and another supplier's paper under the same file name is not`, async () => {
      const w = await world(), n = next(), file = await fileOf(w, target === 'bill' ? 'sales_invoice' : target, make(w, n, {}))
      const first: any = await commitDocFile(w.orgId, w.uid, file.id)
      expect(first.ok).toBe(true)
      const upload = async (mapped: any) => {
        const { fileId } = await fileOf(w, target, mapped)
        await DocFile.updateOne({ _id: file.id }, { $set: { fileId, version: 2, currentChecksum: 'c2', status: 'analyzed', 'analysis.mapped': mapped } })
        return commitDocFile(w.orgId, w.uid, file.id)
      }
      expect(said(await upload(make(w, n, {}, 7)))).toEqual(HERE_AS(target))
      // A's own on file now: B's is another document, and is booked.
      await (target === 'bill' ? Invoice : StockMovement as any).updateOne({ _id: first.id }, { $set: { contactId: w.a } })
      expect(said(await upload(make(w, n, { contactName: 'Делта', newContact: target === 'bill' ? { type: 'supplier', name: 'Делта' } : undefined }, 9)))).toEqual(ASKED_WHOSE)
      const b: any = await upload(make(w, n, { contactId: w.b }, 9))
      expect([b.ok, b.id === first.id]).toEqual([true, false])
    })
  }
})

describe('a short number among many that begin with it', () => {
  const many = (w: World, contactId?: string, from = '3000619000') => StockMovement.insertMany(Array.from({ length: 210 }, (_, i) => ({
    orgId: w.orgId, movementNumber: `SM-X-${i}`, type: 'receipt', status: 'completed', date: new Date('2026-11-01'), toWarehouseId: w.warehouseId, contactId,
    notes: `Стокова разписка (stokrazp:${Number(from) + i})`, lines: [{ productId: w.ids['Болт'], quantity: 1, unitCost: 1, totalCost: 1 }], totalAmount: 1, createdBy: w.uid,
  })) as any)

  it('a delivery 3, 30, 300, 3000 is found behind 210 others, of its own supplier or of none', async () => {
    const w = await world()
    await many(w, w.a)
    for (const from of [{ contactId: w.a }, {}]) for (const n of ['3', '30', '300', '3000']) {
      const mine = { ...delivery(w, n, from), date: from.contactId ? '2026-12-10' : '2026-12-20' }
      if (from.contactId) expect((await send(w, 'movement', mine)).ok).toBe(true)
      expect([n, ...said(await send(w, 'movement', mine))]).toEqual([n, ...from.contactId ? HERE_AS('movement') : ASKED])
    }
    expect(await w.level()).toEqual([120, 2])
  })

  it('a new version of it is compared with its own booking alone, not with every number it begins', async () => {
    const w = await world(), number = '3000619000'
    const own = await supplier(w, 'ТЕСТ СЕНТЕР ЕООД', '555555551')
    await many(w, own, `${number}0`)
    const id = await booked(w, [['Болт', 10, 2]], { number })
    await version(id, 2, [['Болт', 12, 2]], number)
    expect((await reconcileDocFile(w.orgId, w.uid, id, {} as any) as any).deltas.map((d: any) => d.delta)).toEqual([2])
  })

  it('a bill used by 210 other suppliers is found all the same', async () => {
    const w = await world(), n = next()
    const others = await Promise.all(Array.from({ length: 210 }, (_, i) => supplier(w, `Доставчик ${i}`, String(600000000 + i))))
    await Invoice.insertMany(others.map((contactId, i) => ({ ...paper(w, n, { contactId }, {}, 9), orgId: w.orgId, invoiceNumber: `BILL-2026-${10_000 + i}`, status: 'received', dueDate: new Date(), createdBy: w.uid, amountDue: 60, totalBase: 60 })) as any)
    const mapped = paper(w, n, { contactId: w.a })
    expect((await send(w, 'bill', mapped)).ok).toBe(true)
    expect(said(await send(w, 'bill', mapped))).toEqual(HERE)
  }, 120_000)

  it('both searches go by an index of their own', async () => {
    const w = await world()
    await many(w)
    await Invoice.insertMany(Array.from({ length: 300 }, (_, i) => ({ ...paper(w, String(90_000 + i), {}), orgId: w.orgId, invoiceNumber: `BILL-2026-${10_000 + i}`, status: 'received', dueDate: new Date(), createdBy: w.uid, amountDue: 60, totalBase: 60 })) as any)
    await Promise.all([Invoice.init(), StockMovement.init()])
    const used = (plan: any): string[] => (plan && typeof plan === 'object' ? [...(plan.indexName ? [plan.indexName] : []), ...Object.values(plan).flatMap(used)] : [])
    const byNumber: any = await Invoice.find({ orgId: w.orgId, type: 'invoice', direction: 'incoming', status: { $nin: ['voided', 'cancelled'] }, $or: [{ reference: { $in: ['1', '01'] } }, { invoiceNumber: 'BILL-1' }] }).explain('executionStats')
    expect([used(byNumber.queryPlanner.winningPlan).includes('orgId_1_reference_1'), byNumber.executionStats.totalDocsExamined]).toEqual([true, 0])
    const byNotes: any = await StockMovement.find({ orgId: w.orgId, notes: { $regex: '(?:stokrazp:0*30)(?![0-9A-Za-z_/-])' }, status: { $ne: 'cancelled' } }).explain('executionStats')
    expect([used(byNotes.queryPlanner.winningPlan), byNotes.executionStats.totalDocsExamined]).toEqual([['orgId_1_notes_1'], 0])
  })
})

describe('the zeros before a number', () => {
  const pad = (n: string) => n.padStart(10, '0')
  for (const [kind, target, make] of KINDS) for (const order of BOTH) {
    it(`${kind}, ${order}: one number of one supplier, asked where the supplier is not known, another supplier's all the same`, async () => {
      const w = await world(), n = next(), [one, two] = order === BOTH[0] ? [n, pad(n)] : [pad(n), n]
      const first = await send(w, target, make(w, one, { contactId: w.a })), again = await send(w, target, make(w, two, { contactId: w.a }))
      expect([said(again), again.id]).toEqual([HERE_AS(target), first.id])
      const unread = await send(w, target, make(w, two, {}))
      expect([said(unread), differs(unread)?.includes('number as written')]).toEqual([ASKED, true])
      expect((await send(w, target, make(w, two, { contactId: w.b }, 7))).ok).toBe(true)
      expect(await documents(w)).toBe(2)
    })
  }

  it('a letter, a suffix or another digit makes another number', async () => {
    const w = await world()
    for (const [, target, make] of KINDS) for (const n of ['7001', 'Ф7001', '7001-1', '7001А', '70010', '17001', '7010']) {
      expect([target, n, (await send(w, target, make(w, n, { contactId: w.a }))).ok]).toEqual([target, n, true])
    }
  })

  it('nothing changes in the numbers of our own series', async () => {
    const w = await world(), sale = { direction: 'outgoing' }
    for (const n of ['0000008001', '8001']) expect((await send(w, 'sales_invoice', paper(w, n, { contactId: w.a }, sale))).ok).toBe(true)
    const own = (n: string) => ({ ...delivery(w, n, {}), type: 'adjustment', toWarehouseId: undefined, fromWarehouseId: w.warehouseId, marker: `sklrazp:${n}`, notes: `Складова разписка — 2026-12-10 (sklrazp:${n})` })
    for (const n of ['0000615642', '615642']) expect((await send(w, 'movement', own(n))).ok).toBe(true)
    // A continuous series numbers our bills as a supplier numbers his: only his own number says which one it is.
    await setContinuousSeries(w.orgId, 'BILL', true)
    await send(w, 'bill', paper(w, 'Ф-1', { contactId: w.a }))
    const ours: any = await Invoice.findOne({ orgId: w.orgId, reference: 'Ф-1' }).lean(), number = ours.invoiceNumber.replace('BILL-', '')
    expect(number).toMatch(/^\d{10}$/)
    for (const n of [number, String(Number(number))]) {
      const mapped = paper(w, n, { contactId: w.a }, {}, 7)
      expect([n, await alreadyHere(w.orgId, 'bill', mapped)]).toEqual([n, {}])
    }
    // With our bill's total too it may be the one whose number a person corrected (C2 of the second review): asked.
    expect(differs(await send(w, 'bill', paper(w, number, { contactId: w.a })))).toBe('the number in the system is another')
    const r = await send(w, 'bill', paper(w, number, { contactId: w.a }, {}, 7))
    expect([r.ok, !!r.issuedNumber, r.issuedNumber === ours.invoiceNumber]).toEqual([true, true, false])
    // One that keeps no number of the supplier's cannot say it.
    await Invoice.updateOne({ _id: ours._id }, { $unset: { reference: 1 } })
    await Invoice.deleteOne({ _id: r.id })
    const asked = await send(w, 'bill', paper(w, number, { contactId: w.a }))
    expect([said(asked), differs(asked)]).toEqual([ASKED, 'no supplier number in the system'])
  })
})

describe('the question', () => {
  it('names what differs, and „Allow duplicates" only where the paper names somebody else and nothing else is alike', async () => {
    const w = await world()
    const bill = BILLS[0]![2]
    const cases: Array<[string, Make, Record<string, unknown>, number, unknown[], string]> = [
      ['bill', bill, {}, 5, ASKED, 'supplier not read'],
      ['bill', bill, {}, 7, ASKED, 'supplier not read, total'],
      ['bill', bill, { contactName: 'Делта', newContact: { type: 'supplier', name: 'Делта' } }, 7, ASKED_WHOSE, 'supplier not on file, supplier name, total'],
      ['bill', bill, { contactName: 'Делта', newContact: { type: 'supplier', name: 'Делта' } }, 5, ASKED, 'supplier not on file, supplier name'],
      ['bill', bill, { contactId: await supplier(w, 'Алфа') }, 7, ASKED, 'company number, the supplier twice on file, total'],
      ['bill', bill, { contactId: w.a, contactGuess: w.a }, 7, ASKED, 'supplier guessed, total'],
      ['movement', delivery, {}, 7, ASKED, 'supplier not read, goods'],
      ['movement', delivery, { contactName: 'Делта' }, 7, ASKED_WHOSE, 'supplier not on file, supplier name, goods'],
    ]
    for (const [target, make, from, quantity, asks, what] of cases) {
      const n = next()
      expect((await send(w, target, make(w, n, { contactId: w.a }))).ok).toBe(true)
      const r = await send(w, target, make(w, n, from, quantity))
      expect([what, said(r), differs(r)]).toEqual([what, asks, what])
    }
    const n = next()
    await send(w, 'movement', delivery(w, n, {}))
    expect(differs(await send(w, 'movement', { ...delivery(w, n, {}), date: '2026-11-10' }))).toBe('supplier not read, no supplier in the system, date')
  })

  it('in the list of Files with the number to who reads bills, without a word of the document to who does not', async () => {
    const w = await world(), n = next(), mapped = paper(w, n, {}), first = await send(w, 'bill', paper(w, n, { contactId: w.a }))
    const file = await fileOf(w, 'bill', mapped)
    await DocFile.updateOne({ _id: file.id }, { $set: { 'analysis.duplicate': (await alreadyHere(w.orgId, 'bill', mapped)).duplicate, 'analysis.direction': 'incoming' } })
    const [row] = await storedAnalyses(w.orgId, { docFileIds: [file.id] }) as any[]
    expect(warningKey(row.warnings[0])).toEqual({ key: 'paperUnsure', params: { number: first.issuedNumber!, differs: 'supplier not read' } })
    const seller = { id: 'u', role: 'x', capabilities: [] } as any
    expect(reviewFor(seller, row).warnings.map((t: string) => warningKey(t))).toEqual([{ key: 'supplierUnsureHere', params: {} }])
  })

  it('a delivery with a new article, read twice before either is booked, is the same paper', async () => {
    const w = await world(), n = next()
    const mapped = { ...delivery(w, n, {}), lines: [{ productName: 'Нов артикул', quantity: 5, unitCost: 2 }], newProducts: [{ name: 'Нов артикул', unit: 'pcs', cost: 2, tiers: [] }] }
    const first = await send(w, 'movement', mapped, { createMissingProducts: true })
    expect([first.ok, first.createdProductIds?.length]).toEqual([true, 1])
    expect(said(await send(w, 'movement', mapped, { createMissingProducts: true }))).toEqual(HERE_AS('movement'))
  })
})
