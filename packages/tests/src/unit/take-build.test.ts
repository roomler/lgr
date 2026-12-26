/**
 * FR-20.129 (#1293): when the sale page takes the build served by itself (`web/.../pos/take-build.ts`), on a clock of the
 * test's own. The hub is a stand-in that keeps what it said; `integration/page-reload.flow.test.ts` and the two-process
 * lane hold the real one, and `fiscal-bridge-reload.test.ts` the page's real bridge.
 */
import { beforeEach, describe, expect, it } from 'bun:test'
import {
  CARRY_MS, COUNTS_MS, HUB_YES_MS, LOAD_MS, QUIET_MS, SETTLED_MS, YES_GOOD_MS, createBuildTaker, mayLoad, withLoad, type Load, type TakeBuildEnv,
} from '../../../web/src/modules/invoicing/pos/take-build'

let clock = 0
let wallAhead = 0
let sleepers: Array<{ at: number; go: () => void }> = []
let log: string[] = []
let world: {
  other: { build: string; since: number } | null
  served: () => string | null
  page: string | null
  inHand: boolean
  loading: boolean
  holds: 'none' | 'held' | 'unsure'
  link: object | null
  carrying: boolean
  answer: () => Promise<'yes' | 'no' | 'unknown'>
  heard: () => 'heard' | 'refused' | 'unknown'
  mine: string
  made: Load[]
  storage: boolean
  full: boolean
  alone: boolean
}
let taker: ReturnType<typeof createBuildTaker>
let names = 0

const env: TakeBuildEnv = {
  now: () => clock,
  wall: () => clock + wallAhead,
  sleep: ms => new Promise(go => { sleepers.push({ at: clock + ms, go }) }),
  other: () => world.other,
  servedNow: async () => world.served(),
  pageServedNow: async () => world.page,
  inHand: () => world.inHand,
  loading: () => world.loading,
  bridge: {
    holds: async () => world.holds,
    link: () => world.link,
    carrying: () => world.carrying,
    shut: () => { log.push('shut') },
    openAgain: () => { log.push('open') },
  },
  name: () => `question-${++names}`,
  ask: async (name) => { log.push(`ask ${name}`); return world.answer() },
  giveBack: async (name) => { const h = world.heard(); log.push(`back ${name} ${h}`); return h },
  spent: build => !world.storage || !mayLoad(world.made, world.mine, build, clock + wallAhead),
  spend: (build) => { const kept = world.storage && !world.full; if (kept) world.made = withLoad(world.made, world.mine, build, clock + wallAhead); return kept },
  alone: () => world.alone,
  going: (is) => { log.push(is ? 'going' : 'staying') },
  reload: () => { log.push('reload') },
  callOff: () => { log.push('call off') },
}

const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
/** Time passes, in steps of `step`: the page's tick each second, and whoever sleeps. */
async function pass(ms: number, step = 1_000) {
  const until = clock + ms
  while (clock < until) {
    clock += step
    for (const s of sleepers.filter(x => x.at <= clock)) { sleepers.splice(sleepers.indexOf(s), 1); s.go() }
    if (clock % 1_000 === 0) taker.tick()
    await settle()
  }
}
const reloads = () => log.filter(l => l === 'reload').length

beforeEach(() => {
  clock = 1_000_000
  wallAhead = 0
  sleepers = []
  log = []
  names = 0
  world = {
    other: { build: 'next', since: clock }, served: () => 'next', page: 'next', inHand: false, loading: false,
    holds: 'none', link: {}, carrying: false, answer: async () => 'yes', heard: () => 'heard', mine: 'mine', made: [], storage: true, full: false, alone: true,
  }
  taker = createBuildTaker(env)
})
/** The other build has answered alone for long enough; this page has been quiet for nothing yet. */
const settled = () => { world.other = { build: 'next', since: clock - SETTLED_MS } }

describe('the sale page takes the build served between two sales (FR-20.129)', () => {
  it('after 2 minutes with an empty cart, and not a second sooner', async () => {
    settled()
    await pass(QUIET_MS - 1_000)
    expect(log).toEqual([])
    await pass(1_000)
    expect(log).toEqual(['going', 'reload'])
  })

  it('right after a sale is done', async () => {
    settled()
    world.inHand = true
    await pass(10_000)
    taker.saleDone()
    world.inHand = false
    await pass(1_000)
    expect(reloads()).toBe(1)
  })

  it('an older build too, as after a way back: the page asks only whether it is its own', async () => {
    world.other = { build: 'the-one-before', since: clock - SETTLED_MS }
    world.served = () => 'the-one-before'
    world.page = 'the-one-before'
    await pass(QUIET_MS)
    expect(reloads()).toBe(1)
  })

  it('never with its own build served', async () => {
    world.other = null
    await pass(10 * QUIET_MS)
    expect(log).toEqual([])
  })

  it('never with a sale in hand, however long; the 2 minutes begin once it is gone', async () => {
    settled()
    world.inHand = true
    await pass(10 * QUIET_MS)
    expect(log).toEqual([])
    world.inHand = false
    await pass(QUIET_MS - 1_000)
    expect(log).toEqual([])
    await pass(2_000)
    expect(reloads()).toBe(1)
  })

  it('a touch is no quiet moment: the 2 minutes begin again, and a sale done is not the last thing any more', async () => {
    settled()
    await pass(QUIET_MS - 2_000)
    taker.saleDone()
    taker.touched()
    await pass(QUIET_MS - 1_000)
    expect(log).toEqual([])
    await pass(1_000)
    expect(reloads()).toBe(1)
  })

  it('a cart begun while the page looks at the server stays: nothing is loaded over it', async () => {
    settled()
    let look: (v: string) => void = () => {}
    world.served = () => 'next'
    const slow = createBuildTaker({ ...env, pageServedNow: () => new Promise(r => { look = r }) })
    taker = slow
    await pass(QUIET_MS)
    world.inHand = true
    look('next')
    await pass(30_000)
    expect(log).toEqual([])
  })

  it('a touch while the page looks at the server puts it off, though it left nothing in hand', async () => {
    settled()
    let look: (v: string) => void = () => {}
    taker = createBuildTaker({ ...env, pageServedNow: () => new Promise(r => { look = r }) })
    await pass(QUIET_MS)
    taker.touched()
    look('next')
    await pass(30_000)
    expect(log).toEqual([])
  })

  it('a cart begun after a sale ends "right after a sale": once it is emptied the 2 minutes begin', async () => {
    settled()
    world.inHand = true
    taker.saleDone()
    await pass(10_000)
    world.inHand = false
    await pass(QUIET_MS - 1_000)
    expect(log).toEqual([])
    await pass(2_000)
    expect(reloads()).toBe(1)
  })

  it('while something is loading it waits 5 s for it, and then for the next quiet moment', async () => {
    settled()
    world.loading = true
    await pass(QUIET_MS + 10_000)
    expect(log).toEqual([])
    world.loading = false
    await pass(20_000)
    expect(log).toEqual([])
    await pass(QUIET_MS)
    expect(reloads()).toBe(1)
  })

  it('a view that is left loads nothing', async () => {
    settled()
    taker.leave()
    await pass(2 * QUIET_MS)
    expect(log).toEqual([])
  })
})

/** A build is served, and the page a load brings is of it, unless a cache still hands out another. */
async function serve(build: string, brings = build) {
  world.other = build === world.mine ? null : { build, since: clock }
  world.served = () => build
  world.page = build
  const before = reloads()
  taker = createBuildTaker(env)
  await pass(SETTLED_MS + QUIET_MS)
  const loaded = reloads() - before
  if (loaded) { world.mine = brings; sleepers = [] }
  return loaded
}

describe('the way back, and no loop (FR-20.129)', () => {
  it('two releases, and the way back to the first, which this tab took by itself before: taken', async () => {
    const seen: string[] = []
    for (const build of ['X', 'Y', 'X', 'X', 'Z', 'mine']) { await serve(build); seen.push(world.mine) }
    expect(seen).toEqual(['X', 'Y', 'X', 'X', 'Z', 'mine'])
    expect(reloads()).toBe(5)
  })

  it('a rollout that hangs, or two pods with two builds, each alone for minutes, for 11 hours: once each way', async () => {
    const end = clock + 11 * 60 * 60_000
    for (let i = 0; clock < end; i++) await serve(i % 2 ? 'mine' : 'next')
    expect({ loads: reloads(), page: world.mine }).toEqual({ loads: 2, page: 'mine' })
  })

  it('a cache that hands out the old page at each load: one load in 12 hours, and the next build has its own', async () => {
    await serve('next', 'mine')
    taker = createBuildTaker(env)
    await pass(11 * 60 * 60_000, 30_000)
    expect(reloads()).toBe(1)
    expect(await serve('the-one-after')).toBe(1)
  })

  it('the same two builds released and taken back again the next day: taken again', async () => {
    await serve('X')
    await serve('mine')
    expect(await serve('X')).toBe(0)
    wallAhead += COUNTS_MS
    expect(await serve('X')).toBe(1)
    expect(await serve('mine')).toBe(1)
  })

  it('a clock set back by days does not hold a build off for days', () => {
    const made = withLoad([], 'mine', 'X', 100 * COUNTS_MS)
    expect({ now: mayLoad(made, 'mine', 'X', 100 * COUNTS_MS), before: mayLoad(made, 'mine', 'X', COUNTS_MS) }).toEqual({ now: false, before: true })
  })

  it('what no longer counts is not kept', () => {
    const made = withLoad(withLoad([], 'mine', 'X', 0), 'X', 'Y', COUNTS_MS)
    expect(made).toEqual([{ from: 'X', to: 'Y', at: COUNTS_MS }])
  })
})

describe('one load for each build served, and none back and forth (FR-20.129)', () => {
  it('two pods answer with both builds for minutes: the count starts over at each answer of its own', async () => {
    for (let i = 0; i < 10; i++) {
      world.other = { build: 'next', since: clock }
      await pass(SETTLED_MS - 1_000)
    }
    expect(log).toEqual([])
  })

  it('one look in three that names its own build: nothing is loaded', async () => {
    settled()
    const answers = ['next', 'next', 'mine']
    let i = 0
    world.served = () => answers[i++ % 3]!
    taker = createBuildTaker({ ...env })
    // The looks each 30 s take answers too: the attempt's three are always one whole round of them.
    await pass(QUIET_MS + 1_000)
    expect(log).toEqual([])
  })

  it('a cache that hands out the old page: nothing is loaded, and nothing is spent', async () => {
    settled()
    world.page = 'mine'
    await pass(QUIET_MS + 1_000)
    expect({ log, made: world.made }).toEqual({ log: [], made: [] })
  })

  it('one that hands it out only at the load: that build is not loaded for again', async () => {
    settled()
    await pass(QUIET_MS)
    expect(reloads()).toBe(1)
    taker = createBuildTaker(env) // the page that came is the old one, in the same tab
    await pass(10 * QUIET_MS)
    expect(reloads()).toBe(1)
    world.other = { build: 'the-one-after', since: clock - SETTLED_MS }
    world.served = () => 'the-one-after'
    world.page = 'the-one-after'
    await pass(QUIET_MS)
    expect(reloads()).toBe(2)
  })

  it('no storage to count in: none', async () => {
    settled()
    world.storage = false
    await pass(2 * QUIET_MS)
    expect(log).toEqual([])
    world.storage = true
    world.full = true // it reads, and keeps nothing
    await pass(2 * QUIET_MS)
    expect(log).toEqual([])
  })

  it('another tab of this browser loads just now: this one waits for its next quiet moment, and the hub is not asked', async () => {
    settled()
    world.holds = 'held'
    world.alone = false
    await pass(QUIET_MS)
    expect(log).toEqual([])
    world.alone = true
    await pass(QUIET_MS + 1_000)
    expect(reloads()).toBe(1)
  })

  it('another tab that began to load while the hub was asked: this one does not, and gives the yes back', async () => {
    settled()
    world.holds = 'held'
    world.answer = async () => { world.alone = false; return 'yes' }
    await pass(QUIET_MS)
    expect({ log, made: world.made }).toEqual({ log: ['ask question-1', 'shut', 'open', 'back question-1 heard'], made: [] })
  })

  it('a load that does not come is called off, and the page goes on with its printer', async () => {
    settled()
    world.holds = 'held'
    await pass(QUIET_MS)
    expect(log).toEqual(['ask question-1', 'shut', 'going', 'reload'])
    await pass(LOAD_MS + 1_000)
    expect(log.slice(4)).toEqual(['call off', 'staying', 'open', 'back question-1 heard'])
  })
})

describe('a page that holds a printer\'s port asks the hub first (FR-20.129)', () => {
  beforeEach(() => { settled(); world.holds = 'held' })

  it('a yes: it shuts its bridge, then loads', async () => {
    await pass(QUIET_MS)
    expect(log).toEqual(['ask question-1', 'shut', 'going', 'reload'])
  })

  it('a no: it stays, gives nothing back, and asks again at the next quiet moment by another name', async () => {
    world.answer = async () => 'no'
    await pass(QUIET_MS)
    expect(log).toEqual(['ask question-1'])
    await pass(QUIET_MS - 1_000)
    expect(log).toEqual(['ask question-1'])
    await pass(2_000)
    expect(log).toEqual(['ask question-1', 'ask question-2'])
  })

  it('no answer: it stays, and gives back the yes it may have been given', async () => {
    world.answer = async () => 'unknown'
    await pass(QUIET_MS)
    expect(log).toEqual(['ask question-1', 'back question-1 heard'])
  })

  it('a bridge that is not up, or a port only the picker opens again: it does not even ask', async () => {
    world.holds = 'unsure'
    await pass(3 * QUIET_MS)
    expect(log).toEqual([])
  })

  it('a command on its way before the question puts it off', async () => {
    world.carrying = true
    await pass(QUIET_MS + 10_000)
    expect(log).toEqual([])
  })

  it('one that comes while the page looks at its port: the hub is not asked', async () => {
    taker = createBuildTaker({ ...env, bridge: { ...env.bridge, holds: async () => { world.carrying = true; return 'held' } } })
    await pass(QUIET_MS)
    expect(log).toEqual([])
  })

  it('a command still on its way after the yes is waited for, and the load comes when it has ended', async () => {
    world.answer = async () => { world.carrying = true; return 'yes' }
    await pass(QUIET_MS)
    await pass(CARRY_MS - 2_000)
    expect(log).toEqual(['ask question-1', 'shut'])
    world.carrying = false
    await pass(1_000)
    expect(log).toEqual(['ask question-1', 'shut', 'going', 'reload'])
  })

  it('one that runs past 10 s puts the load off: commands again first, then the yes given back', async () => {
    world.answer = async () => { world.carrying = true; return 'yes' }
    await pass(QUIET_MS + CARRY_MS + 1_000)
    expect(log).toEqual(['ask question-1', 'shut', 'open', 'back question-1 heard'])
  })

  it('a cart begun after the yes: the same, at once', async () => {
    world.answer = async () => { world.inHand = true; return 'yes' }
    await pass(QUIET_MS)
    expect(log).toEqual(['ask question-1', 'shut', 'open', 'back question-1 heard'])
  })

  it('a bridge connected anew meanwhile ended the yes: no load on it', async () => {
    world.answer = async () => { world.link = {}; return 'yes' }
    await pass(QUIET_MS)
    expect(log).toEqual(['ask question-1', 'shut', 'open', 'back question-1 heard'])
  })

  it('a machine that slept with the yes in hand: by the wall\'s clock the yes is old, and no load on it', async () => {
    world.answer = async () => { wallAhead += YES_GOOD_MS; return 'yes' }
    await pass(QUIET_MS)
    expect(log).toEqual(['ask question-1', 'shut', 'open', 'back question-1 heard'])
  })

  it('the word is said until the hub has heard it, and no new question is asked before', async () => {
    world.answer = async () => 'unknown'
    world.heard = () => 'unknown'
    await pass(QUIET_MS)
    await pass(4 * QUIET_MS)
    expect(log.filter(l => l.startsWith('ask'))).toHaveLength(1)
    const said = log.filter(l => l.startsWith('back question-1')).length
    expect(said).toBeGreaterThan(20)
    world.answer = async () => 'no'
    world.heard = () => 'heard'
    await pass(2 * QUIET_MS)
    expect(log.filter(l => l === 'back question-1 heard')).toHaveLength(1)
    expect(log.at(-1)).toMatch(/^ask question-/) // only then the next question
  })

  it('a word that an API of the version before refuses is said for the 2 minutes a yes can last, and then no more', async () => {
    world.answer = async () => 'unknown'
    world.heard = () => 'refused'
    await pass(QUIET_MS)
    world.answer = async () => 'no'
    await pass(HUB_YES_MS + 10_000)
    const said = log.filter(l => l.startsWith('back')).length
    expect(said).toBeGreaterThan(10)
    await pass(60_000)
    expect(log.filter(l => l.startsWith('back'))).toHaveLength(said)
  })

  it('the view is left with a word owed: it is still said', async () => {
    world.answer = async () => 'unknown'
    world.heard = () => 'unknown'
    await pass(QUIET_MS)
    taker.leave()
    expect(taker.owes()).toBe(true)
    world.heard = () => 'heard'
    await pass(6_000)
    expect(taker.owes()).toBe(false)
  })
})
