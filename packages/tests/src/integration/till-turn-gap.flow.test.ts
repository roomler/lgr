import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Desktop, DesktopRollout, FiscalDevice, Invoice } from 'db/models'
import { leaveRequest, runInRequest } from 'db/home/request-context'
import { DeviceUpdatingError, deviceTurn, documentOnItsWay, giveYesPart, setTurnRefusal, takeYesPartBack, ASKING_WAIT_MS, ON_ITS_WAY_MS, TILL_SHUT_WORDS } from 'fiscal/device-turn'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { registerPrinter } from 'fiscal/fiscal-device.service'
import { askTurn, deviceRefusedBy, takeTurnWord, type TurnCtx } from 'services/biz/desktop/till-turn.service'
import { confirmTurn, type YesParts } from 'services/biz/desktop/till-turn-confirm.service'
import { confirmAlone, takeAloneWord } from 'services/biz/desktop/till-yes-alone.service'
import { createApiApp } from '../../../api/src/api.js'
import { assertTillNotUpdating, refusalOfRecord, yesParts } from '../../../api/src/lib/till-turn.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { forgetDevices, tillWorld, type TillWorld } from '../helpers/till-world'
import { draftOf, line, pay, send } from '../helpers/receipt-world'

/**
 * #1545: a till's update yes given between the door of a document (`assertTillNotUpdating`, before anything is
 * written) and its print (the device's turn, which refuses under a yes) left a paid document without its receipt. The
 * door now marks the device: no yes is given while a document is on its way to it.
 *
 * The interleaving is forced, not timed: the second question is asked right after the door has read that nothing
 * refuses. Every path that owes a receipt goes through that door, and each is here. A shop on a browser's serial line
 * has no till that asks, so nothing of its path changes; its own gap (the printer gone in between) is told as before.
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

const V = '1.2.3'
let app: any
beforeAll(async () => {
  await setupTestDB()
  const api = createApiApp()
  // The till world asks its controllers bare; here the whole API answers, with its request's beginning and end.
  app = { handle: (r: Request) => api.handle(new Request(r.url.replace('localhost/org/', 'localhost/api/org/'), r)) }
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { setTurnRefusal(refusalOfRecord); forgetDevices(); await clearCollections() }, 30_000)

/** A till in LGR Desktop that carries the shop's printer, its turn given at the first question. */
async function desktopOf(w: TillWorld) {
  const row = await Desktop.create({
    orgId: w.oid, name: 'TILL-A', installationId: `i-${w.orgId}`, machineId: 'm', publicKey: 'x'.repeat(60),
    status: 'active', appVersion: '0.2.0', fiscalDeviceIds: [w.deviceId], lastSeenAt: new Date(),
  } as any)
  const ctx: TurnCtx = { offer: { version: V, minVersion: null }, cloud: false, serverOnTrial: async () => false, sells: async () => ({ sells: false, why: [] }) as any }
  const ask = async (): Promise<any> => askTurn(w.orgId, row as any, { version: V, wayBack: true, runs: '0.2.0' }, ctx)
  const confirm = async (turn: string, parts: YesParts = yesParts): Promise<any> => confirmTurn(w.orgId, row as any, { turn, version: V }, { ...ctx, parts })
  /** The question of a till with no turn (FR-20.141). */
  const alone = async (question: string, parts: YesParts = yesParts): Promise<any> => confirmAlone(w.orgId, row as any, { question, version: V }, { ...ctx, parts })
  return { row, ask, confirm, alone }
}

/** `meanwhile` run once, right after a door has read that no update refuses it: before anything is written. */
async function afterTheDoor<T>(meanwhile: () => Promise<unknown>, run: () => Promise<T>): Promise<T> {
  const real = DesktopRollout.findOne
  let done = false
  ;(DesktopRollout as any).findOne = function (this: unknown, ...args: any[]) {
    const q = (real as any).apply(this, args)
    if (done || !args[0]?.orgId || !args[0]?.$or || !JSON.stringify(args[0]).includes('silentRefused')) return q
    done = true
    return { lean: async () => { const r = await q.lean(); await meanwhile(); return r } }
  }
  try {
    const out = await run()
    expect(done).toBe(true)
    return out
  } finally { (DesktopRollout as any).findOne = real }
}

const prints = (w: TillWorld) => w.sim!.executed.filter(c => [0x90, 0x38, 0x3C].includes(c.cmd)).length

/** Every path that owes a receipt or a storno: what comes before it, then the request itself. */
const PATHS: Record<string, (w: TillWorld) => Promise<() => Promise<{ status: number; json: any }>>> = {
  'a sale in cash': async w => () => w.sell(2),
  'a sale by card': async w => () => w.call('POST', `/trade/pos/session/${w.sessionId}/transaction`, { ...w.saleBody(2), payments: [{ method: 'card', amount: 24 }] }),
  'a storno': async w => { const s = await w.sell(2); return () => w.storno(s.json.transaction.id ?? s.json.transaction._id) },
  'a back-office sale': async w => () => w.call('POST', '/invoices', {
    type: 'cash_sale', direction: 'outgoing', issueDate: '2026-10-26', currency: 'EUR', paymentMethod: 'cash', receipt: 'fiscal',
    lines: [{ productId: w.productId, warehouseId: w.warehouseId, description: 'Болт', quantity: 2, unit: 'бр.', unitPrice: 10, taxRate: 20 }],
    subtotal: 20, taxTotal: 4, total: 24,
  }),
  'an invoice issued in cash': async w => { const d = await draftOf(w); return () => send(w, d.id) },
  'an invoice on delivery': async w => { const d = await draftOf(w, { method: 'cash_on_delivery' }); return () => send(w, d.id) },
  'a payment of an invoice': async w => { const d = await draftOf(w, { method: 'bank_transfer' }); await send(w, d.id); return () => pay(w, d.id, 24) },
  'a refund of a part': async w => {
    const d = await draftOf(w)
    await send(w, d.id)
    const note = await draftOf(w, { type: 'credit_note', method: 'cash', lines: [line(w, 1)], extra: { relatedInvoiceId: d.id, contactId: d.contactId } })
    return () => send(w, note.id)
  },
}


/** Nothing of an update is on any record: a shop on a browser's serial line. */
const noTill = async () => expect(await DesktopRollout.countDocuments({})).toBe(0)

describe('#1545: no yes between a document\'s door and its print', () => {
  for (const [name, path] of Object.entries(PATHS)) {
    it(`${name}: the second question asked in the gap is answered no, the receipt prints whole, and the next one is given`, async () => {
      const w = await tillWorld(app)
      const till = await desktopOf(w)
      const go = await path(w)
      const turn = (await till.ask()).turn
      const before = prints(w)
      let said: any
      const out = await afterTheDoor(async () => { said = await till.confirm(turn) }, go)
      expect(said).toMatchObject({ answer: 'no', reason: 'receipt_open' })
      expect([out.status, out.json.receiptError ?? out.json.transaction?.receiptError]).toEqual([out.status === 201 ? 201 : 200, undefined])
      expect(prints(w) - before).toBeGreaterThanOrEqual(2)
      // Its request is over: the till has its turn, and from its yes the door refuses with nothing written.
      const next = await till.ask()
      expect(await till.confirm(next.turn)).toMatchObject({ answer: 'yes' })
      const docs = await Invoice.countDocuments({ orgId: w.oid })
      expect(await w.sell(1)).toMatchObject({ status: 409, json: { code: 'till_updating' } })
      expect(await Invoice.countDocuments({ orgId: w.oid })).toBe(docs)
      // A door that refused keeps no yes away: once given back, the till may have the next one.
      const row: any = await Desktop.findById(till.row._id).lean()
      await takeTurnWord(w.orgId, row, { step: 'give_back', turn: next.turn }, Date.now())
      expect(await till.confirm((await till.ask()).turn)).toMatchObject({ answer: 'yes' })
    })

    it(`${name}: a yes just before the door refuses it, nothing written`, async () => {
      const w = await tillWorld(app)
      const till = await desktopOf(w)
      const go = await path(w)
      expect(await till.confirm((await till.ask()).turn)).toMatchObject({ answer: 'yes' })
      const docs = await Invoice.countDocuments({ orgId: w.oid })
      const before = prints(w)
      const out = await go()
      expect(JSON.stringify(out.json)).toContain('is updating')
      expect([await Invoice.countDocuments({ orgId: w.oid }), prints(w)]).toEqual([docs, before])
    })
  }

  it('a door refused after its look leaves no mark: a sale nobody may ring up holds no update', async () => {
    const w = await tillWorld(app)
    const till = await desktopOf(w)
    const bad = await w.call('POST', `/trade/pos/session/${w.sessionId}/transaction`, { ...w.saleBody(2), payments: [{ method: 'bank_transfer', amount: 24 }] })
    expect(bad.status).toBe(422)
    expect(await till.confirm((await till.ask()).turn)).toMatchObject({ answer: 'yes' })
  })

  it('the mark ends by itself, each document has its own, and nothing outside a request keeps one', async () => {
    const id = 'd-1545'
    const given = (now: number) => { const yes = giveYesPart(id, 'n', false, now); takeYesPartBack(id, 'n'); return yes }
    const one = documentOnItsWay(id, 1_000)
    const two = documentOnItsWay(id, 2_000)
    one()
    one()
    expect(given(2_001)).toBe(false)
    expect(given(2_000 + ON_ITS_WAY_MS - 1)).toBe(false)
    expect(given(2_000 + ON_ITS_WAY_MS)).toBe(true)
    two()
    expect(given(2_001)).toBe(true)
    // It holds no document back: the turn is taken under it at once.
    const over = documentOnItsWay(id)
    expect(await deviceTurn(id, async () => 'printed')).toBe('printed')
    over()
    const w = await tillWorld(app)
    await assertTillNotUpdating(w.orgId, id)
    expect(given(performance.now())).toBe(true)
  })

  it('work a request left running after its answer keeps no mark: nothing would take it off', async () => {
    const w = await tillWorld(app)
    const ctx = { readOnly: false, route: 'POST /x', listedWriter: false }
    await runInRequest(ctx, async () => {
      // The request's end, as the API makes it: what runs on still sees its context, and nothing calls its end again.
      leaveRequest()
      await runInRequest(ctx, () => assertTillNotUpdating(w.orgId, w.deviceId))
    })
    expect(giveYesPart(w.deviceId, 'n', false)).toBe(true)
    takeYesPartBack(w.deviceId, 'n')
  })

  it('a look that fails lets nothing through and leaves no mark', async () => {
    const w = await tillWorld(app)
    const real = DesktopRollout.findOne
    ;(DesktopRollout as any).findOne = () => ({ lean: async () => { throw new Error('the database is away') } })
    const ctx = { readOnly: false, route: 'POST /x', listedWriter: false }
    try {
      expect(await captureRejection(runInRequest(ctx, () => assertTillNotUpdating(w.orgId, w.deviceId)))).toBeInstanceOf(Error)
    } finally { (DesktopRollout as any).findOne = real }
    expect(giveYesPart(w.deviceId, 'n', false)).toBe(true)
    takeYesPartBack(w.deviceId, 'n')
  })
})

describe('#1545: a shop on a browser\'s serial line, whose printer goes between the door and the print', () => {
  it('the sale stands and the seller is told: `receiptError`, as before', async () => {
    const w = await tillWorld(app)
    await noTill()
    const out = await afterTheDoor(async () => { w.sim!.disconnected = true }, () => w.sell(2))
    expect(out.status).toBe(200)
    expect(out.json.receiptError ?? out.json.transaction?.receiptError).toBeTruthy()
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })
})

/** A question whose note is on the record and whose holder is asked only once `go` says so: `noted` when the note is there. */
function heldQuestion(real: YesParts = yesParts) {
  let noted!: () => void, go!: () => void
  const isNoted = new Promise<void>(r => { noted = r })
  const goes = new Promise<void>(r => { go = r })
  const parts: YesParts = { give: async (...a) => { noted(); await goes; return real.give(...a) }, takeBack: (...a) => real.takeBack(...a) }
  return { parts, isNoted, go }
}
/** `then` run once, as the first print reads the note in its device's turn: after that read, before what it does about it. */
function atTheTurn(then: () => unknown) {
  let met = 0
  setTurnRefusal(async (...a) => {
    const word = await refusalOfRecord(...a)
    if (word && met++ === 0) await then()
    return word
  })
  return () => met
}
const receipts = (w: TillWorld) => w.sim!.executed.filter(c => c.cmd === 0x38).length

const QUESTION = 'a-question-of-a-till-with-no-turn'
type Till = Awaited<ReturnType<typeof desktopOf>>
const ASKS: Record<string, (till: Till, parts: YesParts) => Promise<any>> = {
  'with a turn': async (till, parts) => till.confirm((await till.ask()).turn, parts),
  'with no turn': (till, parts) => till.alone(QUESTION, parts),
}

/**
 * #1845: the hub notes that it asks for a yes BEFORE it asks the process that holds the device. A document past its door
 * met that note in the device's turn: paid, its receipt refused, and the question answered no because of that same document.
 */
describe('#1845: a document past its door meets a question that nobody has answered', () => {
  for (const [how, asks] of Object.entries(ASKS)) for (const [name, path] of Object.entries(PATHS)) {
    it(`${name}, the question ${how}: answered no, and the receipt prints whole, once`, async () => {
      const w = await tillWorld(app)
      const till = await desktopOf(w)
      const go = await path(w)
      const [before, opened] = [receipts(w), prints(w)]
      const q = heldQuestion()
      const met = atTheTurn(q.go)
      let said: Promise<any> | undefined
      const out = await afterTheDoor(async () => { said = asks(till, q.parts); await q.isNoted }, go)
      expect(await said).toMatchObject({ answer: 'no', reason: 'receipt_open' })
      expect(met()).toBeGreaterThan(0)
      expect([out.status === 200 || out.status === 201, out.json.receiptError ?? out.json.transaction?.receiptError]).toEqual([true, undefined])
      expect([receipts(w) - before, prints(w) - opened > 1]).toEqual([1, true])
      expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    })
  }

  for (const [how, asks] of Object.entries(ASKS)) it(`the question ${how} becomes a yes all the same (its holder saw no mark): nothing prints under it`, async () => {
    const w = await tillWorld(app)
    const till = await desktopOf(w)
    const q = heldQuestion({ give: async (_o, ids) => ({ ok: true, given: ids }), takeBack: async () => {} })
    atTheTurn(q.go)
    let said: Promise<any> | undefined
    const out = await afterTheDoor(async () => { said = asks(till, q.parts); await q.isNoted }, () => w.sell(2))
    const yes = await said
    expect(yes).toMatchObject({ answer: 'yes' })
    expect(out.json.receiptError).toContain('is updating')
    expect(prints(w)).toBe(0)
  })

  it('the same press again and another till\'s sale while the first one waits: one receipt, and nothing written for the other', async () => {
    const w = await tillWorld(app)
    const till = await desktopOf(w)
    const q = heldQuestion()
    const beside: Promise<any>[] = []
    atTheTurn(async () => {
      beside.push(w.sell(2, {}, 'the-same-press'))
      const other = await w.sell(1, {}, 'another-press')
      expect(other).toMatchObject({ status: 409, json: { code: 'till_updating' } })
      q.go()
    })
    let said: Promise<any> | undefined
    const first = await afterTheDoor(async () => { said = till.alone(QUESTION, q.parts); await q.isNoted }, () => w.sell(2, {}, 'the-same-press'))
    expect(await said).toMatchObject({ answer: 'no', reason: 'receipt_open' })
    const again = await beside[0]
    expect([first.status, first.json.receiptError]).toEqual([200, undefined])
    // Told to wait or given the first one's outcome; pressed once more it is that outcome.
    expect([200, 409]).toContain(again.status)
    const last = await w.sell(2, {}, 'the-same-press')
    expect(last.json.transaction._id).toBe(first.json.transaction._id)
    expect([await Invoice.countDocuments({ orgId: w.oid }), receipts(w)]).toEqual([1, 1])
  })

  it('a question whose asker died is waited out, and then the receipt prints', async () => {
    const w = await tillWorld(app)
    const till = await desktopOf(w)
    const until = new Date(Date.now() + 2_000)
    const note = () => DesktopRollout.create({ orgId: w.oid, version: V, yeses: [{ name: QUESTION, desktopId: till.row._id, deviceIds: [w.deviceId], at: new Date(), until }] } as any)
    const out = await afterTheDoor(note, () => w.sell(2))
    expect([out.status, out.json.receiptError, receipts(w)]).toEqual([200, undefined, 1])
    expect(Date.now()).toBeGreaterThanOrEqual(until.getTime())
  })

  it('a part left here by a question that is over holds the document back, and does not refuse it', async () => {
    const w = await tillWorld(app)
    await desktopOf(w)
    expect(giveYesPart(w.deviceId, 'left', false)).toBe(true)
    let printedUnderIt = -1
    setTimeout(() => { printedUnderIt = prints(w); takeYesPartBack(w.deviceId, 'left') }, 1_500)
    const out = await w.sell(2)
    expect([out.status, out.json.receiptError, printedUnderIt, receipts(w)]).toEqual([200, undefined, 0, 1])
  })

  it('what no door let through is refused by a question at once, and so is anything by a yes that was said', async () => {
    const w = await tillWorld(app)
    const till = await desktopOf(w)
    const q = heldQuestion()
    const said = till.alone(QUESTION, q.parts)
    await q.isNoted
    let ran = false
    const print = () => captureRejection(deviceTurn(w.deviceId, async () => { ran = true }))
    const began = performance.now()
    expect(await print()).toBeInstanceOf(DeviceUpdatingError)
    q.go()
    expect(await said).toMatchObject({ answer: 'yes' })
    const over = documentOnItsWay(w.deviceId)
    expect(await print()).toBeInstanceOf(DeviceUpdatingError)
    await takeAloneWord(w.orgId, till.row as any, { step: 'installing', turn: QUESTION, version: V } as any)
    expect(await print()).toBeInstanceOf(DeviceUpdatingError)
    over()
    expect([ran, performance.now() - began < 5_000]).toEqual([false, true])
  })
})

/**
 * #1845: LGR Desktop 0.1.18 before the printer. From the moment it SENDS its second question until it HEARS the answer it carries
 * no command, and says so before anything reaches the port (`desktop-v0.1.18`, `bridge.rs#relay`: `begin_command`, then
 * `answer_error(TILL_UPDATING)`). The hub's record is free sooner, by the answer's way to the till. `after`: shut from that command on.
 */
function shellOf018(w: TillWorld) {
  const its = { shut: false, refused: 0, asked: 0, after: Infinity, onShut: () => {} }
  registerPrinter(w.deviceId, new EltradeFiscalPrinter(async (frame: any) => {
    await Bun.sleep(5)
    if (++its.asked === its.after) { its.shut = true; its.onShut() }
    if (its.shut) { its.refused++; throw new Error(TILL_SHUT_WORDS) }
    return w.sim!.exchange(frame)
  }, w.deviceId))
  return its
}
const failure = (out: any) => out.json.receiptError ?? out.json.transaction?.receiptError ?? (out.status < 300 ? undefined : out.json.message)
/** The same, read off the document: the answer to a back-office sale does not say it. */
const onRecord = async (w: TillWorld) => (await Invoice.findOne({ orgId: w.oid, 'register.receiptError': { $exists: true } }).sort({ _id: -1 }).lean<any>())?.register.receiptError
const statusOf = async (w: TillWorld) => (await FiscalDevice.findById(w.deviceId).lean<any>()).status
type Shop = { name: string; w: TillWorld; till: Till; shell: ReturnType<typeof shellOf018>; go: () => Promise<any>; before: number }
/** A shop for each path, all at once: a wait is waited once. */
const shops = (names = Object.keys(PATHS)): Promise<Shop[]> => Promise.all(names.map(async (name) => {
  const w = await tillWorld(app)
  const till = await desktopOf(w)
  const go = await PATHS[name](w)
  return { name, w, till, shell: shellOf018(w), go, before: receipts(w) }
}))
/** `then` run once for each shop, as its document reads the record in the device's turn. */
const asEachTakesItsTurn = (all: Shop[], then: (s: Shop) => Promise<unknown>) => {
  const met = new Set<string>()
  setTurnRefusal(async (id, ms) => {
    const s = all.find(x => x.w.deviceId === id)
    if (s && !met.has(id)) { met.add(id); await then(s) }
    return refusalOfRecord(id, ms)
  })
}

describe('#1845: the till\'s shell hears that the question is over later than the record says it', () => {
  for (const late of [0, 40, 150, 400, 2_000]) it(`${late} ms later, on every path: one receipt each, and the printer is not marked as failed`, async () => {
    const all = await shops()
    const turns = new Map<string, string>()
    for (const s of all) turns.set(s.name, (await s.till.ask()).turn)
    const answers: Promise<void>[] = []
    asEachTakesItsTurn(all, async (s) => {
      s.shell.shut = true
      let over = false
      answers.push(s.till.confirm(turns.get(s.name)!).then(async (said) => {
        over = true
        expect(said).toMatchObject({ answer: 'no', reason: 'receipt_open' })
        await Bun.sleep(late)
        s.shell.shut = false
      }))
      while (!over && !(await DesktopRollout.exists({ orgId: s.w.oid, 'turn.parts.deviceIds': s.w.deviceId }))) await Bun.sleep(1)
    })
    const got = await Promise.all(all.map(async (s) => { const out = await s.go(); return [s.name, failure(out) ?? await onRecord(s.w), receipts(s.w) - s.before, await statusOf(s.w)] }))
    await Promise.all(answers)
    expect(got).toEqual(all.map(s => [s.name, undefined, 1, 'online']))
    if (late >= 400) expect(all.every(s => s.shell.refused > 0)).toBe(true)
  })

  it('the wait ends after 20 s, in a question that never ends and at a shell that never opens: nothing prints, then or later, and the next sale does', async () => {
    const asked = await shops()
    const shut = await shops(['a sale in cash', 'a storno', 'a payment of an invoice'])
    const all = [...asked, ...shut]
    const began = new Map<Shop, number>()
    const ends: ReturnType<typeof setTimeout>[] = []
    asEachTakesItsTurn(all, async (s) => {
      began.set(s, performance.now())
      // ⚠ Each ends by itself, but long after the cap: a wait with no cap prints then, late, and is told by it.
      if (shut.includes(s)) { s.shell.shut = true; ends.push(setTimeout(() => { s.shell.shut = false }, 2 * ASKING_WAIT_MS)); return }
      await DesktopRollout.create({ orgId: s.w.oid, version: V, yeses: [{ name: QUESTION, desktopId: s.till.row._id, deviceIds: [s.w.deviceId], at: new Date(), until: new Date(Date.now() + 2 * ASKING_WAIT_MS) }] } as any)
    })
    const got = await Promise.all(all.map(async (s) => {
      const opened = prints(s.w)
      const out = await s.go()
      const took = performance.now() - began.get(s)!
      return [s.name, String(failure(out) ?? await onRecord(s.w)).includes('is updating'), took >= ASKING_WAIT_MS && took < ASKING_WAIT_MS + 2_000 ? 'in time' : took, prints(s.w) - opened, await statusOf(s.w)]
    }))
    expect(got).toEqual(all.map(s => [s.name, true, 'in time', 0, 'online']))
    ends.forEach(clearTimeout)
    await DesktopRollout.deleteMany({})
    for (const s of all) {
      s.shell.shut = false
      const next = await s.w.sell(1)
      expect([s.name, next.status, failure(next), receipts(s.w) - s.before]).toEqual([s.name, 200, undefined, 1])
    }
  })

  it('it shuts between two commands of a receipt, with nothing on the record: the receipt goes on where it stood, whole and once', async () => {
    const [plain] = await shops(['a sale in cash'])
    await plain.go()
    const whole = plain.w.sim!.executed.map(c => c.cmd)
    for (const after of [1, 4, whole.length - 2]) {
      const [s] = await shops(['a sale in cash'])
      s.shell.after = after
      s.shell.onShut = () => { setTimeout(() => { s.shell.shut = false }, 400) }
      const out = await s.go()
      expect([after, failure(out), s.w.sim!.executed.map(c => c.cmd), s.shell.refused > 3, await statusOf(s.w)]).toEqual([after, undefined, whole, true, 'online'])
    }
  })

  it('a yes that was said ends the wait at once: nothing goes out under it', async () => {
    const [s] = await shops(['a sale in cash'])
    s.shell.after = 1
    s.shell.onShut = () => {
      const at = new Date()
      void DesktopRollout.create({ orgId: s.w.oid, version: V, yeses: [{ name: QUESTION, desktopId: s.till.row._id, deviceIds: [s.w.deviceId], at, until: new Date(+at + 120_000) }] } as any)
      setTimeout(() => { s.shell.shut = false }, 3_000)
    }
    const began = performance.now()
    const out = await s.go()
    expect([String(failure(out)).includes('is updating'), prints(s.w), performance.now() - began < 2_500]).toEqual([true, 0, true])
  })

  it('a day with no update: the record is read once in the turn, and no command is sent twice', async () => {
    const all = await shops()
    const reads = new Map<string, number>()
    setTurnRefusal(async (id, ms) => { reads.set(id, (reads.get(id) ?? 0) + 1); return refusalOfRecord(id, ms) })
    for (const s of all) { s.shell.asked = 0; const was = s.w.sim!.executed.length; await s.go(); expect([s.name, reads.get(s.w.deviceId), s.shell.asked]).toEqual([s.name, 1, s.w.sim!.executed.length - was]) }
  })
})
