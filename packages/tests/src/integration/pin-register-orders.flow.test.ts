import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { randomBytes } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from 'config'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { createApiApp } from '../../../api/src/api.js'
import { Identity, LocalCredential, NodeState, OnpremCredential, ServerNode } from 'db/models'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode } from 'services/biz/node/node.service'
import { masterSealKey } from 'services/biz/node/node-seal-key'
import { credentialFeedPass, credentialUpPass, forgetCredentialCursor, removeOnpremCredential, setOnpremCredential } from 'services/biz/identity/onprem-credentials.service'
import { forgetDesktopStreaks, hasPin, removePin, setPin } from 'services/biz/identity/local-credentials.service'
import { logger } from 'services/logger'

/**
 * B39 mend 3 (ruling 5): EVERY order of a small set of events, for one person in two orgs on one server, and the two
 * invariants after the last full pass:
 * (a) whatever act was NEWEST in true time wins, at the till and on lgrai.app;
 * (b) a PIN removed by the newest act never works.
 *
 * The events: a PIN set at the server (`SS`), one set on lgrai.app for org A (`SC`), the PIN removed at the server (`RS`),
 * removed on lgrai.app for org B (`RC`: one register, so for A too), the server's up round (`U`, or `U~` when its answer is
 * lost on the way back), and a feed pass (`F`). Each run plays one permutation, 40 s apart in true time, with the server's
 * clock 0, 2 minutes ahead or 2 minutes behind lgrai.app's, and every up request taking 10 s to arrive (the one-way delay
 * the offset includes; the documented bound is the request's 20 s deadline, so acts are at least 30 s apart). Then the
 * link settles: an up round, a feed pass, a full pass.
 *
 * An act that does nothing is no act: a removal at the server with no PIN there, or on lgrai.app with none live there.
 *
 * The runs: every order of the six events `SS SC RS RC U F` (720) but those that begin with `U` or `F`, which have nothing
 * to send or to deliver yet (480). The clocks and the lost answer go round the orders: the i-th order runs with clock
 * `i mod 3` and its up answer lost when `floor(i / 3)` is odd, so each order runs once and each of the six clock-and-loss
 * cases runs 80 orders. `LGR_PIN_ORDERS=all` runs the whole product instead: 720 orders x 3 clocks x lost or not (4320).
 */

const ENROLL = 'https://lgrai.app/api/node/v1/enroll'
const TOKEN = 'https://lgrai.app/api/node/v1/token'
const GLOBAL_PW = 'global-password-0123'
const PIN_S = '730159'
const PIN_C = '482916'
const STEP_MS = 40_000
const TRANSIT_MS = 10_000
const CLOCKS = [0, 2 * 60_000, -2 * 60_000] as const

type Ev = 'SS' | 'SC' | 'RS' | 'RC' | 'U' | 'U~' | 'F'

function permutations<T>(xs: readonly T[]): T[][] {
  if (xs.length <= 1) return [xs.slice()]
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map(p => [x, ...p]))
}

/** The runs: each an order of events and the server's clock offset (`U~`: the up answer lost). */
function runs(): Array<{ order: Ev[]; skew: number }> {
  const orders = permutations<Ev>(['SS', 'SC', 'RS', 'RC', 'U', 'F'])
  const lose = (order: Ev[]) => order.map(e => (e === 'U' ? 'U~' : e))
  if (process.env.LGR_PIN_ORDERS === 'all') {
    return CLOCKS.flatMap(skew => orders.flatMap(order => [{ order, skew }, { order: lose(order), skew }]))
  }
  return orders
    .filter(order => order[0] !== 'U' && order[0] !== 'F')
    .map((order, i) => ({ order: Math.floor(i / 3) % 2 ? lose(order) : order, skew: CLOCKS[i % 3]! }))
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

beforeAll(async () => {
  await setupTestDB()
  // An argon2id verifier of the shape lgrai.app takes, cheap to make: thousands of PINs are set below.
  ;(Bun.password as any).hash = (secret: string) => realHash(secret, { algorithm: 'argon2id', memoryCost: 64, timeCost: 1 })
  globalThis.Date = ShiftedDate as unknown as DateConstructor
  // One node token for every run (true time moves on by a quarter of an hour a run), and no log line for each round.
  ;(config.node as any).tokenTtlSec = 400 * 24 * 3600
  logger.level = 'error'
})
afterAll(async () => {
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

describe('B39 mend 3: one register per person per server, over every order', () => {
  it('the newest act wins at the till and on lgrai.app, and a PIN it removed never works', async () => {
    const base = Date.now()
    // One person in two orgs, both homed on one linked server.
    const orgA: any = await createTestOrg({ slug: `ra-${randomBytes(3).toString('hex')}` } as any)
    const orgB: any = await createTestOrg({ slug: `rb-${randomBytes(3).toString('hex')}` } as any)
    const identity: any = await Identity.create({
      email: `reg-${randomBytes(3).toString('hex')}@shop.test`, firstName: 'Ana', lastName: 'Shop',
      password: await Bun.password.hash(GLOBAL_PW), passwordSetBy: 'self',
    })
    const iid = String(identity._id)
    const member: any = await createTestUser(orgA._id, { role: 'admin', identityId: identity._id, email: identity.email, operatorCode: '0007' } as any)
    await createTestUser(orgB._id, { role: 'admin', identityId: identity._id, email: identity.email, operatorCode: '0008' } as any)
    const stub = makeNodeStub()
    const { code } = await mintNodeEnrollmentCode(String(orgA._id), String(member._id))
    await enrollNode({ ...nodeEnrollBody(stub, ENROLL), code } as any, [ENROLL])
    await ServerNode.updateOne({ _id: stub.nodeId }, { $addToSet: { orgIds: orgB._id } })
    const app: any = createApiApp()
    ;(config.node as any).role = 'master'
    ;(config.node as any).id = stub.nodeId
    await homeNewOrg(String(orgA._id))
    await homeNewOrg(String(orgB._id))
    tmp = mkdtempSync(join(tmpdir(), 'lgr-b39-orders-'))
    const file = join(tmp, 'node-token.json')
    writeFileSync(file, JSON.stringify({ server: 'https://lgrai.test', token: 'held', expiresAt: 0 }))
    Object.assign(config.outbox, { tokenFile: file })
    const key = (await masterSealKey())!
    const token = { server: 'https://lgrai.test', token: (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN, claims: { seal: key.publicKey } }), [TOKEN])).token }
    const orgIds = [orgA._id, orgB._id]

    // The two clocks: true time `t` (lgrai.app's), and the server's, `skew` off it. Each run starts a quarter of an hour
    // after the last one began, so true time only moves on.
    let start = base
    let t = 0
    let skew = 0
    const atServer = () => setClock(start + t + skew)
    const atCloud = (late = 0) => setClock(start + t + late)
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

    const verifies = async (secret: string, verifier: unknown) => typeof verifier === 'string' && (await Bun.password.verify(secret, verifier))
    /** What works at the till: the person's one PIN on the server, or none. */
    const atTill = async (): Promise<string | null> => {
      if (!(await hasPin(iid))) return null
      const c: any = await LocalCredential.findOne({ identityId: iid, kind: 'pin', removedAt: { $exists: false } }).select('+verifier').lean()
      return (await verifies(PIN_S, c.verifier)) ? PIN_S : (await verifies(PIN_C, c.verifier)) ? PIN_C : '?'
    }
    /** What lgrai.app holds for the server: the newest live PIN of the person's rows of both orgs, or none. */
    const onLgrai = async (): Promise<string | null> => {
      const rows: any[] = await OnpremCredential.find({ identityId: iid, kind: 'pin', orgId: { $in: orgIds }, removedAt: { $exists: false } }).select('+verifier').sort({ setAt: -1 }).lean()
      if (!rows.length) return null
      return (await verifies(PIN_S, rows[0].verifier)) ? PIN_S : (await verifies(PIN_C, rows[0].verifier)) ? PIN_C : '?'
    }

    const failures: string[] = []
    const all = runs()
    for (const run of all) {
      // A clean link: no credential anywhere, no queue, the feed from the beginning.
      await Promise.all([
        LocalCredential.deleteMany({}),
        OnpremCredential.deleteMany({}),
        NodeState.deleteMany({ _id: { $in: ['credential-up', 'credential-feed'] } }),
      ])
      forgetDesktopStreaks()
      start += 15 * 60_000
      skew = run.skew
      t = 0
      // The acts that did something, in true time: the last one is the newest.
      const acts: Array<{ ev: Ev; pin: string | null }> = []
      const play = async (ev: Ev) => {
        t += STEP_MS
        atServer()
        if (ev === 'SS') {
          await setPin(iid, GLOBAL_PW, PIN_S)
          acts.push({ ev, pin: PIN_S })
        } else if (ev === 'RS') {
          if (await hasPin(iid)) acts.push({ ev, pin: null })
          await removePin(iid)
        } else if (ev === 'SC') {
          await asGlobal(() => setOnpremCredential({ identityId: iid, orgId: String(orgA._id), kind: 'pin', secret: PIN_C, currentPassword: GLOBAL_PW }))
          acts.push({ ev, pin: PIN_C })
        } else if (ev === 'RC') {
          if (await asGlobal(() => removeOnpremCredential(iid, String(orgB._id), 'pin'))) acts.push({ ev, pin: null })
        } else if (ev === 'U' || ev === 'U~') {
          await credentialUpPass(token, new Date(), cloud(ev === 'U~'))
        } else if (ev === 'F') {
          await credentialFeedPass(token, new Date(), cloud(false))
        }
      }
      for (const ev of run.order) await play(ev)
      // The link settles: an up round, a feed pass, then the daily full pass.
      await play('U')
      await play('F')
      t += STEP_MS
      atServer()
      await forgetCredentialCursor()
      await play('F')

      const want = acts.length ? acts[acts.length - 1]!.pin : null
      const [till, lgrai] = [await atTill(), await onLgrai()]
      if (till !== want || lgrai !== want) {
        failures.push(`${run.order.join(' ')} @${run.skew / 60_000}min: newest ${acts.at(-1)?.ev ?? 'none'} wants ${want}, till ${till}, lgrai.app ${lgrai}`)
      }
    }
    shift = 0
    console.log(`B39 mend 3: ${all.length} orders run, ${failures.length} broke an invariant`)
    expect(failures.slice(0, 20)).toEqual([])
  }, process.env.LGR_PIN_ORDERS === 'all' ? 3_600_000 : 900_000)
})
