import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatecsFiscalPrinter } from 'fiscal/datecs'
import { assertNotStoodStill, deviceTurn, lookingAnew, runStoodStill, whileHeld } from 'fiscal/device-turn'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { stagedPrint } from 'fiscal/print-stage'
import { TremolFiscalPrinter } from 'fiscal/tremol'
import { WebSocketFiscalPrinter } from 'fiscal/ws-fiscal-printer'
import { WsTremolFiscalPrinter } from 'fiscal/ws-tremol-printer'
import { LEASE_MS, STOOD_STILL_MS, holdLease, keepLease, leaseClock, type Held, type StillOurs } from 'services/biz/hot-path-key'
import { judgeLeft, leaveText, numberLeft } from 'services/biz/cash-register/stood-still'
import { captureRejection } from '../helpers/capture-rejection'

/**
 * #1617: a run whose process stood still sends its printer nothing more. The look is one function, taken where a frame leaves
 * a driver, and what it asks is two clocks, and the database only where they say late. The runs themselves, in two processes: `till-late-command.flow.test.ts`.
 */

const SRC = join(import.meta.dir, '..', '..', '..', 'fiscal', 'src')
const real = { now: Date.now, steady: performance.now }
afterEach(() => { Date.now = real.now; performance.now = real.steady })
/** Both clocks, or one of them, go on by `ms`. */
const wall = (ms: number) => { const was = Date.now; Date.now = () => was() + ms }
const steady = (ms: number) => { const was = performance.now.bind(performance); performance.now = () => was() + ms }

const until = async (is: () => boolean) => { for (let i = 0; i < 200 && !is(); i++) await Bun.sleep(5); expect(is()).toBe(true) }

/** What a run holds, lost once `is` says so. */
const lostWhen = (is: () => boolean): Held => ({ late: is, stoodStill: async () => is() })
const HELD = lostWhen(() => false)
const LOST = lostWhen(() => true)

/** Each driver on a line that counts what is written to it, and says nothing back. */
const DRIVERS: Record<string, (sent: unknown[]) => { print: () => Promise<unknown>; status: () => Promise<any> }> = {}
const driver = (name: string, make: (sent: unknown[]) => any) => {
  DRIVERS[name] = sent => {
    const p = make(sent)
    return { print: () => p.openFiscalReceipt('0001', 'Каса', 'ED123456-0001-0000001'), status: () => p.getStatus() }
  }
}
const line = (sent: unknown[]) => async (frame: unknown) => { sent.push(frame); throw new Error('Fiscal bridge disconnected') }
/** A socket that takes a frame and drops: the driver's own wait for an answer is not this test's. */
const socket = (sent: unknown[]) => ({ destroyed: false, on() {}, removeListener() {}, write(f: unknown) { sent.push(f); throw new Error('dropped') } })
const onSocket = (p: any, sent: unknown[]) => { p.transport.socket = socket(sent); return p }
driver('EltradeFiscalPrinter', sent => new EltradeFiscalPrinter(line(sent) as any, 'look'))
driver('WebSocketFiscalPrinter', sent => new WebSocketFiscalPrinter(line(sent) as any, 'look'))
driver('WsTremolFiscalPrinter', sent => new WsTremolFiscalPrinter(line(sent) as any, 'look'))
driver('DatecsFiscalPrinter', sent => onSocket(new DatecsFiscalPrinter({} as any, 'look'), sent))
driver('TremolFiscalPrinter', sent => onSocket(new TremolFiscalPrinter({} as any, 'look'), sent))

describe('every driver looks before a frame leaves it (#1617)', () => {
  it('and this list is every driver there is', () => {
    const found = readdirSync(SRC).filter(f => f.endsWith('.ts')).flatMap(f => [...readFileSync(join(SRC, f), 'utf8').matchAll(/class (\w+) implements IFiscalPrinter/g)].map(m => m[1]))
    expect(found.sort()).toEqual(Object.keys(DRIVERS).sort())
  })

  for (const [name, make] of Object.entries(DRIVERS)) {
    it(`${name}: a run that is on time sends, and one that stood still sends nothing, a read included`, async () => {
      const sent: unknown[] = []
      const p = make(sent)
      await captureRejection(whileHeld(HELD, p.print))
      expect(sent.length).toBeGreaterThan(0)

      sent.length = 0
      const e: any = await captureRejection(whileHeld(LOST, p.print))
      expect([e.code, sent.length]).toEqual(['run_stood_still', 0])
      expect(await whileHeld(LOST, p.status)).toMatchObject({ connected: false })
      expect(sent).toEqual([])
      // Where nothing is held there is nothing to be late for: a Z, a report, a status read.
      await captureRejection(p.print())
      expect(sent.length).toBeGreaterThan(0)
    })
  }

  it('a frame Eltrade repeats is looked at again', async () => {
    let sent = 0
    const p = new EltradeFiscalPrinter((async () => { sent++; throw new Error('Serial read timeout') }) as any, 'look')
    await whileHeld(lostWhen(() => sent > 0), () => p.getStatus())
    expect(sent).toBe(1)
  })
})

describe('the clock of what a run holds (#1617)', () => {
  it('is late by either clock, and stays late', async () => {
    for (const jump of [wall, steady]) {
      const clock = leaseClock()
      jump(STOOD_STILL_MS - 5_000)
      expect([clock.late(), await clock.stoodStill()]).toEqual([false, false])
      jump(10_000)
      expect([clock.late(), await clock.stoodStill()]).toEqual([true, true])
      jump(-LEASE_MS)
      expect([clock.late(), await clock.stoodStill()]).toEqual([true, true])
      Date.now = real.now; performance.now = real.steady
    }
  })
  it('a wall clock set back hides nothing from the steady one', async () => {
    const clock = leaseClock()
    wall(-3_600_000)
    expect(await clock.stoodStill()).toBe(false)
    steady(LEASE_MS)
    expect(await clock.stoodStill()).toBe(true)
  })
  it('a renewal counts from when it was sent, once it landed, and never one that landed too late', async () => {
    const clock = leaseClock()
    steady(60_000)
    const landed = clock.renewing()
    steady(30_000)
    landed()
    steady(60_000)
    expect(clock.late()).toBe(false)
    const late = clock.renewing()
    steady(60_000)
    late()
    expect(await clock.stoodStill()).toBe(true)
  })
  it('a lease that lapsed under its run is renewed only while nobody has it, and its run stays late', async () => {
    const asked: any[] = []
    const model: any = { updateOne: (f: any) => { asked.push(f.leaseUntil); return { exec: async () => ({ matchedCount: 1 }) } } }
    const stop = keepLease(model, 'id', 15)
    await Bun.sleep(5)
    expect([asked, stop.held.late()]).toEqual([[{ $exists: true }], false])
    steady(LEASE_MS + 1_000)
    await Bun.sleep(40)
    await stop()
    expect(asked.at(-1)).toEqual({ $lt: expect.any(Date) })
    expect(await stop.held.stoodStill()).toBe(true)
  })
})

describe('late, and asked whether it is still its own (#1617)', () => {
  /** A clock past its limit, and what it hears. */
  const late = (answers: Array<boolean | Error>, during = () => {}) => {
    let asked = 0
    const clock = leaseClock(async () => {
      const a = answers[asked++]
      during()
      if (a instanceof Error) throw a
      return a
    })
    return { clock, asked: () => asked }
  }
  it('nothing is asked while it is young; late and still its own, it goes on, by both clocks', async () => {
    for (const jump of [wall, steady]) {
      const { clock, asked } = late([true, true])
      jump(STOOD_STILL_MS - 5_000)
      expect([await clock.stoodStill(), asked()]).toEqual([false, 0])
      jump(10_000)
      expect([await clock.stoodStill(), clock.late(), asked()]).toEqual([false, false, 1])
      jump(STOOD_STILL_MS - 5_000)
      expect([await clock.stoodStill(), asked()]).toEqual([false, 1])
      jump(10_000)
      expect([await clock.stoodStill(), asked()]).toEqual([false, 2])
      Date.now = real.now; performance.now = real.steady
    }
  })
  it('two commands at once ask once', async () => {
    const { clock, asked } = late([true, false])
    steady(LEASE_MS)
    expect([await Promise.all([clock.stoodStill(), clock.stoodStill()]), asked()]).toEqual([[false, false], 1])
  })
  it('no, or no answer: lost, and never asked again', async () => {
    for (const no of [false, new Error('the database is away')]) {
      const { clock, asked } = late([no, true])
      steady(LEASE_MS)
      expect([await clock.stoodStill(), await clock.stoodStill(), clock.late(), asked()]).toEqual([true, true, true, 1])
    }
  })
  it('an answer that took as long is no answer: it is looked at again before anything is sent', async () => {
    const { clock, asked } = late([true, false], () => steady(LEASE_MS))
    steady(LEASE_MS)
    expect([await clock.stoodStill(), asked()]).toEqual([true, 2])
  })
  it('a look within a look: while one is asked the other grows old, and is looked at again', async () => {
    // The outer one is young when it is looked at. The inner one is late, and its answer takes long enough for the outer to be late.
    let outerAsked = 0
    const outer = leaseClock(async () => { outerAsked++; return false })
    let slow = STOOD_STILL_MS
    const inner = leaseClock(async () => { steady(slow); slow = 0; return true }, 1_000)
    steady(2_000)
    const e: any = await captureRejection(whileHeld(outer, () => whileHeld(inner, assertNotStoodStill)))
    expect([e.code, outerAsked]).toEqual(['run_stood_still', 1])
  })
})

describe('the device, whose row another process may take long before a lease lapses (#1626)', () => {
  /** A device whose row is `late`, and what each question of it hears: an answer, an error, or nothing until it is let go. */
  const held = (answers: Array<boolean | Error | Promise<boolean>>) => {
    const its = { late: true, lost: false, asked: 0 }
    const clock = leaseClock(async () => true, STOOD_STILL_MS, {
      late: () => its.late, lost: () => its.lost,
      alone: async () => { const a = await answers[its.asked++]; if (a instanceof Error) throw a; if (a) its.late = false; return a },
    })
    return { clock, its }
  }
  it('fresh, nothing is asked; late and its own, it goes on; two commands at once ask once', async () => {
    const { clock, its } = held([true])
    its.late = false
    expect([clock.late(), await clock.stoodStill(), its.asked]).toEqual([false, false, 0])
    its.late = true
    expect([await Promise.all([clock.stoodStill(), clock.stoodStill()]), clock.late(), its.asked]).toEqual([[false, false], false, 1])
  })
  it('another\'s: lost for good', async () => {
    const { clock, its } = held([false, true])
    expect([await clock.stoodStill(), await clock.stoodStill(), clock.late(), its.asked]).toEqual([true, true, true, 1])
  })
  it('it cannot be read: the print goes on, without asking at each command, and asks again after a while', async () => {
    const { clock, its } = held([new Error('the database is away'), false])
    expect([await clock.stoodStill(), clock.late(), its.asked]).toEqual([false, false, 1])
    steady(7_000)
    expect(clock.late()).toBe(false)
    steady(1_500)
    expect([clock.late(), await clock.stoodStill(), its.asked]).toEqual([true, true, 2])
  })
  it('it stands still while it goes on without an answer: by either clock it asks again, for the device may be another\'s by then', async () => {
    for (const jump of [wall, steady]) {
      const { clock, its } = held([new Error('the database is away'), false])
      expect(await clock.stoodStill()).toBe(false)
      jump(40_000)
      expect([await clock.stoodStill(), its.asked]).toEqual([true, 2])
      Date.now = real.now; performance.now = real.steady
    }
  })
  it('it stood still in the wait itself: that is no answer that did not come, and it waits for the one on its way', async () => {
    const { clock, its } = held([Bun.sleep(3_500).then(() => false)])
    setTimeout(() => steady(40_000), 20)
    expect([await clock.stoodStill(), its.asked]).toEqual([true, 1])
  }, 10_000)
  it('once the answer has come nothing goes on without one: late again, it asks at once', async () => {
    let answer!: (a: boolean) => void
    const { clock, its } = held([new Promise<boolean>(resolve => { answer = resolve }), false])
    expect(await clock.stoodStill()).toBe(false)
    answer(true)
    await Bun.sleep(5)
    its.late = true
    expect([await clock.stoodStill(), its.asked]).toEqual([true, 2])
  }, 10_000)
  it('known to be another\'s: lost at once, with nothing asked, though it was going on without an answer', async () => {
    const { clock, its } = held([new Error('the database is away'), true])
    expect(await clock.stoodStill()).toBe(false)
    its.lost = true
    expect([clock.late(), await clock.stoodStill(), its.asked]).toEqual([true, true, 1])
  })
  it('no answer comes: a command waits 3 s for it, the next ones not at all, and a no that comes later counts', async () => {
    let answer!: (a: boolean) => void
    const { clock, its } = held([new Promise<boolean>(resolve => { answer = resolve })])
    const t = performance.now()
    expect(await clock.stoodStill()).toBe(false)
    const waited = performance.now() - t
    expect([waited > 2_900, waited < 4_000, clock.late(), its.asked]).toEqual([true, true, false, 1])
    answer(false)
    await Bun.sleep(5)
    expect([clock.late(), await clock.stoodStill()]).toEqual([true, true])
  }, 10_000)
  it('and past the lease\'s own limit an answer is needed', async () => {
    let answer!: (a: boolean) => void
    const clock = leaseClock(() => new Promise<boolean>(resolve => { answer = resolve }), STOOD_STILL_MS, { late: () => true, lost: () => false, alone: async () => { throw new Error('the database is away') } })
    expect(await clock.stoodStill()).toBe(false)
    steady(LEASE_MS)
    const said = clock.stoodStill()
    expect(await Promise.race([said, Bun.sleep(3_300).then(() => 'waits')])).toBe('waits')
    answer(false)
    expect(await said).toBe(true)
  }, 10_000)
})

/** What stands in the database for a lease: one document, whose `answers` a test may lose. */
function leased(lease: Date | undefined) {
  const doc: any = { leaseUntil: lease, attempt: 1 }
  const its = { asked: 0, alone: true, away: false, lose: false }
  const matches = (f: any) => {
    const l = f.leaseUntil
    if ('attempt' in f && f.attempt !== doc.attempt) return false
    if (l === null) return !doc.leaseUntil
    if (l.$exists) return !!doc.leaseUntil
    if (l.$lt) return !!doc.leaseUntil && doc.leaseUntil < l.$lt
    return l.$in.some((d: Date) => +d === +(doc.leaseUntil ?? 0))
  }
  const answer = (run: () => unknown) => ({ exec: async () => {
    if (its.away) throw new Error('the database is away')
    const said = run()
    if (its.lose) throw new Error('its answer was lost')
    return said
  } })
  const model: any = {
    updateOne: (f: any, u: any) => answer(() => { if (!matches(f)) return { matchedCount: 0 }; doc.leaseUntil = u.$set.leaseUntil; return { matchedCount: 1 } }),
    exists: (f: any) => answer(() => (matches(f) ? { _id: 1 } : null)),
  }
  const still: StillOurs = { stands: () => { its.asked++; return { attempt: 1 } }, device: { late: () => false, lost: () => false, alone: async () => its.alone } }
  return { doc, its, model, still }
}
const HOLDS: Record<string, (w: ReturnType<typeof leased>, lease: Date | undefined, everyMs?: number) => { (): Promise<unknown>; held: Held }> = {
  keepLease: (w, lease, everyMs) => keepLease(w.model, 'id', everyMs, { ...w.still, lease }),
  holdLease: (w, lease, everyMs) => holdLease(w.model, { _id: 'id' }, lease!, everyMs, w.still),
}

describe('a lease that is kept, and what is asked for it once it is late (#1617)', () => {
  const now = () => new Date(Date.now() + LEASE_MS)
  for (const [name, hold] of Object.entries(HOLDS)) {
    it(`${name}: a renewal that landed counts, so a print slower than any lease asks nothing`, async () => {
      const lease = now()
      const w = leased(lease)
      const stop = hold(w, lease, 10)
      for (let i = 0; i < 4; i++) { await Bun.sleep(40); steady(STOOD_STILL_MS - 5_000) }
      await Bun.sleep(40)
      expect([await stop.held.stoodStill(), w.its.asked]).toEqual([false, 0])
      await stop()
    })
    it(`${name}: one that failed does not, nor one that found another's lease: it asks, and hears no answer or a no`, async () => {
      for (const how of ['away', 'taken'] as const) {
        const lease = now()
        const w = leased(lease)
        if (how === 'away') w.its.away = true
        else { w.doc.leaseUntil = undefined; w.doc.attempt = 2 }
        const stop = hold(w, lease, 10)
        await Bun.sleep(40)
        steady(STOOD_STILL_MS - 5_000)
        await Bun.sleep(40)
        steady(10_000)
        expect([how, stop.held.late(), await stop.held.stoodStill(), w.its.asked]).toEqual([how, true, true, 1])
        await stop()
      }
    })
    it(`${name}: a renewal counts from its sending`, async () => {
      const lease = now()
      const w = leased(lease)
      const update = w.model.updateOne
      // Each answer comes 60 s after it was asked for.
      w.model.updateOne = (...a: any[]) => { const q = update(...a); return { exec: async () => { const r = await q.exec(); steady(60_000); return r } } }
      const stop = hold(w, lease, name === 'keepLease' ? undefined : 10)
      await Bun.sleep(name === 'keepLease' ? 20 : 15)
      const ended = stop()
      await ended
      steady(45_000)
      expect(stop.held.late()).toBe(true)
    })
    it(`${name}: the database was away, and nobody took anything: still its own, renewed, and it goes on`, async () => {
      const lease = now()
      const w = leased(lease)
      w.its.away = true
      const stop = hold(w, lease)
      await Bun.sleep(5)
      steady(LEASE_MS); wall(LEASE_MS)
      w.its.away = false
      expect([await stop.held.stoodStill(), w.its.asked, +w.doc.leaseUntil > Date.now() + LEASE_MS - 5_000]).toEqual([false, 1, true])
      await stop()
    })
    it(`${name}: a renewal whose answer was lost landed all the same: that lease is its own too`, async () => {
      const lease = now()
      const w = leased(lease)
      w.its.lose = true
      const stop = hold(w, lease, 10)
      await until(() => +w.doc.leaseUntil !== +lease)
      w.its.lose = false
      const one = stop()
      steady(LEASE_MS)
      expect(await stop.held.stoodStill()).toBe(false)
      await one
    })
    it(`${name}: the lease or the attempt is another's, or another had the device: lost`, async () => {
      for (const whose of ['lease', 'attempt', 'device'] as const) {
        const lease = now()
        const w = leased(lease)
        const stop = hold(w, lease)
        await Bun.sleep(5)
        if (whose === 'lease') w.doc.leaseUntil = new Date(Date.now() + 77_777)
        if (whose === 'attempt') w.doc.attempt = 2
        if (whose === 'device') w.its.alone = false
        steady(LEASE_MS)
        expect([whose, await stop.held.stoodStill()]).toEqual([whose, true])
        await stop()
      }
    })
  }
  it('a document that never had a lease is asked about by its attempt, and gets none', async () => {
    for (const attempt of [1, 2]) {
      const w = leased(undefined)
      w.doc.attempt = attempt
      const stop = keepLease(w.model, 'id', undefined, { ...w.still, lease: undefined })
      await Bun.sleep(5)
      steady(LEASE_MS)
      expect([await stop.held.stoodStill(), w.doc.leaseUntil]).toEqual([attempt === 2, undefined])
      await stop()
    }
  })
  it('a renewal waits for the question, and does not change the lease it asks about', async () => {
    const lease = now()
    const w = leased(lease)
    const update = w.model.updateOne
    let open = 0, most = 0
    w.model.updateOne = (...a: any[]) => ({ exec: async () => { most = Math.max(most, ++open); await Bun.sleep(30); open--; return update(...a).exec() } })
    const stop = keepLease(w.model, 'id', 5, { ...w.still, lease })
    steady(LEASE_MS)
    expect([await stop.held.stoodStill(), most]).toEqual([false, 1])
    await stop()
  })
})

describe('the turn asks it (#1617)', () => {
  // `printsNothing`: in a whole run the API has installed what refuses a turn, which reads a database this file has none of.
  it('of what runs in it, of a turn inside it, and of nothing once it is over', async () => {
    let late = false
    const said: boolean[] = []
    await deviceTurn('look-1', async () => {
      said.push(await runStoodStill())
      late = true
      said.push(await runStoodStill(), await deviceTurn('look-1', runStoodStill), await lookingAnew(undefined, runStoodStill))
      const e: any = await captureRejection(assertNotStoodStill())
      expect(e.code).toBe('run_stood_still')
    }, { held: lostWhen(() => late), printsNothing: true })
    expect([...said, await runStoodStill()]).toEqual([false, true, true, false, false])
    // And a turn within one that holds nothing.
    expect(await deviceTurn('look-1', () => deviceTurn('look-1', runStoodStill, { held: LOST }), { printsNothing: true })).toBe(true)
    // Nor does a turn within one forget what the outer one holds.
    expect(await deviceTurn('look-1', () => deviceTurn('look-1', runStoodStill, { held: HELD }), { held: LOST, printsNothing: true })).toBe(true)
  })
  it('a print says how far it was sent, not how far it wanted to go', async () => {
    let late = true
    const at = async (stop: string) => (await captureRejection(whileHeld(lostWhen(() => late), () => stagedPrint(async reached => {
      for (const s of ['lines', 'paying', 'closing'] as const) { if (stop === s) late = true; await reached(s) }
    }))) as any).printStage
    expect(await at('never opened')).toBe('refused')
    late = false
    expect(await at('lines')).toBe('opening')
    late = false
    expect(await at('paying')).toBe('lines')
    late = false
    expect(await at('closing')).toBe('paying')
  })
})

describe('what a run that stood still does with what it left (#1617)', () => {
  const begun = { register: { fiscal: { attemptedAt: new Date() } } }
  const printer = (over: Record<string, unknown>, alone: boolean) => {
    const did: string[] = []
    const p: any = {
      stoodStill: async () => true, afterStandingStill: (_: unknown, run: (a: boolean) => unknown) => run(alone),
      abandonReceipt: async () => { did.push('abandon'); return over.voids ? 'voided' : 'finished' }, abandonText: async () => { did.push('close text') }, ...over,
    }
    return { p, did }
  }
  const judge = async (over: Record<string, unknown>, alone: boolean, stage: any, left: { now?: number; open?: boolean } = {}) => {
    const { p, did } = printer(over, alone)
    const { verdict, look } = await judgeLeft(p, begun, 100, stage, async () => left)
    return [verdict, did, !!look]
  }
  it('what may be open is said to be its own only where nobody else had the device', async () => {
    const said = async (alone: boolean) => (await judgeLeft(printer({}, alone).p, begun, 100, 'lines', async () => ({ open: true }))).look
    expect(await said(true)).toMatch(/look at it, and void it there if it is\.$/)
    expect(await said(false)).toMatch(/another till may have used the device since.*look first whose it is/)
  })
  it('a number it did not come to read is read only where it is its own, and otherwise said to be missing', async () => {
    const read = async (alone: boolean, last: number | undefined, over: Record<string, unknown> = {}, before: number | null = 100, had = 'unknown') => {
      const [number, look] = await numberLeft(printer({ lastReceiptNumber: async () => last, ...over }, alone).p, begun, before ?? undefined, had)
      return [number, !!look]
    }
    expect(await read(true, 101)).toEqual(['0000101', false])
    expect(await read(false, 101)).toEqual([undefined, true])
    // Something else moved the counter, or nobody knows where it stood.
    expect(await read(true, 102)).toEqual([undefined, true])
    expect(await read(true, 101, {}, null)).toEqual([undefined, true])
    expect(await read(true, undefined, { lastReceiptNumber: async () => { throw new Error('no answer') } })).toEqual([undefined, true])
    // One that was read stands, and a run that is on time says nothing: a Tremol never has one.
    expect(await read(true, 999, {}, 100, '0000101')).toEqual(['0000101', false])
    expect(await read(true, 101, { stoodStill: async () => false })).toEqual([undefined, false])
  })
  it('a driver that voids: its own is voided, and another\'s is not touched', async () => {
    const eltrade = { voids: true }
    expect(await judge(eltrade, true, 'lines', { now: 100, open: false })).toEqual(['failed', ['abandon'], false])
    expect(await judge(eltrade, false, 'lines', { now: 100, open: true })).toEqual(['failed', [], true])
    expect(await judge(eltrade, false, 'lines', { now: 101, open: false })).toEqual(['failed', [], false])
    expect(await judge(eltrade, false, 'paying', { now: 100, open: false })).toEqual(['failed', [], false])
    // ⚠ The counter another till moved is never this one's receipt.
    expect(await judge(eltrade, false, 'paying', { now: 101, open: false })).toEqual(['unknown', [], false])
    expect(await judge(eltrade, false, 'closing', {})).toEqual(['unknown', [], true])
  })
  it('a driver that cannot void closes nothing, whoever had the device: a receipt it closed would be real', async () => {
    for (const alone of [true, false]) {
      expect(await judge({}, alone, 'refused')).toEqual(['failed', [], true])
      expect(await judge({}, alone, 'opening')).toEqual(['failed', [], true])
      expect(await judge({}, alone, 'paying')).toEqual(['unknown', [], true])
    }
    expect(await judge({}, true, 'lines')).toEqual(['failed', [], true])
    expect(await judge({}, false, 'lines')).toEqual(['unknown', [], true])
  })
  it('a run that is on time abandons as it always did', async () => {
    const { p, did } = printer({ stoodStill: async () => false }, false)
    expect(await judgeLeft(p, begun, 100, 'lines', async () => ({}))).toMatchObject({ verdict: 'unknown', late: false })
    await leaveText(p, begun)
    expect(did).toEqual(['abandon', 'close text'])
  })
  it('a slip is closed only where it is its own', async () => {
    for (const alone of [true, false]) {
      const { p, did } = printer({}, alone)
      await leaveText(p, begun)
      expect(did).toEqual(alone ? ['close text'] : [])
    }
  })
})
