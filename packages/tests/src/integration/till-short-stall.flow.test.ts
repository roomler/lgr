import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { FiscalPresence, Invoice, POSSession } from 'db/models'
import { DEAD_MS, POD_ID, claimPresence, heartbeatPresence, heldAllAlong, isOurs, releasePresence, watchDevice } from 'services/biz/fiscal-presence.service'
import { deviceTurn } from 'fiscal/device-turn'
import { createApiApp } from '../../../api/src/api.js'
import { holdServerDevice, releaseAllServerDevices } from '../../../api/src/websocket/fiscal-server-holds.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { clerkSale, clerkSession, gate, until } from '../helpers/receipt-world'
import { secondTill, type SecondTill } from '../helpers/second-till'
import { KEY, fiscalOf, lapse, payment, sale, settle, storno, type Case, type Kind } from '../helpers/two-runs'
import { forgetDevices, tillWorld, type TillWorld } from '../helpers/till-world'

/**
 * #1626: a stall of 20 to 100 s. Another process may take the device `DEAD_MS` after the last heartbeat, long before the lease of
 * the run that stood still lapses. Two real processes on one database and one simulated device: the second holds the device,
 * stands still in the middle of a print, and this one takes the device meanwhile, or does not. The clocks: `unit/print-look.test.ts`.
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

let app: any
let other: SecondTill
beforeAll(async () => {
  await setupTestDB()
  const api = createApiApp()
  app = { handle: (r: Request) => api.handle(new Request(r.url.replace('localhost/org/', 'localhost/api/org/'), r)) }
  other = await secondTill()
}, 120_000)
afterAll(async () => { await other?.stop(); await teardownTestDB() }, 60_000)
const steady = performance.now
const role = config.node.role
afterEach(async () => {
  performance.now = steady
  config.node.role = role
  forgetDevices()
  await releaseAllServerDevices()
  await clearCollections()
}, 30_000)

const ED = 'ED123456'
const KINDS: Record<string, (w: TillWorld) => Promise<Case>> = { 'a sale': sale, 'a storno': storno, 'a payment': payment }
const PLACES = { 'before its open': 'begun', 'before its payment': 'after31', 'before its end': 'after35' }
const the = (w: TillWorld, type: Kind): Promise<any> => Invoice.findOne({ orgId: w.oid, type, clientKey: KEY }).lean().exec()
const paper = (w: TillWorld) => w.sim!.receipts.filter(r => !r.voided)
/** A sale of two lines, for a stall between them. */
const twoLines = async (w: TillWorld): Promise<Case> => {
  const one = w.saleBody(1)
  const body = { ...one, lines: [one.lines[0], one.lines[0]], subtotal: 20, taxTotal: 4, total: 24, payments: [{ method: 'cash', amount: 24 }] }
  return { ...await sale(w), body, done: async () => { expect(paper(w).at(-1)).toMatchObject({ total: 24 }) } }
}
/** Its heartbeats stopped with it, and this process opens the device, as whoever finds its row dead does. */
async function takesTheDevice(w: TillWorld) {
  await FiscalPresence.updateOne({ orgId: w.oid }, { $set: { heartbeatAt: new Date(Date.now() - DEAD_MS - 1_000) } }).exec()
  expect(await holdServerDevice({ orgId: w.orgId, deviceNumber: ED, deviceId: w.deviceId, label: 'here' })).toBeNull()
}
async function stalls(make: (w: TillWorld) => Promise<Case>, place: string) {
  const w = await tillWorld(app)
  await other.joins(w, { holds: true })
  const clerk = await clerkSession(w)
  const c = await make(w)
  const first = await other.stopped(c.path, c.body, KEY, place)
  return { w, clerk, c, first }
}

describe('a run that stood still, and another till has taken the device meanwhile (#1626)', () => {
  const nothingOnIt = async (make: (w: TillWorld) => Promise<Case>, place: string, by: number) => {
    const { w, clerk, c, first } = await stalls(make, place)
    await takesTheDevice(w)
    // The other till stands in the middle of its own receipt when the run wakes.
    const { closed, open } = gate()
    let there = false
    w.sim!.beforeCommand = async cmd => { if (cmd === 0x35 && !there) { there = true; await closed } }
    const theirs = clerkSale(w, clerk, 2, 'key-of-the-clerk')
    await until(() => there, 'the clerk\'s receipt to be open')
    const sent = w.sim!.executed.length
    const late = first.goOn({ by })
    await Promise.race([late, Bun.sleep(1_500)])
    const while_ = w.sim!.executed.slice(sent).map(x => x.cmd)
    open()
    const sold = await theirs
    await late
    // It read what is open and the last number, and sent nothing else.
    expect(while_.filter(x => ![0x4a, 0x71].includes(x))).toEqual([])
    expect([sold.status, sold.json.receiptError, sold.json.transaction.fiscalReceiptNumber]).toEqual([200, undefined, paper(w).at(-1)!.number])
    expect([paper(w).at(-1)!.sales.length, paper(w).at(-1)!.total]).toEqual([1, 24])
    const doc = await the(w, c.type)
    expect([doc.register.fiscal.state, doc.register.fiscalReceiptNumber]).toEqual([place === 'after35' ? 'unknown' : 'failed', undefined])
  }
  for (const by of [25_000, 40_000, 90_000]) {
    for (const [where, place] of Object.entries(PLACES)) it(`a sale, ${by / 1000} s, ${where}`, () => nothingOnIt(sale, place, by), 90_000)
    it(`a sale, ${by / 1000} s, between two lines`, () => nothingOnIt(twoLines, 'after31', by), 90_000)
  }
  for (const kind of ['a storno', 'a payment']) {
    for (const [where, place] of Object.entries(PLACES)) it(`${kind}, 25 s, ${where}`, () => nothingOnIt(KINDS[kind], place, 25_000), 90_000)
  }

  it('taken, and let go, and claimed back by the very connection: its row is fresh, and it is no less another\'s', async () => {
    const { w, c, first } = await stalls(sale, 'after31')
    const row: any = await FiscalPresence.findOne({ orgId: w.oid }).lean().exec()
    await FiscalPresence.updateOne({ _id: row._id }, { $set: { connectedAt: new Date() } }).exec()
    const sent = w.sim!.executed.length
    await first.goOn({ by: 25_000 })
    expect(w.sim!.executed.slice(sent).filter(x => ![0x4a, 0x71].includes(x.cmd))).toEqual([])
    expect((await the(w, c.type)).register.fiscal.state).toBe('failed')
  }, 90_000)
})

describe('it stood still after its receipt ended, before it had read the number (#1617)', () => {
  for (const [kind, make] of Object.entries(KINDS)) it(`${kind}, and another till has had the device since: its page says that the number is missing`, async () => {
    const { w, clerk, c, first } = await stalls(make, 'after38')
    await takesTheDevice(w)
    const own = paper(w).at(-1)!.number!
    await clerkSale(w, clerk, 2, 'key-of-the-clerk')
    await first.goOn({ by: 25_000 })
    const doc = await the(w, c.type)
    expect([doc.register.fiscal.state, doc.register.fiscalReceiptNumber, doc.register.receiptError]).toEqual(['printed', undefined, expect.stringMatching(/number is not on record\. Look at the slip/)])
    expect(await fiscalOf(w, doc._id)).toMatchObject({ numberUnread: true })
    // A person brings it off the slip, but for a storno, which the door takes none for, and the page asks for none.
    const said = await settle(w, doc._id, { printed: true, receiptNumber: String(Number(own)), confirmNumber: true })
    const now = await fiscalOf(w, doc._id)
    if (kind === 'a storno') expect([said.status, now.numberMissing, now.numberUnread]).toEqual([409, undefined, true])
    else expect([said.status, Number(now.receiptNumber), now.numberUnread, (await the(w, c.type)).register.receiptError]).toEqual([200, Number(own), undefined, undefined])
  }, 90_000)
  it('and its retry had read off the counter that it printed: the run itself answers that, and nothing is left to look at', async () => {
    const { w, c, first } = await stalls(sale, 'after38')
    await lapse(w, 'cash_sale')
    expect((await c.press()).status).toBe(200)
    await first.goOn()
    const { register } = await the(w, 'cash_sale')
    expect([register.fiscal.state, register.fiscalReceiptNumber, register.fiscal.alsoPrinted, register.receiptError]).toEqual(['printed', paper(w)[0].number, undefined, undefined])
  }, 90_000)
})

describe('a run that stood still, and nobody else has touched the device (#1626)', () => {
  const goesOn = async (make: (w: TillWorld) => Promise<Case>, place: string, by: number) => {
    const { w, c, first } = await stalls(make, place)
    const answer = await first.goOn({ by })
    const doc = await the(w, c.type)
    expect([answer.status, answer.json.receiptError, doc.register.fiscal.state, doc.register.fiscalReceiptNumber]).toEqual([200, undefined, 'printed', paper(w).at(-1)!.number])
    expect(w.sim!.receipts.some(r => r.voided)).toBe(false)
    await c.done()
  }
  for (const by of [25_000, 90_000, 130_000]) {
    for (const [where, place] of Object.entries({ ...PLACES, 'before its number': 'after38' })) it(`a sale, ${by / 1000} s, ${where}`, () => goesOn(sale, place, by), 90_000)
    it(`a sale, ${by / 1000} s, between two lines`, () => goesOn(twoLines, 'after31', by), 90_000)
  }
  for (const kind of ['a storno', 'a payment']) {
    for (const [where, place] of Object.entries(PLACES)) for (const by of [25_000, 130_000]) it(`${kind}, ${by / 1000} s, ${where}`, () => goesOn(KINDS[kind], place, by), 90_000)
  }
  it('a slip', () => goesOnSlip(130_000), 90_000)
  async function goesOnSlip(by: number) {
    const { w, c, first } = await stalls(world => sale(world, true), 'after26')
    expect((await first.goOn({ by })).json.receiptError).toBeUndefined()
    expect((await the(w, c.type)).register.fiscal.state).toBe('printed')
    await c.done()
  }
  it('a sale printed later from its page', async () => {
    const w = await tillWorld(app)
    await other.joins(w, { holds: true })
    const c = await sale(w)
    const first = await other.stopped(c.path, c.body, KEY, 'turn')
    await lapse(w, 'cash_sale')
    const { _id } = await the(w, 'cash_sale')
    await Invoice.updateOne({ _id }, { $set: { completedAt: new Date(), 'register.fiscal.state': 'failed', 'register.fiscal.error': 'x', 'register.receiptError': 'x' }, $unset: { leaseUntil: 1 } }).exec()
    await first.goOn()
    const later = await other.stopped(`/cash-register/documents/${_id}/print-receipt`, {}, undefined, 'after31')
    await later.goOn({ by: 130_000 })
    const doc = await the(w, 'cash_sale')
    expect([doc.register.fiscal.state, doc.register.fiscalReceiptNumber, doc.leaseUntil]).toEqual(['printed', paper(w)[0].number, undefined])
  }, 90_000)
})

describe('an ordinary print, in the process that holds its device (#1626)', () => {
  /** Held here, and `at` that command the steady clock goes on by `by`. */
  const here = async (by: number, at = 0x31) => {
    const w = await tillWorld(app)
    expect(await holdServerDevice({ orgId: w.orgId, deviceNumber: ED, deviceId: w.deviceId, label: 'here' })).toBeNull()
    let there = false
    w.sim!.beforeCommand = cmd => { if (cmd === at && !there) { there = true; performance.now = () => steady.call(performance) + by } }
    return w
  }
  /** What asks whether the device is its own, counted, and `run` in its place. */
  const asked = async (run: ((real: () => Promise<any>) => Promise<any>) | undefined, go: () => Promise<any>) => {
    const exec = mongoose.Query.prototype.exec
    let n = 0
    mongoose.Query.prototype.exec = function (this: any, ...a: any[]) {
      if (this.model.modelName !== 'FiscalPresence' || this.op !== 'findOneAndUpdate') return exec.apply(this, a as any)
      n++
      const real = () => exec.apply(this, a as any)
      return run ? run(real) : real()
    } as any
    try { return { answer: await go(), n } } finally { mongoose.Query.prototype.exec = exec }
  }
  it('asks nothing', async () => {
    const w = await here(0)
    const { answer, n } = await asked(undefined, () => w.sell(1, {}, KEY))
    expect([answer.json.receiptError, n]).toEqual([undefined, 0])
  }, 60_000)
  it('the database is away for longer than a row counts: it prints, and no command waits longer than 3 s', async () => {
    for (const away of [async () => { throw new Error('the database is away') }, () => new Promise(() => {})] as const) {
      const w = await here(25_000)
      const t = Date.now()
      const { answer, n } = await asked(away as any, () => w.sell(1, {}, KEY))
      expect([answer.status, answer.json.receiptError, paper(w).length, n, Date.now() - t < 6_000]).toEqual([200, undefined, 1, 1, true])
      performance.now = steady
    }
  }, 60_000)
  it('past its lease it is cut then, and what may be open there is not touched: nobody can say whose it is', async () => {
    const w = await here(130_000)
    const { answer } = await asked(async () => { throw new Error('the database is away') }, () => w.sell(1, {}, KEY))
    expect([answer.json.receiptError, w.sim!.receipt?.sales.length]).toEqual([expect.stringMatching(/stood still.*another till may have used the device since/), 1])
  }, 60_000)
  it('it lost its document, and stands still again while it takes its own receipt off: by then another may have the device, and nothing is voided', async () => {
    for (const taken of [false, true]) {
      const w = await here(130_000)
      const jumps = w.sim!.beforeCommand!
      let lines = 0, again = 0
      w.sim!.beforeCommand = async cmd => {
        await jumps(cmd)
        if (cmd === 0x31 && !lines++) { await Invoice.updateOne({ orgId: w.oid, type: 'cash_sale' }, { $set: { 'register.fiscal.attemptedAt': new Date(Date.now() - 5_000) } }).exec(); return }
        if (!lines || again++) return
        performance.now = () => steady.call(performance) + 155_000
        if (taken) await FiscalPresence.updateOne({ orgId: w.oid }, { $set: { podId: 'another#1' } }).exec()
      }
      await w.sell(1, {}, KEY)
      expect([taken, again > 0, !!w.sim!.receipt, w.sim!.receipts.some(r => r.voided)]).toEqual([taken, true, taken, !taken])
      performance.now = steady
    }
  }, 60_000)
  it('its opening amount, 20 s after the read it goes by: not in that document\'s turn, for no row says that the device was its own', async () => {
    const w = await tillWorld(app)
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { deviceFloat: { state: 'pending' } } }).exec()
    w.sim!.serviceIn = 0; w.sim!.cash = 0; w.sim!.serviceSlips.length = 0
    w.sim!.beforeCommand = cmd => { if (cmd === 0x46) { w.sim!.beforeCommand = null; performance.now = () => steady.call(performance) + 20_000 } }
    expect((await w.sell(1, {}, KEY)).json.receiptError).toBeUndefined()
    expect([w.sim!.serviceSlips.length, paper(w).length, (await POSSession.findById(w.sessionId).lean().exec() as any).deviceFloat.state]).toEqual([0, 1, 'pending'])
  }, 60_000)
  it('and with its row, the device was its own, and it goes', async () => {
    const w = await here(20_000, 0x46)
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { deviceFloat: { state: 'pending' } } }).exec()
    w.sim!.serviceIn = 0; w.sim!.cash = 0; w.sim!.serviceSlips.length = 0
    expect((await w.sell(1, {}, KEY)).json.receiptError).toBeUndefined()
    expect([w.sim!.serviceSlips.length, paper(w).length]).toEqual([1, 1])
  }, 60_000)
  it('unless it went out on the shop\'s other device meanwhile', async () => {
    const w = await here(0)
    await POSSession.updateOne({ _id: w.sessionId }, { $set: { deviceFloat: { state: 'pending' } } }).exec()
    w.sim!.serviceIn = 0; w.sim!.cash = 0; w.sim!.serviceSlips.length = 0
    const real = POSSession.updateOne
    const write = (f: any, u: any) => (real as any).call(POSSession, f, u).exec()
    ;(POSSession as any).updateOne = (f: any, u: any, ...rest: any[]) => {
      if (u.$set?.['deviceFloat.serviceInBefore'] === undefined) return (real as any).call(POSSession, f, u, ...rest)
      return { exec: async () => {
        const begun = await write(f, u)
        await write({ _id: w.sessionId }, { $set: { 'deviceFloat.state': 'registered', 'deviceFloat.deviceNumber': 'ED999999' } })
        performance.now = () => steady.call(performance) + 20_000
        return begun
      } }
    }
    try { await w.sell(1, {}, KEY) } finally { (POSSession as any).updateOne = real }
    expect([w.sim!.serviceSlips.length, paper(w).length]).toEqual([0, 1])
  }, 60_000)
  it('its till came back while it waited for its turn: it prints on that one, and what was before its turn is nothing to it', async () => {
    const w = await here(130_000)
    const { closed, open } = gate()
    const ahead = deviceTurn(w.deviceId, () => closed)
    const sold = w.sell(1, {}, KEY)
    await until(async () => !!await the(w, 'cash_sale'), 'the sale to be written')
    await Bun.sleep(200)
    await FiscalPresence.updateOne({ orgId: w.oid }, { $set: { connectedAt: new Date() } }).exec()
    open()
    await ahead
    expect([(await sold).json.receiptError, paper(w).length]).toEqual([undefined, 1])
  }, 60_000)
  it('a slip that was interrupted, printed again on a device fiscalized since: late before its own attempt, it goes on', async () => {
    const w = await tillWorld(app)
    await other.joins(w)
    const c = await sale(w, true)
    const first = await other.stopped(c.path, c.body, KEY, 'after26')
    await lapse(w, 'cash_sale')
    w.sim!.unfiscalizedUnit = false
    expect(await holdServerDevice({ orgId: w.orgId, deviceNumber: ED, deviceId: w.deviceId, label: 'here' })).toBeNull()
    w.sim!.beforeCommand = cmd => { if (cmd === 0x71) { w.sim!.beforeCommand = null; performance.now = () => steady.call(performance) + 130_000 } }
    expect((await w.sell(1, {}, KEY)).status).toBe(200)
    expect([(await the(w, 'cash_sale')).register.fiscal.state, paper(w).length]).toEqual(['printed', 1])
    await first.goOn()
  }, 60_000)
  for (const [kind, make] of Object.entries(KINDS)) for (const at of [0x31, 0x35, 0x38]) it(`${kind}, and the clock of its PC is set 3 min forward at ${at.toString(16)}h`, async () => {
    const w = await here(0)
    const c = await make(w)
    const now = Date.now
    w.sim!.beforeCommand = cmd => { if (cmd === at) { w.sim!.beforeCommand = null; Date.now = () => now() + 180_000 } }
    try {
      // ⚠ Its answer may be a 500, as it was before any clock was looked at: the database's own sessions go by that clock too.
      await c.press()
      const { register } = await the(w, c.type)
      expect([register.fiscal.state, register.fiscalReceiptNumber, register.receiptError]).toEqual(['printed', paper(w).at(-1)!.number, undefined])
    } finally { Date.now = now }
  }, 60_000)
})

describe('a document that has no lease, a storno pressed without a key (#1617)', () => {
  for (const [whose, set] of Object.entries({
    'its own still': {},
    'on another\'s attempt': { 'register.fiscal.attemptedAt': new Date(Date.now() - 5_000) },
    'decided meanwhile': { 'register.fiscal.state': 'failed' },
  })) it(`130 s, and it is ${whose}`, async () => {
    const w = await tillWorld(app)
    expect(await holdServerDevice({ orgId: w.orgId, deviceNumber: ED, deviceId: w.deviceId, label: 'here' })).toBeNull()
    const id = String((await w.sell(1)).json.transaction._id)
    const sent: number[] = []
    w.sim!.beforeCommand = async cmd => {
      sent.push(cmd)
      if (cmd !== 0x31 || sent.filter(c => c === 0x31).length > 1) return
      if (Object.keys(set).length) await Invoice.updateOne({ orgId: w.oid, type: 'cash_storno' }, { $set: set }).exec()
      performance.now = () => steady.call(performance) + 130_000
    }
    await w.storno(id)
    const its = whose === 'its own still'
    expect([sent.includes(0x35), paper(w).length]).toEqual([its, its ? 2 : 1])
  }, 60_000)
})

describe('whose row it is (#1626)', () => {
  const key = () => ({ orgId: String(new mongoose.Types.ObjectId()), deviceNumber: ED })
  const claim = (k: ReturnType<typeof key>, kind: 'server' | 'user' = 'user', connId = 'conn-1') =>
    claimPresence({ ...k, deviceId: String(new mongoose.Types.ObjectId()) }, { kind, label: 'x', instanceId: 'tab' }, { connId })
  const later = (ms: number) => { const was = performance.now; performance.now = () => was.call(performance) + ms }

  it('a claim and a heartbeat that landed make it fresh, and so does a yes', async () => {
    const k = key()
    const nobody = watchDevice(k, () => new Date())
    await claim(k)
    const d = watchDevice(k, () => new Date())
    // Held here for nobody when the print began: there is no row of its own to grow old.
    later(10_000)
    expect(d.late()).toBe(false)
    later(10_000)
    expect([d.late(), nobody.late()]).toEqual([true, false])
    await heartbeatPresence([{ ...k, connId: 'conn-1' }])
    expect(d.late()).toBe(false)
    later(20_000)
    expect([d.late(), await d.alone(), d.late()]).toEqual([true, true, false])
  })
  it('one told to let go is not its own any more, nor one whose row is younger than the print', async () => {
    const k = key()
    const before = new Date(Date.now() - 1000)
    await claim(k)
    expect([await heldAllAlong(k, new Date()), await heldAllAlong(k, before)]).toEqual([true, false])
    await FiscalPresence.updateOne(k, { $set: { evict: { reason: 'desktop_revoked', at: new Date() } } }).exec()
    expect(await heldAllAlong(k, new Date())).toBe(false)
  })
  it('a yes is a heartbeat: nobody takes the device right after it', async () => {
    const k = key()
    await claim(k)
    await FiscalPresence.updateOne(k, { $set: { heartbeatAt: new Date(Date.now() - DEAD_MS - 1_000) } }).exec()
    expect(await heldAllAlong(k, new Date())).toBe(true)
    expect((await claimPresence({ ...k, deviceId: String(new mongoose.Types.ObjectId()) }, { kind: 'user', label: 'another', instanceId: 'its tab' }, { connId: 'conn-2' })).ok).toBe(false)
  })
  it('lost and claimed back by the same connection: late at once, and a no', async () => {
    const k = key()
    await claim(k)
    const from = new Date()
    const d = watchDevice(k, () => from)
    await Bun.sleep(5)
    await FiscalPresence.deleteOne(k).exec()
    expect((await heartbeatPresence([{ ...k, connId: 'conn-1' }]))[0].reason).toBe('released')
    await claim(k)
    expect([d.late(), await d.alone()]).toEqual([true, false])
  })
  it('a bridge that goes takes its line with it, and a device the server let go still answers: that one is lost', async () => {
    for (const kind of ['user', 'server'] as const) {
      const k = key()
      await claim(k, kind)
      const d = watchDevice(k, () => new Date())
      await releasePresence(k, 'conn-1')
      expect([kind, d.late(), await d.alone()]).toEqual([kind, kind === 'server', false])
    }
    // Its row still stands where the delete did not land, and it is let go all the same.
    const stays = key()
    await claim(stays, 'server')
    const d2 = watchDevice(stays, () => new Date())
    const real = FiscalPresence.deleteOne
    ;(FiscalPresence as any).deleteOne = () => ({ exec: async () => { throw new Error('the database is away') } })
    try { await releasePresence(stays, 'conn-1').catch(() => {}) } finally { (FiscalPresence as any).deleteOne = real }
    expect([d2.late(), await d2.alone(), await FiscalPresence.countDocuments(stays)]).toEqual([true, false, 1])
    // Lost to another process: the line still stands for a moment, and a print hears of it first.
    const lost = key()
    await claim(lost)
    const its = watchDevice(lost, () => new Date())
    await FiscalPresence.updateOne(lost, { $set: { connId: 'conn-of-another', podId: 'another#1' } }).exec()
    expect((await heartbeatPresence([{ ...lost, connId: 'conn-1' }]))[0].reason).toBe('taken_over')
    expect([its.late(), await its.alone()]).toEqual([true, false])
    // Its page came back on another connection: what it began on prints nothing any more, and says so itself.
    const k = key()
    await claim(k)
    const d = watchDevice(k, () => new Date())
    await claim(k, 'user', 'conn-2')
    later(20_000)
    expect(d.late()).toBe(false)
  })
  it('on a master while a standby takes over, a row of the other API is not its own, though `isOurs` says so of every row', async () => {
    const k = key()
    await claim(k)
    const row = { podId: `${POD_ID}0` }
    await FiscalPresence.updateOne(k, { $set: row }).exec()
    config.node.role = 'master'
    expect([isOurs(row), await heldAllAlong(k, new Date())]).toEqual([true, false])
  })
})

it('a deploy ends a process hard in the middle of a print: nothing of it is on the next receipt, and it prints no second one (#1626)', async () => {
  const doomed = await secondTill()
  try {
    const w = await tillWorld(app)
    await doomed.joins(w, { holds: true })
    const clerk = await clerkSession(w)
    const c = await sale(w)
    await doomed.stopped(c.path, c.body, KEY, 'after31')
    await doomed.stop()
    await lapse(w, 'cash_sale')
    await takesTheDevice(w)
    const sold = await clerkSale(w, clerk, 2, 'key-of-the-clerk')
    expect([sold.json.receiptError, paper(w).length, paper(w)[0].sales.length]).toEqual([undefined, 1, 1])
    expect((await c.press()).status).toBe(200)
    expect([paper(w).length, (await the(w, 'cash_sale')).register.fiscal.state]).toEqual([1, 'unknown'])
  } finally { await doomed.stop() }
}, 120_000)
