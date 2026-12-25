import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, DesktopRollout, FiscalDevice, Invoice, POSSession, User } from 'db/models'
import { registerPrinter } from 'fiscal/fiscal-device.service'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { holdLease } from 'services/biz/hot-path-key'
import { NOTHING_SENT } from 'services/biz/cash-register/unsent-sale'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestFiscalDevice } from '../helpers/factories'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { forgetDevices, reconnect, tillWorld, type TillWorld } from '../helpers/till-world'
import { clerkSale, clerkSession, sessionOf, until } from '../helpers/receipt-world'
import { dead, failed, opens, print, printed, read } from '../helpers/unsent-world'

/**
 * #1553, the review of part B: who holds a sale whose receipt is printed later, against a storno, a second press and a close; and
 * what each refusal says. The feature itself is `print-later.flow.test.ts`.
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

let app: any
beforeAll(async () => {
  await setupTestDB()
  const api = createApiApp()
  app = { handle: (r: Request) => api.handle(new Request(r.url.replace('localhost/org/', 'localhost/api/org/'), r)) }
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() }, 30_000)

const PAST = () => new Date(Date.now() - 1000)
const set = (id: string, $set: Record<string, unknown>, $unset: Record<string, 1> = {}) => Invoice.updateOne({ _id: id }, { $set, ...(Object.keys($unset).length ? { $unset } : {}) }).exec()
const actions = (id: string) => AuditLog.find({ entityId: new Invoice.base.Types.ObjectId(id), action: /^print_receipt/ }).lean().exec() as Promise<any[]>
const stornos = (w: TillWorld) => Invoice.countDocuments({ orgId: w.oid, type: 'cash_storno' }).exec()
const close = (w: TillWorld, as?: string) => w.call('POST', `/trade/pos/session/${w.sessionId}/close`, { counted: { cash: 112 } }, undefined, as)

/** Runs `run` once, before the first command of the device that `when` names. */
function onCommand(w: TillWorld, run: () => Promise<unknown>, when: (cmd: number) => boolean = () => true) {
  let done = false
  w.sim!.beforeCommand = async cmd => {
    if (done || !when(cmd)) return
    done = true
    await run()
  }
  return () => done
}

/** Runs `run` once, before the first write of an invoice that `when` names. */
async function beforeWrite<T>(when: (filter: any, update: any) => boolean, run: () => Promise<unknown>, go: () => Promise<T>): Promise<T> {
  const real = Invoice.findOneAndUpdate
  let done = false
  ;(Invoice as any).findOneAndUpdate = function (f: any, u: any, ...rest: any[]) {
    if (done || !when(f, u)) return (real as any).call(Invoice, f, u, ...rest)
    done = true
    const chain = { lean: () => chain, exec: async () => { await run(); return (real as any).call(Invoice, f, u, ...rest).lean().exec() } }
    return chain
  }
  try {
    const out = await go()
    expect(done).toBe(true)
    return out
  } finally { (Invoice as any).findOneAndUpdate = real }
}

/** A finished sale whose later print stopped between its claim and its first command: its process died there. */
async function stopped(w: TillWorld, o: { live?: boolean; attempted?: boolean; text?: boolean } = {}): Promise<string> {
  const id = await failed(w)
  await set(id, {
    'register.fiscal.state': 'pending', leaseUntil: o.live ? new Date(Date.now() + 60_000) : PAST(),
    ...(o.attempted ? { 'register.fiscal.attemptedAt': PAST() } : {}),
    ...(o.text ? { 'register.isFiscal': false, 'register.fiscal.mode': 'text' } : {}),
  }, { 'register.fiscal.error': 1, 'register.receiptError': 1 })
  return id
}

describe('a storno and a later print of the same sale (#1553)', () => {
  it('a storno sent while the print of a slip\'s sale still asks its device is refused, and the refund does not leave', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    // Rung up as text, on a device fiscalized since.
    await set(id, { 'register.isFiscal': false, 'register.fiscal.mode': 'text' }, { 'register.unp': 1 })
    let r: any
    const ran = onCommand(w, async () => { r = await w.storno(id) })
    expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    expect(ran()).toBe(true)
    expect(r).toMatchObject({ status: 409, json: { code: 'sale_receipt_printing' } })
    expect([await stornos(w), (await sessionOf(w)).totalCash]).toEqual([0, 12])
    // Once it printed, its storno prints too.
    expect((await w.storno(id)).status).toBe(200)
    expect(printed(w)).toBe(2)
  }, 60_000)

  for (const part of [false, true]) {
    it(`${part ? 'a part' : 'all'} of a sale whose receipt printed between the storno's read and its claim: refused in a true word, and reversed by the next press`, async () => {
      const w = await tillWorld(app)
      const id = await failed(w)
      const lines = part ? { lines: [{ lineId: String((await read(id)).lines[0]._id), quantity: 0.5 }] } : {}
      const r = await beforeWrite((_f, u) => !!u?.$push?.['register.stornoedBy'], () => print(w, id), () => w.storno(id, undefined, lines))
      expect(r).toMatchObject({ status: 409, json: { code: 'sale_receipt_printing' } })
      expect([await stornos(w), printed(w), (await sessionOf(w)).totalCash]).toEqual([0, 1, 12])
      expect((await w.storno(id, undefined, lines)).status).toBe(200)
      expect(printed(w)).toBe(2)
    }, 60_000)
  }

  it('a storno of a sale nobody prints goes through as before: failed, a slip that stopped, one from before the state', async () => {
    for (const make of [
      (w: TillWorld) => failed(w),
      (w: TillWorld) => stopped(w, { attempted: true, text: true }),
      async (w: TillWorld) => { const id = await failed(w); await set(id, { 'register.isFiscal': false }, { 'register.fiscal': 1 }); return id },
    ]) {
      const w = await tillWorld(app)
      const id = await make(w)
      expect((await w.storno(id)).status).toBe(200)
      expect([printed(w), (await stornos(w))]).toEqual([0, 1])
      forgetDevices()
    }
  }, 60_000)
})

describe('two runs of a later print (#1553)', () => {
  it('one whose lease is held is not claimed from it, and says that it is being printed', async () => {
    const w = await tillWorld(app)
    const id = await stopped(w, { live: true })
    const before = await read(id)
    expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_now', why: 'receipt_printing' } })
    expect([await read(id), opens(w)]).toEqual([before, 0])
    await set(id, { leaseUntil: PAST() })
    expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    expect(opens(w)).toBe(1)
  }, 60_000)

  it('a run that lost its claim writes nothing over what the other printed: not its state, not its УНП', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    await set(id, {}, { 'register.unp': 1 })
    const other = {
      'register.fiscal.state': 'printed', 'register.fiscal.attemptedAt': new Date(), 'register.fiscal.receiptNo': '0000042', 'register.fiscalReceiptNumber': '0000042',
      'register.unp': 'ED123456-0001-0000777',
    }
    // Its bridge goes while it asks the device, and meanwhile the other process printed.
    onCommand(w, async () => { await set(id, other, { leaseUntil: 1 }); w.sim!.disconnected = true; throw new Error('Bridge disconnected') })
    await print(w, id)
    expect((await read(id)).register).toMatchObject({ unp: 'ED123456-0001-0000777', fiscalReceiptNumber: '0000042', fiscal: { state: 'printed', receiptNo: '0000042' } })
    expect((await read(id)).register.receiptError).toBeUndefined()
  }, 60_000)

  it('a run that lost its claim to one that prints now sends nothing, and leaves the other its lease', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const lease = new Date(Date.now() + 90_000)
    onCommand(w, () => set(id, { 'register.fiscal.attemptedAt': new Date(), leaseUntil: lease }))
    const r = await print(w, id)
    expect([opens(w), printed(w)]).toEqual([0, 0])
    expect(r).toMatchObject({ status: 409 })
    const now = await read(id)
    expect([now.register.fiscal.state, now.leaseUntil]).toEqual(['pending', lease])
    expect(await actions(id)).toEqual([])
  }, 60_000)

  it('a print that outlasts its lease keeps it, and never renews or gives back another\'s', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const where = { _id: id, orgId: w.oid }
    const lease = new Date(Date.now() + 50)
    await set(id, { leaseUntil: lease })
    const stop = holdLease(Invoice, where, lease, 20)
    const kept = async () => new Date((await read(id)).leaseUntil).getTime()
    await until(async () => (await kept()) > Date.now() + 60_000, 'its renewal')
    const others = new Date(Date.now() + 5_000)
    await set(id, { leaseUntil: others })
    await new Promise(r => setTimeout(r, 120))
    expect(await kept()).toBe(others.getTime())
    expect((await stop()).map(Number)).not.toContain(others.getTime())
  }, 60_000)

  it('a sale given up and reversed while its print stood still is not printed when it wakes', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    // The second read of the device's last number: the first is its status's, this one is the last thing before the attempt.
    let reads = 0
    const ran = onCommand(w, () => set(id, { 'register.fiscal.state': 'failed', 'register.stornoState': 'full' }, { leaseUntil: 1 }), cmd => cmd === 0x71 && ++reads === 2)
    await print(w, id)
    expect([ran(), opens(w), (await read(id)).register.fiscal.state]).toEqual([true, 0, 'failed'])
  }, 60_000)

  it('of two that both read it with no attempt, one prints', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    let reads = 0
    const ran = onCommand(w, () => set(id, { 'register.fiscal.attemptedAt': new Date() }), cmd => cmd === 0x71 && ++reads === 2)
    expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_now', why: 'receipt_printing' } })
    expect([ran(), opens(w), (await read(id)).register.fiscal.state]).toEqual([true, 0, 'pending'])
  }, 60_000)
})

describe('a later print that died before its first command (#1553)', () => {
  it('the close ends it as failed, and leaves one that may have printed and one still at work', async () => {
    const w = await tillWorld(app)
    const ids: string[] = []
    for (const o of [{}, { attempted: true }, { live: true }]) {
      const id = String((await w.sell(1, {}, `a-sale-of-${JSON.stringify(o).length}-chars`)).json.transaction._id)
      await set(id, {
        'register.fiscal.state': 'pending', leaseUntil: 'live' in o ? new Date(Date.now() + 60_000) : PAST(),
      }, { ...('attempted' in o ? {} : { 'register.fiscal.attemptedAt': 1 as const }), 'register.receiptError': 1, 'register.fiscalReceiptNumber': 1 })
      ids.push(id)
    }
    expect((await close(w)).status).toBe(200)
    const [died, doubt, live] = await Promise.all(ids.map(read))
    expect(died.register).toMatchObject({ receiptError: NOTHING_SENT, fiscal: { state: 'failed', error: NOTHING_SENT } })
    expect(died.leaseUntil).toBeUndefined()
    expect([doubt.register.fiscal.state, doubt.register.receiptError, live.register.fiscal.state]).toEqual(['pending', undefined, 'pending'])
  }, 60_000)

  it('the storno door ends it as failed and reverses it with nothing on the device; one that may have printed waits for a person', async () => {
    const w = await tillWorld(app)
    const id = await stopped(w)
    expect((await w.storno(id)).status).toBe(200)
    const sale = await read(id)
    expect(sale.register).toMatchObject({ stornoState: 'full', receiptError: NOTHING_SENT, fiscal: { state: 'failed' } })
    expect([printed(w), await stornos(w)]).toEqual([0, 1])

    const w2 = await tillWorld(app)
    const doubt = await stopped(w2, { attempted: true })
    expect(await w2.storno(doubt)).toMatchObject({ status: 409, json: { code: 'sale_receipt_in_doubt' } })
    expect((await read(doubt)).register.fiscal.state).toBe('pending')
  }, 60_000)

  it('the storno door waits for one still at work', async () => {
    const w = await tillWorld(app)
    const id = await stopped(w, { live: true })
    expect(await w.storno(id)).toMatchObject({ status: 409, json: { code: 'sale_receipt_printing' } })
    expect([(await read(id)).register.fiscal.state, await stornos(w)]).toEqual(['pending', 0])
  }, 60_000)
})

describe('what a refused press says (#1553)', () => {
  it('the cashier\'s own sale, its session closing or closed, is not "another cashier\'s"', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const cashier = await w.tokenAs('sales')
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closing_control' } })
    expect(await print(w, id, cashier)).toMatchObject({ status: 409, json: { code: 'session_closing' } })
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closed' } })
    expect(await print(w, id, cashier)).toMatchObject({ status: 409, json: { code: 'receipt_session_closed' } })
    expect(opens(w)).toBe(0)
  }, 60_000)

  it('a printer whose row says error and whose bridge is away: not now, for the printer, whichever state the sale is in', async () => {
    for (const make of [dead, failed]) {
      const w = await tillWorld(app)
      const id = await make(w)
      await FiscalDevice.updateOne({ _id: w.deviceId }, { $set: { status: 'error' } })
      forgetDevices()
      const before = await read(id)
      const r = await print(w, id)
      expect(r).toMatchObject({ status: 409, json: { code: 'receipt_not_now', why: 'fiscal_device_not_connected' } })
      expect(r.json.message).not.toContain('Cannot process sale')
      expect(await read(id)).toEqual(before)
      reconnect(w)
      expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    }
  }, 60_000)

  it('a seller with no operator code is said as that, not as a printer away', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    await set(id, {}, { 'register.operatorCode': 1 })
    await User.updateOne({ _id: w.user._id }, { $unset: { operatorCode: 1 } })
    expect(await print(w, id, w.clerkToken)).toMatchObject({ status: 409, json: { code: 'receipt_not_now', why: 'seller_no_operator' } })
    expect(opens(w)).toBe(0)
  }, 60_000)

  it('a print that failed is no "printed later" in the trail', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    w.sim!.paper = false
    expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: false } })
    await until(async () => (await actions(id)).length === 1, 'the trail')
    expect((await actions(id)).map(a => a.action)).toEqual(['print_receipt_attempt'])
  }, 60_000)

  it('a number that cannot be drawn is said as that, and the sale is not removed', async () => {
    const w = await tillWorld(app)
    const id = await dead(w, { where: u => !!u?.$set?.invoiceNumber })
    const real = Invoice.findOneAndUpdate
    ;(Invoice as any).findOneAndUpdate = function (f: any, u: any, ...rest: any[]) {
      if (u?.$set?.invoiceNumber) throw Object.assign(new Error('taken'), { code: 11000 })
      return (real as any).call(Invoice, f, u, ...rest)
    }
    try {
      expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_now', why: 'number_not_drawn' } })
    } finally { (Invoice as any).findOneAndUpdate = real }
    expect((await read(id))?.register.fiscal.state).toBe('pending')
    expect(opens(w)).toBe(0)
    expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: true } })
    expect((await read(id)).invoiceNumber).not.toStartWith('~pending:')
  }, 60_000)
})

describe('rules the first tests did not hold (#1553)', () => {
  it('one that is refused after its claim lapsed, and another run\'s claim stands on the sale, ends nothing of that run\'s (#1617)', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const others = new Date(Date.now() + 90_000)
    const real = Invoice.findOneAndUpdate
    let claimed = false
    ;(Invoice as any).findOneAndUpdate = function (f: any, u: any, ...rest: any[]) {
      if (claimed || u?.$set?.['register.fiscal.state'] !== 'pending') return (real as any).call(Invoice, f, u, ...rest)
      claimed = true
      const chain = { lean: () => chain, exec: async () => {
        const mine = await (real as any).call(Invoice, f, u, ...rest).lean().exec()
        // This process stood still right after its claim; the other's stands now, with nothing sent yet, and the session begins to close.
        await set(id, { leaseUntil: others })
        await POSSession.updateOne({ _id: w.sessionId }, { $set: { status: 'closing_control' } })
        return mine
      } }
      return chain
    }
    try { expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'session_closing' } }) } finally { (Invoice as any).findOneAndUpdate = real }
    expect(claimed).toBe(true)
    const now = await read(id)
    expect([now.register.fiscal.state, now.register.receiptError, now.leaseUntil]).toEqual(['pending', undefined, others])
    expect(opens(w)).toBe(0)
  }, 60_000)

  it('one sent since the door read it is not claimed', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const sent = new Date()
    const r = await beforeWrite((_f, u) => u?.$set?.['register.fiscal.state'] === 'pending', () => set(id, { 'register.fiscal.attemptedAt': sent }), () => print(w, id))
    expect(r).toMatchObject({ status: 409, json: { code: 'receipt_not_waiting' } })
    expect((await read(id)).register.fiscal).toMatchObject({ state: 'failed', error: 'no answer', attemptedAt: sent })
    expect(opens(w)).toBe(0)
  }, 60_000)

  it('it prints on the device that rang it up, never on another of the same warehouse', async () => {
    for (const make of [dead, failed]) {
      const w = await tillWorld(app)
      const id = await make(w)
      forgetDevices()
      const second = await createTestFiscalDevice(w.oid, w.warehouse._id, { name: 'Another A3', deviceNumber: 'ED999999', manufacturer: 'eltrade', connectionType: 'browser', status: 'online' } as any)
      const sim = new EltradeSimulator()
      registerPrinter(String(second._id), new EltradeFiscalPrinter(sim.exchange, String(second._id)))
      expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_now', why: 'fiscal_device_not_connected' } })
      expect(sim.receipts).toEqual([])
      reconnect(w)
      expect(await print(w, id)).toMatchObject({ status: 200, json: { printed: true } })
      expect([opens(w), sim.receipts.length]).toEqual([1, 0])
    }
  }, 60_000)

  it('while the till that carries the printer updates, the door refuses before it claims anything', async () => {
    for (const make of [dead, failed]) {
      const w = await tillWorld(app)
      const id = await make(w)
      await DesktopRollout.create({
        orgId: w.oid, version: '9.9.9',
        silentRefused: [{ name: 'a-till', desktopId: new Invoice.base.Types.ObjectId(), deviceIds: [w.deviceId], at: new Date() }],
      } as any)
      const before = await read(id)
      let claims = 0
      const real = Invoice.findOneAndUpdate
      ;(Invoice as any).findOneAndUpdate = function (...a: any[]) { claims++; return (real as any).apply(Invoice, a) }
      try {
        expect(await print(w, id)).toMatchObject({ status: 409, json: { code: 'receipt_not_now', why: 'till_updating' } })
      } finally { (Invoice as any).findOneAndUpdate = real }
      expect([claims, await read(id), opens(w)]).toEqual([0, before, 0])
    }
  }, 60_000)

  it('what stopped after its first command was recorded is never put back as failed', async () => {
    const w = await tillWorld(app)
    const id = await failed(w)
    const real = Invoice.findOneAndUpdate
    ;(Invoice as any).findOneAndUpdate = function (f: any, u: any, ...rest: any[]) {
      if (u?.$set?.['register.fiscal.state'] === 'printed') throw new Error('the database went away')
      return (real as any).call(Invoice, f, u, ...rest)
    }
    try { expect((await print(w, id)).status).toBe(500) } finally { (Invoice as any).findOneAndUpdate = real }
    expect(printed(w)).toBe(1)
    const now = await read(id)
    expect([now.register.fiscal.state, !!now.register.fiscal.attemptedAt]).toEqual(['pending', true])
    expect((await print(w, id)).status).toBe(409)
    expect(printed(w)).toBe(1)
  }, 60_000)
})
