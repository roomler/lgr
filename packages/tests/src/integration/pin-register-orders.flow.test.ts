import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { randomBytes } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { createApiApp } from '../../../api/src/api.js'
import { Identity, LocalCredential, NodeState, OnpremCredential, ServerNode, User } from 'db/models'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode } from 'services/biz/node/node.service'
import { masterSealKey } from 'services/biz/node/node-seal-key'
import { credentialFeedPass, credentialUpPass, forgetCredentialCursor, removeOnpremCredential, setOnpremCredential } from 'services/biz/identity/onprem-credentials.service'
import { UP_DEADLINE_MS, forgetDesktopStreaks, hasPin, removePin, setPin } from 'services/biz/identity/local-credentials.service'
import { logger } from 'services/logger'

/**
 * B39 (mend 3, ruling 5; mend 4, ruling 4): EVERY order of a small set of events, and two invariants:
 * (a) after the link settles, whatever act was NEWEST in true time wins at every till it reaches and on lgrai.app;
 * (b) a PIN removed by the newest act never works: checked after EVERY event, not only once the link settles. A place
 *     (a till, lgrai.app) the removal has reached never has a working PIN again, and the removal's own place has none
 *     from the act on.
 *
 * Three worlds, each its own test:
 * - **one server** (mend 3), one person in two orgs on it: a PIN set at the server (`SS`), one set on lgrai.app for org A
 *   (`SC`), the PIN removed at the server (`RS`), removed on lgrai.app for org B (`RC`: one register, so for A too), the
 *   server's up round (`U`, or `U~` when its answer is lost on the way back) and a feed pass (`F`);
 * - **two servers** (mend 4): S1 home of A and B, S2 home of C and holding B too (one org on two active servers, as
 *   during a replacement): `SS` at S1, `SC` on lgrai.app for C, `RS` at S2's till, `RC` on lgrai.app for A, and `U` / `F`
 *   for both servers; S2's clock is off the other way from S1's;
 * - **the password kind** (mend 4): set on lgrai.app for A (`PA`) and for B (`PB`), removed for A (`QA`) and for B
 *   (`QB`), and a feed pass (`F`): a server keeps one local password per person too.
 *
 * Each run plays one permutation with events 40 s apart in true time, but for ONE gap of 15 s that goes round the
 * positions, the first settling event's included (so a removal's bound, the PIN's time plus the 20 s deadline, and the
 * tombstone's hold are reached), with
 * the server's clock 0, 2 minutes ahead or 2 minutes behind lgrai.app's, and every up request taking 10 s to arrive (the
 * one-way delay the offset includes). Then the link settles: an up round, a feed pass, a full pass.
 *
 * ⚠ The documented limit (mend 3, ruling 4): a server's act counts on lgrai.app up to the transit plus the deadline
 * later than it was (`WINDOW_MS`). So when the newest act is lgrai.app's and an act at a server came less than that
 * before it, either may win: (a) then takes the outcome of either, and (b) is not asked of that removal.
 *
 * An act that does nothing is no act: a removal at a server with no PIN there, or on lgrai.app with none live there.
 *
 * The runs: every order of the six (five) events but those that begin with a sync event, which have nothing to send
 * or to deliver yet. By default, the clocks, the lost answer and the short gap go round the orders (each order once;
 * the two-server world every second order); `LGR_PIN_ORDERS=all` runs every order with every clock, lost and not.
 */

const ENROLL = 'https://lgrai.app/api/node/v1/enroll'
const TOKEN = 'https://lgrai.app/api/node/v1/token'
const GLOBAL_PW = 'global-password-0123'
const PIN_S = '730159'
const PIN_C = '482916'
const PW_A = 'local-password-aaaa'
const PW_B = 'local-password-bbbb'
const STEP_MS = 40_000
const SHORT_MS = 15_000
const TRANSIT_MS = 10_000
const WINDOW_MS = TRANSIT_MS + UP_DEADLINE_MS
const CLOCKS = [0, 2 * 60_000, -2 * 60_000] as const
const ALL = process.env.LGR_PIN_ORDERS === 'all'

type Place = string
/** An act that did something: when (true time), the secret it set (null: a removal), whether a server did it, and the
 * places whose final state it decides (`reaches`) and which it empties at once (`clears`). */
interface Act { ev: string; t: number; secret: string | null; server: boolean; reaches: readonly Place[]; clears: readonly Place[] }
interface Run { order: string[]; skew: number; lose: boolean; shortAt: number }

function permutations<T>(xs: readonly T[]): T[][] {
  if (xs.length <= 1) return [xs.slice()]
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map(p => [x, ...p]))
}

/** The runs of a world: its events, those that sync (never first), and every how many orders it runs by default. */
function runsOf(events: readonly string[], sync: readonly string[], every = 1): Run[] {
  const orders = permutations(events).filter(o => !sync.includes(o[0]!))
  const gaps = events.length + 1 // the short gap before event k, or none
  if (ALL) {
    return CLOCKS.flatMap(skew => [false, true].flatMap(lose => orders.map((order, i) => ({ order, skew, lose, shortAt: i % gaps }))))
  }
  return orders
    .filter((_, i) => i % every === 0)
    .map((order, i) => ({ order, skew: CLOCKS[i % 3]!, lose: Math.floor(i / 3) % 2 === 1, shortAt: Math.floor(i / 6) % gaps }))
}

/**
 * The process's clock, moved by the test and running on from where it is put: `Date.now()` and `new Date()` read the real
 * clock plus `shift` (as `clock-at.ts` does). Not `setSystemTime`: it stops the clock, and the database driver then loses
 * its connection.
 */
const RealDate = Date
let shift = 0
const clockNow = () => RealDate.now() + shift
function ShiftedDate(this: unknown, ...args: unknown[]): unknown {
  if (!new.target) return new RealDate(clockNow()).toString()
  return args.length === 0 ? new RealDate(clockNow()) : new (RealDate as any)(...args)
}
ShiftedDate.prototype = RealDate.prototype
Object.defineProperties(ShiftedDate, {
  now: { value: clockNow, writable: true, configurable: true },
  parse: { value: RealDate.parse, writable: true, configurable: true },
  UTC: { value: RealDate.UTC, writable: true, configurable: true },
  length: { value: 7 },
  name: { value: 'Date' },
})
const setClock = (ms: number) => { shift = ms - RealDate.now() }

const saved = { role: config.node.role, id: config.node.id, tokenFile: config.outbox.tokenFile, ttl: config.node.tokenTtlSec }
const realHash = Bun.password.hash
let tmp = ''
const savedLevel = logger.level
let app: any

beforeAll(async () => {
  await setupTestDB()
  // An argon2id verifier of the shape lgrai.app takes, cheap to make: thousands of PINs are set below.
  ;(Bun.password as any).hash = (secret: string) => realHash(secret, { algorithm: 'argon2id', memoryCost: 64, timeCost: 1 })
  globalThis.Date = ShiftedDate as unknown as DateConstructor
  // One node token for every run (true time moves on by a quarter of an hour a run), and no log line for each round.
  ;(config.node as any).tokenTtlSec = 400 * 24 * 3600
  logger.level = 'error'
  app = createApiApp()
  tmp = mkdtempSync(join(tmpdir(), 'lgr-b39-orders-'))
  const file = join(tmp, 'node-token.json')
  writeFileSync(file, JSON.stringify({ server: 'https://lgrai.test', token: 'held', expiresAt: 0 }))
  Object.assign(config.outbox, { tokenFile: file })
})
afterAll(async () => {
  shift = 0
  ;(Bun.password as any).hash = realHash
  globalThis.Date = RealDate
  ;(config.node as any).tokenTtlSec = saved.ttl
  logger.level = savedLevel
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  Object.assign(config.outbox, { tokenFile: saved.tokenFile })
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  forgetAllHomes()
  forgetDesktopStreaks()
  await teardownTestDB()
})

// ── The world: lgrai.app and the servers in this process ──────────────────────────────────────

/** What a server keeps for itself (its local credentials and its feed's and round's state), while another one runs. */
const SERVER_STATE = ['credential-up', 'credential-feed', 'seal-key']
interface Server { id: string; token: { server: string; token: string }; local: any[]; state: any[]; skew: number }

/** The world's clocks and servers: true time `t` (lgrai.app's), each server's clock `skew` off it. */
function aWorld() {
  const w = {
    start: RealDate.now(),
    t: 0,
    servers: [] as Server[],
    here: null as Server | null,
  }
  const atServer = () => setClock(w.start + w.t + (w.here?.skew ?? 0))
  const atCloud = (late = 0) => setClock(w.start + w.t + late)
  const asGlobal = async <T>(f: () => Promise<T>): Promise<T> => {
    ;(config.node as any).role = 'global'
    atCloud()
    try {
      return await f()
    } finally {
      ;(config.node as any).role = 'master'
      atServer()
    }
  }
  /** Run as server `s`: its credentials and state in the database, its id, its clock. */
  const enter = async (s: Server) => {
    if (w.here !== s) {
      if (w.here) {
        w.here.local = await LocalCredential.collection.find({}).toArray()
        w.here.state = await NodeState.collection.find({ _id: { $in: SERVER_STATE as any[] } }).toArray()
      }
      await Promise.all([LocalCredential.collection.deleteMany({}), NodeState.collection.deleteMany({ _id: { $in: SERVER_STATE as any[] } })])
      if (s.local.length) await LocalCredential.collection.insertMany(s.local)
      if (s.state.length) await NodeState.collection.insertMany(s.state)
      w.here = s
      ;(config.node as any).id = s.id
      forgetAllHomes()
    }
    ;(config.node as any).role = 'master'
    atServer()
  }
  /** lgrai.app in this process, at its own clock when the request arrives; `lose`: its answer never comes back. */
  const cloud = (lose: boolean) => (async (url: any, init: any) => {
    const u = new URL(String(url))
    ;(config.node as any).role = 'global'
    atCloud(init?.method === 'POST' ? TRANSIT_MS : 0)
    let res: Response
    try {
      res = await app.handle(new Request(`http://localhost${u.pathname}${u.search}`, { method: init?.method, headers: init?.headers, body: init?.body }))
    } finally {
      ;(config.node as any).role = 'master'
      atServer()
    }
    if (lose && u.pathname.endsWith('/credentials')) throw new Error('connection reset')
    return res
  }) as any
  const up = async (s: Server, lose: boolean) => { await enter(s); await credentialUpPass(s.token, new Date(), cloud(lose)) }
  const feed = async (s: Server) => { await enter(s); await credentialFeedPass(s.token, new Date(), cloud(false)) }
  const fullNext = async (s: Server) => { await enter(s); await forgetCredentialCursor() }

  /** A server enrolled for `orgId` (its admin `memberId`), holding `orgIds`, home of `homes`, with its seal key. */
  const aServer = async (orgId: string, memberId: string, orgIds: string[], homes: string[], skew: () => number): Promise<Server> => {
    const stub = makeNodeStub()
    ;(config.node as any).role = 'global'
    const { code } = await mintNodeEnrollmentCode(orgId, memberId)
    await enrollNode({ ...nodeEnrollBody(stub, ENROLL), code } as any, [ENROLL])
    await ServerNode.updateOne({ _id: stub.nodeId }, { $addToSet: { orgIds: { $each: orgIds } } })
    const s: Server = { id: stub.nodeId, token: { server: 'https://lgrai.test', token: '' }, local: [], state: [], get skew() { return skew() } } as Server
    await enter(s)
    for (const o of homes) await homeNewOrg(o)
    const key = (await masterSealKey())!
    ;(config.node as any).role = 'global'
    s.token.token = (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN, claims: { seal: key.publicKey } }), [TOKEN])).token
    ;(config.node as any).role = 'master'
    w.servers.push(s)
    return s
  }

  const verifies = async (secret: string, verifier: unknown) => typeof verifier === 'string' && (await Bun.password.verify(secret, verifier))
  const which = async (verifier: unknown, secrets: readonly string[]) => {
    for (const s of secrets) if (await verifies(s, verifier)) return s
    return '?'
  }
  /** What works at server `s` for the person, of `kind`: read from the database when it runs, else from what it keeps. */
  const atTill = async (s: Server, iid: string, kind: 'pin' | 'password', secrets: readonly string[]): Promise<string | null> => {
    const rows: any[] = w.here === s
      ? await LocalCredential.find({ identityId: iid, kind }).select('+verifier').lean()
      : s.local.filter(c => String(c.identityId) === iid && c.kind === kind)
    const c = rows.find(r => !r.removedAt && typeof r.verifier === 'string')
    return c ? which(c.verifier, secrets) : null
  }
  /** What lgrai.app holds for the orgs `orgIds`: the newest live row's secret, or none. */
  const onLgrai = async (iid: string, kind: 'pin' | 'password', orgIds: readonly string[], secrets: readonly string[]): Promise<string | null> => {
    const rows: any[] = await OnpremCredential.find({ identityId: iid, kind, orgId: { $in: orgIds }, removedAt: { $exists: false } }).select('+verifier').sort({ setAt: -1 }).lean()
    return rows.length ? which(rows[0].verifier, secrets) : null
  }
  /** A clean link: no credential anywhere, no queue, every feed from the beginning; a quarter of an hour on. */
  const reset = async () => {
    await OnpremCredential.deleteMany({})
    for (const s of w.servers) {
      s.local = []
      s.state = s.state.filter(d => d._id === 'seal-key')
    }
    if (w.here) {
      const here = w.here
      w.here = null
      await LocalCredential.collection.deleteMany({})
      await NodeState.collection.deleteMany({ _id: { $in: ['credential-up', 'credential-feed'] } })
      here.state = (await NodeState.collection.find({ _id: 'seal-key' as any }).toArray())
      await enter(here)
    }
    forgetDesktopStreaks()
    w.start += 15 * 60_000
    w.t = 0
  }
  return { w, atServer, asGlobal, enter, up, feed, fullNext, aServer, atTill, onLgrai, reset }
}

/** One person in `n` orgs, each with an operator code of its own, made on lgrai.app. */
async function aPerson(n: number) {
  ;(config.node as any).role = 'global'
  const orgs: string[] = []
  const members: string[] = []
  const identity: any = await Identity.create({
    email: `reg-${randomBytes(3).toString('hex')}@shop.test`, firstName: 'Ana', lastName: 'Shop',
    password: await Bun.password.hash(GLOBAL_PW), passwordSetBy: 'self',
  })
  for (let i = 0; i < n; i++) {
    const org: any = await createTestOrg({ slug: `r${i}-${randomBytes(3).toString('hex')}` } as any)
    const member: any = await createTestUser(org._id, { role: 'admin', identityId: identity._id, email: identity.email, operatorCode: `000${i + 7}` } as any)
    orgs.push(String(org._id))
    members.push(String(member._id))
  }
  return { iid: String(identity._id), orgs, members }
}

// ── The judge ────────────────────────────────────────────────────────────────────────────────

/** The earlier acts at a server that may still win over the newest act, lgrai.app's, by the documented limit. */
const rivalsOf = (acts: readonly Act[], n: Act) =>
  n.server ? [] : acts.filter(a => a !== n && a.server && n.t - a.t < WINDOW_MS && a.secret !== n.secret)

/**
 * Plays `run` in a world: `play(ev, lose)` does one event and returns its act when it did something; `settle()` the
 * link's last round; `read()` what each place holds now. Returns what broke an invariant, if anything did.
 */
async function playRun(
  run: Run,
  world: ReturnType<typeof aWorld>,
  places: readonly Place[],
  play: (ev: string, lose: boolean) => Promise<Omit<Act, 'ev' | 't'> | null>,
  settle: readonly string[],
  read: () => Promise<Record<Place, string | null>>,
): Promise<string | null> {
  const acts: Act[] = []
  let guard: { act: Act; cleared: Set<Place> } | null = null
  const label = `${run.order.join(' ')} @${run.skew / 60_000}min${run.lose ? ' lost' : ''} short@${run.shortAt}`
  const step = async (ev: string, k: number, lose: boolean): Promise<string | null> => {
    world.w.t += k === run.shortAt ? SHORT_MS : STEP_MS
    world.atServer()
    const act = await play(ev, lose)
    if (act) acts.push({ ...act, ev, t: world.w.t })
    // (b), after every event: the newest act is a removal no rival may beat.
    const n = acts.at(-1)
    if (!n || n.secret !== null || rivalsOf(acts, n).length) {
      guard = null
      return null
    }
    const now = await read()
    if (guard?.act !== n) {
      guard = { act: n, cleared: new Set() }
      for (const p of n.clears) if (now[p] !== null) return `${label}: after ${ev}, the removal ${n.ev} left ${now[p]} at ${p}`
    }
    for (const p of places) {
      if (now[p] === null) guard.cleared.add(p)
      else if (guard.cleared.has(p)) return `${label}: after ${ev} (#${k}), ${now[p]} works again at ${p}, removed by ${n.ev}`
    }
    return null
  }
  let k = 0
  for (const ev of run.order) {
    const broke = await step(ev, k++, run.lose)
    if (broke) return broke
  }
  for (const ev of settle) {
    const broke = await step(ev, k++, false)
    if (broke) return broke
  }
  // (a): the newest act wins at every place it reaches; a rival within the documented limit may win instead.
  const final = await read()
  const n = acts.at(-1)
  if (!n) {
    const held = places.filter(p => final[p] !== null)
    return held.length ? `${label}: no act, yet ${held.map(p => `${p} ${final[p]}`).join(', ')}` : null
  }
  const may = [n, ...rivalsOf(acts, n)]
  for (const p of n.reaches) {
    const allowed = may.filter(a => a.reaches.includes(p)).map(a => a.secret)
    if (!allowed.includes(final[p] ?? null)) {
      return `${label}: newest ${n.ev}${may.length > 1 ? ` (or ${may.slice(1).map(a => a.ev).join(', ')})` : ''} wants ${allowed.join('/')} at ${p}, it holds ${final[p]}`
    }
  }
  return null
}

async function playAll(name: string, runs: readonly Run[], one: (run: Run) => Promise<string | null>) {
  const failures: string[] = []
  for (const run of runs) {
    const broke = await one(run)
    if (broke) failures.push(broke)
  }
  shift = 0
  console.log(`B39 ${name}: ${runs.length} orders run, ${failures.length} broke an invariant`)
  expect(failures.slice(0, 20)).toEqual([])
}

describe('B39: one register per person, over every order', () => {
  it('one server: the newest act wins at the till and on lgrai.app, and a PIN it removed never works again, after any event', async () => {
    const world = aWorld()
    const { orgs: [orgA, orgB], members: [memberA], iid } = await aPerson(2)
    let skew = 0
    const s = await world.aServer(orgA!, memberA!, [orgB!], [orgA!, orgB!], () => skew)
    const places = ['till', 'lgrai'] as const
    const secrets = [PIN_S, PIN_C]
    const read = async () => ({
      till: await world.atTill(s, iid, 'pin', secrets),
      lgrai: await world.onLgrai(iid, 'pin', [orgA!, orgB!], secrets),
    })
    const play = async (ev: string, lose: boolean): Promise<Omit<Act, 'ev' | 't'> | null> => {
      const all = places
      if (ev === 'SS') {
        await world.enter(s)
        await setPin(iid, GLOBAL_PW, PIN_S)
        return { secret: PIN_S, server: true, reaches: all, clears: [] }
      } else if (ev === 'RS') {
        await world.enter(s)
        const had = await hasPin(iid)
        await removePin(iid)
        return had ? { secret: null, server: true, reaches: all, clears: ['till'] } : null
      } else if (ev === 'SC') {
        await world.asGlobal(() => setOnpremCredential({ identityId: iid, orgId: orgA!, kind: 'pin', secret: PIN_C, currentPassword: GLOBAL_PW }))
        return { secret: PIN_C, server: false, reaches: all, clears: [] }
      } else if (ev === 'RC') {
        return (await world.asGlobal(() => removeOnpremCredential(iid, orgB!, 'pin'))) ? { secret: null, server: false, reaches: all, clears: ['lgrai'] } : null
      } else if (ev === 'U') {
        await world.up(s, lose)
      } else if (ev === 'F') {
        await world.feed(s)
      } else if (ev === 'FULL') {
        await world.fullNext(s)
        await world.feed(s)
      }
      return null
    }
    await playAll('one server', runsOf(['SS', 'SC', 'RS', 'RC', 'U', 'F'], ['U', 'F']), async run => {
      await world.reset()
      skew = run.skew
      return playRun(run, world, places, play, ['U', 'F', 'FULL'], read)
    })
  }, ALL ? 3_600_000 : 900_000)

  it('two servers sharing an org (S1 {A, B}, S2 {B, C}): the newest act wins at both tills and on lgrai.app, and a removal reaches both', async () => {
    const world = aWorld()
    const { orgs: [orgA, orgB, orgC], members: [memberA, , memberC], iid } = await aPerson(3)
    let skew = 0
    const s1 = await world.aServer(orgA!, memberA!, [orgB!], [orgA!, orgB!], () => skew)
    // S2 is home of C and holds B too: B on two active servers, as during a replacement. Its clock is off the other way.
    const s2 = await world.aServer(orgC!, memberC!, [orgB!], [orgC!], () => -skew)
    const places = ['S1', 'S2', 'lgraiAB', 'lgraiC'] as const
    const secrets = [PIN_S, PIN_C]
    const read = async () => ({
      S1: await world.atTill(s1, iid, 'pin', secrets),
      S2: await world.atTill(s2, iid, 'pin', secrets),
      lgraiAB: await world.onLgrai(iid, 'pin', [orgA!, orgB!], secrets),
      lgraiC: await world.onLgrai(iid, 'pin', [orgC!], secrets),
    })
    const play = async (ev: string, lose: boolean): Promise<Omit<Act, 'ev' | 't'> | null> => {
      if (ev === 'SS') {
        // At S1: up for A and B, and through B to S2.
        await world.enter(s1)
        await setPin(iid, GLOBAL_PW, PIN_S)
        return { secret: PIN_S, server: true, reaches: ['S1', 'S2', 'lgraiAB'], clears: [] }
      } else if (ev === 'RS') {
        await world.enter(s2)
        const had = await hasPin(iid)
        await removePin(iid)
        return had ? { secret: null, server: true, reaches: places, clears: ['S2'] } : null
      } else if (ev === 'SC') {
        // For C: S2's alone.
        await world.asGlobal(() => setOnpremCredential({ identityId: iid, orgId: orgC!, kind: 'pin', secret: PIN_C, currentPassword: GLOBAL_PW }))
        return { secret: PIN_C, server: false, reaches: ['S2', 'lgraiC'], clears: [] }
      } else if (ev === 'RC') {
        return (await world.asGlobal(() => removeOnpremCredential(iid, orgA!, 'pin'))) ? { secret: null, server: false, reaches: places, clears: ['lgraiAB', 'lgraiC'] } : null
      } else if (ev === 'U') {
        await world.up(s1, lose)
        await world.up(s2, lose)
      } else if (ev === 'F') {
        await world.feed(s1)
        await world.feed(s2)
      } else if (ev === 'FULL') {
        for (const s of [s1, s2]) {
          await world.fullNext(s)
          await world.feed(s)
        }
      }
      return null
    }
    await playAll('two servers', runsOf(['SS', 'SC', 'RS', 'RC', 'U', 'F'], ['U', 'F'], 2), async run => {
      await world.reset()
      skew = run.skew
      return playRun(run, world, places, play, ['U', 'F', 'FULL'], read)
    })
  }, ALL ? 7_200_000 : 900_000)

  it('the password kind: the newest act wins at the server and on lgrai.app, and a removed one never works again', async () => {
    const world = aWorld()
    const { orgs: [orgA, orgB], members: [memberA], iid } = await aPerson(2)
    let skew = 0
    const s = await world.aServer(orgA!, memberA!, [orgB!], [orgA!, orgB!], () => skew)
    const places = ['server', 'lgrai'] as const
    const secrets = [PW_A, PW_B]
    const read = async () => ({
      server: await world.atTill(s, iid, 'password', secrets),
      lgrai: await world.onLgrai(iid, 'password', [orgA!, orgB!], secrets),
    })
    const play = async (ev: string): Promise<Omit<Act, 'ev' | 't'> | null> => {
      const set = (orgId: string, secret: string) => world.asGlobal(() => setOnpremCredential({ identityId: iid, orgId, kind: 'password', secret, currentPassword: GLOBAL_PW }))
      const remove = (orgId: string) => world.asGlobal(() => removeOnpremCredential(iid, orgId, 'password'))
      if (ev === 'PA' || ev === 'PB') {
        await set(ev === 'PA' ? orgA! : orgB!, ev === 'PA' ? PW_A : PW_B)
        return { secret: ev === 'PA' ? PW_A : PW_B, server: false, reaches: places, clears: [] }
      } else if (ev === 'QA' || ev === 'QB') {
        return (await remove(ev === 'QA' ? orgA! : orgB!)) ? { secret: null, server: false, reaches: places, clears: ['lgrai'] } : null
      } else if (ev === 'F') {
        await world.feed(s)
      } else if (ev === 'FULL') {
        await world.fullNext(s)
        await world.feed(s)
      }
      return null
    }
    await playAll('password', runsOf(['PA', 'PB', 'QA', 'QB', 'F'], ['F']), async run => {
      await world.reset()
      skew = run.skew
      return playRun(run, world, places, play, ['F', 'FULL'], read)
    })
  }, ALL ? 3_600_000 : 900_000)

  /**
   * Mend 5 (ruling 4): `kept_newer`'s scope, both ways, which the orders above do not decide (the newest act wins with it
   * too wide or too narrow): a PIN sent up yields ONLY to a newer PIN the sending server's feed delivers LIVE
   * (`feedDeliversLive`). Too narrow (the PIN's own org only, or never), lgrai.app keeps a row of a PIN older than one the
   * server is about to receive; too wide (another server's org, an ended membership), the PIN yields to nothing.
   */
  it('kept_newer\'s scope, both ways: only a newer PIN the sending server\'s feed delivers live makes the PIN yield', async () => {
    const world = aWorld()
    const { orgs: [orgA, orgB, orgC], members: [memberA, , memberC], iid } = await aPerson(3)
    const s1 = await world.aServer(orgA!, memberA!, [orgB!], [orgA!, orgB!], () => 0)
    const s2 = await world.aServer(orgC!, memberC!, [], [orgC!], () => 0)
    const secrets = [PIN_S, PIN_C]
    const held = async () => ({
      A: await world.onLgrai(iid, 'pin', [orgA!], secrets),
      B: await world.onLgrai(iid, 'pin', [orgB!], secrets),
      C: await world.onLgrai(iid, 'pin', [orgC!], secrets),
    })
    /** A PIN set at S1, then a newer one on lgrai.app for `orgId`, then S1's up round and feed passes. */
    const play = async (orgId: string, before?: () => Promise<unknown>) => {
      await world.reset()
      world.w.t += STEP_MS
      await world.enter(s1)
      await setPin(iid, GLOBAL_PW, PIN_S)
      world.w.t += STEP_MS
      await world.asGlobal(() => setOnpremCredential({ identityId: iid, orgId, kind: 'pin', secret: PIN_C, currentPassword: GLOBAL_PW }))
      if (before) await world.asGlobal(before)
      world.w.t += STEP_MS
      await world.up(s1, false)
      const after = await held()
      world.w.t += STEP_MS
      await world.feed(s1)
      await world.fullNext(s1)
      await world.feed(s1)
      return { held: after, s1: await world.atTill(s1, iid, 'pin', secrets) }
    }
    // Another org of the SAME server (B) holds the newer PIN: S1's feed brings it, so S1's PIN yields, for A too, and
    // lgrai.app keeps no row of it. Too narrow (`delivered` the PIN's org only, or never): A keeps S1's older PIN.
    expect(await play(orgB!)).toEqual({ held: { A: null, B: PIN_C, C: null }, s1: PIN_C })
    // An org of ANOTHER server only (C): S1 never receives it, so S1's PIN is taken for A and B and stays at S1.
    expect(await play(orgC!)).toEqual({ held: { A: PIN_S, B: PIN_S, C: PIN_C }, s1: PIN_S })
    // The same server's org B, whose membership then ended: the feed delivers that row DEAD, so it brings nothing, and
    // S1's PIN is taken for A (B's item is `not_a_member`) and stays at S1. Too wide, S1's PIN yielded to nothing.
    const oid = (id: string) => new mongoose.Types.ObjectId(id)
    const left = () => User.collection.updateOne({ identityId: oid(iid), orgId: oid(orgB!) } as any, { $set: { isActive: false } })
    expect(await play(orgB!, left)).toEqual({ held: { A: PIN_S, B: PIN_C, C: null }, s1: PIN_S })
    void s2
  }, 120_000)
})
