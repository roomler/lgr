/**
 * FR-20.134 (#1281, step 4): when the sale page asks whether its printer is connected (`web/.../pos/device-reads.ts`), on
 * a clock of the test's own. `PosTerminalView.vue` is the page, whose one read is a stand-in here.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createDeviceReads, type DeviceSeen } from '../../../web/src/modules/invoicing/pos/device-reads'

let clock = 0
let timers: Array<{ id: number; at: number; go: () => void }> = []
let ids = 0
/** Each read: when it was asked, and whether its failure is to be said. */
let asked: Array<{ at: number; quiet: boolean }> = []
let seen: () => DeviceSeen | Promise<DeviceSeen>
let reads: ReturnType<typeof createDeviceReads>
let signals: AbortSignal[] = []

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
/** The clock goes on by `ms`, each timer at its moment. */
async function pass(ms: number) {
  const end = clock + ms
  for (;;) {
    const next = timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0]
    if (!next) break
    timers = timers.filter(t => t !== next)
    clock = next.at
    next.go()
    await settle()
  }
  clock = end
  await settle()
}
/** The moments of the reads since the last look, counted from `from`. */
const since = (from: number) => asked.splice(0).map(a => a.at - from)

beforeEach(() => {
  clock = 0
  timers = []
  asked = []
  signals = []
  seen = () => 'here'
  reads = createDeviceReads({
    now: () => clock,
    after: (ms, go) => { const id = ++ids; timers.push({ id, at: clock + ms, go }); return id },
    cancel: (id) => { timers = timers.filter(t => t.id !== id) },
    read: async (quiet, givenUp) => { asked.push({ at: clock, quiet }); signals.push(givenUp); return seen() },
  })
  reads.start()
})
afterEach(() => reads.stop())

describe('the reads of the till\'s printer', () => {
  it('every 15 seconds while it is there, or while the warehouse has none', async () => {
    await pass(60_000)
    expect(since(0)).toEqual([15_000, 30_000, 45_000, 60_000])
    seen = () => 'none'
    await pass(60_000)
    expect(since(60_000)).toEqual([15_000, 30_000, 45_000, 60_000])
  })

  it('every 2 seconds once a read finds it away, and every 15 again once it is back', async () => {
    seen = () => 'away'
    await pass(21_500)
    expect(since(0)).toEqual([15_000, 17_000, 19_000, 21_000])
    seen = () => 'here'
    await pass(31_500) // seen at 23 s: 1.5 s after it came back
    expect(since(0)).toEqual([23_000, 38_000, 53_000])
  })

  it('for a minute at most, however long it stays away: 30 reads more, and then every 15', async () => {
    seen = () => 'away'
    await pass(15_000)
    since(0)
    await pass(60_000)
    expect(since(15_000)).toEqual(Array.from({ length: 30 }, (_, i) => (i + 1) * 2000))
    await pass(10 * 60_000)
    const later = since(75_000)
    expect(later).toEqual(Array.from({ length: 40 }, (_, i) => (i + 1) * 15_000))
  })

  it('a printer that comes and goes again gets its minute again', async () => {
    seen = () => 'away'
    await pass(15_000 + 60_000 + 60_000)
    seen = () => 'here'
    await pass(15_000)
    seen = () => 'away'
    await pass(15_000)
    since(0)
    await pass(6000)
    expect(since(165_000)).toEqual([2000, 4000, 6000])
  })

  it('a sale refused for it asks at once, and begins the minute though it was away for long', async () => {
    seen = () => 'away'
    await pass(5 * 60_000)
    since(0)
    void reads.refused()
    await settle()
    await pass(4000)
    expect(since(300_000)).toEqual([0, 2000, 4000])
  })

  it('a sale refused for a printer that the next read finds there ends the hurry', async () => {
    void reads.refused()
    await settle()
    await pass(15_000)
    expect(since(0)).toEqual([0, 15_000])
  })
})

describe('one read at a time', () => {
  it('a read that waits, as in the hold, is not asked again beside itself', async () => {
    seen = () => 'away'
    await pass(15_000)
    let answer!: (s: DeviceSeen) => void
    seen = () => new Promise<DeviceSeen>((r) => { answer = r })
    await pass(2000)
    since(0)
    await pass(20_000)
    expect(asked).toEqual([])
    seen = () => 'here'
    answer('away')
    await settle()
    await pass(2000)
    expect(asked).toHaveLength(1)
  })

  it('what is asked meanwhile is read after it, once, so an older answer never stands last', async () => {
    let answer!: (s: DeviceSeen) => void
    seen = () => new Promise<DeviceSeen>((r) => { answer = r })
    void reads.look()
    await settle()
    let told = 0
    void reads.look().then(() => told++)
    void reads.look().then(() => told++)
    await settle()
    expect([asked.length, told]).toEqual([1, 0])
    seen = () => 'here'
    answer('away')
    await settle()
    expect([asked.length, told]).toEqual([2, 2])
    // The last answer: there. So no hurry.
    since(0)
    await pass(14_000)
    expect(asked).toEqual([])
  })
})

describe('a read that never ends', () => {
  it('is given up on after 45 seconds, and the next goes with the clock\'s next turn', async () => {
    seen = () => new Promise(() => {})
    await pass(15_000)
    expect(since(0)).toEqual([15_000])
    await pass(44_000)
    expect([asked.length, signals[0].aborted]).toEqual([0, false])
    seen = () => 'here'
    await pass(1000)
    expect(signals[0].aborted).toBe(true)
    await pass(30_000)
    expect(since(0)).toEqual([60_000, 75_000, 90_000])
  })

  it('and whoever asks meanwhile has an answer then, not after it for ever', async () => {
    seen = () => new Promise(() => {})
    void reads.look()
    await settle()
    let told = 0
    void reads.look().then(() => told++)
    seen = () => 'here'
    await pass(45_000)
    // The hung one, the one asked for, and the 15 seconds' own.
    expect([asked.length, told]).toEqual([3, 1])
  })

  it('one that answered leaves no deadline behind', async () => {
    await pass(15_000)
    expect(signals[0].aborted).toBe(false)
    await pass(60_000)
    expect(signals[0].aborted).toBe(false)
  })
})

describe('a read that fails', () => {
  it('changes nothing it knew, and is said once in the hurry, then with each read of the 15 seconds', async () => {
    seen = () => 'away'
    await pass(15_000)
    asked = []
    seen = () => { throw new Error('no answer') }
    await pass(6000)
    expect(asked.map(a => a.quiet)).toEqual([false, true, true])
    seen = () => 'away'
    await pass(2000)
    asked = []
    seen = () => { throw new Error('no answer') }
    await pass(4000)
    // It answered in between, so this failure is new.
    expect(asked.map(a => a.quiet)).toEqual([false, true])
    await pass(60_000)
    asked = []
    await pass(30_000)
    expect(asked.map(a => a.quiet)).toEqual([false, false])
  })

  it('one that was not asked (the tab is hidden) leaves the pace as it is', async () => {
    seen = () => 'not asked'
    await pass(30_000)
    expect(since(0)).toEqual([15_000, 30_000])
    // In the minute too: a tab hidden for a moment is no word that the printer is back.
    seen = () => 'away'
    await pass(15_000)
    since(0)
    seen = () => 'not asked'
    await pass(4000)
    expect(since(45_000)).toEqual([2000, 4000])
  })
})

it('a page that is gone asks nothing more, an answer that lands after it included', async () => {
  let answer!: (s: DeviceSeen) => void
  seen = () => new Promise<DeviceSeen>((r) => { answer = r })
  await pass(15_000)
  void reads.look()
  reads.stop()
  answer('away')
  await settle()
  await pass(60_000)
  expect(asked).toHaveLength(1)
})
