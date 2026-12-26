import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import { jwt } from '@elysiajs/jwt'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { config } from 'config'
import { Desktop, DesktopRollout, FiscalPresence, OrgHome } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { getDeviceStatus, registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { resetDesktopReleaseCache } from 'services/biz/desktop/release-download'
import { setHubAnsweringSince } from 'services/biz/desktop/till-sells.service'
import { LEGACY_TRIAL_MS, askTurn, deviceRefusedBy, legacyManifestTurn } from 'services/biz/desktop/till-turn.service'
import { WENT_BACK_QUIET_MS } from 'services/biz/desktop/till-turn-went-back.service'
import { confirmTurn } from 'services/biz/desktop/till-turn-confirm.service'
import { endTillTurn, goOnWithout, releaseAgain, rolloutsOf, stopRollout } from 'services/biz/desktop/till-turn-page.service'
import { readStop } from 'services/biz/desktop/till-turn-stop'
import { POD_ID } from 'services/biz/fiscal-presence.service'
import { createTestUser } from '../helpers/factories.js'
import { EltradeSimulator } from '../helpers/eltrade-simulator.js'
import { V, check, ok, tillCheckShop } from '../helpers/till-check-shop.js'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup.js'
import { createApiApp } from '../../../api/src/api.js'

/**
 * FR-20.128 (B57), the ways on from a check that did not end well: the way back to a shell that says no word of its turn,
 * a till gone on without in a shop where every till has a printer, and a check that never comes
 * (`docs/architecture/the-turn-protocol.md`, sections 4, 5 and 8).
 */

const X = '1.2.2'
const Z = '1.2.4'
const MIN = 60_000
let app: any
const saved = {
  role: config.node.role, id: config.node.id, lan: { ...config.front.lan },
  dir: config.desktop.releasesDir, version: config.desktop.releaseVersion, token: config.outbox.tokenFile,
}
const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
let tmp = ''
const registered: string[] = []
beforeAll(async () => { await setupTestDB(); app = createApiApp() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  for (const id of registered.splice(0)) unregisterPrinter(id)
  Object.assign(config.node, { role: saved.role, id: saved.id })
  Object.assign(config.front.lan, saved.lan)
  Object.assign(config.desktop, { releasesDir: saved.dir, releaseVersion: saved.version })
  config.outbox.tokenFile = saved.token
  resetDesktopReleaseCache()
  forgetAllHomes()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  tmp = ''
  await clearCollections()
}, 30_000)

const shop = () => tillCheckShop(app)
type Shop = Awaited<ReturnType<typeof shop>>
const reasonOf = async (answer: Promise<any>) => { const a = await answer; return a.reason ?? a.answer }

describe('the way back ends by the report of a shell that says no word of its turn (rule 12)', () => {
  const parts = { give: async () => ({ ok: true }), takeBack: async () => {} } as any
  /** Installed by a shell from before the turn, its check failed, and the way back's yes given: its printing is refused. */
  async function goingBack(seq: number | undefined = 40) {
    const w = await shop()
    await w.legacy(w.a)
    expect(await reasonOf(w.ask(w.c))).toBe('turn_held')
    await w.report(w.a, { appVersion: V, seq: 30, clientTime: at(0), updateCheck: check('back') })
    const own: any = await askTurn(w.orgId, await w.row(w.a), { version: V, runs: V }, w.ctx)
    expect(own).toMatchObject({ reason: 'own_turn', step: 'failed' })
    expect(await confirmTurn(w.orgId, await w.row(w.a), { version: V, turn: own.turn, seq }, { ...w.ctx, parts, arrived: performance.now() })).toMatchObject({ answer: 'yes' })
    expect(await deviceRefusedBy(w.a.deviceId)).toBe(own.turn)
    return { ...w, turn: own.turn }
  }
  const began = Date.now()
  const at = (ms: number) => new Date(began + ms).toISOString()
  /** The yes said 11 minutes ago, and any report seen since then 10. */
  const aged = async (w: Shop, yes = 11) => {
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { 'turn.wayBackAt': new Date(Date.now() - yes * MIN) } })
    await DesktopRollout.updateOne({ orgId: w.orgId, 'turn.backSeenAt': { $exists: true } }, { $set: { 'turn.backSeenAt': new Date(Date.now() - 10 * MIN) } })
  }
  const over = async (w: Shop) => ({ turn: (await w.record()).turn?.step ?? null, refused: !!(await deviceRefusedBy(w.a.deviceId)) })
  const STILL = { turn: 'going_back', refused: true }
  const OVER = { turn: null, refused: false }

  it('a shell from before the turn: its first report opens its printer, its manifest is served, the others go', async () => {
    const w = await goingBack()
    await w.report(w.a, { appVersion: X, clientTime: at(MIN) })
    expect(await over(w)).toEqual(OVER)
    // The tills that wait are told at once.
    expect((await w.row(w.c)).updateRequestedBy).toBe('turn')
    expect(await w.record()).toMatchObject({ state: 'stopped' })
    const fix = { ...w.ctx, offer: { version: Z, minVersion: null } }
    expect(await legacyManifestTurn(w.orgId, await w.row(w.a), fix.offer, X)).toBe('serve')
    await DesktopRollout.deleteMany({ orgId: w.orgId, version: Z })
    expect(await askTurn(w.orgId, await w.row(w.c), { version: Z, wayBack: true, runs: X }, fix)).toMatchObject({ answer: 'yes' })
  })

  it('one that says no time either is taken at its word', async () => {
    const w = await goingBack()
    await w.report(w.a, { appVersion: X })
    expect(await over(w)).toEqual(OVER)
  })

  it('a report of X made before the way back began, come late, ends nothing: by its number, and by the till\'s clock', async () => {
    for (const late of [{ seq: 12 }, { seq: 40 }, { clientTime: at(-5 * MIN) }]) {
      const w = await goingBack()
      // The till is down for its way back: its last report was taken long ago, and its socket came again since.
      await Desktop.updateOne({ _id: w.a.id, orgId: w.orgId }, { $set: { 'lastPresence.report.takenAt': new Date(Date.now() - MIN), 'lastPresence.connectedAt': new Date() } })
      const { body } = await w.report(w.a, { appVersion: X, ...late })
      expect(body).not.toHaveProperty('older')
      expect({ late, ...(await over(w)) }).toEqual({ late, ...STILL })
      if (late.seq) {
        // Nor is it the first report since that yes, from which the 2 minutes run.
        await aged(w)
        await w.report(w.a, { appVersion: X, seq: 41 })
        expect({ late, ...(await over(w)) }).toEqual({ late, ...STILL })
      }
      await clearCollections()
    }
  })

  it('a report of the version it goes back from ends nothing', async () => {
    const w = await goingBack()
    await w.report(w.a, { appVersion: V, clientTime: at(MIN) })
    expect(await over(w)).toEqual(STILL)
    // Nor does it start the 2 minutes.
    await w.report(w.a, { appVersion: V, seq: 41, clientTime: at(2 * MIN) })
    await aged(w)
    await w.report(w.a, { appVersion: X, seq: 42 })
    expect(await over(w)).toEqual(STILL)
  })

  it('a shell that counts its reports knows the turn, and may still wait for its installer: only once it said no word for 2 minutes', async () => {
    const w = await goingBack()
    await w.report(w.a, { appVersion: X, seq: 41 })
    await w.report(w.a, { appVersion: X, seq: 42 })
    expect(await over(w)).toEqual(STILL)
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { 'turn.wayBackAt': new Date(Date.now() - 5 * MIN), 'turn.backSeenAt': new Date(Date.now() - WENT_BACK_QUIET_MS) } })
    await w.report(w.a, { appVersion: X, seq: 43 })
    expect(await over(w)).toEqual(OVER)
  })

  it('the 2 minutes run from its first report after the LATEST yes: its way back asked again starts them again', async () => {
    const w = await goingBack()
    await w.report(w.a, { appVersion: X, seq: 41 })
    await aged(w, 1)
    await w.report(w.a, { appVersion: X, seq: 42 })
    expect(await over(w)).toEqual(STILL)
  })

  it('its own word ends it at once, as before', async () => {
    const w = await goingBack()
    const { body } = await w.report(w.a, { appVersion: X, seq: 41, turn: { step: 'started', turn: w.turn, version: X } })
    expect(body.turn).toMatchObject({ ack: true, acted: true })
    expect(await over(w)).toEqual(OVER)
  })

  it('at `failed`, `installing` and `started`, and at a yes not sealed, such a report ends nothing', async () => {
    const w = await goingBack()
    for (const [i, set] of [{ 'turn.step': 'failed', 'turn.refusing': false }, { 'turn.step': 'installing' }, { 'turn.step': 'started' }, { 'turn.step': 'going_back', 'turn.sealed': false }].entries()) {
      await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: set })
      expect((await w.report(w.a, { appVersion: X, clientTime: at((i + 1) * MIN) })).body).not.toHaveProperty('older')
      expect((await w.record()).turn).toMatchObject({ name: w.turn, step: set['turn.step'] })
    }
  })
})

describe('Go on without a till whose check came to nothing (rule 13)', () => {
  const HELD = { page: { result: 'not_made', reason: 'server_changed' }, bridge: ok, printer: ok }

  it('the next till with a printer gets its turn, as the first one of the version does; the one after it waits for that one', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.said(w.a, check('held', { turn, checks: HELD }))
    expect(await reasonOf(w.ask(w.b))).toBe('held')
    await goOnWithout(w.orgId, V)
    const b = await w.installed(w.b)
    await w.said(w.b, check('printer_owed', { turn: b }))
    const d = await Desktop.create({ orgId: w.orgId, name: 'D', installationId: 'i-D', machineId: 'm-D', publicKey: 'x'.repeat(60), status: 'active', appVersion: X, fiscalDeviceIds: [w.b.deviceId], lastSeenAt: new Date() } as any)
    expect(await reasonOf(w.ask({ id: String(d._id) }))).toBe('printer_unproven')
  })

  it('said again, or proven but for its printer later, it still counts for nobody\'s wait', async () => {
    for (const later of ['held', 'printer_owed']) {
      const w = await shop()
      const turn = await w.installed(w.a)
      await w.said(w.a, check('held', { turn }))
      await goOnWithout(w.orgId, V)
      await w.said(w.a, check(later, { turn }))
      expect({ later, b: await reasonOf(w.ask(w.b)) }).toEqual({ later, b: 'yes' })
      await clearCollections()
    }
  })

  it('gone on without once, it holds again when it takes the version under a later turn and its check comes to nothing', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.said(w.a, check('held', { turn }))
    await goOnWithout(w.orgId, V)
    await Desktop.updateOne({ _id: w.a.id, orgId: w.orgId }, { $set: { appVersion: X } })
    const again = await w.installed(w.a)
    await w.said(w.a, check('held', { turn: again }))
    expect(await reasonOf(w.ask(w.b))).toBe('held')
  })

  it('gone on without once, it counts again as soon as a later turn of its own began to install, whatever became of that turn', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.said(w.a, check('held', { turn }))
    await goOnWithout(w.orgId, V)
    await Desktop.updateOne({ _id: w.a.id, orgId: w.orgId }, { $set: { appVersion: X } })
    await w.installed(w.a, 'installing')
    await endTillTurn(w.orgId, w.a.id, Date.now() + 16 * MIN)
    expect(await reasonOf(w.ask(w.b))).toBe('printer_unproven')
  })

  it('the first till named, gone on without: the others wait for it no more', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { firstTillId: w.a.id } })
    await w.said(w.a, check('held', { turn }))
    await goOnWithout(w.orgId, V)
    expect((await rolloutsOf(w.orgId))[0].skipped).toEqual([w.a.id])
    expect(await reasonOf(w.ask(w.c))).toBe('yes')
  })

  it('the whole walk on the routes: two tills with printers, the first held, gone on without; the second installs and proves its printer', async () => {
    setHubAnsweringSince(Date.now() - 10 * MIN)
    const w = await shop()
    tmp = mkdtempSync(join(tmpdir(), 'lgr-check-'))
    mkdirSync(join(tmp, V))
    const setup = `LGR.Desktop_${V}_x64-setup.exe`
    writeFileSync(join(tmp, V, setup), 'INSTALLER!')
    writeFileSync(join(tmp, V, 'release.json'), JSON.stringify({ version: V, notes: null, minVersion: null, files: [{ name: setup, size: 10 }], updater: { 'windows-x86_64': { file: setup, signature: 'c2ln' } } }))
    writeFileSync(join(tmp, 'current.json'), JSON.stringify({ version: V }))
    writeFileSync(join(tmp, 'status.json'), JSON.stringify({ writtenAt: new Date().toISOString(), apiWatch: { underWatch: false } }))
    config.desktop.releasesDir = tmp
    config.front.lan.url = 'https://10.0.0.5:8443'
    config.outbox.tokenFile = join(tmp, 'node-token')
    resetDesktopReleaseCache()
    const admin = await createTestUser(w.orgId, { role: 'admin', operatorCode: '0001' } as any)
    const orgId = (await w.row(w.a)).orgId
    Object.assign(config.node, { role: 'master', id: 'node-this-master' })
    await OrgHome.collection.insertOne({ orgId, home: 'node-this-master', epoch: 1, state: 'active', since: new Date(Date.now() - 60 * MIN) } as any)
    forgetAllHomes()
    for (const t of [w.a, w.b]) {
      const sim = new EltradeSimulator()
      registerPrinter(t.deviceId, new EltradeFiscalPrinter(async (frame: Buffer) => sim.exchange(frame), t.deviceId), { orgId: w.orgId, desktopId: t.id } as any)
      registered.push(t.deviceId)
      await FiscalPresence.create({ orgId, deviceNumber: `ED-${t.id}`, deviceId: t.deviceId, kind: 'desktop', label: t.id, podId: POD_ID, podAddr: 'http://pod-a:4001', connId: `c-${t.id}`, connectedAt: new Date(), heartbeatAt: new Date() } as any)
    }
    const adminToken = await signer.sign({ id: String(admin._id), orgId: w.orgId, email: admin.email, username: admin.username, firstName: 'T', lastName: 'S', role: 'admin', operatorCode: '0001', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [] })
    const seq = new Map<string, number>()
    const next = (t: { id: string }) => { seq.set(t.id, (seq.get(t.id) ?? 0) + 1); return seq.get(t.id)! }
    const call = async (path: string, token: string, method: string, body?: unknown) =>
      (await app.handle(new Request(`http://localhost/api${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }))).json() as Promise<any>
    const ask = (t: Shop['a']) => call('/desktop/v1/turn', t.token, 'POST', { step: 'ask', version: V, wayBack: true, runs: X, seq: next(t) })
    const says = (t: Shop['a'], appVersion: string, more: any = {}) => call('/desktop/v1/self', t.token, 'PUT', { appVersion, seq: next(t), clientTime: new Date().toISOString(), ...more })
    const install = async (t: Shop['a']) => {
      const asked = await ask(t)
      expect(asked).toMatchObject({ answer: 'yes' })
      expect(await call('/desktop/v1/turn', t.token, 'POST', { step: 'confirm', version: V, turn: asked.turn, seq: next(t) })).toMatchObject({ answer: 'yes' })
      expect((await says(t, X, { turn: { step: 'installing', turn: asked.turn, version: V } })).turn).toMatchObject({ ack: true, acted: true })
      expect((await says(t, V, { turn: { step: 'started', turn: asked.turn, version: V } })).turn).toMatchObject({ ack: true, acted: true })
      return asked.turn as string
    }
    const page = () => call(`/org/${w.orgId}/desktops/rollout`, adminToken, 'GET')

    const a = await install(w.a)
    expect(await ask(w.b)).toMatchObject({ reason: 'turn_held' })
    expect(await says(w.a, V, { updateCheck: check('held', { turn: a, checks: HELD }) })).toMatchObject({ updateCheck: 'received' })
    expect(await ask(w.b)).toMatchObject({ reason: 'held' })
    expect((await page()).rollouts[0].checks).toMatchObject([{ desktopId: w.a.id, holds: true }])
    await call(`/org/${w.orgId}/desktops/rollout/${V}/go-on`, adminToken, 'POST', {})

    const b = await install(w.b)
    // Its printer answers under the version, through its own bridge, and its check says so.
    expect((await getDeviceStatus(w.b.deviceId) as any).connected).toBe(true)
    for (let i = 0; i < 50 && !(await w.record()).printerProof; i++) await new Promise(r => setTimeout(r, 20))
    expect((await w.record()).printerProof).toMatchObject({ by: 'device_status', deviceId: w.b.deviceId })
    await says(w.b, V, { updateCheck: check('proven', { turn: b }), turn: { step: 'verdict', turn: b, version: V, verdict: 'passed', printerAnswered: true } })
    expect((await page()).rollouts[0]).toMatchObject({ state: 'open', turn: null, passed: [w.b.id], skipped: [w.a.id] })
    expect(await w.record()).toMatchObject({ printerAnswered: true, printerProof: { by: 'shell' } })
  }, 30_000)
})

describe('a check that never comes (rule 9)', () => {
  /** Installed by a shell from before the turn; its first report under the version, `ago` ago, said that its check is under way. */
  async function silent(ago = LEGACY_TRIAL_MS) {
    const w = await shop()
    expect(await legacyManifestTurn(w.orgId, await w.row(w.a), w.ctx.offer!, X)).toBe('serve')
    await w.report(w.a, { appVersion: V, seq: 1, updateTrial: { version: V, since: 'x' } })
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { 'turn.startedAt': new Date(Date.now() - ago) } })
    return w
  }
  const NOT = { result: 'not_made', reason: 'silent' }

  it('holds the rollout for every way in, and says which till on the page; it is in no list of the passed', async () => {
    const w = await silent()
    expect(await reasonOf(w.ask(w.c))).toBe('held')
    expect(await legacyManifestTurn(w.orgId, await w.row(w.c), w.ctx.offer!, X)).toBe('withhold')
    expect(await readStop(w.orgId, V)).toBe('stopped')
    expect((await rolloutsOf(w.orgId))[0]).toMatchObject({ turn: null, passed: [], checks: [{ desktopId: w.a.id, outcome: 'held', holds: true, page: NOT, bridge: NOT, printer: NOT }] })
  })

  it('one moment before its 16 minutes the till still holds its turn, and nothing is said of it', async () => {
    const w = await silent(LEGACY_TRIAL_MS - 5_000)
    expect(await reasonOf(w.ask(w.c))).toBe('turn_held')
    expect((await rolloutsOf(w.orgId))[0]).toMatchObject({ turn: { desktopId: w.a.id }, checks: [] })
  })

  it('Go on without it: every other till may go, one with a printer too, and the till stays shown', async () => {
    const w = await silent()
    await w.ask(w.b)
    expect(await goOnWithout(w.orgId, V)).toEqual([w.b.id])
    expect(await w.record()).toMatchObject({ turn: null, passed: [], skipped: [{}], checks: [{ goneOn: true }] })
    expect((await rolloutsOf(w.orgId))[0].checks).toMatchObject([{ holds: false }])
    expect(await reasonOf(w.ask(w.b))).toBe('yes')
  })

  it('Stop, and Release again: it holds still', async () => {
    const w = await silent()
    expect(await stopRollout(w.orgId, V)).toBe(true)
    expect(await reasonOf(w.ask(w.c))).toBe('stopped')
    await releaseAgain(w.orgId, V, (await w.record()).rev)
    expect(await reasonOf(w.ask(w.c))).toBe('held')
  })

  it('its later check ends the hold: `proven` as passed, `back` as a stop with its turn to go back in', async () => {
    const w = await silent()
    await w.report(w.a, { appVersion: V, seq: 2, updateCheck: check('proven') })
    expect((await w.record()).passed).toHaveLength(1)
    expect(await reasonOf(w.ask(w.c))).toBe('yes')
    await clearCollections()
    const x = await silent()
    await x.report(x.a, { appVersion: V, seq: 2, updateCheck: check('back') })
    expect(await x.record()).toMatchObject({ state: 'stopped', turn: { step: 'failed' }, checks: [{ outcome: 'back' }] })
  })

  it('a newer version takes the org\'s one turn: the older one keeps its hold, once, in the place of an earlier check', async () => {
    const w = await silent()
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { checks: [{ ...check('proven'), ...check('proven').checks, desktopId: w.a.id, at: new Date() }] } })
    const newer = { ...w.ctx, offer: { version: Z, minVersion: null } }
    expect(await askTurn(w.orgId, await w.row(w.c), { version: Z, wayBack: true, runs: X }, newer)).toMatchObject({ answer: 'yes' })
    expect(await w.record()).toMatchObject({ turn: null, passed: [] })
    expect((await w.record()).checks).toHaveLength(1)
    expect((await w.record()).checks[0]).toMatchObject({ outcome: 'held', page: NOT })
    await DesktopRollout.deleteMany({ orgId: w.orgId, version: Z })
    expect(await reasonOf(w.ask(w.b))).toBe('held')
  })
})

describe('what only the record shows', () => {
  it('`proven` of a turn an admin ended passes nobody: the check is kept, the next till with a printer still waits', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await endTillTurn(w.orgId, w.a.id, Date.now() + 16 * MIN)
    expect(await w.said(w.a, check('proven', { turn }))).toEqual({ received: true, notify: [] })
    expect(await w.record()).toMatchObject({ passed: [], printerAnswered: false, checks: [{ outcome: 'proven' }] })
    expect(await reasonOf(w.ask(w.b))).toBe('printer_unproven')
  })

  it('a failed check is among the failed with its reason', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.said(w.a, check('back', { turn }))
    expect((await rolloutsOf(w.orgId))[0].failed).toEqual([{ desktopId: w.a.id, reason: 'check_bridge' }])
  })
})
