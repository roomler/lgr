import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { config } from 'config'
import { BackupRun, Desktop, FiscalDevice, OrgHome, Outbox, ReplOrg } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { linkAlarmsTick } from 'services/biz/home/series-lock.service'
import { serverStatus } from 'services/biz/node/server-status'
import { serverStatusController } from '../../../api/src/controllers/server-status.controller'
import type { Types } from 'mongoose'

/**
 * A master's own status page (FR-20.98, FR-20.50, plan step P3-8b): what the supervisor last wrote
 * of itself (`state/status.json`, beside the node token), what this database says of the org, and
 * the Прил. 32 fields. An org's admin sees this org's licence, devices and desktops, never another
 * org's on the same server; on lgrai.app the page is not there.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const NODE = 'master-statustest000000'
const saved = { role: config.node.role, id: (config.node as any).id, tokenFile: config.outbox.tokenFile }
let root = ''

beforeAll(async () => {
  await setupTestDB()
}, 60_000)
afterAll(async () => {
  await teardownTestDB()
}, 60_000)
beforeEach(() => {
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = NODE
  root = mkdtempSync(join(tmpdir(), 'lgr-status-'))
  mkdirSync(join(root, 'state'), { recursive: true })
  ;(config.outbox as any).tokenFile = join(root, 'state', 'node-token.json')
})
afterEach(async () => {
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  ;(config.outbox as any).tokenFile = saved.tokenFile
  forgetAllHomes()
  if (root) rmSync(root, { recursive: true, force: true })
  await clearCollections()
}, 60_000)

/** What the supervisor writes every 30 s (`status_file.rs`), as of `writtenAt`. */
function writeStatus(writtenAt: Date, licences: any[], said: Record<string, unknown> = {}) {
  writeFileSync(join(root, 'state', 'status.json'), JSON.stringify({
    service: 'lgr-server',
    version: '0.9.0',
    uptimeSecs: 3600,
    front: { apiPort: 4001, controlSocket: join(root, 'api.sock') },
    registration: { server: 'https://lgrai.test', nodeId: NODE, linkLevel: 'full', orgs: [], registeredAt: 1 },
    uplink: { interactive: { state: 'connected' }, bulk: { state: 'connected', pacing: { rateBytesPerSec: 65536, delayMs: 12, cuts: 3 } } },
    children: [{ name: 'mongod', state: 'running', failures: 0 }, { name: 'api', state: 'running', failures: 1 }],
    licences,
    update: { state: 'deferred', running: '0.9.0', supto: '1', available: '0.9.1', reason: 'a till is open', blockedWindows: 2, alarm: false, checkedAt: 1 },
    // #356/#380, #373: as `arp.rs` and `night_restart.rs` publish them.
    addressCheck: { on: true, address: '10.0.0.5', interface: 'enp1s0', conflict: { address: '10.0.0.5', otherMac: '52:54:00:ab:cd:ef', interface: 'enp1s0', firstSeen: new Date(writtenAt.getTime() - 3600_000).toISOString(), at: writtenAt.toISOString(), probableClone: true } },
    nightRestart: { enabled: true, window: '22:00-06:00', pending: true, libraries: ['/usr/lib/libssl.so.3'], processes: ['lgr-server'], since: '2026-10-22T07:00:00Z', waiting: 'waits: 2 POS session(s) open', blockedNights: 7, alarm: true, checkedAt: writtenAt.toISOString() },
    disk: { freeBytes: 40 * 2 ** 30, totalBytes: 100 * 2 ** 30 },
    oplogWindowSecs: null,
    ...said,
    writtenAt: writtenAt.toISOString(),
  }))
}

/** Two orgs written on this server, each with its own devices, desktops and licence. */
async function twoOrgs() {
  const a = await createTestOrg({ slug: 'status-a' } as any)
  const b = await createTestOrg({ slug: 'status-b' } as any)
  const now = Date.now()
  await OrgHome.collection.insertMany([
    { orgId: a._id, home: NODE, epoch: 1, state: 'active', since: new Date() },
    { orgId: b._id, home: NODE, epoch: 1, state: 'active', since: new Date() },
  ] as any[])
  await ReplOrg.collection.insertMany([{ orgId: a._id, seq: 42 }, { orgId: b._id, seq: 7 }] as any[])
  await BackupRun.collection.insertMany([
    { orgId: a._id, kind: 'full', date: '2026-10-26', status: 'completed', completedAt: new Date('2026-10-26T02:00:00Z') },
    { orgId: b._id, kind: 'full', date: '2026-10-20', status: 'completed', completedAt: new Date('2026-10-20T03:33:00Z') },
  ] as any[])
  await Outbox.collection.insertMany([
    { _id: 'sa1', orgId: a._id, kind: 'mail', payload: {}, state: 'queued', nextAt: new Date() },
    { _id: 'sb1', orgId: b._id, kind: 'mail', payload: {}, state: 'queued', nextAt: new Date() },
    { _id: 'sb2', orgId: b._id, kind: 'mail', payload: {}, state: 'sending', nextAt: new Date() },
  ] as any[])
  await FiscalDevice.collection.insertMany([
    { orgId: a._id, deviceNumber: 'ED000001', name: 'Till 1', manufacturer: 'eltrade', connectionType: 'desktop', status: 'online', isActive: true },
    { orgId: a._id, deviceNumber: 'ED000002', name: 'Old till', manufacturer: 'eltrade', connectionType: 'browser', status: 'offline', isActive: false },
    { orgId: b._id, deviceNumber: 'ZK000001', name: 'B till', manufacturer: 'tremol', connectionType: 'browser', status: 'offline', isActive: true },
  ] as any[])
  await Desktop.collection.insertMany([
    { orgId: a._id, name: 'Front', status: 'active', installationId: 'i-a1', lastSeenAt: new Date(now - 60_000) },
    { orgId: a._id, name: 'Back', status: 'active', installationId: 'i-a2', lastSeenAt: new Date(now - 10 * 60_000) },
    { orgId: a._id, name: 'Gone', status: 'revoked', installationId: 'i-a3', lastSeenAt: new Date(now) },
    { orgId: b._id, name: 'B front', status: 'active', installationId: 'i-b1', lastSeenAt: new Date(now) },
  ] as any[])
  const licences = [
    { orgId: String(a._id), org: 'status-a', node: NODE, plan: 'professional', paidThrough: '2027-01-31', graceDays: 14, iat: 1 },
    { orgId: String(b._id), org: 'status-b', node: NODE, plan: 'starter', paidThrough: '2026-11-30', graceDays: 14, iat: 1 },
  ]
  return { a, b, aId: String(a._id), bId: String(b._id), licences }
}

/** lgrai.app's `/self`, as the link-alarm tick hears it: where its copy of each org stands. */
async function hearSelf(mirrors: any[]) {
  writeFileSync(config.outbox.tokenFile, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: Math.floor(Date.now() / 1000) + 3600 }))
  const fetchImpl = (async (input: any) => {
    if (new URL(String(input)).pathname === '/api/node/v1/self') return Response.json({ mirrors })
    return new Response('{}', { status: 404 })
  }) as unknown as typeof fetch
  await linkAlarmsTick(fetchImpl)
}

describe('a master\'s status page (P3-8b)', () => {
  it('what the supervisor wrote, and this org\'s own: never another org\'s on the same server', async () => {
    const { aId, bId, licences } = await twoOrgs()
    const now = new Date()
    writeStatus(new Date(now.getTime() - 10_000), licences)
    const lastPageAt = new Date(now.getTime() - 30_000).toISOString()
    await hearSelf([{ orgId: aId, watermark: 40, lastPageAt }, { orgId: bId, watermark: 7, lastPageAt }])

    const s: any = await serverStatus(aId, now)
    expect(s.supervisor).toMatchObject({
      version: '0.9.0',
      uptimeSecs: 3600,
      fresh: true,
      children: [{ name: 'mongod', state: 'running', failures: 0 }, { name: 'api', state: 'running', failures: 1 }],
      uplink: { interactive: 'connected', bulk: 'connected', pacing: { rateBytesPerSec: 65536, delayMs: 12 } },
      update: { state: 'deferred', running: '0.9.0', available: '0.9.1', reason: 'a till is open', blockedWindows: 2, alarm: false, supto: '1', suptoWaiting: null },
      addressCheck: { on: true, reason: null, address: '10.0.0.5', conflict: { address: '10.0.0.5', otherMac: '52:54:00:ab:cd:ef', probableClone: true, current: true }, byWindows: false, notLookedAt: null, notUsed: null },
      nightRestart: { since: '2026-10-22T07:00:00Z', waiting: 'waits: 2 POS session(s) open', blockedNights: 7, alarm: true, byWindows: false },
      disk: { freeBytes: 40 * 2 ** 30, totalBytes: 100 * 2 ** 30 },
      // A new server: its oplog has not wrapped. And a supervisor from before the routine says
      // nothing of the database.
      oplogWindowSecs: null,
      database: null,
      linkLevel: 'full',
    })
    // The library paths stay on the server; only the count and the reason are shown.
    expect(JSON.stringify(s.supervisor.nightRestart)).not.toContain('libssl')
    expect(s.org).toMatchObject({
      home: { here: true, state: 'active', numberingLocked: false },
      journalHead: 42,
      // lgrai.app holds 40 of the 42 changes recorded here.
      mirror: { watermark: 40, behind: 2, lastPageAt },
      outboxQueued: 1,
      licence: { plan: 'professional', paidThrough: '2027-01-31', graceDays: 14, error: null },
      fiscalDevices: [{ name: 'Till 1', deviceNumber: 'ED000001', manufacturer: 'eltrade', connectionType: 'desktop', status: 'online' }],
      // Two active desktops, one seen in the last five minutes; the removed one does not count.
      desktops: { active: 2, online: 1 },
    })
    expect(new Date(s.org.lastBackupAt).toISOString()).toBe('2026-10-26T02:00:00.000Z')
    expect(s.pril32).toMatchObject({ installation: 'lan', database: 'MongoDB', mirror: 'https://lgrai.test', linkLevel: 'full', desktops: 2, version: '0.9.0', supto: '1' })
    expect(typeof s.pril32.host).toBe('string')
    // Nothing of the other org, and nothing of the supervisor's own plumbing.
    const wire = JSON.stringify(s)
    for (const other of ['starter', 'ZK000001', 'B front', '2026-10-20T03:33', 'controlSocket', 'api.sock']) expect(wire).not.toContain(other)

    // The other org's admin sees the other org.
    const t: any = await serverStatus(bId, now)
    expect(t.org).toMatchObject({ journalHead: 7, mirror: { behind: 0 }, outboxQueued: 2, licence: { plan: 'starter' }, desktops: { active: 1, online: 1 } })
    expect(t.org.fiscalDevices.map((d: any) => d.deviceNumber)).toEqual(['ZK000001'])
  }, 60_000)

  it('the oplog window as the supervisor measured it, and the database beside what its data is compatible with (P1-2)', async () => {
    const { aId, licences } = await twoOrgs()
    const now = new Date()
    const read = async () => ((await serverStatus(aId, now)) as any).supervisor
    // A full oplog that reaches nine days back, and data at its binaries' release.
    const current = { version: '7.0.30', compatibility: '7.0', binaries: '7.0', state: 'current', reason: null, error: null, behindSince: null }
    writeStatus(now, licences, { oplogWindowSecs: 9 * 86_400, database: current })
    expect((await read()).oplogWindowSecs).toBe(9 * 86_400)
    expect((await read()).database).toEqual(current)
    // Zero is a window (an oplog that wrapped within the second): never read as "not full yet".
    writeStatus(now, licences, { oplogWindowSecs: 0 })
    expect((await read()).oplogWindowSecs).toBe(0)
    // Data that lags its binaries, as the routine says it: since when, and why it is not raised.
    const behindSince = new Date(now.getTime() - 3 * 86_400_000).toISOString()
    const failing = { version: '8.0.4', compatibility: '7.0', binaries: '8.0', state: 'failing', reason: null, error: 'no answer within 120 s', behindSince }
    writeStatus(now, licences, { database: failing })
    expect((await read()).database).toEqual(failing)
    const waiting = { ...failing, state: 'waiting', reason: 'the update to 0.9.1 is still being watched', error: null }
    writeStatus(now, licences, { database: waiting })
    expect((await read()).database).toEqual(waiting)
    // Not yet read: no version is shown as if it were today's.
    writeStatus(now, licences, { database: { version: null, compatibility: null, binaries: null, state: 'unknown', reason: null, error: 'no answer within 10 s', behindSince: null } })
    expect((await read()).database).toMatchObject({ version: null, compatibility: null, state: 'unknown' })
    // Only what the page shows crosses: nothing else the supervisor may add to it later.
    writeStatus(now, licences, { database: { ...current, somethingElse: 'x' } })
    expect((await read()).database).toEqual(current)
    // The operator's own database: the supervisor runs none, and says so with nothing else.
    const external = { version: null, compatibility: null, binaries: null, state: 'external', reason: null, error: null, behindSince: null }
    writeStatus(now, licences, { database: external })
    expect((await read()).database).toEqual(external)
    // A supervisor from before the routine says nothing of it.
    writeStatus(now, licences, { database: null })
    expect((await read()).database).toBeNull()
  }, 60_000)

  it('on Windows, that its address check is Windows\' own (FR-20.130)', async () => {
    const { aId, licences } = await twoOrgs()
    const now = new Date()
    // As `arp_windows.rs` publishes it.
    writeStatus(now, licences, { addressCheck: { on: true, by: 'windows', address: '192.0.2.10', interface: 'Ethernet', conflict: null } })
    const s: any = await serverStatus(aId, now)
    expect(s.supervisor.addressCheck).toEqual({ on: true, reason: null, address: '192.0.2.10', conflict: null, byWindows: true, notLookedAt: null, notUsed: null })
    // A Windows without the DHCP client's log: which part is not looked at, the rest is.
    const notLookedAt = 'the DHCP client\'s log, which this Windows does not have'
    writeStatus(now, licences, { addressCheck: { on: true, by: 'windows', address: '192.0.2.10', interface: 'Ethernet', conflict: null, notLookedAt } })
    expect((await serverStatus(aId, now) as any).supervisor.addressCheck).toEqual({ on: true, reason: null, address: '192.0.2.10', conflict: null, byWindows: true, notLookedAt, notUsed: null })
    // #1701: a fixed address Windows found taken and does not use, beside a log it cannot read.
    writeStatus(now, licences, { addressCheck: { on: false, by: 'windows', reason: 'shut', conflict: null, notUsed: '192.0.2.10' } })
    expect((await serverStatus(aId, now) as any).supervisor.addressCheck).toEqual({ on: false, reason: 'shut', address: null, conflict: null, byWindows: true, notLookedAt: null, notUsed: '192.0.2.10' })
  }, 60_000)

  it('on Windows, that the machine waits to be restarted by Windows itself (FR-20.130)', async () => {
    const { aId, licences } = await twoOrgs()
    const now = new Date()
    const waiting = 'waits for Windows to restart the machine in the maintenance window, 22:00-06:00 (active hours 06:00-22:00)'
    // As `night_restart_windows.rs` publishes it; the active hours null when it cannot read them.
    for (const activeHours of [{ start: 6, end: 22, by: 'server', keepsWindow: true, moved: false }, null]) {
      writeStatus(now, licences, { nightRestart: { enabled: true, window: '22:00-06:00', pending: true, libraries: ['RebootPending'], processes: [], since: '2026-12-20T21:00:00Z', waiting, blockedNights: 2, alarm: false, last: null, activeHours, unread: null } })
      const s: any = await serverStatus(aId, now)
      expect(s.supervisor.nightRestart).toEqual({ since: '2026-12-20T21:00:00Z', waiting, blockedNights: 2, alarm: false, byWindows: true })
    }
    // It cannot tell whether one waits, and knew of one before: nothing is said to wait since then.
    const cannot = 'this server cannot tell whether Windows waits to restart the machine: the key is shut'
    writeStatus(now, licences, { nightRestart: { enabled: true, window: '22:00-06:00', pending: true, libraries: [], processes: [], since: '2026-12-20T21:00:00Z', waiting: cannot, blockedNights: 2, alarm: false, last: null, activeHours: null, unread: 'the key is shut' } })
    const s: any = await serverStatus(aId, now)
    expect(s.supervisor.nightRestart).toEqual({ since: null, waiting: cannot, blockedNights: 2, alarm: false, byWindows: true })
  }, 60_000)

  it('a version the server refused to switch to, with or without an offer for it (P1-2)', async () => {
    const { aId, licences } = await twoOrgs()
    const now = new Date()
    const read = async () => ((await serverStatus(aId, now)) as any).supervisor
    const reason = 'its database is mongod 9.0.1, which opens data compatible with 8.0 and 9.0, and this server\'s data is compatible with 7.0'
    const refused = { version: '0.9.5', at: '2026-12-06T10:00:00Z', reason }
    // No link to lgrai.app, so no offer: the status has no `update` to hang the refusal on.
    writeStatus(now, licences, { update: null, updateRefused: refused })
    expect((await read()).updateRefused).toEqual(refused)
    expect((await read()).update).toBeNull()
    // Only what the page shows crosses.
    writeStatus(now, licences, { updateRefused: { ...refused, somethingElse: 'x' } })
    expect((await read()).updateRefused).toEqual(refused)
    // Nothing was refused, a supervisor from before the routine, and what is not a refusal at all.
    for (const said of [{ updateRefused: null }, {}, { updateRefused: 'yes' }, { updateRefused: { at: refused.at, reason } }, { updateRefused: { version: '', at: refused.at, reason } }]) {
      writeStatus(now, licences, said)
      expect((await read()).updateRefused).toBeNull()
    }
  }, 60_000)

  it('the proxy that refuses the server is said by its cause, and never by the error (#1850)', async () => {
    const { aId, licences } = await twoOrgs()
    const now = new Date()
    const error = 'the proxy 10.1.2.3:3128 refused the tunnel: HTTP/1.1 407 Proxy Authentication Required'
    const way = { proxy: '10.1.2.3:3128', by: 'machine_pac' }
    const uplink = async (interactive: object, bulk: object) => {
      writeStatus(now, licences, { uplink: { interactive, bulk } })
      const status = await serverStatus(aId, now)
      expect(JSON.stringify(status)).not.toContain('10.1.2.3')
      return (status as any).supervisor.uplink
    }
    const refused = (cause: unknown) => ({ state: 'backoff', error, cause, way, retryInSecs: 60 })
    for (const cause of ['proxy_login', 'proxy_login_network', 'proxy_refused']) {
      expect(await uplink(refused(cause), refused(cause))).toEqual({ interactive: 'backoff', bulk: 'backoff', pacing: null, proxyCause: cause })
    }
    // One socket is enough, and it may be the one that tries again just now.
    expect((await uplink({ state: 'connected', way }, { state: 'connecting', cause: 'proxy_login', way })).proxyCause).toBe('proxy_login')
    // Connected; a line that is down; a supervisor from before it; a cause this version does not know.
    for (const said of [{ state: 'connected', way }, refused(null), { state: 'backoff', error }, refused('something_newer'), refused({ $ne: 1 })]) {
      expect((await uplink(said, said)).proxyCause).toBeNull()
    }
  }, 60_000)

  it('a version a package installed and the service has not started yet (#1062)', async () => {
    const { aId, licences } = await twoOrgs()
    const now = new Date()
    const read = async () => ((await serverStatus(aId, now)) as any).supervisor
    writeStatus(now, licences, { version: '1.0.0', homeVersion: '1.0.0', waitsForRestart: '1.0.2' })
    expect(await read()).toMatchObject({ version: '1.0.0', homeVersion: '1.0.0', waitsForRestart: '1.0.2' })
    // Restarted onto it, a supervisor from before #1062, and what is not a version at all.
    for (const said of [{ homeVersion: '1.0.2', waitsForRestart: null }, {}, { waitsForRestart: '' }, { waitsForRestart: 102 }]) {
      writeStatus(now, licences, said)
      expect((await read()).waitsForRestart).toBeNull()
    }
    writeStatus(now, licences, {})
    expect((await read()).homeVersion).toBeNull()
  }, 60_000)

  it('the version whose API serves, after a handover (B52)', async () => {
    const { aId, licences } = await twoOrgs()
    const now = new Date()
    const read = async () => {
      const s = (await serverStatus(aId, now)) as any
      return [s.supervisor.version, s.supervisor.homeVersion, s.pril32.version]
    }
    // One version, the binary's own beside it (a bundle published again under another one): as before.
    writeStatus(now, licences, { version: '1.0.0', homeVersion: '1.0.1', apiVersion: '1.0.1' })
    expect(await read()).toEqual(['1.0.0', '1.0.1', '1.0.0'])
    // Its first API not started yet, and a supervisor from before the word.
    for (const said of [{ apiVersion: null }, {}]) {
      writeStatus(now, licences, { version: '1.0.0', homeVersion: '1.0.0', ...said })
      expect(await read()).toEqual(['1.0.0', '1.0.0', '1.0.0'])
    }
    writeStatus(now, licences, { version: '1.0.0', homeVersion: '1.0.0', apiVersion: '1.0.2' })
    expect(await read()).toEqual(['1.0.2', '1.0.2', '1.0.2'])
  }, 60_000)

  it('says when the supervisor is not writing, and still shows the org', async () => {
    const { aId, licences } = await twoOrgs()
    const now = new Date()
    // Five minutes old: the supervisor stopped writing.
    writeStatus(new Date(now.getTime() - 5 * 60_000), licences)
    const stale: any = await serverStatus(aId, now)
    expect(stale.supervisor.fresh).toBe(false)
    // No file at all: no supervisor, the org as this database holds it.
    rmSync(join(root, 'state', 'status.json'))
    const none: any = await serverStatus(aId, now)
    expect(none.supervisor).toBeNull()
    expect(none.org).toMatchObject({ journalHead: 42, licence: null, desktops: { active: 2 } })
    expect(none.pril32).toMatchObject({ mirror: null, linkLevel: null, version: null })
  }, 60_000)

  it('an unreadable licence is said to be, without its contents', async () => {
    const { aId } = await twoOrgs()
    writeStatus(new Date(), [{ orgId: aId, error: 'the signature does not verify' }])
    const s: any = await serverStatus(aId)
    expect(s.org.licence).toEqual({ plan: null, paidThrough: null, graceDays: null, error: 'the signature does not verify' })
  }, 60_000)

  it('is not there on lgrai.app, nor for an id that is not one', async () => {
    const { aId } = await twoOrgs()
    expect(await serverStatus('not-an-id')).toBeNull()
    ;(config.node as any).role = 'global'
    expect(await serverStatus(aId)).toBeNull()
  }, 60_000)
})

describe('the routes (P3-8b)', () => {
  const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
  const app = new Elysia().use(serverStatusController)
  async function tokenFor(user: { id: string; orgId: string; role: string }) {
    return (signer as any).decorator.jwt.sign({ id: user.id, orgId: user.orgId, role: user.role, email: `${user.role}@status.test`, username: user.role, permissions: [] })
  }
  async function call(path: string, token?: string) {
    const res = await app.handle(new Request(`http://localhost${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }))
    let json: any = null
    try { json = await res.json() } catch { /* empty */ }
    return { status: res.status, json }
  }

  it('for the org\'s admins on the server: 401 anonymous, 403 a member or another org, 404 on lgrai.app', async () => {
    const { a, aId, bId, licences } = await twoOrgs()
    writeStatus(new Date(), licences)
    const admin = await createTestUser(a._id as Types.ObjectId, { email: 'admin@status.test', role: 'admin' } as any)
    const member = await createTestUser(a._id as Types.ObjectId, { email: 'member@status.test', role: 'member' } as any)
    const adminToken = await tokenFor({ id: String(admin._id), orgId: aId, role: 'admin' })
    const memberToken = await tokenFor({ id: String(member._id), orgId: aId, role: 'member' })

    expect((await call(`/org/${aId}/server/status`)).status).toBe(401)
    expect((await call(`/org/${aId}/server/here`)).status).toBe(401)

    const ok = await call(`/org/${aId}/server/status`, adminToken)
    expect(ok.status).toBe(200)
    expect(ok.json.status.org.licence).toMatchObject({ plan: 'professional' })
    expect((await call(`/org/${aId}/server/here`, adminToken)).json).toEqual({ server: true })

    expect((await call(`/org/${aId}/server/status`, memberToken)).status).toBe(403)
    expect((await call(`/org/${aId}/server/here`, memberToken)).json).toEqual({ server: false })
    // The admin of one org on this server, asking for another's: the tenant guard.
    expect((await call(`/org/${bId}/server/status`, adminToken)).status).toBe(403)

    ;(config.node as any).role = 'global'
    expect((await call(`/org/${aId}/server/status`, adminToken)).status).toBe(404)
    expect((await call(`/org/${aId}/server/here`, adminToken)).json).toEqual({ server: false })
  }, 60_000)
})

describe('the oplog\'s thirty days (FR-20.15)', () => {
  /** The status as `writeStatus` writes it, with the routine's object as the supervisor publishes it. */
  async function withRetention(writtenAt: Date, licences: any[], oplogRetention: unknown) {
    writeStatus(writtenAt, licences)
    const file = join(root, 'state', 'status.json')
    writeFileSync(file, JSON.stringify({ ...(await Bun.file(file).json()), oplogRetention }))
  }

  it('says whether the history keeps thirty days, and why not, beside the window that is measured', async () => {
    const { aId, licences } = await twoOrgs()
    const now = new Date()
    const read = async () => ((await serverStatus(aId, now)) as any).supervisor
    // A supervisor from before the routine, or one with no mongod of its own, says nothing of it.
    writeStatus(now, licences)
    expect((await read()).oplogRetention).toBeNull()
    // Under the floor: not kept, and why, with the disk the rule read.
    const low = { wantHours: 720, hours: 0, kept: false, reason: 'disk_low', freeBytes: 5 * 2 ** 30, totalBytes: 100 * 2 ** 30, floorBytes: 10 * 2 ** 30, resumeBytes: 20 * 2 ** 30, error: null, checkedAt: now.toISOString() }
    await withRetention(now, licences, low)
    expect((await read()).oplogRetention).toEqual(low)
    // The window that is measured stays as the supervisor wrote it.
    expect((await read()).oplogWindowSecs).toBeNull()
    const kept = { ...low, hours: 720, kept: true, reason: null, freeBytes: 60 * 2 ** 30 }
    await withRetention(now, licences, kept)
    expect((await read()).oplogRetention).toEqual(kept)
    // mongod did not answer: neither kept nor not, and the error.
    await withRetention(now, licences, { ...low, hours: null, kept: null, reason: 'unreadable', error: 'no answer within 20 s' })
    expect((await read()).oplogRetention).toMatchObject({ kept: null, reason: 'unreadable', error: 'no answer within 20 s' })
    // A start mongod has not answered yet, and a change it did not take: the reason travels as the routine named it.
    await withRetention(now, licences, { ...low, hours: null, kept: null, reason: 'checking', error: 'connection refused' })
    expect((await read()).oplogRetention).toMatchObject({ kept: null, reason: 'checking', error: 'connection refused' })
    await withRetention(now, licences, { ...kept, hours: 0, kept: false, reason: 'command_failed', error: 'not authorized' })
    expect((await read()).oplogRetention).toMatchObject({ kept: false, reason: 'command_failed', error: 'not authorized' })
    // Not an object: nothing.
    await withRetention(now, licences, 'garbage')
    expect((await read()).oplogRetention).toBeNull()
  }, 60_000)
})
