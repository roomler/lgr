import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup.js'
import { createTestOrg } from '../helpers/factories.js'
import { captureRejection } from '../helpers/capture-rejection.js'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { Desktop, OrgHome } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { signDesktopToken } from 'services/biz/desktop/desktop.service'
import { logger } from 'services/logger'
import { desktopSocketHandlers, handleDesktopClose, handleDesktopMessage, handleDesktopOpen } from '../../../api/src/websocket/desktop'

/**
 * roomler/lgr#1222: a desktop's heartbeat is answered while its organisation is freezing or frozen on its master.
 *
 * On real machines the master's API process ended the moment an organisation began freezing for its move to the
 * cloud: the till's next heartbeat wrote its desktop row, the home guard refused the write, and the socket's handler
 * let the refusal go unhandled. Every socket of the master reset in the middle of the move, and the till's bridge
 * came back while the organisation was still freezing. The org is still served there, read-only, until the move
 * ends (`movedFor`), so its heartbeat is acknowledged and its row only read.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const NODE = 'master-aaaadesktophomea'
const saved = { role: config.node.role, id: config.node.id }

function fakeWs() {
  const sent: any[] = []
  const closed: Array<{ code?: number; reason?: string }> = []
  return {
    raw: { id: Math.random() },
    send: (s: string) => { sent.push(JSON.parse(s)) },
    close: (code?: number, reason?: string) => { closed.push({ code, reason }) },
    sent,
    closed,
    has: (type: string) => sent.some(m => m.type === type),
  }
}

/** A master's till: its desktop's row and token, its org's home on this master in `state` (written, by default). */
async function till(state: 'active' | 'freezing' | 'frozen' = 'active') {
  // A second till is seeded as the first was, while this server is not yet a master.
  ;(config.node as any).role = saved.role
  forgetAllHomes()
  const org = await createTestOrg()
  const desktop = await Desktop.create({
    orgId: org._id, name: 'Till 1', machineId: 'm-1', installationId: `inst-${Math.random()}`,
    publicKey: 'x'.repeat(60), keyEpoch: 1, status: 'active', lastSeenAt: new Date('2026-12-01T08:00:00Z'),
  })
  const { token } = signDesktopToken({ desktopId: String(desktop._id), orgId: String(org._id), keyEpoch: 1 })
  await OrgHome.collection.insertOne({ orgId: org._id, home: NODE, epoch: 1, state, since: new Date() } as any)
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = NODE
  forgetAllHomes()
  return { orgId: String(org._id), desktopId: String(desktop._id), token }
}

/** The till's desktop socket, its sign in sent. */
async function signIn(token: string) {
  const ws = fakeWs()
  handleDesktopOpen(ws)
  await handleDesktopMessage(ws, JSON.stringify({ type: 'desktop:auth', token }))
  return ws
}

/** A master's till, its desktop's socket authenticated while its org is in `state` here (written, by default). */
async function authenticatedTill(state: 'active' | 'freezing' = 'active') {
  const t = await till(state)
  const ws = await signIn(t.token)
  expect(ws.has('desktop:authenticated')).toBe(true)
  // Seen long ago, so that any write of a heartbeat shows. Raw: the org may be freezing.
  const seen = new Date('2026-12-01T08:00:00Z')
  await Desktop.collection.updateOne({ _id: new mongoose.Types.ObjectId(t.desktopId) }, { $set: { lastSeenAt: seen } })
  return { orgId: t.orgId, desktopId: t.desktopId, ws, seen }
}

/** Its desktop's row gone, as a move back's import leaves it until it has put the new copy in (`replaceOldCopy`). Raw. */
async function deleteRow(t: { desktopId: string }) {
  await Desktop.collection.deleteOne({ _id: new mongoose.Types.ObjectId(t.desktopId) })
}

/** The org's home row in `state` now, as a move writes it. */
async function homeState(orgId: string, state: string) {
  await OrgHome.collection.updateOne({ orgId: new mongoose.Types.ObjectId(orgId) }, { $set: { state } })
  forgetAllHomes()
}

const heartbeat = () => JSON.stringify({ type: 'desktop:heartbeat', clientTime: new Date().toISOString() })

async function lastSeen(t: { orgId: string; desktopId: string }): Promise<string> {
  const row: any = await Desktop.findOne({ _id: t.desktopId, orgId: t.orgId }).lean()
  return new Date(row.lastSeenAt).toISOString()
}

beforeAll(async () => {
  await setupTestDB()
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  forgetAllHomes()
  await clearCollections()
}, 60_000)

describe("a desktop's heartbeat while its organisation moves (#1222)", () => {
  for (const state of ['freezing', 'frozen'] as const) {
    it(`is acknowledged while the organisation is ${state}, and writes nothing`, async () => {
      const t = await authenticatedTill()
      try {
        await homeState(t.orgId, state)
        const thrown = await captureRejection(handleDesktopMessage(t.ws, heartbeat()))
        expect(thrown).toBeNull()
        expect(t.ws.has('desktop:heartbeat:ack')).toBe(true)
        expect(t.ws.has('desktop:revoked')).toBe(false)
        expect(t.ws.closed).toEqual([])
        expect(await lastSeen(t)).toBe(new Date(t.seen).toISOString())
      } finally {
        await handleDesktopClose(t.ws)
      }
    })
  }

  it('still tells a revoked desktop so while the organisation is freezing', async () => {
    const t = await authenticatedTill()
    try {
      await Desktop.updateOne({ _id: t.desktopId, orgId: t.orgId }, { $set: { status: 'revoked' } })
      await homeState(t.orgId, 'freezing')
      const thrown = await captureRejection(handleDesktopMessage(t.ws, heartbeat()))
      expect(thrown).toBeNull()
      expect(t.ws.has('desktop:revoked')).toBe(true)
      expect(t.ws.has('desktop:heartbeat:ack')).toBe(false)
    } finally {
      await handleDesktopClose(t.ws)
    }
  })

  it('writes the heartbeat once the organisation is written here again', async () => {
    const t = await authenticatedTill()
    try {
      await homeState(t.orgId, 'frozen')
      await handleDesktopMessage(t.ws, heartbeat())
      await homeState(t.orgId, 'active')
      const thrown = await captureRejection(handleDesktopMessage(t.ws, heartbeat()))
      expect(thrown).toBeNull()
      expect(await lastSeen(t)).not.toBe(new Date(t.seen).toISOString())
    } finally {
      await handleDesktopClose(t.ws)
    }
  })
})

describe('a desktop socket through a move (#1222)', () => {
  it('authenticates a till while its organisation is freezing, answered from a read, and writes nothing', async () => {
    const t = await authenticatedTill('freezing')
    try {
      expect(t.ws.has('desktop:error')).toBe(false)
      expect(t.ws.closed).toEqual([])
      expect(await lastSeen(t)).toBe(new Date(t.seen).toISOString())
    } finally {
      await handleDesktopClose(t.ws)
    }
  })

  it('a heartbeat writes its row, and reads it while the organisation moves, in its organisation', async () => {
    const t = await authenticatedTill()
    const write = spyOn(Desktop, 'findOneAndUpdate')
    const read = spyOn(Desktop, 'findOne')
    const inOrg = (c: any[]) => String(c[0]?._id) === t.desktopId && String(c[0]?.orgId) === t.orgId
    try {
      await handleDesktopMessage(t.ws, heartbeat())
      await homeState(t.orgId, 'freezing')
      await handleDesktopMessage(t.ws, heartbeat())
      expect(write.mock.calls.length).toBeGreaterThan(0)
      expect(write.mock.calls.every(inOrg)).toBe(true)
      expect(read.mock.calls.some(inOrg)).toBe(true)
    } finally {
      write.mockRestore()
      read.mockRestore()
      await handleDesktopClose(t.ws)
    }
  })

  it("the sign in's and the close's writes name the organisation (FR-20.7)", async () => {
    const write = spyOn(Desktop, 'updateOne')
    try {
      const t = await authenticatedTill()
      await handleDesktopClose(t.ws)
      const filters = write.mock.calls.map(c => c[0] as any).filter(f => String(f?._id) === t.desktopId)
      expect(filters.length).toBe(2)
      expect(filters.map(f => String(f.orgId))).toEqual([t.orgId, t.orgId])
    } finally {
      write.mockRestore()
    }
  })

  it("the socket's message handler catches what fails, and logs it: it never ends the API process", async () => {
    const t = await authenticatedTill()
    const logged = spyOn(logger, 'error')
    const write = spyOn(Desktop, 'findOneAndUpdate').mockImplementation((() => ({ lean: async () => { throw new Error('the database did not answer in time') } })) as any)
    try {
      desktopSocketHandlers.message(t.ws, heartbeat())
      for (let i = 0; i < 100 && !logged.mock.calls.length; i++) await new Promise(resolve => setTimeout(resolve, 10))
      expect(logged.mock.calls.some(c => String(c[1]).includes('a message failed'))).toBe(true)
    } finally {
      write.mockRestore()
      logged.mockRestore()
      await handleDesktopClose(t.ws)
    }
  })
})

/**
 * A move back never revokes a till (#1222). A move back's import replaces the organisation's copy on its master, its
 * desktops' rows with it (`discardOrg`, then `importCopy`), while the organisation is frozen there. A till that comes
 * in between finds no row, and `desktop:revoked` (or `desktop_revoked`) is final for it: it stops its bridge and
 * deletes its key, and an admin must enrol it again. While the organisation is not written here a missing row is no
 * revocation (`goneWhileAway`): the heartbeat is acknowledged, the sign in is told to try again. A row that says
 * revoked revokes, and a row missing where the organisation is written is gone, as before.
 */
describe('a move back never revokes a till (#1222)', () => {
  it("a heartbeat whose row the move's import has not put back yet is acknowledged, and writes nothing", async () => {
    const t = await authenticatedTill()
    try {
      await homeState(t.orgId, 'frozen')
      await deleteRow(t)
      const thrown = await captureRejection(handleDesktopMessage(t.ws, heartbeat()))
      expect(thrown).toBeNull()
      expect(t.ws.has('desktop:revoked')).toBe(false)
      expect(t.ws.has('desktop:heartbeat:ack')).toBe(true)
      expect(t.ws.closed).toEqual([])
      expect(await Desktop.collection.countDocuments({ _id: new mongoose.Types.ObjectId(t.desktopId) })).toBe(0)
    } finally {
      await handleDesktopClose(t.ws)
    }
  })

  it('a sign in whose row is missing while the organisation is frozen is told to try again, never that it is revoked', async () => {
    const t = await till('frozen')
    await deleteRow(t)
    const ws = await signIn(t.token)
    try {
      expect(ws.has('desktop:authenticated')).toBe(false)
      expect(ws.has('desktop:revoked')).toBe(false)
      expect(ws.sent.filter(m => m.type === 'desktop:error').map(m => m.code)).toEqual(['org_home_elsewhere'])
      expect(ws.closed.map(c => c.reason)).toEqual(['org_home_elsewhere'])
    } finally {
      await handleDesktopClose(ws)
    }
  })

  it('a row missing where the organisation is written is gone: the heartbeat and the sign in are revoked, as before', async () => {
    const t = await authenticatedTill()
    try {
      await deleteRow(t)
      await handleDesktopMessage(t.ws, heartbeat())
      expect(t.ws.has('desktop:revoked')).toBe(true)
      expect(t.ws.has('desktop:heartbeat:ack')).toBe(false)
    } finally {
      await handleDesktopClose(t.ws)
    }
    const gone = await till()
    await deleteRow(gone)
    const ws = await signIn(gone.token)
    try {
      expect(ws.sent.filter(m => m.type === 'desktop:error').map(m => m.code)).toEqual(['desktop_revoked'])
    } finally {
      await handleDesktopClose(ws)
    }
  })

  // The import puts the row back between the heartbeat's read and the check (frozen), or puts it back and the org is
  // home again (active): the row is read once, and a row now active is tried again, never revoked.
  for (const state of ['frozen', 'active'] as const) {
    it(`a heartbeat whose read found no row, the row back by the check (${state}), is acknowledged, never revoked`, async () => {
      const t = await authenticatedTill()
      if (state === 'frozen') await homeState(t.orgId, state)
      const read = spyOn(Desktop, 'findOneAndUpdate').mockImplementationOnce((() => ({ lean: async () => null })) as any)
      try {
        const thrown = await captureRejection(handleDesktopMessage(t.ws, heartbeat()))
        expect(thrown).toBeNull()
        expect(t.ws.has('desktop:revoked')).toBe(false)
        expect(t.ws.has('desktop:heartbeat:ack')).toBe(true)
        expect(t.ws.closed).toEqual([])
      } finally {
        read.mockRestore()
        await handleDesktopClose(t.ws)
      }
    })
  }

  it("a token whose organisation is not its row's is revoked where that organisation is written, the row active", async () => {
    const mine = await till()
    const other = await till()
    // The token names this org, the row is the other org's: the check of the row reads it in the token's org only.
    const { token } = signDesktopToken({ desktopId: other.desktopId, orgId: mine.orgId, keyEpoch: 1 })
    const ws = await signIn(token)
    try {
      expect(ws.has('desktop:authenticated')).toBe(false)
      expect(ws.sent.filter(m => m.type === 'desktop:error').map(m => m.code)).toEqual(['desktop_revoked'])
    } finally {
      await handleDesktopClose(ws)
    }
  })

  it('a row that says revoked revokes while the organisation is frozen, at the sign in too', async () => {
    const t = await till('frozen')
    await Desktop.collection.updateOne({ _id: new mongoose.Types.ObjectId(t.desktopId) }, { $set: { status: 'revoked' } })
    const ws = await signIn(t.token)
    try {
      expect(ws.sent.filter(m => m.type === 'desktop:error').map(m => m.code)).toEqual(['desktop_revoked'])
    } finally {
      await handleDesktopClose(ws)
    }
  })
})
