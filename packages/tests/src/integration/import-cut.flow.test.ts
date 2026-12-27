import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, DocFile, File as FileModel, Invoice, PostingJob, SchedulerLease, Sequence, StockLevel, StockMovement, SupplierProductAlias } from 'db/models'
import { mongoose } from 'db/connection'
import { commitDocuments } from 'services/biz/doc-import/commit'
import { IMPORT_CLAIM_MS } from 'services/biz/doc-import/import-claim'
import { alreadyHere } from 'services/biz/doc-import/standing'
import { commitDocFile } from 'services/biz/files/doc-pipeline.service'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { createTestContact, createTestWarehouse } from '../helpers/factories'
import { shop, type Shop } from '../helpers/import-shop'
import { setupTestDB, teardownTestDB } from '../setup'

/**
 * #1563 (FR-20.133): an import is cut between two of its writes and started again. The document ends whole and once,
 * wherever the cut fell; two imports of it at once book it once; what a person did with it since stands.
 *
 * The cut: from the n-th write on, the database takes nothing more of this process, compensations and commits included,
 * as when the process is gone. The state after the second run is compared with that of a run that was not cut.
 */
const WRITES = ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndUpdate', 'findOneAndDelete', 'bulkWrite']
let count = 0, cutAt = Infinity
/** Runs before a write goes to the database: a second import, at a chosen moment. */
let atWrite: ((n: number, collection: string) => Promise<void> | void) | null = null
const undo: Array<() => void> = []

function interceptWrites() {
  const proto = Object.getPrototypeOf(mongoose.connection.db!.collection('x'))
  for (const name of WRITES) {
    const real = proto[name]
    proto[name] = async function (...args: unknown[]) {
      // The trail is written beside the import, by nobody's leave: it takes part in no order.
      if (this.collectionName !== 'auditlogs') {
        const n = ++count
        if (n >= cutAt) throw new Error('CUT')
        await atWrite?.(n, this.collectionName)
      } else if (count >= cutAt) throw new Error('CUT')
      return real.apply(this, args)
    }
    undo.push(() => { proto[name] = real })
  }
  const session = mongoose.connection.getClient().startSession(), sessions = Object.getPrototypeOf(session)
  void session.endSession()
  const commit = sessions.commitTransaction
  sessions.commitTransaction = async function (...args: unknown[]) {
    if (++count >= cutAt) throw new Error('CUT')
    return commit.apply(this, args)
  }
  undo.push(() => { sessions.commitTransaction = commit })
}

beforeAll(async () => { await setupTestDB(); interceptWrites() })
afterAll(async () => { undo.forEach(f => f()); await teardownTestDB() })

const settle = () => new Promise(r => setTimeout(r, 40))
/** What the start of the next server does with the claims of one that is gone (`dead-holders.ts`), or two minutes do. */
const nextStart = () => SchedulerLease.updateMany({ _id: /^doc-import:/ }, { $set: { leaseUntil: new Date(0) } })
async function cut<T>(at: number, run: () => Promise<T>): Promise<{ out: T | null; reached: boolean }> {
  count = 0; cutAt = at
  try {
    const out = await run().catch(() => null)
    await settle()
    return { out, reached: count >= at }
  } finally { cutAt = Infinity }
}

interface World extends Shop { second: string; contactId: string; fileId: string }
async function world(): Promise<World> {
  const s = await shop()
  for (const n of ['Болт', 'Гайка']) await s.article(n, 2, 100)
  const second = String((await createTestWarehouse(s.org._id, { name: 'Two' } as any))._id)
  const contactId = String((await createTestContact(s.org._id, { companyName: 'Тест ЕООД', type: 'both' } as any))._id)
  const file = await FileModel.create({ orgId: s.orgId, module: 'invoicing', originalName: 'd.pdf', storagePath: 'd.pdf', filename: 'd.pdf', mimeType: 'application/pdf', size: 1, uploadedBy: s.uid, userId: s.uid, path: 'd.pdf' } as any)
  return { ...s, second, contactId, fileId: String(file._id) }
}
let seq = 5000
const line = (w: World, name: string, quantity: number, warehouseId = w.warehouseId) => ({ productId: w.ids[name], warehouseId, description: name, quantity, unit: 'pcs', unitPrice: 10, discount: 0, taxRate: 20, taxAmount: quantity * 2, lineTotal: quantity * 12 })
const invoice = (w: World, over: Record<string, unknown> = {}) => {
  const lines = [line(w, 'Болт', 3), line(w, 'Гайка', 2, w.second)]
  return { type: 'invoice', direction: 'outgoing', contactId: w.contactId, reference: String(3000000000 + ++seq), issueDate: '2026-12-10', currency: 'EUR', exchangeRate: 1, lines, subtotal: 50, taxTotal: 10, total: 60, paymentMethod: 'bank_transfer', tags: ['ocr-import'], billingAddress: { street: '-', city: '-', postalCode: '-', country: '-' }, ...over }
}
const movement = (w: World, type: string, side: 'to' | 'from', number: string, sign: string, quantity: number) => ({
  type, date: '2026-12-10', ...(side === 'to' ? { toWarehouseId: w.warehouseId } : { fromWarehouseId: w.warehouseId }), marker: `stokrazp:${number}`, notes: `Стокова разписка — 2026-12-10 (stokrazp:${number})${sign}`,
  reference: `stokrazp_${number}`, lines: [{ productId: w.ids['Болт'], productName: 'Болт', quantity, unitCost: 2 }], totalAmount: quantity * 2, newProducts: [],
})
const noted = (w: World, both = false) => {
  const n = String(3000000000 + ++seq)
  return both ? { mapped: movement(w, 'receipt', 'to', n, ' (+)', 5), extraMovements: [movement(w, 'adjustment', 'from', n, ' (−)', 3)] } : { mapped: movement(w, 'receipt', 'to', n, '', 5) }
}
type Kind = { target: any; item: (w: World) => any; before?: (w: World, item: any) => Promise<void> }
const sale = (w: World) => ({ mapped: invoice(w, { type: 'cash_sale', reference: `salesAnalysis:2026-12-${++seq}`, paymentMethod: 'cash' }) })
const KINDS: Record<string, Kind> = {
  'a stock movement with a new article': { target: 'movement', item: (w) => {
    const d = noted(w); (d.mapped.lines as any[]).push({ sourceText: 'Нов', productName: 'Нов', quantity: 4, unitCost: 3 })
    return { mapped: { ...d.mapped, newProducts: [{ name: 'Нов', cost: 3, tiers: {}, unit: 'pcs' }] }, options: { createMissingProducts: true } }
  } },
  'a document with goods both ways': { target: 'movement', item: w => noted(w, true) },
  'a movement kept as a draft': { target: 'movement', item: w => ({ ...noted(w), options: { adjustStock: false } }) },
  'an invoice paid in cash, from two warehouses': { target: 'sales_invoice', item: w => ({ mapped: invoice(w, { paymentMethod: 'cash' }), options: { convert: true } }) },
  'an invoice whose number is ours': { target: 'sales_invoice', item: w => ({ mapped: invoice(w, { reference: `ЦБ-${++seq}` }), options: { convert: true } }) },
  'a bill': { target: 'bill', item: w => ({ mapped: invoice(w, { direction: 'incoming', lines: [{ ...line(w, 'Болт', 5), sourceText: 'BOLT' }] }), options: { convert: true } }) },
  'a credit note': { target: 'sales_invoice', item: w => ({ mapped: invoice(w, { type: 'credit_note' }), options: { convert: true } }) },
  'an invoice made from a stock note': { target: 'sales_invoice', item: w => ({ mapped: invoice(w, { lines: [line(w, 'Болт', 3)] }), options: { convert: true } }), before: async (w) => {
    const n = String(3000000000 + ++seq), m = movement(w, 'transfer', 'from', n, '', 3)
    const [r] = await commitDocuments(w.orgId, w.uid, 'movement', [{ mapped: { ...m, contactId: w.contactId, marker: `sklrazp:${n}`, notes: `Складова разписка — 2026-12-10 (sklrazp:${n})` } as any }])
    expect(r!.ok).toBe(true)
  } },
  'an invoice kept as a draft': { target: 'sales_invoice', item: w => ({ mapped: invoice(w) }) },
  'a till day, from two warehouses': { target: 'sales_invoice', item: sale },
  'a till day that moves no goods': { target: 'sales_invoice', item: w => ({ ...sale(w), options: { adjustStock: false } }) },
  'a till day of the past': { target: 'sales_invoice', item: w => ({ ...sale(w), options: { adjustStock: false, history: true } }) },
}
const run = (w: World, kind: Kind, item: any) => commitDocuments(w.orgId, w.uid, kind.target, [{ fileId: w.fileId, ...structuredClone(item) }]).then(r => r[0]!)

/** All that a document leaves, without the ids and times that differ from one run to the next. */
async function state(w: World) {
  const at = (id: unknown) => (String(id) === w.warehouseId ? 'one' : String(id) === w.second ? 'two' : id ? '?' : '')
  const invoices: any[] = await Invoice.find({ orgId: w.orgId }).sort({ _id: 1 }).lean()
  const movements: any[] = await StockMovement.find({ orgId: w.orgId }).sort({ _id: 1 }).lean()
  const file: any = await FileModel.findById(w.fileId).lean()
  const levels: any[] = await StockLevel.find({ orgId: w.orgId }).sort({ productId: 1, warehouseId: 1 }).lean()
  return {
    invoices: invoices.map(i => ({
      number: String(i.invoiceNumber).replace(/\d{4,}/g, '#'), type: i.type, status: i.status, paid: i.amountPaid, due: i.amountDue, payments: i.payments?.length ?? 0, open: !!i.leaseUntil, done: !!i.completedAt,
      moved: !!i.register?.movementId, source: !!i.stockSource?.marker, sources: i.stockSource?.movementIds?.length ?? 0, history: i.statusHistory.map((h: any) => h.status),
    })),
    movements: movements.map(m => ({ type: m.type, status: m.status, from: at(m.fromWarehouseId), to: at(m.toWarehouseId), of: !!m.invoiceId, lines: m.lines.map((l: any) => [l.quantity, l.unitCost, l.resolvedUnitCost, l.totalCost]) })),
    // Its numbers follow each other, whatever was cut.
    numbers: movements.map(m => Number(m.movementNumber.split('-').pop())).sort(),
    levels: levels.map(l => [at(l.warehouseId), l.quantity, l.avgCost]).sort((a, b) => String(a).localeCompare(String(b))),
    file: [file.entityType, [...invoices, ...movements].findIndex(d => String(d._id) === String(file.entityId))],
    postings: await PostingJob.countDocuments({ orgId: w.orgId }),
    // No legal number is drawn that stands on no document: a gap somebody would have to explain.
    drawn: (await Sequence.find({ orgId: w.orgId, prefix: { $in: ['CASH_SALE', 'SALES_DOC'] }, lastNumber: { $lt: 1_000_000 } }).sort({ prefix: 1, year: 1 }).lean()).map((n: any) => [n.prefix, n.year, n.lastNumber]),
    aliases: await SupplierProductAlias.countDocuments({ orgId: w.orgId }),
    claims: await SchedulerLease.countDocuments({ _id: new RegExp(`^doc-import:${w.orgId}:`) }),
  }
}

describe('an import cut between two of its writes, and started again (#1563)', () => {
  for (const [name, kind] of Object.entries(KINDS)) {
    it(name, async () => {
      const start = async () => { const w = await world(), item = kind.item(w); await kind.before?.(w, item); return { w, item } }
      const whole = await start()
      const first = await run(whole.w, kind, whole.item)
      expect([first.ok, first.error?.replace(/.*изписана.*/, 'conversion')]).toEqual([true, name.includes('stock note') ? 'conversion' : name.includes('new article') ? '1 new product(s) created' : undefined])
      await settle()
      const expected = await state(whole.w)
      const wrong: unknown[] = []
      let cuts = 0
      for (let at = 1; ; at++) {
        const { w, item } = await start()
        const { reached } = await cut(at, () => run(w, kind, item))
        if (!reached) break
        cuts++
        await nextStart()
        const again = await run(w, kind, item)
        await settle()
        const got = await state(w)
        // Either the second run made it, or it was whole already.
        if (!(again.ok || (again.duplicate && !again.unfinished)) && name.indexOf('draft') < 0) wrong.push([at, again.error])
        if (!Bun.deepEquals(got, expected)) wrong.push([at, again.error, got])
      }
      expect(cuts).toBeGreaterThan(3)
      expect(wrong).toEqual([])
      expect(expected.claims).toBe(0)
    }, 120_000)
  }

  // The lab's finding (B47-L4): an invoice stood as sent with its goods on the shelf, and was refused ever after.
  for (const name of ['an invoice paid in cash, from two warehouses', 'an invoice whose number is ours', 'a till day, from two warehouses']) {
    it(`${name}: cut where its goods would move`, async () => {
      const kind = KINDS[name]!, whole = await world()
      await run(whole, kind, kind.item(whole))
      const expected = await state(whole)
      for (const collection of ['stockmovements', 'stocklevels']) {
        const w = await world(), item = kind.item(w)
        let reached = false
        atWrite = (_n, c) => { if (c === collection && !reached) { reached = true; cutAt = 0; throw new Error('CUT') } }
        await run(w, kind, item).catch(() => null)
        await settle(); atWrite = null; cutAt = Infinity
        const left: any = await Invoice.findOne({ orgId: w.orgId }).lean()
        expect([collection, reached, left?.status === 'sent', await StockMovement.countDocuments({ orgId: w.orgId, status: 'completed' })]).toEqual([collection, true, false, 0])
        await nextStart()
        expect((await run(w, kind, item)).ok).toBe(true)
        expect(await state(w)).toEqual(expected)
        // And a third import finds it whole.
        expect((await run(w, kind, item)).duplicate).toBe(true)
        expect(await state(w)).toEqual(expected)
      }
    }, 60_000)
  }

  it('cut again while it is being finished', async () => {
    const kind = KINDS['a till day, from two warehouses']!, whole = await world()
    await run(whole, kind, kind.item(whole))
    const expected = await state(whole)
    // Its sale is written by the third write; the goods come after it.
    for (const at of [4, 5, 6]) {
      const w = await world(), item = kind.item(w)
      await cut(at, () => run(w, kind, item)); await nextStart()
      for (const next of [3, 4, 6, 8]) { await cut(next, () => run(w, kind, item)); await nextStart() }
      await run(w, kind, item)
      expect(await state(w)).toEqual(expected)
    }
  }, 60_000)
})

const TILL_DAYS = Object.keys(KINDS).filter(n => n.startsWith('a till day'))
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
/** An import that stands still at its `at`-th write until its claim has lapsed, and what `meanwhile` does then. */
async function stall(w: World, kind: Kind, item: any, at: number, meanwhile: () => Promise<unknown>) {
  let n = 0, other: Promise<unknown> | null = null, inside = false
  atWrite = async () => {
    if (inside || other || ++n !== at) return
    inside = true
    other = nextStart().then(meanwhile)
    // The other one may wait for a transaction this one has open, so it is not waited for to its end.
    await Promise.race([other, sleep(400)])
    inside = false
  }
  const first = await run(w, kind, item).finally(() => { atWrite = null })
  await other
  await settle()
  return { first, reached: !!other }
}

describe('a till day whose import wakes up after its claim lapsed', () => {
  for (const name of TILL_DAYS) for (const taken of [true, false]) {
    it(`${name}, ${taken ? 'taken by a second import' : 'that nobody took'}: at each of its writes, it stands once`, async () => {
      const kind = KINDS[name]!, whole = await world()
      await run(whole, kind, kind.item(whole)); await settle()
      const expected = await state(whole), wrong: unknown[] = []
      let writes = 0
      for (let at = 1; ; at++) {
        const w = await world(), item = kind.item(w)
        const { first, reached } = await stall(w, kind, item, at, async () => { if (taken) await run(w, kind, item) })
        if (!reached) break
        writes++
        // What it answers is so: "nothing was booked" stands beside no sale of its own.
        if (!taken && !first.ok && await Invoice.countDocuments({ orgId: w.orgId, invoiceNumber: /^~pending/ })) wrong.push([at, 'left a sale', first.error])
        await nextStart()
        await run(w, kind, item); await settle()
        const got = await state(w)
        if (!Bun.deepEquals(got, expected)) wrong.push([at, first.error, got])
      }
      expect(writes).toBeGreaterThan(4)
      expect(wrong).toEqual([])
    }, 120_000)
  }

  it('the database took its commit and the answer was lost: its goods left once, and the next import finishes it', async () => {
    const kind = KINDS['a till day, from two warehouses']!, whole = await world()
    await run(whole, kind, kind.item(whole)); await settle()
    const expected = await state(whole), w = await world(), item = kind.item(w)
    const session = mongoose.connection.getClient().startSession(), proto = Object.getPrototypeOf(session)
    void session.endSession()
    const real = proto.commitTransaction
    let lost = false
    proto.commitTransaction = async function (...args: unknown[]) {
      await real.apply(this, args)
      if (!lost && await StockMovement.exists({ orgId: w.orgId, status: 'completed' })) { lost = true; throw new Error('the connection closed') }
    }
    const first = await run(w, kind, item).finally(() => { proto.commitTransaction = real })
    expect([lost, first.ok, await Invoice.countDocuments({ orgId: w.orgId }), await StockMovement.countDocuments({ orgId: w.orgId })]).toEqual([true, false, 1, 2])
    expect((await run(w, kind, item)).ok).toBe(true)
    await settle()
    expect(await state(w)).toEqual(expected)
  })

  it('one whose goods cannot leave leaves nothing, and is booked whole once they can', async () => {
    const kind = KINDS['a till day, from two warehouses']!, whole = await world()
    await run(whole, kind, kind.item(whole)); await settle()
    const expected = await state(whole), w = await world(), item = kind.item(w)
    const nothing = async (r: any) => expect([r.ok, r.duplicate, await Invoice.countDocuments({ orgId: w.orgId }), await StockMovement.countDocuments({ orgId: w.orgId }), await w.level()]).toEqual([false, undefined, 0, 0, [100, 2]])
    // Refused before they move, and failing at the second warehouse with the first one's gone.
    const nowhere = structuredClone(item)
    for (const l of nowhere.mapped.lines) l.warehouseId = undefined
    await nothing(await run(w, kind, nowhere))
    let movements = 0
    atWrite = (_n, collection) => { if (collection === 'stockmovements' && ++movements > 2) throw new Error('its goods cannot leave') }
    const failed = await run(w, kind, item).finally(() => { atWrite = null })
    expect(movements).toBeGreaterThan(2)
    await nothing(failed)
    expect((await run(w, kind, item)).ok).toBe(true)
    await settle()
    expect(await state(w)).toEqual(expected)
  })
})

describe('the claim of an import', () => {
  it('is renewed while the import works, so that a long one keeps its document', async () => {
    const kind = KINDS['a stock movement with a new article']!, w = await world(), item = kind.item(w)
    const real = globalThis.setInterval, ticks: Array<() => void> = []
    globalThis.setInterval = ((f: () => void, ms: number, ...rest: unknown[]) => { if (ms < IMPORT_CLAIM_MS) ticks.push(f); return (real as any)(f, ms, ...rest) }) as any
    const key = new RegExp(`^doc-import:${w.orgId}:`), left: number[] = []
    atWrite = async (_n, collection) => {
      if (left.length || collection === 'scheduler_leases') return
      left.push(0)
      await SchedulerLease.updateMany({ _id: key }, { $set: { leaseUntil: new Date(Date.now() + 1_000) } })
      ticks.forEach(f => f())
      await settle()
      left.push(new Date((await SchedulerLease.findOne({ _id: key }).lean() as any).leaseUntil).getTime() - Date.now())
    }
    const r = await run(w, kind, item).finally(() => { atWrite = null; globalThis.setInterval = real })
    expect([r.ok, left[1]! > IMPORT_CLAIM_MS / 2]).toEqual([true, true])
  })

  it('once lapsed is lost, though nobody took it: nothing is booked, and the next import books it whole', async () => {
    for (const name of ['a stock movement with a new article', 'an invoice paid in cash, from two warehouses', 'a till day, from two warehouses']) {
      const kind = KINDS[name]!, whole = await world()
      await run(whole, kind, kind.item(whole)); await settle()
      const expected = await state(whole), w = await world(), item = kind.item(w)
      let lapsed = false
      // At the first write after the claim was taken.
      atWrite = async () => { if (!lapsed && await SchedulerLease.exists({ _id: new RegExp(`^doc-import:${w.orgId}:`) })) { lapsed = true; await nextStart() } }
      const r = await run(w, kind, item).finally(() => { atWrite = null })
      expect([name, lapsed, r.ok, warningKey(r.error!)?.key]).toEqual([name, true, false, 'importClaimLost'])
      expect([await StockMovement.countDocuments({ orgId: w.orgId }), await Invoice.countDocuments({ orgId: w.orgId })]).toEqual([0, 0])
      expect((await run(w, kind, item)).ok).toBe(true)
      await settle()
      expect((await state(w)).levels).toEqual(expected.levels)
    }
  })
})

describe('two imports of one document at one moment', () => {
  for (const name of ['a stock movement with a new article', 'an invoice paid in cash, from two warehouses', 'a till day, from two warehouses']) {
    it(name, async () => {
      const kind = KINDS[name]!, whole = await world()
      await run(whole, kind, kind.item(whole))
      const expected = await state(whole)
      const w = await world(), item = kind.item(w)
      // The second one at every write of the first: none of them may finish what the first is making.
      let busy = 0, other = false
      atWrite = async (_n, collection) => {
        if (other || collection === 'scheduler_leases') return
        other = true
        const second = await run(w, kind, item)
        if (second.ok || second.code === 'import_busy') busy += second.code === 'import_busy' ? 1 : 100
        other = false
      }
      const first = await run(w, kind, item).finally(() => { atWrite = null })
      expect([first.ok, busy > 2 && busy < 100]).toEqual([true, true])
      expect(warningKey((await (async () => { atWrite = null; await SchedulerLease.create({ _id: `doc-import:${w.orgId}:movement:x`, holder: 'other', leaseUntil: new Date(Date.now() + 60_000), takenAt: new Date() }); return commitDocuments(w.orgId, w.uid, 'movement', [{ mapped: { marker: 'x' } }]) })())[0]!.error!)?.key).toBe('importBusy')
      await SchedulerLease.deleteMany({ holder: 'other' })
      expect(await state(w)).toEqual(expected)
      const both = await Promise.all([1, 2, 3].map(() => run(w, kind, item)))
      expect(both.filter(r => r.ok)).toEqual([])
      expect(await state(w)).toEqual(expected)
    }, 60_000)
  }

  it('one whose claim was taken by another books nothing', async () => {
    for (const name of ['a stock movement with a new article', 'an invoice paid in cash, from two warehouses']) {
      const kind = KINDS[name]!, w = await world(), item = kind.item(w)
      let taken = false
      atWrite = async (_n, collection) => {
        if (taken || collection === 'scheduler_leases') return
        taken = true
        await SchedulerLease.updateMany({ _id: /^doc-import:/ }, { $set: { holder: 'other' } })
      }
      const r = await run(w, kind, item).finally(() => { atWrite = null })
      expect([r.ok, warningKey(r.error!)?.key]).toEqual([false, 'importClaimLost'])
      expect([await StockMovement.countDocuments({ orgId: w.orgId }), await Invoice.countDocuments({ orgId: w.orgId })]).toEqual([0, 0])
      await SchedulerLease.deleteMany({ holder: 'other' })
    }
  })
})

/** A document made three minutes ago by a release before the claim. */
const older = async (model: any, id: unknown, minutes = 3, touched = 0) => model.collection.updateOne({ _id: id }, { $set: { createdAt: new Date(Date.now() - minutes * 60_000), updatedAt: new Date(Date.now() - (minutes - touched) * 60_000) } })

describe('a half that a release before this one left', () => {
  const draftOf = async (w: World, m: any, over: Record<string, unknown> = {}) => StockMovement.create({ ...m, orgId: w.orgId, movementNumber: `SM-2026-${++seq * 10}`, status: 'draft', createdBy: w.uid, lines: m.lines.map((l: any) => ({ ...l, totalCost: 1 })), ...over } as any)

  it('a draft movement is confirmed under its number, once', async () => {
    const kind = KINDS['a stock movement with a new article']!, w = await world(), item = noted(w)
    const left: any = await draftOf(w, item.mapped)
    // It may still be being made.
    expect((await run(w, kind, item)).code).toBe('import_busy')
    await older(StockMovement, left._id)
    expect(await alreadyHere(w.orgId, 'movement', item.mapped)).toEqual({ note: `the import of this document was cut — importing it now finishes ${left.movementNumber}` })
    const r = await run(w, kind, item)
    expect([r.ok, r.id, r.number]).toEqual([true, String(left._id), left.movementNumber])
    expect([await w.level(), await StockMovement.countDocuments({ orgId: w.orgId })]).toEqual([[105, 2], 1])
    expect((await run(w, kind, item)).duplicate).toBe(true)
  })

  it('of a document with goods both ways: the half that was booked stands, a draft is booked, and one alone is named', async () => {
    const w = await world(), kind = KINDS['a document with goods both ways']!, item = noted(w, true)
    const [a] = await commitDocuments(w.orgId, w.uid, 'movement', [{ mapped: item.mapped as any }])
    const alone = await run(w, kind, item)
    expect([alone.ok, alone.unfinished, alone.code, alone.number, warningKey(alone.error!)?.key]).toEqual([false, true, 'import_unfinished', a!.number, 'partMovement'])
    const left: any = await draftOf(w, item.extraMovements![0])
    await older(StockMovement, left._id)
    const r = await run(w, kind, item)
    expect([r.ok, r.ids]).toEqual([true, [a!.id!, String(left._id)]])
    expect(await w.level()).toEqual([102, 2])
  })

  it('a draft a person has in hand, saved, or kept on purpose is named, not booked', async () => {
    const w = await world(), kind = KINDS['a stock movement with a new article']!
    const saved = noted(w), kept = noted(w), held = noted(w)
    await older(StockMovement, (await draftOf(w, saved.mapped))._id, 60, 30)
    expect((await run(w, kind, { ...kept, options: { adjustStock: false } })).ok).toBe(true)
    await settle()
    await older(StockMovement, (await StockMovement.findOne({ orgId: w.orgId, notes: kept.mapped.notes }))!._id)
    for (const item of [saved, kept]) {
      const r = await run(w, kind, item)
      expect([r.ok, r.unfinished, warningKey(r.error!)?.key]).toEqual([false, true, 'partDraft'])
    }
    await older(StockMovement, (await draftOf(w, held.mapped, { claimedUntil: new Date(Date.now() + 60_000) }))._id)
    expect((await run(w, kind, held)).code).toBe('import_busy')
    expect(await w.level()).toEqual([100, 2])
  })

  it('a whole document with a draft beside it is whole: nobody is told to confirm the draft', async () => {
    const w = await world(), kind = KINDS['a document with goods both ways']!, item = noted(w, true)
    const made = await run(w, kind, item)
    await older(StockMovement, (await draftOf(w, item.mapped))._id)
    const r = await run(w, kind, item)
    expect([r.ok, r.duplicate, r.unfinished, made.ids!.includes(r.id!), warningKey(r.error!.replace(/ — (.+)$/, ' ($1)'))?.key]).toEqual([false, true, undefined, true, 'duplicateBooked'])
    // One whose booking was taken back since is not covered by it.
    await StockMovement.updateMany({ orgId: w.orgId, status: 'completed' }, { $set: { reversedBy: new mongoose.Types.ObjectId() } })
    expect((await run(w, kind, item)).unfinished).toBe(true)
    // The same of an invoice, whichever of the two is older.
    const sales = KINDS['an invoice paid in cash, from two warehouses']!, sold = sales.item(w)
    expect((await commitDocuments(w.orgId, w.uid, 'sales_invoice', [{ mapped: structuredClone(sold.mapped) }]))[0]!.ok).toBe(true)
    const issued = (await commitDocuments(w.orgId, w.uid, 'sales_invoice', [{ mapped: structuredClone(sold.mapped), options: { convert: true, allowDuplicate: true } }]))[0]!
    expect(issued.ok).toBe(true)
    await settle()
    const again = await run(w, sales, sold)
    expect([again.duplicate, again.unfinished, again.id]).toEqual([true, undefined, issued.id])
    expect(await w.level()).toEqual([99, 2])
  })

  it('goods both ways, one side cancelled by a person: that is their word, and nothing is to be entered', async () => {
    const w = await world(), kind = KINDS['a document with goods both ways']!, item = noted(w, true)
    const made = await run(w, kind, item)
    await StockMovement.updateOne({ _id: made.ids![1] }, { $set: { status: 'cancelled' } })
    const r = await run(w, kind, item)
    expect([r.ok, r.duplicate, r.unfinished]).toEqual([false, true, undefined])
  })

  it('a draft a person corrected a minute after the cut is named, not booked with the document\'s figures', async () => {
    const w = await world(), kind = KINDS['a stock movement with a new article']!, item = noted(w)
    await older(StockMovement, (await draftOf(w, item.mapped))._id, 10, 1)
    expect((await run(w, kind, item)).unfinished).toBe(true)
    expect(await w.level()).toEqual([100, 2])
  })

  it('a till day under a number to come: its goods move once, whatever had moved', async () => {
    const kind = KINDS['a till day, from two warehouses']!, whole = await world()
    await run(whole, kind, kind.item(whole))
    const expected = await state(whole)
    const leave = async (w: World, mapped: any, moved: number, over: Record<string, unknown> = {}) => {
      const s: any = await Invoice.create({ ...mapped, orgId: w.orgId, issueDate: new Date(mapped.issueDate), dueDate: new Date(mapped.issueDate), invoiceNumber: `~pending:doc:${++seq}`, discountTotal: 0, totalBase: 60, amountPaid: 60, amountDue: 0, status: 'paid', statusHistory: [{ status: 'paid', changedAt: new Date(), changedBy: w.uid }], createdBy: w.uid, register: { origin: 'import' }, ...over })
      if (moved) {
        const { createInvoiceStockMovement } = await import('services/biz/invoicing.service')
        await createInvoiceStockMovement({ ...s.toObject(), id: String(s._id), orgId: w.orgId, lines: s.lines.slice(0, moved) } as any, w.uid, undefined, { allowNegative: true })
      }
      await older(Invoice, s._id)
      return s
    }
    for (const moved of [0, 1, 2]) {
      const w = await world(), item = kind.item(w)
      const s = await leave(w, item.mapped, moved)
      const r = await run(w, kind, item)
      expect([r.ok, r.id]).toEqual([true, String(s._id)])
      await settle()
      expect(await state(w)).toEqual(expected)
    }
    // One of its two warehouses gave its goods: the other one does too, whatever the second import asks.
    const part = await world(), begun = kind.item(part)
    await leave(part, begun.mapped, 1)
    expect((await run(part, kind, { ...begun, options: { adjustStock: false } })).ok).toBe(true)
    await settle()
    expect(await state(part)).toEqual(expected)
    // Other figures, or one a person has worked on: named. One of the old register's copies has no end and is whole.
    const w = await world(), other = kind.item(w), worked = kind.item(w), copied = kind.item(w), young = kind.item(w)
    await leave(w, { ...other.mapped, total: 61 }, 0)
    const s = await leave(w, worked.mapped, 0)
    await AuditLog.create({ orgId: w.orgId, userId: w.uid, action: 'update', module: 'invoicing', entityType: 'invoice', entityId: s._id, timestamp: new Date() } as any)
    // The same of one that carries the lease of this version's import.
    const leased = kind.item(w), returned = kind.item(w), lease = { leaseUntil: new Date(0) }
    const l = await leave(w, leased.mapped, 0, lease)
    await AuditLog.create({ orgId: w.orgId, userId: w.uid, action: 'update', module: 'invoicing', entityType: 'invoice', entityId: l._id, timestamp: new Date() } as any)
    await leave(w, returned.mapped, 0, { ...lease, register: { origin: 'import', stornoState: 'partial' } })
    for (const item of [other, worked, leased, returned]) {
      const r = await run(w, kind, item)
      expect([r.ok, r.unfinished, warningKey(r.error!)?.key]).toEqual([false, true, 'partChanged'])
    }
    await leave(w, copied.mapped, 0, { invoiceNumber: 'CS-2026-00077' })
    const c = await run(w, kind, copied)
    expect([c.ok, c.duplicate, c.unfinished]).toEqual([false, true, undefined])
    await older(Invoice, (await leave(w, young.mapped, 0))._id, 1)
    expect((await run(w, kind, young)).code).toBe('import_busy')
    expect(await StockMovement.countDocuments({ orgId: w.orgId })).toBe(0)
  }, 60_000)

  it('a till day that has its number is past its goods: none are asked again', async () => {
    const kind = KINDS['a till day, from two warehouses']!, w = await world(), item = kind.item(w)
    // Imported without its goods, and cut between its number and its end; the second run asks for goods.
    const quiet = { ...item, options: { adjustStock: false } }
    let numbered = 0
    for (let at = 1; !numbered; at++) {
      await cut(at, () => run(w, kind, quiet)); await nextStart()
      numbered = await Invoice.countDocuments({ orgId: w.orgId, invoiceNumber: { $not: /^~pending/ }, completedAt: null })
    }
    const r = await run(w, kind, item)
    const s: any = await Invoice.findOne({ orgId: w.orgId }).lean()
    expect([r.ok, !!s.completedAt, s.leaseUntil, await StockMovement.countDocuments({ orgId: w.orgId }), await Invoice.countDocuments({ orgId: w.orgId })]).toEqual([true, true, undefined, 0, 1])
  })

  it('an invoice: a draft, one issued with its goods on the shelf, one paid in cash with no payment are named', async () => {
    const w = await world(), kind = KINDS['an invoice paid in cash, from two warehouses']!
    const issue = async (mapped: any, over: Record<string, unknown>) => {
      const r = await commitDocuments(w.orgId, w.uid, 'sales_invoice', [{ mapped: structuredClone(mapped), options: { convert: over.status !== 'draft', adjustStock: over.goods === true } }])
      await settle()
      const { goods: _g, ...set } = over
      await Invoice.collection.updateOne({ _id: new mongoose.Types.ObjectId(r[0]!.id) }, { $set: set })
      if (!over.whole) await AuditLog.collection.deleteMany({ entityId: new mongoose.Types.ObjectId(r[0]!.id) })
    }
    const draft = kind.item(w), shelf = kind.item(w), unpaid = kind.item(w), without = kind.item(w)
    await issue(draft.mapped, { status: 'draft' })
    await issue({ ...shelf.mapped, paymentMethod: 'bank_transfer' }, { status: 'sent' })
    await issue(unpaid.mapped, { status: 'sent', payments: [], amountPaid: 0, goods: true })
    await issue({ ...without.mapped, paymentMethod: 'bank_transfer' }, { status: 'sent', whole: true })
    const said = []
    for (const item of [draft, shelf, unpaid, without]) { const r = await run(w, kind, item); said.push([r.ok, r.duplicate, !!r.unfinished, warningKey(r.error!)?.key]) }
    expect(said).toEqual([[false, true, true, 'duplicateDraft'], [false, true, true, 'partNoGoods'], [false, true, true, 'partNoPayment'], [false, true, false, 'duplicateIssued']])
  })
})

describe('a document of Files', () => {
  it('booked and not stamped: the next commit stamps it, never as one that lost', async () => {
    for (const name of ['a document with goods both ways', 'a till day, from two warehouses']) {
      const kind = KINDS[name]!, w = await world(), item = kind.item(w)
      const row: any = await DocFile.create({ size: 1, mimeType: 'application/pdf', currentPath: 'd.pdf', docDate: '2026-12-10', orgId: w.orgId, fileId: w.fileId, originalName: 'd.pdf', docNumber: String(++seq), docType: 'goods_receipt', family: 'x', status: 'analyzed', isActive: true, version: 1, currentChecksum: 'c', uploadedBy: w.uid, analysis: { target: kind.target, mapped: item.mapped, extraMovements: item.extraMovements } } as any)
      // As the engine leaves it when the server stops before the stamp.
      const r0 = await run(w, kind, item)
      expect(r0.ok).toBe(true)
      const r: any = await commitDocFile(w.orgId, w.uid, String(row._id))
      const after: any = await DocFile.findById(row._id).lean()
      expect([r.ok, r.duplicate, after.status, after.committedIds.map(String).sort()]).toEqual([true, undefined, 'committed', (r0.ids ?? [r0.id!]).sort()])
    }
  })

  it('a draft of its own does not take its file out of the list, one of another file does', async () => {
    const w = await world(), item = KINDS['an invoice kept as a draft']!.item(w)
    await run(w, KINDS['an invoice kept as a draft']!, item)
    const row: any = await DocFile.create({ size: 1, mimeType: 'application/pdf', currentPath: 'd.pdf', docDate: '2026-12-10', orgId: w.orgId, fileId: w.fileId, originalName: 'd.pdf', docNumber: String(++seq), docType: 'sales_invoice', family: 'x', status: 'analyzed', isActive: true, version: 1, currentChecksum: 'c', uploadedBy: w.uid, analysis: { target: 'sales_invoice', mapped: item.mapped } } as any)
    const r: any = await commitDocFile(w.orgId, w.uid, String(row._id))
    expect([r.ok, r.unfinished, (await DocFile.findById(row._id).lean() as any).status]).toEqual([false, true, 'analyzed'])
    await FileModel.updateOne({ _id: w.fileId }, { $unset: { entityId: 1 } })
    await commitDocFile(w.orgId, w.uid, String(row._id))
    expect((await DocFile.findById(row._id).lean() as any).status).toBe('superseded')
  })
})
