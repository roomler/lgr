import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { rmSync } from 'node:fs'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { type Shop, orgDir, shop, sockets } from '../helpers/move-fixtures'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { Org, OrgHome, OrgMove, ServerNode } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { startMove } from 'services/biz/move/move.service'
import { trafficKind } from 'services/biz/node/node-traffic'
import { createApiApp } from '../../../api/src/api.js'
import { handleUplinkClose } from '../../../api/src/websocket/uplink'

/**
 * An administrator removes an organisation's old copy from a server (FR-20, block B42). lgrai.app's
 * half: it answers a server where an organisation lives, and it hears of a removal.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const saved = { role: config.node.role, id: (config.node as any).id }
const made: Shop[] = []

let app: any
beforeAll(async () => {
  await setupTestDB()
  app = createApiApp()
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

afterEach(async () => {
  for (const ws of sockets.splice(0)) await handleUplinkClose(ws)
  for (const s of made.splice(0)) rmSync(orgDir(s.orgId), { recursive: true, force: true })
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  forgetAllHomes()
  await clearCollections()
}, 60_000)

/** A shop and its master (`move-fixtures`), whose files go after the case. */
async function aShop() {
  const s = await shop()
  made.push(s)
  return s
}

async function orgHome(token: string, orgId: string) {
  const res = await app.handle(new Request(`http://localhost/api/node/v1/org-home?orgId=${orgId}`, { headers: { authorization: `Bearer ${token}` } }))
  return { status: res.status, body: await res.json() }
}

/** The org lives on `home` at `epoch`, as a finished move leaves it. */
async function homedOn(orgId: unknown, home: string, epoch: number) {
  await OrgHome.create({ orgId, home, epoch, state: 'active' })
  await Org.updateOne({ _id: orgId }, { $set: { homeEpochHighWater: epoch } })
}

/** A finished move of the org from `from` to `to`. */
async function moved(orgId: unknown, kind: string, from: string, to: string, epochFrom: number) {
  await OrgMove.collection.insertOne({ orgId, kind, state: 'done', from, to, epochFrom, epochTo: epochFrom + 1, createdAt: new Date(), updatedAt: new Date() })
}

const nameOf = async (orgId: unknown) => ((await Org.findById(orgId, { name: 1 }).lean()) as any).name

describe('where an org lives, for a server its history names (GET /api/node/v1/org-home)', () => {
  it('tells a server the history does not name nothing, not even that the org exists', async () => {
    const theirs = await aShop()
    const stranger = await aShop()
    const answers = [
      await orgHome(stranger.token, String(theirs.orgId)),
      await orgHome(stranger.token, new mongoose.Types.ObjectId().toHexString()),
      await orgHome(stranger.token, 'not-an-id'),
    ]
    for (const answer of answers) expect(answer).toEqual({ status: 404, body: { code: 'not_found' } })
  })

  it('answers a server the org is registered for: its name, home, state and epoch, and that no move is under way', async () => {
    const s = await aShop()
    await homedOn(s.orgId, 'global', 4)
    expect(await orgHome(s.token, String(s.orgId))).toEqual({
      status: 200,
      body: { orgId: String(s.orgId), name: await nameOf(s.orgId), home: 'global', state: 'active', epoch: 4, moving: false },
    })
  })

  it('answers a server only a move of the org names, and calls another server home `other`, never by its id', async () => {
    const left = await aShop()
    const next = await aShop()
    // The server keeps another shop of its own: a server with no org at all is removed, and asks nothing.
    const other = await createTestOrg({ slug: 'other-shop' } as any)
    await ServerNode.updateOne({ _id: left.nodeId }, { $set: { orgIds: [other._id] } })
    await moved(left.orgId, 'to_master', 'global', left.nodeId, 1)
    await moved(left.orgId, 'to_global', left.nodeId, 'global', 2)
    await moved(left.orgId, 'to_master', 'global', next.nodeId, 3)
    await homedOn(left.orgId, next.nodeId, 4)
    const answer = await orgHome(left.token, String(left.orgId))
    expect(answer).toEqual({
      status: 200,
      body: { orgId: String(left.orgId), name: await nameOf(left.orgId), home: 'other', state: 'active', epoch: 4, moving: false },
    })
    expect(JSON.stringify(answer.body)).not.toContain(next.nodeId)
  })

  it('says `this` to the server the org lives on', async () => {
    const s = await aShop()
    await homedOn(s.orgId, s.nodeId, 2)
    expect((await orgHome(s.token, String(s.orgId))).body).toMatchObject({ home: 'this', state: 'active', epoch: 2, moving: false })
  })

  it('says `moving` while a move of the org is under way', async () => {
    const s = await aShop()
    await startMove(String(s.orgId), s.nodeId, { id: String(s.ana.user._id) }, s.allow)
    expect((await orgHome(s.token, String(s.orgId))).body).toMatchObject({ home: 'global', moving: true })
  })

  it('counts the question as control traffic, as the other questions about an org are', () => {
    expect(trafficKind('http', 'GET /org-home')).toEqual({ kind: 'GET /org-home', carries: 'control' })
  })
})
