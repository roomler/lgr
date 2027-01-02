import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  ASKING_WAIT_MS, TILL_SHUT_WORDS, deviceTurn, documentOnItsWay, refusedByShell, setTurnRefusal, throughTill, whileHeld, type Refused,
} from 'fiscal/device-turn'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { WebSocketFiscalPrinter } from 'fiscal/ws-fiscal-printer'
import { WsTremolFiscalPrinter } from 'fiscal/ws-tremol-printer'
import { captureRejection } from '../helpers/capture-rejection'

/**
 * #1845: a command LGR Desktop 0.1.18 refused, because it had not heard yet that its question is over, goes out again until the
 * shell takes it: for a document its door let through, in its turn, 20 s at most, and after no other failure. With the hub's own
 * record and documents: `integration/till-turn-gap.flow.test.ts`.
 */

let word: () => Refused | null = () => null
let was: ReturnType<typeof setTurnRefusal> = null
beforeAll(() => { was = setTurnRefusal(async () => word()) })
afterAll(() => { setTurnRefusal(was) })

/** A line that refuses its first `times` frames as a shut shell does, and is then gone. */
const shell = (times: number) => {
  const sent: string[] = []
  return { sent, line: async (frame: Buffer) => { sent.push(frame.toString('hex')); throw new Error(sent.length <= times ? TILL_SHUT_WORDS : 'Fiscal bridge disconnected') } }
}
const DRIVERS = {
  EltradeFiscalPrinter: (line: any) => new EltradeFiscalPrinter(line, 'shut'),
  WebSocketFiscalPrinter: (line: any) => new WebSocketFiscalPrinter(line, 'shut'),
  WsTremolFiscalPrinter: (line: any) => new WsTremolFiscalPrinter(line, 'shut'),
}
/** In the turn of a document its door let through. */
async function printing<T>(run: () => Promise<T>, opts: Parameters<typeof deviceTurn>[2] = {}): Promise<T> {
  const over = documentOnItsWay('shut')
  try { return await deviceTurn('shut', run, opts) } finally { over() }
}

describe('a command the till\'s shell refused for its update (#1845)', () => {
  for (const [name, make] of Object.entries(DRIVERS)) {
    it(`${name}: the same frame goes out until the shell takes it, and not after another failure`, async () => {
      const { sent, line } = shell(5)
      const e: any = await captureRejection(printing(() => make(line).openFiscalReceipt('0001', 'Каса', 'ED123456-0001-0000001')))
      expect([e.message.includes('disconnected'), sent.length, new Set(sent).size]).toEqual([true, 6, 1])
    })
    it(`${name}: with no document on its way, or outside a turn, it is answered at once`, async () => {
      for (const run of [(f: () => Promise<any>) => deviceTurn('shut', f), async (f: () => Promise<any>) => { const over = documentOnItsWay('shut'); try { return await f() } finally { over() } }]) {
        const { sent, line } = shell(99)
        const status = await run(() => make(line).getStatus())
        // Eltrade asks three times by itself, as it did. A wait would go on for all 99.
        expect([status.errors[0].includes(TILL_SHUT_WORDS), sent.length <= 3]).toEqual([true, true])
      }
    })
  }

  it('only its own words: any other failure is told as it is, once', async () => {
    for (const words of ['Serial read timeout', `${TILL_SHUT_WORDS} `, 'till_updating', '']) {
      let asked = 0
      const e: any = await captureRejection(printing(throughTill('shut', async () => { asked++; throw new Error(words) })))
      expect([e.message, asked]).toEqual([words, 1])
    }
  })

  it('under a yes that was said, a record that cannot be read, and past its 20 s, the shell\'s own refusal is told', async () => {
    const outcome = async (then: () => Refused | null) => {
      let asked = 0
      const began = performance.now()
      const e: any = await captureRejection(printing(throughTill('shut', async () => { asked++; word = then; throw new Error(TILL_SHUT_WORDS) })))
      word = () => null
      return [e.message === TILL_SHUT_WORDS, e.code, asked, performance.now() - began]
    }
    expect((await outcome(() => 'a-yes')).slice(0, 3)).toEqual([true, undefined, 1])
    expect((await outcome(() => { throw new Error('the database is away') })).slice(0, 3)).toEqual([true, undefined, 1])
    const real = performance.now
    try {
      let on = 0
      performance.now = () => real.call(performance) + on
      expect((await outcome(() => { on += ASKING_WAIT_MS / 4; return null })).slice(0, 3)).toEqual([true, undefined, 5])
    } finally { performance.now = real }
  })

  it('a run that stood still in the wait sends nothing more', async () => {
    let asked = 0
    const held = { late: () => asked > 0, stoodStill: async () => asked > 0 }
    const e: any = await captureRejection(printing(() => whileHeld(held, throughTill('shut', async () => { asked++; throw new Error(TILL_SHUT_WORDS) }))))
    expect([e.code, asked]).toEqual(['run_stood_still', 1])
  })

  it('whether the last command was refused so is the turn\'s own to say', async () => {
    const ask = (words?: string) => throughTill('shut', async () => { if (words) throw new Error(words) })().catch(() => {})
    await deviceTurn('shut', async () => {
      await ask(TILL_SHUT_WORDS)
      expect(refusedByShell('shut')).toBe(true)
      await ask()
      expect(refusedByShell('shut')).toBe(false)
      await ask(TILL_SHUT_WORDS)
      await ask('Serial read timeout')
      expect(refusedByShell('shut')).toBe(false)
      await ask(TILL_SHUT_WORDS)
    })
    expect(refusedByShell('shut')).toBe(false)
    await deviceTurn('shut', async () => expect(refusedByShell('shut')).toBe(false))
  })
})
