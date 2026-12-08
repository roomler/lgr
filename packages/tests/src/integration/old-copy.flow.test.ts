import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { rmSync } from 'node:fs'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { type Shop, orgDir, recorded, shop, sockets, verifiedCopy } from '../helpers/move-fixtures'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AuditLog, GlobalAuditEntry, Org, OrgHome, OrgMove, ServerNode } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { movesForNode, preflightMove, startMove } from 'services/biz/move/move.service'
import { tenureEnd } from 'services/biz/move/move-back.service'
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

async function oldCopyRemoved(token: string, body: Record<string, unknown>) {
  const res = await app.handle(new Request('http://localhost/api/node/v1/old-copy-removed', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  const text = await res.text()
  return { status: res.status, body: text.startsWith('{') ? JSON.parse(text) : text }
}

/** What a server says when its administrator removed its old copy of the org. */
const report = (orgId: unknown, removalId = 'removal-1') => ({
  orgId: String(orgId), removalId, at: '2026-12-08T10:00:00.000Z', by: 'site admin', documents: [{ name: 'contacts', count: 3 }, { name: 'invoices', count: 7 }],
})

/** The removals a server's registration row holds. */
const removalsOf = async (nodeId: string) => (((await ServerNode.findById(nodeId).lean()) as any).oldCopyRemovals ?? []) as any[]

/** The audit entries of the org's removals: in its trail, and those lgrai.app keeps while the org lives elsewhere. */
const removalEntries = async (orgId: unknown) => [
  ...(await AuditLog.find({ orgId, entityType: 'old_copy' }).lean()),
  ...(await GlobalAuditEntry.find({ orgId, entityType: 'old_copy' }).lean()),
] as any[]

/** The preflight's line about the server's old copy of the org: the one that carries a `code`. */
const oldCopyLine = async (s: Shop) => (await preflightMove(String(s.orgId), s.nodeId, s.allow, 0)).checks.find(c => c.code) as any

describe('a server reports that it removed its old copy of an org (POST /api/node/v1/old-copy-removed)', () => {
  it('tells a server the history does not name nothing, and records nothing', async () => {
    const theirs = await aShop()
    const stranger = await aShop()
    const audited = await AuditLog.countDocuments({ orgId: theirs.orgId })
    const answers = [
      await oldCopyRemoved(stranger.token, report(theirs.orgId)),
      await oldCopyRemoved(stranger.token, report(new mongoose.Types.ObjectId().toHexString())),
      await oldCopyRemoved(stranger.token, report('not-an-id')),
    ]
    for (const answer of answers) expect(answer).toEqual({ status: 404, body: { code: 'not_found' } })
    expect(await removalsOf(stranger.nodeId)).toEqual([])
    expect(await AuditLog.countDocuments({ orgId: theirs.orgId })).toBe(audited)
  })

  it('refuses a report from the server the org lives on, and records nothing', async () => {
    const s = await aShop()
    await homedOn(s.orgId, s.nodeId, 2)
    expect(await oldCopyRemoved(s.token, report(s.orgId))).toEqual({ status: 409, body: { code: 'lives_here' } })
    expect(await removalsOf(s.nodeId)).toEqual([])
    expect(await removalEntries(s.orgId)).toEqual([])
  })

  it('refuses a report while a move of the org is under way, and records nothing', async () => {
    const s = await aShop()
    await startMove(String(s.orgId), s.nodeId, { id: String(s.ana.user._id) }, s.allow)
    expect(await oldCopyRemoved(s.token, report(s.orgId))).toEqual({ status: 409, body: { code: 'moving' } })
    expect(await removalsOf(s.nodeId)).toEqual([])
    expect(await removalEntries(s.orgId)).toEqual([])
  })

  it('lifts each refusal of the check before a move to that server', async () => {
    const histories: Record<string, (s: Shop) => Promise<unknown>> = {
      no_record: async s => recorded(s, 'to_master', 'global', s.nodeId, 20),
      ended_in_promotion: async s => {
        await recorded(s, 'to_master', 'global', s.nodeId, 20)
        await recorded(s, 'promote', s.nodeId, 'global', 10)
      },
      digests_not_kept: async s => {
        await recorded(s, 'to_master', 'global', s.nodeId, 20)
        await recorded(s, 'to_global', s.nodeId, 'global', 10)
      },
      tenure_open: async s => {
        await recorded(s, 'to_master', 'global', s.nodeId, 30)
        await recorded(s, 'to_global', s.nodeId, 'global', 20, { verified: verifiedCopy() })
        await recorded(s, 'to_master', 'global', s.nodeId, 10)
      },
    }
    for (const [code, history] of Object.entries(histories)) {
      const s = await aShop()
      await history(s)
      expect({ code, line: await oldCopyLine(s) }).toMatchObject({ code, line: { name: `old_copy_${code}`, ok: false, code } })
      expect({ code, status: (await oldCopyRemoved(s.token, report(s.orgId))).status }).toEqual({ code, status: 200 })
      expect({ code, line: await oldCopyLine(s), ok: (await preflightMove(String(s.orgId), s.nodeId, s.allow, 0)).ok }).toEqual({ code, line: undefined, ok: true })
    }
  }, 60_000)

  it('turns a take-over of the old copy into a plain move: the move carries no take-over', async () => {
    const s = await aShop()
    await recorded(s, 'to_master', 'global', s.nodeId, 20)
    await recorded(s, 'to_global', s.nodeId, 'global', 10, { verified: verifiedCopy() })
    expect(await oldCopyLine(s)).toMatchObject({ name: 'take_over', ok: true, code: 'take_over' })
    expect((await oldCopyRemoved(s.token, report(s.orgId))).status).toBe(200)
    expect(await tenureEnd(String(s.orgId), s.nodeId)).toEqual({ kind: 'plain' })
    expect(await oldCopyLine(s)).toBeUndefined()
    forgetAllHomes()
    const move: any = await startMove(String(s.orgId), s.nodeId, { id: String(s.ana.user._id) }, s.allow)
    expect(((await OrgMove.findById(move._id).lean()) as any)).toMatchObject({ kind: 'to_master', state: 'freezing', to: s.nodeId })
    expect(((await OrgMove.findById(move._id).lean()) as any).takeOver).toBeUndefined()
    expect((await movesForNode(s.nodeId)).find(v => v.id === String(move._id))).not.toHaveProperty('takeOver')
  })

  it('counts a removal only until a later move to that server finishes: the next move back leaves a copy that counts', async () => {
    const s = await aShop()
    await recorded(s, 'to_master', 'global', s.nodeId, 30)
    await recorded(s, 'to_global', s.nodeId, 'global', 20)
    expect((await oldCopyRemoved(s.token, report(s.orgId, 'first'))).status).toBe(200)
    expect(await tenureEnd(String(s.orgId), s.nodeId)).toEqual({ kind: 'plain' })
    // lgrai.app heard of it 15 minutes ago, and the org moved to the server again after that.
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { 'oldCopyRemovals.0.heardAt': new Date(Date.now() - 15 * 60_000) } })
    await recorded(s, 'to_master', 'global', s.nodeId, 10)
    expect(await tenureEnd(String(s.orgId), s.nodeId)).toMatchObject({ kind: 'refused', code: 'tenure_open' })
    const back = await recorded(s, 'to_global', s.nodeId, 'global', 5, { verified: verifiedCopy() })
    expect(await tenureEnd(String(s.orgId), s.nodeId)).toMatchObject({ kind: 'take_over', moveBackId: String(back._id) })
    // A report of the new copy's removal replaces the old one, and counts.
    expect((await oldCopyRemoved(s.token, report(s.orgId, 'second'))).status).toBe(200)
    expect((await removalsOf(s.nodeId)).map(r => r.removalId)).toEqual(['second'])
    expect(await tenureEnd(String(s.orgId), s.nodeId)).toEqual({ kind: 'plain' })
  })

  it('keeps one removal per org and audits each removal once: a repeated report changes nothing', async () => {
    const s = await aShop()
    await recorded(s, 'to_master', 'global', s.nodeId, 20)
    await recorded(s, 'to_global', s.nodeId, 'global', 10, { verified: verifiedCopy() })
    const first = await oldCopyRemoved(s.token, report(s.orgId))
    const again = await oldCopyRemoved(s.token, report(s.orgId))
    expect(first.status).toBe(200)
    expect(again).toEqual(first)
    const [kept, ...more] = await removalsOf(s.nodeId)
    expect(more).toEqual([])
    expect({ ...kept, orgId: String(kept.orgId) }).toEqual({
      orgId: String(s.orgId), removalId: 'removal-1', heardAt: expect.any(Date), at: '2026-12-08T10:00:00.000Z', by: 'site admin',
      documents: [{ name: 'contacts', count: 3 }, { name: 'invoices', count: 7 }],
    })
    expect(first.body).toEqual({ ok: true, removalId: 'removal-1', heardAt: kept.heardAt.toISOString() })
    const entries = await removalEntries(s.orgId)
    expect(entries.length).toBe(1)
    expect(entries[0]).toMatchObject({ action: 'delete', module: 'admin', entityType: 'old_copy', entityId: 'removal-1', entityName: `on ${s.nodeId}`, actor: { kind: 'system', name: 'old-copy-removed' } })
    // A new removal of the org replaces the entry, and is audited once.
    expect((await oldCopyRemoved(s.token, report(s.orgId, 'removal-2'))).status).toBe(200)
    expect((await removalsOf(s.nodeId)).map(r => r.removalId)).toEqual(['removal-2'])
    expect((await removalEntries(s.orgId)).map(e => e.entityId).sort()).toEqual(['removal-1', 'removal-2'])
  })

  it('leaves another server of the org as it was', async () => {
    const s = await aShop()
    const other = await aShop()
    for (const nodeId of [s.nodeId, other.nodeId]) {
      await recorded(s, 'to_master', 'global', nodeId, 20)
      await recorded(s, 'to_global', nodeId, 'global', 10, { verified: verifiedCopy() })
    }
    expect((await oldCopyRemoved(s.token, report(s.orgId))).status).toBe(200)
    expect(await tenureEnd(String(s.orgId), s.nodeId)).toEqual({ kind: 'plain' })
    expect(await tenureEnd(String(s.orgId), other.nodeId)).toMatchObject({ kind: 'take_over' })
    expect(await removalsOf(other.nodeId)).toEqual([])
  })

  it('refuses a report beyond its bounds, and records nothing', async () => {
    const s = await aShop()
    const bodies = [
      { ...report(s.orgId), removalId: 'r'.repeat(65) },
      { ...report(s.orgId), removalId: 'not an id' },
      { ...report(s.orgId), at: 'a'.repeat(65) },
      { ...report(s.orgId), by: 'b'.repeat(201) },
      { ...report(s.orgId), documents: Array.from({ length: 201 }, (_, i) => ({ name: `c${i}`, count: 1 })) },
      { ...report(s.orgId), documents: [{ name: '$where', count: 1 }] },
      { ...report(s.orgId), documents: [{ name: 'contacts', count: -1 }] },
    ]
    for (const [i, body] of bodies.entries()) expect({ i, status: (await oldCopyRemoved(s.token, body)).status }).toEqual({ i, status: 422 })
    expect(await removalsOf(s.nodeId)).toEqual([])
  })

  it('counts the report as control traffic, as the question before it is', () => {
    expect(trafficKind('http', 'POST /old-copy-removed')).toEqual({ kind: 'POST /old-copy-removed', carries: 'control' })
  })
})
