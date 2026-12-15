import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { tillApp, tillWorld, forgetDevices, type TillWorld } from '../helpers/till-world'
import { draftOf, line, pay, raw, send, shown, until } from '../helpers/receipt-world'
import { createTestFiscalDevice } from '../helpers/factories'
import { AuditLog, Invoice, Sequence, StockMovement } from 'db/models'
import { leftByRate } from 'services/biz/cash-register/refund-budget'
import { slipMoment } from 'services/biz/cash-register/foreign-receipt'

/**
 * #1248 — a cash or card refund on a credit note for an IMPORTED invoice: a storno citing the receipt another system
 * (PlusMinus) printed on the same device, as a person brought it off the slip. The invoice stands as that receipt: its
 * budget per rate, its claims, the device its УНП names. On the Eltrade simulator, whose serial is ED123456.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia
beforeAll(async () => {
  await setupTestDB()
  app = tillApp() as any
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() }, 30_000)

/** As PlusMinus printed it on the world's device, ED123456: its УНП, its number and its moment. */
const UNP = 'ED123456-1111-0082884'
const SLIP = { unp: UNP, receiptNumber: '0000007', printedAt: '2026-11-20T14:30' }

const stornosOf = (id: string) => Invoice.find({ type: 'payment_storno', 'register.refundOf': id }).sort({ _id: 1 }).lean().exec() as Promise<any[]>
const bring = (w: TillWorld, id: string, body: Record<string, unknown> = SLIP, as?: string) => w.call('POST', `/invoices/${id}/foreign-receipt`, body, undefined, as)
/** The org's trail of brought receipts, once it holds `n`: an entry is written after the answer. */
async function trailOf(w: TillWorld, n: number): Promise<any[]> {
  const read = () => AuditLog.find({ orgId: w.oid, action: 'foreign_receipt' }).sort({ _id: 1 }).lean().exec() as Promise<any[]>
  await until(async () => (await read()).length >= n, 'the trail')
  return read()
}

/** What a device executes to print; asking it how it prints prints nothing. */
const PRINTING = [0x90, 0x31, 0x36, 0x35, 0x38, 0x3C, 0x26, 0x27, 0x2A]
/** Everything a refused request must leave as it was: no number, no УНП, no stock, nothing printed. */
async function footprint(w: TillWorld) {
  return {
    documents: await Invoice.countDocuments({ orgId: w.oid }),
    counters: (await Sequence.find({ orgId: w.oid }).lean().exec() as any[]).map(s => `${s.prefix}:${s.year}:${s.lastNumber}`).sort(),
    movements: await StockMovement.countDocuments({ orgId: w.oid }),
    device: w.sim ? w.sim.executed.filter(c => PRINTING.includes(c.cmd)).length : 0,
  }
}

const ON_ISSUE: Record<string, string> = { cash: 'cash_on_issue', card: 'card_on_issue' }

/**
 * An invoice as the import writes it (its first status entry says so), issued with no receipt of LGR's and paid as
 * `payments` say, at the counter in cash by default. Its notes carry the УНП, as the real imports' do.
 */
async function importedInvoice(w: TillWorld, o: { lines?: any[]; payments?: Array<{ method: string; amount: number }> } = {}) {
  const d = await draftOf(w, { method: 'bank_transfer', ...(o.lines ? { lines: o.lines } : {}) })
  expect((await send(w, d.id)).status).toBe(200)
  const payments = (o.payments ?? [{ method: 'cash', amount: d.total }])
    .map(p => ({ date: new Date(), amount: p.amount, method: p.method, ...(ON_ISSUE[p.method] ? { origin: ON_ISSUE[p.method] } : {}) }))
  const paid = +payments.reduce((s, p) => s + p.amount, 0).toFixed(2)
  await Invoice.updateOne({ _id: d.id }, {
    $set: {
      'statusHistory.0.reason': 'ocr_import', paymentMethod: payments[0].method, notes: `Плащане в брой. УНП: ${UNP}`,
      status: paid >= d.total ? 'paid' : 'partially_paid', amountPaid: paid, amountDue: +(d.total - paid).toFixed(2), payments,
    },
  })
  return d
}

/** A credit note of that invoice as the form saves it. */
const noteOn = (w: TillWorld, inv: { id: string; contactId: string }, o: { method?: string; lines?: any[] } = {}) =>
  draftOf(w, { type: 'credit_note', method: o.method ?? 'cash', lines: o.lines ?? [line(w, 2)], extra: { relatedInvoiceId: inv.id, contactId: inv.contactId } })

/** An issued credit note that gives nothing back yet: bank at issue, cash when the refund is recorded. */
async function issuedNote(w: TillWorld, inv: { id: string; contactId: string }, lines?: any[]) {
  const note = await noteOn(w, inv, { method: 'bank_transfer', ...(lines ? { lines } : {}) })
  expect((await send(w, note.id)).status).toBe(200)
  return note
}

/** Run `meanwhile` exactly once, right before the write `at` picks: an interleaving forced, not timed. */
function during(at: (update: any) => boolean, meanwhile: () => Promise<unknown>) {
  const real = Invoice.findOneAndUpdate
  let done = false
  ;(Invoice as any).findOneAndUpdate = function (filter: any, update: any, ...rest: any[]) {
    if (done || !at(update)) return (real as any).call(Invoice, filter, update, ...rest)
    done = true
    const chain = {
      lean: () => chain,
      exec: async () => { await meanwhile(); return (real as any).call(Invoice, filter, update, ...rest).lean().exec() },
    }
    return chain
  }
  return () => { (Invoice as any).findOneAndUpdate = real }
}

describe('without a receipt brought, nothing has changed: the bank, and the way to bring one', () => {
  it('a cash refund on an imported invoice is refused `imported`, before anything is written', async () => {
    const w = await tillWorld(app)
    const inv = await importedInvoice(w)
    const note = await noteOn(w, inv)
    const before = await footprint(w)

    const r = await send(w, note.id)

    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ code: 'no_receipt_to_storno', reason: 'imported', invoice: { id: inv.id } })
    expect(await footprint(w)).toEqual(before)
    expect((await raw(note.id)).status).toBe('draft')
  })
})

describe('bringing the receipt (POST /invoices/:id/foreign-receipt)', () => {
  it('stores what the slip says, the moment read as the device\'s clock showed it, and says so on the trail', async () => {
    const w = await tillWorld(app)
    const inv = await importedInvoice(w)

    const r = await bring(w, inv.id)

    expect(r.status).toBe(200)
    expect(r.json.foreignReceipt).toMatchObject({ unp: UNP, receiptNumber: '0000007', deviceNumber: 'ED123456', deviceId: w.deviceId })
    const stored = (await raw(inv.id)).register.foreignReceipt
    expect(stored).toMatchObject({ unp: UNP, receiptNumber: '0000007' })
    // 14:30 in Sofia in November is 12:30 UTC: the storno prints back exactly what the slip says.
    expect(new Date(stored.printedAt).toISOString()).toBe('2026-11-20T12:30:00.000Z')
    expect(String(stored.deviceId)).toBe(w.deviceId)
    expect(String(stored.broughtBy)).toBe(String(w.user._id))
    const [trail] = await trailOf(w, 1)
    expect(String(trail.entityId)).toBe(inv.id)
    expect(trail.changes[0]).toMatchObject({ field: 'foreignReceipt', oldValue: null })
    expect(String(trail.changes[0].newValue)).toContain(UNP)
    // Nothing else of the invoice moved: it is no till document, and nothing printed.
    expect(await raw(inv.id)).toMatchObject({ status: 'paid', amountPaid: 24, type: 'invoice' })
    expect(w.sim!.executed.filter(c => PRINTING.includes(c.cmd))).toHaveLength(0)
  })

  it('the slip\'s moment: summer and winter time, seconds or none, and no day the calendar does not have', () => {
    expect(slipMoment('2026-07-21T09:05')?.toISOString()).toBe('2026-07-21T06:05:00.000Z')
    expect(slipMoment('2026-11-20 14:30:15')?.toISOString()).toBe('2026-11-20T12:30:15.000Z')
    expect(slipMoment('2026-11-31T10:00')).toBeNull()
    expect(slipMoment('2026-11-20T24:00')).toBeNull()
    expect(slipMoment('20.11.2026 14:30')).toBeNull()
    expect(slipMoment('2026-11-20T14:30:00Z')).toBeNull()
  })

  it('a correction replaces it while no storno cites it, and both are on the trail', async () => {
    const w = await tillWorld(app)
    const inv = await importedInvoice(w)
    expect((await bring(w, inv.id)).status).toBe(200)

    const r = await bring(w, inv.id, { ...SLIP, receiptNumber: '0000008' })

    expect(r.status).toBe(200)
    expect((await raw(inv.id)).register.foreignReceipt.receiptNumber).toBe('0000008')
    const [, second] = await trailOf(w, 2)
    expect(String(second.changes[0].oldValue)).toContain('№ 0000007')
    expect(String(second.changes[0].newValue)).toContain('№ 0000008')
  })

  it.each([
    ['a УНП that is not one', { unp: 'ED123456-0082884' }, 'unp'],
    ['a УНП whose operator is not digits', { unp: 'ED123456-11A1-0082884' }, 'unp'],
    ['a number that is not digits', { receiptNumber: '7a' }, 'number'],
    ['a moment that is not one', { printedAt: '20.11.2026' }, 'date'],
    ['a moment in the future', { printedAt: '2099-01-01T10:00' }, 'date'],
  ])('%s is refused, and nothing is stored', async (_what, change, reason) => {
    const w = await tillWorld(app)
    const inv = await importedInvoice(w)

    const r = await bring(w, inv.id, { ...SLIP, ...change })

    expect(r.status).toBe(422)
    expect(r.json).toMatchObject({ code: 'foreign_receipt_refused', reason })
    expect((await raw(inv.id)).register?.foreignReceipt).toBeUndefined()
  })

  it('what is not on a slip is refused, each by its reason, and nothing is written', async () => {
    const w = await tillWorld(app)
    const inv = await importedInvoice(w)
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
    for (const [body, reason] of [
      [{ ...SLIP, unp: 'ED123456-0082884' }, 'unp'],
      [{ ...SLIP, unp: 'ED12345-1111-0082884' }, 'unp'],
      [{ ...SLIP, receiptNumber: '7a' }, 'number'],
      [{ ...SLIP, receiptNumber: '' }, 'number'],
      [{ ...SLIP, printedAt: `${tomorrow}T10:00` }, 'date'],
      [{ ...SLIP, printedAt: '2026-11-31T10:00' }, 'date'],
      [{ ...SLIP, printedAt: '2026-11-20T24:10' }, 'date'],
      [{ ...SLIP, printedAt: 'вчера' }, 'date'],
    ] as const) {
      const r = await bring(w, inv.id, body)
      expect({ body, status: r.status, reason: r.json?.reason }).toEqual({ body, status: 422, reason })
    }
    expect((await raw(inv.id)).register?.foreignReceipt).toBeUndefined()
  })

  it('a lower-case УНП is the same УНП', async () => {
    const w = await tillWorld(app)
    const inv = await importedInvoice(w)
    expect((await bring(w, inv.id, { ...SLIP, unp: ` ${UNP.toLowerCase()} ` })).status).toBe(200)
    expect((await raw(inv.id)).register.foreignReceipt.unp).toBe(UNP)
  })

  it('a УНП of a device the organization does not have (yet) is refused: a storno prints on the device that printed it', async () => {
    const w = await tillWorld(app)
    const inv = await importedInvoice(w)

    const r = await bring(w, inv.id, { ...SLIP, unp: 'ED999999-1111-0082884' })

    expect(r.status).toBe(422)
    expect(r.json).toMatchObject({ code: 'foreign_receipt_refused', reason: 'device', deviceNumber: 'ED999999' })
    expect((await raw(inv.id)).register?.foreignReceipt).toBeUndefined()
    // Once the device is there under its own number, the same slip goes through.
    await createTestFiscalDevice(w.oid, w.warehouse._id, { name: 'Eltrade B', deviceNumber: 'ED999999', manufacturer: 'eltrade', connectionType: 'browser', status: 'offline' } as any)
    expect((await bring(w, inv.id, { ...SLIP, unp: 'ED999999-1111-0082884' })).status).toBe(200)
  })

  it('LGR\'s own invoice is refused: its refund cites LGR\'s own receipt', async () => {
    const w = await tillWorld(app)
    const own = await draftOf(w)
    expect((await send(w, own.id)).status).toBe(200)

    const r = await bring(w, own.id)

    expect(r.status).toBe(422)
    expect(r.json).toMatchObject({ code: 'foreign_receipt_refused', reason: 'not_imported' })
  })

  it('an invoice paid at the counter in part is refused, and its refund stays `imported`: by bank', async () => {
    const w = await tillWorld(app)
    const inv = await importedInvoice(w, { payments: [{ method: 'cash', amount: 10 }, { method: 'bank_transfer', amount: 14 }] })

    const r = await bring(w, inv.id)

    expect(r.status).toBe(422)
    expect(r.json).toMatchObject({ code: 'foreign_receipt_refused', reason: 'not_at_counter' })
    expect((await raw(inv.id)).register?.foreignReceipt).toBeUndefined()
    // Had one been stored before the bank's part came in, it still backs nothing.
    await Invoice.updateOne({ _id: inv.id }, { $set: { 'register.foreignReceipt': { unp: UNP, receiptNumber: '0000007', printedAt: new Date('2026-11-20T12:30:00Z') } } })
    const note = await issuedNote(w, inv)
    expect((await pay(w, note.id, 10)).json).toMatchObject({ code: 'no_receipt_to_storno', reason: 'imported' })
  })

  it('a receipt another invoice already cites is refused: one receipt is refunded once', async () => {
    const w = await tillWorld(app)
    const first = await importedInvoice(w)
    const second = await importedInvoice(w)
    expect((await bring(w, first.id)).status).toBe(200)

    const sameUnp = await bring(w, second.id)
    // Its number on the same device, under another УНП typed by mistake: the same receipt.
    const sameNumber = await bring(w, second.id, { ...SLIP, unp: 'ED123456-1111-0082885', receiptNumber: '7' })

    for (const r of [sameUnp, sameNumber]) {
      expect(r.status).toBe(409)
      expect(r.json).toMatchObject({ code: 'foreign_receipt_refused', reason: 'taken', document: (await raw(first.id)).invoiceNumber })
    }
    // Another receipt is another receipt.
    expect((await bring(w, second.id, { ...SLIP, unp: 'ED123456-1111-0082885', receiptNumber: '0000009' })).status).toBe(200)
  })

  it('whoever cannot storno a sale cannot bring what a storno cites; another org\'s invoice is not found', async () => {
    const w = await tillWorld(app)
    const inv = await importedInvoice(w)
    expect((await bring(w, inv.id, SLIP, await w.tokenAs('accountant'))).status).toBe(403)
    expect((await raw(inv.id)).register?.foreignReceipt).toBeUndefined()
    expect((await bring(w, inv.id, SLIP, await w.tokenAs('manager'))).status).toBe(200)

    const other = await tillWorld(app)
    expect((await bring(other, inv.id)).status).toBe(404)
  })
})

describe('the refund: a storno citing the receipt brought, on the device its УНП names', () => {
  it('in cash at issue: the storno\'s header carries the brought УНП, number and moment, and the claim lands on the invoice', async () => {
    const w = await tillWorld(app)
    const inv = await importedInvoice(w)
    expect((await bring(w, inv.id)).status).toBe(200)
    const note = await noteOn(w, inv)

    const r = await send(w, note.id)

    expect(r.status).toBe(200)
    expect(r.json.receiptError).toBeUndefined()
    expect(await raw(note.id)).toMatchObject({ status: 'paid', amountPaid: 24, amountDue: 0 })
    const [storno] = await stornosOf(note.id)
    expect(storno).toMatchObject({ type: 'payment_storno', status: 'paid', total: 24, paymentMethod: 'cash' })
    expect(storno.register.fiscal.state).toBe('printed')
    expect(String(storno.register.storno.originalId)).toBe(inv.id)
    expect(storno.register.storno).toMatchObject({ originalUnp: UNP, originalReceiptNumber: '0000007', reason: 'customer_return' })
    expect(new Date(storno.register.storno.originalDate).toISOString()).toBe('2026-11-20T12:30:00.000Z')
    // Its own УНП is its own, on the session's device.
    expect(storno.register.unp).toMatch(/^ED123456-0001-/)

    // The device: a storno, opened on the ORIGINAL's УНП, this device's fiscal memory, the slip's number and moment.
    const receipt = w.sim!.receipts.at(-1)!
    expect(receipt.kind).toBe('storno')
    expect(receipt.header.slice(1)).toEqual([UNP, 'S', w.sim!.fiscalMemory, 'R', '0000007', '2026-11-20T14:30:00'])
    expect(receipt.payments).toEqual([{ mode: 'P', amount: 24 }])

    // The budget is the invoice's, taken on it, and spent.
    const after = await raw(inv.id)
    expect(after.register.refundClaims).toEqual([{ stornoId: storno._id, rate: 20, cents: 2400 }])
    expect(leftByRate(after).size).toBe(0)
    // What the invoice is otherwise stays as it was: an issued invoice, paid, no till document.
    expect(after).toMatchObject({ type: 'invoice', status: 'paid', amountPaid: 24 })
    expect(after.register.unp).toBeUndefined()
    expect(after.register.sessionId).toBeUndefined()
  })

  it('by card, recorded later (/payments): a storno paid by card', async () => {
    const w = await tillWorld(app)
    const inv = await importedInvoice(w, { payments: [{ method: 'card', amount: 24 }] })
    expect((await bring(w, inv.id)).status).toBe(200)
    const note = await issuedNote(w, inv)

    const r = await pay(w, note.id, 24, 'card')

    expect(r.status).toBe(200)
    expect(w.sim!.receipts.at(-1)!).toMatchObject({ kind: 'storno', payments: [{ mode: 'L', amount: 24 }] })
    expect((await raw(note.id)).payments[0]).toMatchObject({ method: 'card', origin: 'payment_storno' })
  })

  it('the dialog says what the brought receipt still holds', async () => {
    const w = await tillWorld(app)
    const inv = await importedInvoice(w)
    const note = await issuedNote(w, inv)
    expect((await shown(w, note.id)).refundable).toBe(0)
    expect((await bring(w, inv.id)).status).toBe(200)
    expect((await shown(w, note.id)).refundable).toBe(24)
    expect((await pay(w, note.id, 10)).status).toBe(200)
    expect((await shown(w, note.id)).refundable).toBe(14)
  })

  it('per rate, across two notes: what each takes is the invoice\'s money at that rate, and a rate spent holds nothing', async () => {
    const w = await tillWorld(app)
    // 2 × 10.00 at 20 % (24.00) and 1 × 10.00 at 9 % (10.90): 34.90 paid in cash.
    const inv = await importedInvoice(w, { lines: [line(w, 2, 10, 20), line(w, 1, 10, 9)] })
    expect((await bring(w, inv.id)).status).toBe(200)

    const first = await issuedNote(w, inv, [line(w, 1, 10, 20)])
    expect((await pay(w, first.id, 12)).status).toBe(200)
    const second = await issuedNote(w, inv, [line(w, 1, 10, 20), line(w, 1, 10, 9)])
    expect((await pay(w, second.id, 22.9)).status).toBe(200)

    const after = await raw(inv.id)
    const claimed = (rate: number) => after.register.refundClaims.filter((c: any) => c.rate === rate).reduce((s: number, c: any) => s + c.cents, 0)
    expect([claimed(20), claimed(9)]).toEqual([2400, 1090])
    expect(leftByRate(after).size).toBe(0)
    const [one] = await stornosOf(first.id)
    const [two] = await stornosOf(second.id)
    for (const s of [one, two]) expect(s.register.storno).toMatchObject({ originalUnp: UNP, originalReceiptNumber: '0000007' })
    expect(w.sim!.receipts.filter(r => r.kind === 'storno')).toHaveLength(2)
  })

  it('over the budget at a rate: 422, and what it holds, though the customer has more to come back', async () => {
    const w = await tillWorld(app)
    const inv = await importedInvoice(w, { lines: [line(w, 2, 10, 20), line(w, 1, 10, 9)] })
    expect((await bring(w, inv.id)).status).toBe(200)
    const first = await issuedNote(w, inv, [line(w, 2, 10, 20)])
    expect((await pay(w, first.id, 24)).status).toBe(200)
    // 6.00 at 20 % is under what was paid and not had back (10.90), and the receipt holds nothing at 20 % now.
    const second = await issuedNote(w, inv, [line(w, 0.5, 10, 20)])
    const before = await footprint(w)

    const r = await pay(w, second.id, 6)

    expect(r.status).toBe(422)
    expect(r.json).toMatchObject({ code: 'refund_exceeds_receipts', left: 0 })
    expect(await footprint(w)).toEqual(before)
  })

  it('a УНП naming another device of the organization: refused, and told which, nothing reaching this one', async () => {
    const w = await tillWorld(app)
    await createTestFiscalDevice(w.oid, w.warehouse._id, { name: 'Eltrade B', deviceNumber: 'ED654321', manufacturer: 'eltrade', connectionType: 'browser', status: 'online' } as any)
    const inv = await importedInvoice(w)
    expect((await bring(w, inv.id, { ...SLIP, unp: 'ED654321-1111-0082884' })).status).toBe(200)
    const note = await issuedNote(w, inv)
    const before = await footprint(w)

    const r = await pay(w, note.id, 24)

    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ code: 'receipt_on_other_device', deviceNumbers: ['ED654321'] })
    expect(await footprint(w)).toEqual(before)
  })

  it('once a storno cites it, the citation stands, and the invoice\'s total with it', async () => {
    const w = await tillWorld(app)
    const inv = await importedInvoice(w)
    expect((await bring(w, inv.id)).status).toBe(200)
    const note = await issuedNote(w, inv, [line(w, 1)])
    expect((await pay(w, note.id, 12)).status).toBe(200)

    const r = await bring(w, inv.id, { ...SLIP, receiptNumber: '0000008' })

    expect(r.status).toBe(409)
    expect(r.json.code).toBe('foreign_receipt_cited')
    expect((await raw(inv.id)).register.foreignReceipt.receiptNumber).toBe('0000007')
    // §2.7: what the receipt printed is the invoice's money, and a storno gave part of it back.
    const edit = await w.call('PUT', `/invoices/${inv.id}`, { lines: [line(w, 3)], subtotal: 30, taxTotal: 6, total: 36 })
    expect(edit.status).toBe(409)
    expect(edit.json).toMatchObject({ code: 'fiscally_paid', foreign: true })
    expect((await raw(inv.id)).total).toBe(24)
    // The rest of it still goes back, citing the same receipt.
    const more = await issuedNote(w, inv, [line(w, 1)])
    expect((await pay(w, more.id, 12)).status).toBe(200)
    expect(leftByRate(await raw(inv.id)).size).toBe(0)
  })

  it('a correction that lands between the door\'s read and the storno\'s claim: the storno gives way, and nothing prints', async () => {
    const w = await tillWorld(app)
    const inv = await importedInvoice(w)
    expect((await bring(w, inv.id)).status).toBe(200)
    const note = await issuedNote(w, inv)
    const before = await footprint(w)

    const restore = during(
      u => !!u?.$push?.['register.refundClaims'],
      async () => expect((await bring(w, inv.id, { ...SLIP, receiptNumber: '0000008' })).status).toBe(200),
    )
    let r: Awaited<ReturnType<typeof pay>>
    try {
      r = await pay(w, note.id, 24)
    } finally {
      restore()
    }

    expect(r.status).toBe(409)
    expect(r.json.code).toBe('foreign_receipt_changed')
    // Nothing printed, no number drawn, the claim given back, and the note's hold too.
    expect(await footprint(w)).toEqual(before)
    expect((await raw(inv.id)).register.refundClaims ?? []).toHaveLength(0)
    expect((await raw(note.id)).receiptHolds ?? []).toHaveLength(0)
    // Pressed again, it cites the receipt as it stands now.
    expect((await pay(w, note.id, 24)).status).toBe(200)
    expect((await stornosOf(note.id))[0].register.storno.originalReceiptNumber).toBe('0000008')
    expect(w.sim!.receipts.at(-1)!.header[5]).toBe('0000008')
  })
})
