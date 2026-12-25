import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { forgetMember, forgetRole } from 'services/biz/access/live'
import { forgetMembership } from 'services/biz/identity/session.service'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { handleClose, handleMessage, handleOpen } from '../../../api/src/websocket/fiscal-bridge'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { createTestFiscalDevice, createTestOrg, createTestUser, createTestWarehouse } from '../helpers/factories'
import { forgetDevices, tillWorld } from '../helpers/till-world'
import { moveClock } from '../helpers/unread'

/**
 * #1628: a server whose clock jumps forward (a shop's PC corrected after a start or a sleep) goes on serving. Mongoose
 * takes its connection for dead when `Date.now()` is two heartbeats past the last one, which such a jump alone makes
 * true for up to 10 s; `db/connection.ts` counts that silence on the steady clock instead. The clock moves in this
 * process only, never the machine's.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  const api = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp())
  // The till world names routes without `/api`.
  app = { handle: (r: Request) => api.handle(new Request(r.url.replace('localhost/org/', 'localhost/api/org/'), r)) } as any
}, 120_000)
afterAll(async () => { await teardownTestDB() }, 60_000)

const realPerformanceNow = performance.now
afterEach(async () => {
  moveClock(0)
  performance.now = realPerformanceNow
  heard()
  forgetDevices()
  await clearCollections()
}, 30_000)

/** The driver just heard from the database, as its heartbeat says every 10 s (`serverHeartbeatSucceeded`). */
const heard = () => { (mongoose.connection as any)._lastHeartbeatAt = Date.now() }

/** The clock is set forward right after a heartbeat, and nothing of the person is remembered. */
function jump(ms: number, userId: unknown) {
  heard()
  moveClock(ms)
  forgetMember(userId)
}

for (const [name, ms] of [['20 s', 20_000], ['3 min', 180_000], ['1 h', 3_600_000]] as const) {
  describe(`the clock jumps forward by ${name}`, () => {
    it('an ordinary route, a sale at the till and its receipt', async () => {
      const w = await tillWorld(app)
      const who = w.user as any
      jump(ms, who._id)
      const read = await w.call('GET', '/invoices')
      expect({ status: read.status, code: read.json?.code }).toEqual({ status: 200, code: undefined })
      forgetMember(who._id)
      const started = performance.now()
      const sale = await w.sell(1)
      expect({ status: sale.status, said: sale.json?.code ?? sale.json?.message ?? sale.json?.receiptError }).toEqual({ status: 200, said: undefined })
      expect(w.sim!.receipts.length).toBe(1)
      // A transaction waited 10 s for a connection that was there, and then failed.
      expect(performance.now() - started).toBeLessThan(8_000)
    }, 40_000)

    it("a browser's printer registers", async () => {
      const org = await createTestOrg()
      const wh = await createTestWarehouse(org._id)
      const device = await createTestFiscalDevice(org._id, wh._id)
      const user = await createTestUser(org._id, { role: 'admin' } as any)
      const token = await signer.sign(await tokenize(user as any))
      jump(ms, user._id)
      const sent: any[] = []
      const ws = { raw: {}, send: (s: string) => { sent.push(JSON.parse(s)) }, close: () => {} }
      handleOpen(ws)
      await handleMessage(ws, { type: 'fiscal:bridge:register', deviceNumber: device.deviceNumber, orgId: String(org._id), token })
      expect(sent.map(m => m.code ?? m.type)).toContain('fiscal:bridge:registered')
      await handleClose(ws)
    }, 40_000)

    it('a person who was switched off is still kept out', async () => {
      const w = await tillWorld(app)
      const who = w.user as any
      await User.updateOne({ _id: who._id }, { $set: { isActive: false } }).exec()
      forgetMembership(who._id)
      jump(ms, who._id)
      expect((await w.call('GET', '/invoices')).status).toBe(401)
    }, 40_000)
  })
}

describe('a database that is really away', () => {
  it('nothing heard for two heartbeats of the steady clock: told to try again, at once', async () => {
    const w = await tillWorld(app)
    const who = w.user as any
    heard()
    expect(mongoose.connection.readyState).toBe(1)
    performance.now = () => realPerformanceNow.call(performance) + 20_000
    expect(mongoose.connection.readyState).toBe(0)
    const started = realPerformanceNow.call(performance)
    const res = await w.call('GET', '/invoices')
    expect({ status: res.status, code: res.json?.code }).toEqual({ status: 503, code: 'role_check_unavailable' })
    expect(realPerformanceNow.call(performance) - started).toBeLessThan(1_000)
    // The clock set back hides nothing either.
    moveClock(-3_600_000)
    expect(mongoose.connection.readyState).toBe(0)
    moveClock(0)
    forgetRole(who.roleId)
    heard()
    expect((await w.call('GET', '/invoices')).status).toBe(200)
  })

  it("the driver's own word that it lost the database counts at once, whatever was heard last", async () => {
    const w = await tillWorld(app)
    heard()
    const c = mongoose.connection as any
    c._readyState = 0
    try {
      expect((await w.call('GET', '/invoices')).json.code).toBe('role_check_unavailable')
    } finally {
      c._readyState = 1
    }
  })
})
