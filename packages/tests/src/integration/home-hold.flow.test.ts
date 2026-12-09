import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { config } from 'config'
import { AuditLog, GlobalAuditEntry, Org, OrgHome, ServerNode } from 'db/models'
import { forgetAllHomes, homeOf, isHomeHere } from 'db/home/home'
import { heldHomes, holdAfterRestore, noteReportedHomes, releaseHold } from 'services/biz/home/home-hold.service'
import { recordOrgState } from 'services/biz/node/node.service'
import { alarmsOfNodes } from 'services/biz/node/node-alarms'
import { adminNodesController } from '../../../api/src/controllers/admin-nodes.controller'

/**
 * An org's home record fails closed on lgrai.app (FR-20.3, AC 55, plan step P3-8d):
 * - a master registered for the org reporting a NEWER home record than global's puts the org on hold
 *   (global's database is older than the last move), and only a sys-admin settles it: adopt the
 *   server's record, or release global's;
 * - after a disaster-recovery restore every org with a server goes on hold; the org's server
 *   reconnecting with the same record releases it, and a newer one turns it into the first case.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const NODE = 'master-holdtest000000000'
const OTHER = 'master-holdother00000000'
const saved = { role: config.node.role, admins: [...config.backup.sysAdmins] }

beforeAll(async () => {
  await setupTestDB()
}, 60_000)
afterAll(async () => {
  await teardownTestDB()
}, 60_000)
beforeEach(() => {
  ;(config.node as any).role = 'global'
})
afterEach(async () => {
  ;(config.node as any).role = saved.role
  config.backup.sysAdmins.splice(0, config.backup.sysAdmins.length, ...saved.admins)
  forgetAllHomes()
  await clearCollections()
}, 60_000)

/** An org a master writes at `epoch`, as global's (restored) record has it, and the master registered for it. */
async function movedOrg(slug: string, epoch: number, nodeId = NODE) {
  const org = await createTestOrg({ slug } as any)
  await OrgHome.collection.insertOne({ orgId: org._id, home: nodeId, epoch, state: 'active', since: new Date() } as any)
  await Org.collection.updateOne({ _id: org._id }, { $set: { homeEpochHighWater: epoch } })
  forgetAllHomes()
  return { org, orgId: String(org._id) }
}

async function register(nodeId: string, orgIds: unknown[], status = 'active') {
  await ServerNode.collection.insertOne({ _id: nodeId, name: nodeId, installationId: `inst-${nodeId}`, orgIds, linkLevel: 'full', status, keyEpoch: 1 } as any)
  return (await ServerNode.findById(nodeId).lean()) as any
}

describe('a newer home record from a server holds the org on lgrai.app (FR-20.3, AC 55)', () => {
  it('holds it, raises it for the sys-admin, and adopting the server\'s record makes the server home', async () => {
    const { org, orgId } = await movedOrg('hold-newer', 2)
    const node = await register(NODE, [org._id])
    // The same record: nothing.
    expect(await noteReportedHomes(node, [{ orgId, epoch: 2 }])).toEqual({ held: 0, released: 0 })
    // A newer one: global's database is older than the last move.
    expect(await noteReportedHomes(node, [{ orgId, epoch: 3 }])).toEqual({ held: 1, released: 0 })
    expect(await homeOf(orgId, { fresh: true })).toMatchObject({ home: NODE, epoch: 2, state: 'hold' })
    // Said again: still one hold; a newer claim updates what adopting would take.
    expect(await noteReportedHomes(node, [{ orgId, epoch: 4 }])).toEqual({ held: 0, released: 0 })
    const [held] = await heldHomes()
    expect(held).toMatchObject({ orgId, slug: 'hold-newer', home: NODE, epoch: 2, reason: 'higher_epoch', claim: { nodeId: NODE, epoch: 4 } })
    const alarms = (await alarmsOfNodes([node])).get(NODE) ?? []
    expect(alarms).toContainEqual({ kind: 'home_hold', value: 1 })

    const adopted = await releaseHold(orgId, 'ops@lgr.test', { adopt: true })
    expect(adopted).toEqual({ home: NODE, epoch: 4, state: 'active' })
    expect(await homeOf(orgId, { fresh: true })).toMatchObject({ home: NODE, epoch: 4, state: 'active' })
    expect(((await Org.findById(org._id).lean()) as any).homeEpochHighWater).toBe(4)
    expect(((await OrgHome.findOne({ orgId: org._id }).lean()) as any).released).toMatchObject({ by: 'ops@lgr.test', how: 'adopted', reason: 'higher_epoch' })
    expect(await heldHomes()).toEqual([])
  }, 60_000)

  it('an org global thinks it writes, of which its server says it moved: held, and released back to global by a sys-admin', async () => {
    const org = await createTestOrg({ slug: 'hold-never-moved' } as any)
    const orgId = String(org._id)
    const node = await register(NODE, [org._id])
    expect(await isHomeHere(orgId)).toBe(true)
    expect((await noteReportedHomes(node, [{ orgId, epoch: 1 }])).held).toBe(1)
    forgetAllHomes()
    expect(await isHomeHere(orgId)).toBe(false)
    // Nothing to adopt but what was claimed; releasing keeps global's own record.
    const released = await releaseHold(orgId, 'ops@lgr.test')
    expect(released).toEqual({ home: 'global', epoch: 0, state: 'active' })
    forgetAllHomes()
    expect(await isHomeHere(orgId)).toBe(true)
  }, 60_000)

  it('only from a server registered for the org, and not revoked: no server can hold another org', async () => {
    const { orgId } = await movedOrg('hold-stranger', 2)
    const stranger = await register(OTHER, [])
    const revoked = await register(NODE, [], 'revoked')
    expect((await noteReportedHomes(stranger, [{ orgId, epoch: 9 }])).held).toBe(0)
    expect((await noteReportedHomes({ ...revoked, orgIds: [orgId] }, [{ orgId, epoch: 9 }])).held).toBe(0)
    expect((await homeOf(orgId, { fresh: true })).state).toBe('active')
    // Nonsense is nothing either.
    const node = await register('master-holdthird00000000', [orgId])
    expect((await noteReportedHomes(node, [{ orgId, epoch: -1 }, { orgId, epoch: 1.5 }, { orgId: 'x', epoch: 5 }])).held).toBe(0)
  }, 60_000)

  it('rides the master\'s report every minute: what it writes, never what it holds fenced or on hold', async () => {
    const { org, orgId } = await movedOrg('hold-report', 5)
    const second = await createTestOrg({ slug: 'hold-report-fenced' } as any)
    await OrgHome.collection.insertOne({ orgId: second._id, home: NODE, epoch: 2, state: 'active', since: new Date() } as any)
    await Org.collection.updateOne({ _id: second._id }, { $set: { homeEpochHighWater: 2 } })
    const node = await register(NODE, [org._id, second._id])
    await recordOrgState(node, { orgs: [{ orgId, head: 10, epoch: 6, state: 'active' }, { orgId: String(second._id), head: 1, epoch: 3, state: 'fenced' }] })
    forgetAllHomes()
    expect((await homeOf(orgId, { fresh: true })).state).toBe('hold')
    expect((await homeOf(String(second._id), { fresh: true })).state).toBe('active')
    // An older master sends no epoch: nothing to weigh.
    await recordOrgState(node, { orgs: [{ orgId: String(second._id), head: 1 }] })
    expect((await homeOf(String(second._id), { fresh: true })).state).toBe('active')
    // `frozen` at a move's new epoch is the master importing, before global flips: no claim, or the
    // hold would break the move itself.
    await recordOrgState(node, { orgs: [{ orgId: String(second._id), head: 1, epoch: 3, state: 'frozen' }] })
    expect((await homeOf(String(second._id), { fresh: true })).state).toBe('active')
  }, 60_000)
})

describe('after a disaster-recovery restore of lgrai.app (FR-20.3, AC 55)', () => {
  it('every org with a server goes on hold; its server reconnecting with the same record releases it, a newer one is for a sys-admin', async () => {
    const same = await movedOrg('dr-same', 2)
    const newer = await movedOrg('dr-newer', 2)
    // Moved back to global (a high-water mark, global home), and one only registered with a server.
    const back = await createTestOrg({ slug: 'dr-back' } as any)
    await OrgHome.collection.insertOne({ orgId: back._id, home: 'global', epoch: 3, state: 'active', since: new Date() } as any)
    await Org.collection.updateOne({ _id: back._id }, { $set: { homeEpochHighWater: 3 } })
    const registered = await createTestOrg({ slug: 'dr-registered' } as any)
    const untouched = await createTestOrg({ slug: 'dr-untouched' } as any)
    const node = await register(NODE, [same.org._id, newer.org._id, registered._id])

    const dry = await holdAfterRestore()
    expect(dry.held).toBe(4)
    expect(dry.orgs).not.toContain(String(untouched._id))
    expect((await homeOf(same.orgId, { fresh: true })).state).toBe('active')
    expect((await holdAfterRestore({ execute: true })).held).toBe(4)
    for (const id of [same.orgId, newer.orgId, String(back._id), String(registered._id)]) expect((await homeOf(id, { fresh: true })).state).toBe('hold')
    forgetAllHomes()
    expect(await isHomeHere(String(untouched._id))).toBe(true)
    // Again: nothing more to hold.
    expect((await holdAfterRestore({ execute: true })).held).toBe(0)

    // The server reconnects and reports: the same record releases, a newer one holds for a sys-admin.
    expect(await noteReportedHomes(node, [{ orgId: same.orgId, epoch: 2 }, { orgId: newer.orgId, epoch: 3 }])).toEqual({ held: 1, released: 1 })
    expect(await homeOf(same.orgId, { fresh: true })).toMatchObject({ home: NODE, epoch: 2, state: 'active' })
    const reasons = Object.fromEntries((await heldHomes()).map(h => [h.slug, h.reason]))
    expect(reasons).toEqual({ 'dr-newer': 'higher_epoch', 'dr-back': 'dr_restore', 'dr-registered': 'dr_restore' })
    // An org global writes again after its move back: a sys-admin releases it.
    expect(await releaseHold(String(back._id), 'ops@lgr.test')).toEqual({ home: 'global', epoch: 3, state: 'active' })
    forgetAllHomes()
    expect(await isHomeHere(String(back._id))).toBe(true)
  }, 60_000)

  it('a hold derived from the record is listed, and released by agreeing the high-water mark with the row', async () => {
    const { org, orgId } = await movedOrg('derived', 2)
    await Org.collection.updateOne({ _id: org._id }, { $set: { homeEpochHighWater: 5 } })
    forgetAllHomes()
    expect(await heldHomes()).toMatchObject([{ orgId, reason: 'epoch_disagrees', home: NODE, epoch: 2, highWater: 5 }])
    // Nothing a server claimed: nothing to adopt.
    let refused: any = null
    try { await releaseHold(orgId, 'ops@lgr.test', { adopt: true }) } catch (e) { refused = e }
    expect(refused?.code).toBe('nothing_to_adopt')
    expect(await releaseHold(orgId, 'ops@lgr.test')).toEqual({ home: NODE, epoch: 2, state: 'active' })
    expect(((await Org.findById(org._id).lean()) as any).homeEpochHighWater).toBe(2)
    expect(await heldHomes()).toEqual([])
    let notHeld: any = null
    try { await releaseHold(orgId, 'ops@lgr.test') } catch (e) { notHeld = e }
    expect(notHeld?.code).toBe('not_held')
  }, 60_000)
})

describe('the sys-admin routes (P3-8d)', () => {
  const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
  const app = new Elysia().use(adminNodesController)
  const tokenFor = (email: string, orgId: string) => (signer as any).decorator.jwt.sign({ id: '6a0000000000000000000001', orgId, role: 'admin', email, username: 'ops', permissions: [] })
  async function call(path: string, token: string, method = 'GET', body?: unknown) {
    const res = await app.handle(new Request(`http://localhost${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }))
    let json: any = null
    try { json = await res.json() } catch { /* empty */ }
    return { status: res.status, json }
  }

  it('a sys-admin lists, holds after a restore and releases; an org admin gets 403; a master 404', async () => {
    const { org, orgId } = await movedOrg('routes-hold', 2)
    await register(NODE, [org._id])
    config.backup.sysAdmins.splice(0, config.backup.sysAdmins.length, 'ops@lgr.test')
    const ops = await tokenFor('ops@lgr.test', orgId)
    const orgAdmin = await tokenFor('someone@lgr.test', orgId)
    expect((await call('/admin/nodes/held', orgAdmin)).status).toBe(403)
    expect((await call('/admin/nodes/held/after-restore', orgAdmin, 'POST')).status).toBe(403)
    expect((await call('/admin/nodes/held', ops)).json).toEqual({ held: [] })
    expect((await call('/admin/nodes/held/after-restore', ops)).json).toMatchObject({ held: 1 })
    expect((await call('/admin/nodes/held/after-restore', ops, 'POST')).json).toMatchObject({ held: 1 })
    expect((await call('/admin/nodes/held', ops)).json.held).toMatchObject([{ orgId, reason: 'dr_restore' }])
    expect((await call(`/admin/nodes/held/${orgId}/release`, orgAdmin, 'POST', {})).status).toBe(403)
    const released = await call(`/admin/nodes/held/${orgId}/release`, ops, 'POST', {})
    expect(released.json).toEqual({ home: { home: NODE, epoch: 2, state: 'active' } })
    // FR-29.21: the settle is audited. The org's home is its server, so global keeps the entry, never in the trail.
    const kept: any[] = await GlobalAuditEntry.find({ orgId: org._id }).lean().exec()
    expect(kept.map(e => [e.action, e.module, e.entityType, String(e.entityId), String(e.userId), e.operatorCode, e.home, e.homeState])).toEqual([
      ['release', 'admin', 'org_home', orgId, '6a0000000000000000000001', undefined, NODE, 'active'],
    ])
    expect(kept[0].changes.map((c: any) => [c.field, c.oldValue, c.newValue])).toEqual([['state', 'hold', 'active'], ['home', null, NODE], ['epoch', null, 2]])
    expect(await AuditLog.countDocuments({ orgId: org._id }).exec()).toBe(0)
    expect((await call(`/admin/nodes/held/${orgId}/release`, ops, 'POST', {})).status).toBe(409)
    expect(await GlobalAuditEntry.countDocuments({ orgId: org._id }).exec()).toBe(1)
    ;(config.node as any).role = 'master'
    expect((await call('/admin/nodes/held', ops)).status).toBe(404)
  }, 60_000)
})

/** An org that lives on its server at `epoch` while lgrai.app lost its row: only the high-water mark remembers the move. */
async function rowlessOrg(slug: string, epoch: number) {
  const moved = await movedOrg(slug, epoch)
  await OrgHome.collection.deleteOne({ orgId: moved.org._id })
  forgetAllHomes()
  return moved
}

describe('a server reporting the epoch lgrai.app knows settles a record lgrai.app lost (FR-20.3, home_claimed)', () => {
  it('a lost row: the server\'s report at the same epoch holds the org with its claim, and adopting makes the server home', async () => {
    const { org, orgId } = await rowlessOrg('claim-lost', 3)
    const node = await register(NODE, [org._id])
    // The derived hold: the row is missing after a move.
    expect(await homeOf(orgId, { fresh: true })).toMatchObject({ state: 'hold', reason: 'row_missing_after_move' })
    // The server says it writes the org at the epoch lgrai.app knows: held, naming that server and epoch.
    expect(await noteReportedHomes(node, [{ orgId, epoch: 3 }])).toEqual({ held: 1, released: 0 })
    const row: any = await OrgHome.findOne({ orgId: org._id }).lean()
    expect(row).toMatchObject({ home: 'global', epoch: 3, state: 'hold', hold: { reason: 'home_claimed', from: 'active', claim: { nodeId: NODE, epoch: 3 } } })
    const [held] = await heldHomes()
    expect(held).toMatchObject({ orgId, slug: 'claim-lost', home: 'global', epoch: 3, reason: 'home_claimed', claim: { nodeId: NODE, epoch: 3 }, highWater: 3 })
    expect((await alarmsOfNodes([node])).get(NODE) ?? []).toContainEqual({ kind: 'home_hold', value: 1 })
    // Said again: still one hold.
    expect(await noteReportedHomes(node, [{ orgId, epoch: 3 }])).toEqual({ held: 0, released: 0 })

    expect(await releaseHold(orgId, 'ops@lgr.test', { adopt: true })).toEqual({ home: NODE, epoch: 3, state: 'active' })
    expect(await homeOf(orgId, { fresh: true })).toMatchObject({ home: NODE, epoch: 3, state: 'active' })
    const after: any = await Org.findById(org._id).lean()
    expect(after.homeEpochHighWater).toBe(3)
    const adopted: any = await OrgHome.findOne({ orgId: org._id }).lean()
    expect(adopted).toMatchObject({ home: NODE, epoch: 3, state: 'active', released: { by: 'ops@lgr.test', how: 'adopted', reason: 'home_claimed' } })
    expect(adopted.hold).toBeUndefined()
    expect(await heldHomes()).toEqual([])
    // The record agrees now: the server's next report changes nothing.
    expect(await noteReportedHomes(node, [{ orgId, epoch: 3 }])).toEqual({ held: 0, released: 0 })
    expect(await homeOf(orgId, { fresh: true })).toMatchObject({ home: NODE, epoch: 3, state: 'active' })
  }, 60_000)

  it('a release of the rowless org records lgrai.app at the high-water epoch; the server\'s next report holds it again', async () => {
    const { org, orgId } = await rowlessOrg('claim-release', 4)
    const node = await register(NODE, [org._id])
    expect(await releaseHold(orgId, 'ops@lgr.test')).toEqual({ home: 'global', epoch: 4, state: 'active' })
    forgetAllHomes()
    expect(await isHomeHere(orgId)).toBe(true)
    // Two writers at epoch 4 do not outlast the server's next report.
    expect(await noteReportedHomes(node, [{ orgId, epoch: 4 }])).toEqual({ held: 1, released: 0 })
    forgetAllHomes()
    expect(await isHomeHere(orgId)).toBe(false)
    const row: any = await OrgHome.findOne({ orgId: org._id }).lean()
    expect(row).toMatchObject({ home: 'global', epoch: 4, state: 'hold', hold: { reason: 'home_claimed', from: 'active', claim: { nodeId: NODE, epoch: 4 } } })
    // Releasing is unchanged: lgrai.app's record stands, and the server's next report holds it again.
    expect(await releaseHold(orgId, 'ops@lgr.test')).toEqual({ home: 'global', epoch: 4, state: 'active' })
    const released: any = await OrgHome.findOne({ orgId: org._id }).lean()
    expect(released.released).toMatchObject({ by: 'ops@lgr.test', how: 'released', reason: 'home_claimed' })
    expect(await noteReportedHomes(node, [{ orgId, epoch: 4 }])).toEqual({ held: 1, released: 0 })
    const highWater: any = await Org.findById(org._id).lean()
    expect(highWater.homeEpochHighWater).toBe(4)
  }, 60_000)

  it('a restore hold of the rowless org (lgrai.app\'s at the high-water epoch) gives way to the server\'s claim, and adopting works', async () => {
    const { org, orgId } = await rowlessOrg('claim-restore', 5)
    const node = await register(NODE, [org._id])
    expect((await holdAfterRestore({ execute: true })).held).toBe(1)
    const restored: any = await OrgHome.findOne({ orgId: org._id }).lean()
    expect(restored).toMatchObject({ home: 'global', epoch: 5, state: 'hold', hold: { reason: 'dr_restore', from: 'active' } })
    expect(await noteReportedHomes(node, [{ orgId, epoch: 5 }])).toEqual({ held: 1, released: 0 })
    const claimed: any = await OrgHome.findOne({ orgId: org._id }).lean()
    expect(claimed).toMatchObject({ home: 'global', epoch: 5, state: 'hold', hold: { reason: 'home_claimed', from: 'active', claim: { nodeId: NODE, epoch: 5 } } })
    expect(await releaseHold(orgId, 'ops@lgr.test', { adopt: true })).toEqual({ home: NODE, epoch: 5, state: 'active' })
    expect(await homeOf(orgId, { fresh: true })).toMatchObject({ home: NODE, epoch: 5, state: 'active' })
    const after: any = await Org.findById(org._id).lean()
    expect(after.homeEpochHighWater).toBe(5)
  }, 60_000)

  it('unchanged: the record agreeing writes nothing, a restore hold is released by its server, a newer epoch is higher_epoch, an older report is nothing', async () => {
    const { org, orgId } = await movedOrg('claim-agrees', 2)
    const node = await register(NODE, [org._id])
    expect(await noteReportedHomes(node, [{ orgId, epoch: 2 }])).toEqual({ held: 0, released: 0 })
    const agreed: any = await OrgHome.findOne({ orgId: org._id }).lean()
    expect(agreed).toMatchObject({ home: NODE, epoch: 2, state: 'active' })
    expect(agreed.hold).toBeUndefined()
    // A restore hold of an org homed on that server: its report of the same record releases it.
    expect((await holdAfterRestore({ execute: true })).held).toBe(1)
    expect(await noteReportedHomes(node, [{ orgId, epoch: 2 }])).toEqual({ held: 0, released: 1 })
    expect(await homeOf(orgId, { fresh: true })).toMatchObject({ home: NODE, epoch: 2, state: 'active' })
    // Below what lgrai.app knows: nothing.
    expect(await noteReportedHomes(node, [{ orgId, epoch: 1 }])).toEqual({ held: 0, released: 0 })
    expect((await homeOf(orgId, { fresh: true })).state).toBe('active')
    // A newer epoch: higher_epoch, and the agreeing epoch said after it leaves that hold as it is.
    expect(await noteReportedHomes(node, [{ orgId, epoch: 3 }])).toEqual({ held: 1, released: 0 })
    expect(await noteReportedHomes(node, [{ orgId, epoch: 2 }])).toEqual({ held: 0, released: 0 })
    const newer: any = await OrgHome.findOne({ orgId: org._id }).lean()
    expect(newer).toMatchObject({ home: NODE, epoch: 2, state: 'hold', hold: { reason: 'higher_epoch', claim: { nodeId: NODE, epoch: 3 } } })
  }, 60_000)

  it('a row naming another server is left alone; a row naming the reporting server at an older epoch is held with its claim', async () => {
    const other = await movedOrg('claim-other', 3, OTHER)
    const older = await movedOrg('claim-older', 2)
    await Org.collection.updateOne({ _id: older.org._id }, { $set: { homeEpochHighWater: 3 } })
    forgetAllHomes()
    const node = await register(NODE, [other.org._id, older.org._id])
    await register(OTHER, [other.org._id])
    // ANOTHER server's row at the epoch this registered server reports: nothing written, nothing held.
    expect(await noteReportedHomes(node, [{ orgId: other.orgId, epoch: 3 }])).toEqual({ held: 0, released: 0 })
    const untouched: any = await OrgHome.findOne({ orgId: other.org._id }).lean()
    expect(untouched).toMatchObject({ home: OTHER, epoch: 3, state: 'active' })
    expect(untouched.hold).toBeUndefined()
    expect((await homeOf(other.orgId, { fresh: true })).state).toBe('active')
    // This server at epoch 2, while the high-water mark it reports is 3: held with its claim.
    expect(await noteReportedHomes(node, [{ orgId: older.orgId, epoch: 3 }])).toEqual({ held: 1, released: 0 })
    const held: any = await OrgHome.findOne({ orgId: older.org._id }).lean()
    expect(held).toMatchObject({ home: NODE, epoch: 2, state: 'hold', hold: { reason: 'home_claimed', from: 'active', claim: { nodeId: NODE, epoch: 3 } } })
    expect(await releaseHold(older.orgId, 'ops@lgr.test', { adopt: true })).toEqual({ home: NODE, epoch: 3, state: 'active' })
    const adopted: any = await OrgHome.findOne({ orgId: older.org._id }).lean()
    expect(adopted).toMatchObject({ home: NODE, epoch: 3, state: 'active' })
    const after: any = await Org.findById(older.org._id).lean()
    expect(after.homeEpochHighWater).toBe(3)
  }, 60_000)

  it('a server revoked, or not registered for the org, claims nothing; a claim whose server was revoked since cannot be adopted', async () => {
    const { org, orgId } = await rowlessOrg('claim-stranger', 2)
    const stranger = await register(OTHER, [])
    const revoked = await register('master-holdthird00000000', [org._id], 'revoked')
    expect(await noteReportedHomes(stranger, [{ orgId, epoch: 2 }])).toEqual({ held: 0, released: 0 })
    expect(await noteReportedHomes(revoked, [{ orgId, epoch: 2 }])).toEqual({ held: 0, released: 0 })
    const none: any = await OrgHome.findOne({ orgId: org._id }).lean()
    expect(none).toBeNull()
    // Claimed by a registered server that is revoked afterwards: adopting refuses, as for a newer record.
    const node = await register(NODE, [org._id])
    expect((await noteReportedHomes(node, [{ orgId, epoch: 2 }])).held).toBe(1)
    const byId: any = { _id: NODE }
    await ServerNode.collection.updateOne(byId, { $set: { status: 'revoked' } })
    const err = await captureRejection(releaseHold(orgId, 'ops@lgr.test', { adopt: true }))
    expect(err).toMatchObject({ statusCode: 409, code: 'server_gone' })
  }, 60_000)

  it('a missing row is written as lgrai.app\'s at the high-water epoch, never 0; a standing claim is not written again, whichever server reports', async () => {
    const lost = await rowlessOrg('claim-epoch', 6)
    const newer = await rowlessOrg('claim-newer', 3)
    const node = await register(NODE, [lost.org._id, newer.org._id])
    const other = await register(OTHER, [lost.org._id, newer.org._id])
    expect(await noteReportedHomes(node, [{ orgId: lost.orgId, epoch: 6 }])).toEqual({ held: 1, released: 0 })
    const inserted: any = await OrgHome.findOne({ orgId: lost.org._id }).lean()
    expect(inserted).toMatchObject({ home: 'global', epoch: 6, state: 'hold', hold: { reason: 'home_claimed', claim: { nodeId: NODE, epoch: 6 } } })
    // A second server claiming the same epoch writes nothing: the first claim stands.
    expect(await noteReportedHomes(other, [{ orgId: lost.orgId, epoch: 6 }])).toEqual({ held: 0, released: 0 })
    const still: any = await OrgHome.findOne({ orgId: lost.org._id }).lean()
    expect(still.hold.claim).toMatchObject({ nodeId: NODE, epoch: 6 })
    // A release keeps lgrai.app's record at 6: the high-water mark is not lowered.
    expect(await releaseHold(lost.orgId, 'ops@lgr.test')).toEqual({ home: 'global', epoch: 6, state: 'active' })
    const kept: any = await Org.findById(lost.org._id).lean()
    expect(kept.homeEpochHighWater).toBe(6)
    // Held on a newer record: a claim at the epoch lgrai.app knows leaves that hold as it is.
    expect(await noteReportedHomes(node, [{ orgId: newer.orgId, epoch: 4 }])).toEqual({ held: 1, released: 0 })
    expect(await noteReportedHomes(other, [{ orgId: newer.orgId, epoch: 3 }])).toEqual({ held: 0, released: 0 })
    const stands: any = await OrgHome.findOne({ orgId: newer.org._id }).lean()
    expect(stands.hold).toMatchObject({ reason: 'higher_epoch', claim: { nodeId: NODE, epoch: 4 } })
  }, 60_000)

  it('a newer record for an org whose row is lost: the row is written at the epoch lgrai.app knows, and a release keeps the high-water mark', async () => {
    const { org, orgId } = await rowlessOrg('claim-newer-release', 3)
    const node = await register(NODE, [org._id])
    expect(await noteReportedHomes(node, [{ orgId, epoch: 4 }])).toEqual({ held: 1, released: 0 })
    const held: any = await OrgHome.findOne({ orgId: org._id }).lean()
    expect(held).toMatchObject({ home: 'global', epoch: 3, state: 'hold', hold: { reason: 'higher_epoch', claim: { nodeId: NODE, epoch: 4 } } })
    // lgrai.app's record stands: the mark stays where it was, so the org is still known to have moved.
    expect(await releaseHold(orgId, 'ops@lgr.test')).toEqual({ home: 'global', epoch: 3, state: 'active' })
    const after: any = await Org.findById(org._id).lean()
    expect(after.homeEpochHighWater).toBe(3)
    // The server still reports its newer record: the org is held again, and adopting makes the server home at 4.
    forgetAllHomes()
    expect(await noteReportedHomes(node, [{ orgId, epoch: 4 }])).toEqual({ held: 1, released: 0 })
    expect(await releaseHold(orgId, 'ops@lgr.test', { adopt: true })).toEqual({ home: NODE, epoch: 4, state: 'active' })
    const adopted: any = await Org.findById(org._id).lean()
    expect(adopted.homeEpochHighWater).toBe(4)
  }, 60_000)
})
