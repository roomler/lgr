import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { enrollBody, makeDesktopStub } from '../helpers/desktop-stub'
import { config } from 'config'
import { Desktop } from 'db/models'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { REPLICATION_META } from 'db/replication/meta.generated'
import { enrollDesktop, mintEnrollmentCode, signDesktopToken } from 'services/biz/desktop/desktop.service'
import { moveProjection } from 'services/biz/move/move-bundle'
import { setupFacts } from 'services/biz/node/setup-facts'
import { handleDesktopClose, handleDesktopMessage, handleDesktopOpen } from '../../../api/src/websocket/desktop'

/**
 * FR-20.82, FR-20.18 (#1738): the setup page's "Tills paired with this server" is the tills this server has heard from.
 * The desktops' rows move with the organisation, so counting rows said "3" with no till there, and the page's warning
 * "No till is paired yet" never came.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const saved = { role: config.node.role, id: (config.node as any).id }

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  forgetAllHomes()
  await clearCollections()
}, 30_000)

/** An organisation whose home is this server. */
async function shop() {
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = 'master-setuptillsaaaaaa'
  const org = await createTestOrg()
  await homeNewOrg(org._id)
  return String(org._id)
}

/** A till lgrai.app knew and saw, as the move writes its row here. */
async function broughtByTheMove(orgId: string, name: string) {
  const there = new Desktop({ orgId, name, installationId: `inst-${name}`, machineId: 'machine-1', publicKey: 'x'.repeat(60), status: 'active', lastSeenAt: new Date(), lastPresence: { heardAt: new Date() } })
  await Desktop.collection.insertOne(moveProjection(REPLICATION_META.Desktop as any, there.toObject() as any) as any)
  return String(there._id)
}

describe('the tills a server in setup counts', () => {
  it('a till that came with the move counts once it has followed, not before', async () => {
    const orgId = await shop()
    const [first] = [await broughtByTheMove(orgId, 'TILL-1'), await broughtByTheMove(orgId, 'TILL-2')]
    expect(await Desktop.countDocuments({ orgId, status: 'active' })).toBe(2)
    expect((await setupFacts()).desktops).toBe(0)

    const said: string[] = []
    const ws = { raw: { id: 'setup-tills' }, send: (s: string) => { said.push(JSON.parse(s).type) }, close: () => {} }
    handleDesktopOpen(ws)
    await handleDesktopMessage(ws, JSON.stringify({ type: 'desktop:auth', token: signDesktopToken({ desktopId: first, orgId, keyEpoch: 1 }).token }))
    expect(said).toContain('desktop:authenticated')
    expect((await setupFacts()).desktops).toBe(1)
    await handleDesktopClose(ws)
    // Heard once is enough: a till that is off now is paired all the same.
    expect((await setupFacts()).desktops).toBe(1)
  })

  it('a till paired here by a code counts at once, and a revoked one does not', async () => {
    const orgId = await shop()
    const user = await createTestUser(orgId as any)
    const minted = await mintEnrollmentCode(orgId, String(user._id), 'https://192.168.8.115:4443')
    await enrollDesktop({ ...enrollBody(makeDesktopStub()), code: minted.code } as any)
    expect((await setupFacts()).desktops).toBe(1)
    await Desktop.updateMany({ orgId }, { $set: { status: 'revoked' } })
    expect((await setupFacts()).desktops).toBe(0)
  })
})
