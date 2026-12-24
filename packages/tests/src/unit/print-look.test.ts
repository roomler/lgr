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
import { LEASE_MS, STOOD_STILL_MS, keepLease, leaseClock } from 'services/biz/hot-path-key'
import { judgeLeft, leaveText } from 'services/biz/cash-register/stood-still'
import { captureRejection } from '../helpers/capture-rejection'

/**
 * #1617: a run whose process stood still sends its printer nothing more. The look is one function, taken where a frame leaves
 * a driver, and what it asks is two clocks. The runs themselves, in two processes: `till-late-command.flow.test.ts`.
 */

const SRC = join(import.meta.dir, '..', '..', '..', 'fiscal', 'src')
const real = { now: Date.now, steady: performance.now }
afterEach(() => { Date.now = real.now; performance.now = real.steady })
/** Both clocks, or one of them, go on by `ms`. */
const wall = (ms: number) => { const was = Date.now; Date.now = () => was() + ms }
const steady = (ms: number) => { const was = performance.now.bind(performance); performance.now = () => was() + ms }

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
      await captureRejection(whileHeld(() => false, p.print))
      expect(sent.length).toBeGreaterThan(0)

      sent.length = 0
      const e: any = await captureRejection(whileHeld(() => true, p.print))
      expect([e.code, sent.length]).toEqual(['run_stood_still', 0])
      expect(await whileHeld(() => true, p.status)).toMatchObject({ connected: false })
      expect(sent).toEqual([])
      // Where nothing is held there is nothing to be late for: a Z, a report, a status read.
      await captureRejection(p.print())
      expect(sent.length).toBeGreaterThan(0)
    })
  }

  it('a frame Eltrade repeats is looked at again', async () => {
    let sent = 0
    const p = new EltradeFiscalPrinter((async () => { sent++; throw new Error('Serial read timeout') }) as any, 'look')
    await whileHeld(() => sent > 0, () => p.getStatus())
    expect(sent).toBe(1)
  })
})

describe('the clock of what a run holds (#1617)', () => {
  it('is late by either clock, and stays late', () => {
    for (const jump of [wall, steady]) {
      const clock = leaseClock()
      jump(STOOD_STILL_MS - 5_000)
      expect(clock.stoodStill()).toBe(false)
      jump(10_000)
      expect(clock.stoodStill()).toBe(true)
      jump(-LEASE_MS)
      expect(clock.stoodStill()).toBe(true)
      Date.now = real.now; performance.now = real.steady
    }
  })
  it('a wall clock set back hides nothing from the steady one', () => {
    const clock = leaseClock()
    wall(-3_600_000)
    expect(clock.stoodStill()).toBe(false)
    steady(LEASE_MS)
    expect(clock.stoodStill()).toBe(true)
  })
  it('a renewal counts from when it was sent, once it landed, and never one that landed too late', () => {
    const clock = leaseClock()
    steady(60_000)
    const landed = clock.renewing()
    steady(30_000)
    landed()
    steady(60_000)
    expect(clock.stoodStill()).toBe(false)
    const late = clock.renewing()
    steady(60_000)
    late()
    expect(clock.stoodStill()).toBe(true)
  })
  it('a lease that lapsed under its run is renewed only while nobody has it, and its run stays late', async () => {
    const asked: any[] = []
    const model: any = { updateOne: (f: any) => { asked.push(f.leaseUntil); return { exec: async () => ({ matchedCount: 1 }) } } }
    const stop = keepLease(model, 'id', 15)
    await Bun.sleep(5)
    expect([asked, stop.stoodStill()]).toEqual([[{ $exists: true }], false])
    steady(LEASE_MS + 1_000)
    await Bun.sleep(40)
    await stop()
    expect(asked.at(-1)).toEqual({ $lt: expect.any(Date) })
    expect(stop.stoodStill()).toBe(true)
  })
})

describe('the turn asks it (#1617)', () => {
  // `printsNothing`: in a whole run the API has installed what refuses a turn, which reads a database this file has none of.
  it('of what runs in it, of a turn inside it, and of nothing once it is over', async () => {
    let late = false
    const said: boolean[] = []
    await deviceTurn('look-1', async () => {
      said.push(runStoodStill())
      late = true
      said.push(runStoodStill(), await deviceTurn('look-1', async () => runStoodStill()), await lookingAnew(async () => runStoodStill()))
      const e: any = await captureRejection((async () => assertNotStoodStill())())
      expect(e.code).toBe('run_stood_still')
    }, { stoodStill: () => late, printsNothing: true })
    expect([...said, runStoodStill()]).toEqual([false, true, true, false, false])
    // And a turn within one that holds nothing.
    expect(await deviceTurn('look-1', () => deviceTurn('look-1', async () => runStoodStill(), { stoodStill: () => true }), { printsNothing: true })).toBe(true)
  })
  it('a print says how far it was sent, not how far it wanted to go', async () => {
    let late = true
    const at = async (stop: string) => (await captureRejection(whileHeld(() => late, () => stagedPrint(async reached => {
      for (const s of ['lines', 'paying', 'closing'] as const) { if (stop === s) late = true; reached(s) }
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
      stoodStill: () => true, afterStandingStill: (_: Date, run: (a: boolean) => unknown) => run(alone),
      abandonReceipt: async () => { did.push('abandon'); return over.voids ? 'voided' : 'finished' }, abandonText: async () => { did.push('close text') }, ...over,
    }
    return { p, did }
  }
  const judge = async (over: Record<string, unknown>, alone: boolean, stage: any, left: { now?: number; open?: boolean } = {}) => {
    const { p, did } = printer(over, alone)
    const { verdict, look } = await judgeLeft(p, begun, 100, stage, async () => left)
    return [verdict, did, !!look]
  }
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
    const { p, did } = printer({ stoodStill: () => false }, false)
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
