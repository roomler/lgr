import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { captureRejection } from '../helpers/capture-rejection'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { buildIslFrame } from 'fiscal/isl-frame'

/**
 * #1525: `scripts/eltrade-memory-check.html`, which a shop runs on its real, fiscalized printer. Its own script, taken out
 * of the page, against the simulated device. ⚠ What matters most is what it can NOT send.
 */

const PAGE = readFileSync(join(import.meta.dir, '../../../../scripts/eltrade-memory-check.html'), 'utf8')
const CORE = /<script id="core">([\s\S]*?)<\/script>/.exec(PAGE)![1]!
const { READS, buildFrame, runCheck } = new Function(`${CORE}; return { READS, buildFrame, runCheck }`)() as {
  READS: Record<number, string>
  buildFrame: (seq: number, cmd: number) => Uint8Array
  runCheck: (io: Record<string, unknown>) => Promise<string>
}

/** The check, with a person who turns the device off and on when told to. `bootMs`: how long it stays silent once on. */
async function check(sim: EltradeSimulator, bootMs = 4000, keepsSeq = false) {
  let clock = Date.parse('2026-12-23T03:00:00Z')
  const sent: number[] = []
  const steps: string[] = []
  let upAt = 0
  const report = await runCheck({
    exchange: async (frame: Uint8Array, ms: number) => {
      sent.push(frame[3]!)
      if (clock < upAt) { clock += ms; return new Uint8Array() }
      clock += 40
      return sim.exchange(frame).catch(() => { clock += ms; return new Uint8Array() })
    },
    person: async (step: string) => {
      steps.push(step)
      if (step === 'off') { if (!keepsSeq) sim.powerCycle(); upAt = Infinity } else upAt = clock + bootMs
    },
    say: () => {},
    now: () => clock,
    sleep: async (ms: number) => { clock += ms },
  })
  return { report, sent, steps }
}

const untouched = (sim: EltradeSimulator) =>
  [sim.receipts.length, sim.reports.length, sim.nonFiscalLines.length, sim.serviceSlips.length, sim.lastDocNumber, sim.closure]

describe('the page that asks an Eltrade what it keeps over a power cut (#1525)', () => {
  it('can build three frames, all reads, and no other command there is', () => {
    expect(READS).toEqual({ 0x3E: '', 0x4A: 'X', 0x4C: 'T' })
    expect(Object.isFrozen(READS)).toBe(true)
    const built: number[] = []
    for (let cmd = 0; cmd <= 0xFF; cmd++) {
      try { buildFrame(0x20, cmd); built.push(cmd) } catch { /* refused */ }
    }
    expect(built).toEqual([0x3E, 0x4A, 0x4C])
    for (const cmd of built) expect([...buildFrame(0x33, cmd)]).toEqual([...buildIslFrame(0x33, cmd, Uint8Array.from([...READS[cmd]!].map(c => c.charCodeAt(0))))])
    // One place writes to the port, and what it writes is what `runCheck` hands it.
    expect(PAGE.match(/\.write\(/g)).toHaveLength(1)
    expect(CORE.match(/exchange\(/g)).toHaveLength(2) // its mention in words, and the call
    expect(CORE).toContain('await exchange(buildFrame(under, cmd), SILENCE_MS)')
  })

  it('on a device as the protocol has it: the SEQ is replayed, lost with the power, and 4Ch is known', async () => {
    const sim = new EltradeSimulator()
    const before = untouched(sim)
    const { report, sent, steps } = await check(sim)
    expect(report).toContain('=> 1. A repeated SEQ is replayed, whatever the command.')
    expect(report).toContain('=> 2. The SEQ does NOT outlive the power, as LGR assumes.')
    expect(report).toContain('=> 3. 4Ch is answered with four fields.')
    expect(report).toMatch(/it answered [4-7]\.\d s after the button/)
    expect(report).toContain('DONE.')
    expect(steps).toEqual(['off', 'on'])
    expect([...new Set(sent)].sort()).toEqual([0x3E, 0x4A, 0x4C])
    expect(untouched(sim)).toEqual(before)
  })

  it('on the other devices there may be', async () => {
    expect((await check(new EltradeSimulator(), 4000, true)).report).toContain('=> 2. The SEQ OUTLIVES the power.')
    const narrow = new EltradeSimulator()
    narrow.replaysSameCommandOnly = true
    const said = (await check(narrow)).report
    expect(said).toContain('=> 1. A repeated SEQ is NOT replayed')
    expect(said).toContain('=> 2. Says nothing')
    const without = new EltradeSimulator()
    without.refuse4C = true
    expect((await check(without)).report).toContain('=> 3. 4Ch is NOT known')
  })

  it('a receipt open, fiscal or not: it stops at the first answer', async () => {
    for (const open of [(s: EltradeSimulator) => { s.nonFiscalOpen = true }, (s: EltradeSimulator) => { s.receipt = { kind: 'fiscal', header: [], sales: [], texts: [], payments: [], total: 0, paid: 0 } }]) {
      const sim = new EltradeSimulator()
      open(sim)
      const { report, sent, steps } = await check(sim)
      expect(report).toContain('STOPPED: a receipt is open')
      expect(sent).toEqual([0x4A])
      expect(steps).toEqual([])
    }
  })

  it('a first SEQ the printer saw last is a replay, never taken for its status', async () => {
    const sim = new EltradeSimulator()
    // The page's first SEQ, from its clock: what the last program asked under it was the clock.
    const first = 0x20 + ((Math.floor(Date.parse('2026-12-23T03:00:00Z') / 1000) % 0x60) + 1)
    await sim.exchange(buildIslFrame(first, 0x3E, new Uint8Array()))
    sim.nonFiscalOpen = true
    expect((await check(sim)).report).toContain('STOPPED: a receipt is open')
  })

  it('a printer that never answers, or never comes back, ends the check and says so', async () => {
    const off = new EltradeSimulator()
    off.silent = true
    expect((await check(off)).report).toContain('STOPPED: the printer does not answer.')
    expect((await check(new EltradeSimulator(), 10 * 60_000)).report).toContain('did not come back in 90 s')
    expect((await captureRejection(Promise.resolve().then(() => buildFrame(0x20, 0x45))) as Error).message).toContain('only 3Eh, 4Ah and 4Ch')
  })
})
