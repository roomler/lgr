import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { jwt } from '@elysiajs/jwt'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { AuditLog, Desktop, DesktopRollout } from 'db/models'
import { confirmTurn } from 'services/biz/desktop/till-turn-confirm.service'
import { revokeDesktop } from 'services/biz/desktop/desktop.service'
import { askBackTurn, askTillBack } from 'services/biz/desktop/till-turn-back.service'
import { TAKE_BACK_MS, deviceRefusedBy } from 'services/biz/desktop/till-turn.service'
import { endTillTurn, goOnWithout, releaseAgain, rolloutsOf } from 'services/biz/desktop/till-turn-page.service'
import { readStop } from 'services/biz/desktop/till-turn-stop'
import { handleDesktopClose, handleDesktopMessage, handleDesktopOpen } from '../../../api/src/websocket/desktop.js'
import { createApiApp } from '../../../api/src/api.js'
import { createTestUser } from '../helpers/factories.js'
import { V, check, tillCheckShop } from '../helpers/till-check-shop.js'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup.js'

/**
 * FR-20.128 (B57, step 3): a way back that is asked, by a person at the till, by an administrator, or after a failed check whose
 * turn was given back (`docs/architecture/the-turn-protocol.md`, "A way back that is asked"; rows 38, 67, 88 and 92).
 */

const X = '1.2.2'
const Z = '1.2.4'
const MIN = 60_000
const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
let app: any
const saved = { role: config.node.role, version: config.desktop.releaseVersion }
beforeAll(async () => { await setupTestDB(); app = createApiApp() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  config.node.role = saved.role
  config.desktop.releaseVersion = saved.version
  await clearCollections()
}, 30_000)

const parts = { give: async () => ({ ok: true }), takeBack: async () => {} } as any
let n = 0

/** The shop of the check's tests, its three tills on V, each with the version before kept. */
async function shop() {
  const w = await tillCheckShop(app)
  const { orgId } = w
  await Desktop.updateMany({ orgId }, { $set: { appVersion: V, 'lastPresence.wayBackTo': X } })
  const back = async (t: { id: string }, by = 'person', id = `press-${++n}`, over: any = {}, ctx: any = {}) =>
    askBackTurn(orgId, await w.row(t), { version: V, runs: V, back: { id, by, to: X }, ...over } as any, { ...w.ctx, ...ctx }) as Promise<any>
  const confirm = async (t: { id: string }, turn: string, ctx: any = {}) =>
    confirmTurn(orgId, await w.row(t), { version: V, turn }, { ...w.ctx, parts, arrived: performance.now(), ...ctx }) as Promise<any>
  /** Until it runs the version before: its yes, and its first report there. */
  const goes = async (t: { id: string; token: string }, turn: string) => {
    expect(await confirm(t, turn)).toMatchObject({ answer: 'yes', turn })
    return w.report(t, { appVersion: X, turn: { step: 'started', turn, version: X } })
  }
  const asked = (t: { id: string }, version = V) => askTillBack(orgId, t.id, { version, reason: 'the till page is slow', userId: 'u1', who: 'Maria Petrova' })
  const install = async (t: { id: string }) => (await w.ask(t)).reason ?? 'yes'
  return { ...w, back, confirm, goes, asked, install, view: async () => (await rolloutsOf(orgId)).find(r => r.version === V)! }
}
const SELLS = { sells: async () => ({ sells: true, why: ['sale'] }) as any }

describe('a turn to go back that nobody\'s failed check began', () => {
  it('three tills asked back together go one after the other, each when the one before has given its turn back', async () => {
    const w = await shop()
    const first = await w.back(w.a, 'person', 'pa')
    expect(first).toMatchObject({ answer: 'yes', version: V })
    expect(await w.back(w.b, 'person', 'pb')).toMatchObject({ reason: 'turn_held', holder: w.a.id })
    expect(await w.back(w.c, 'person', 'pc')).toMatchObject({ reason: 'turn_held', holder: w.a.id })
    const { body } = await w.goes(w.a, first.turn)
    expect(body.turn).toMatchObject({ ack: true, acted: true })
    // The two that wait are told at once.
    expect((await w.row(w.b)).updateRequestedBy).toBe('turn')
    const second = await w.back(w.b, 'person', 'pb')
    expect(second.answer).toBe('yes')
    expect((await w.back(w.c, 'person', 'pc')).reason).toBe('turn_held')
    await w.goes(w.b, second.turn)
    expect((await w.back(w.c, 'person', 'pc')).answer).toBe('yes')
  })

  it('never on a till that sells, nor while the server is on trial', async () => {
    const w = await shop()
    expect(await w.back(w.a, 'person', 'p', {}, SELLS)).toMatchObject({ reason: 'sells', why: ['sale'] })
    expect((await w.back(w.a, 'person', 'p', {}, { serverOnTrial: async () => null })).reason).toBe('server_on_trial')
    expect((await w.record()).turn).toBeNull()
  })

  it('waits for a till that installs, and is given on a rollout that is stopped, held or finished', async () => {
    const w = await shop()
    await Desktop.updateOne({ _id: w.c.id }, { $set: { appVersion: X } })
    const turn = await w.installed(w.c, 'installing')
    expect(await w.back(w.a)).toMatchObject({ reason: 'turn_held', holder: w.c.id })
    await w.word(w.c, { step: 'started', turn })
    await w.word(w.c, { step: 'verdict', turn, verdict: 'passed' })
    expect((await w.record()).state).toBe('stopped')
    expect((await w.back(w.a)).answer).toBe('yes')
  })

  it('the same question again, its answer lost, is the same turn; 2 minutes without a word and the next goes', async () => {
    const w = await shop()
    const yes = await w.back(w.a, 'person', 'p1')
    expect((await w.back(w.a, 'person', 'p1')).turn).toBe(yes.turn)
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { 'turn.lastWordAt': new Date(Date.now() - TAKE_BACK_MS - 1000) } })
    expect((await w.back(w.b)).answer).toBe('yes')
    expect((await w.confirm(w.a, yes.turn)).reason).toBe('stale')
  })

  it('from its yes until it runs the version before, nothing prints on its device', async () => {
    const w = await shop()
    const { turn } = await w.back(w.a)
    expect(await deviceRefusedBy(w.a.deviceId)).toBeNull()
    await w.confirm(w.a, turn)
    expect(await deviceRefusedBy(w.a.deviceId)).toBe(turn)
    // Not for a time: only its word ends it. Its answer lost, the same yes again.
    expect(await deviceRefusedBy(w.a.deviceId, Date.now() + 60 * MIN)).toBe(turn)
    expect(await w.confirm(w.a, turn)).toMatchObject({ answer: 'yes', turn })
    expect(await w.word(w.a, { step: 'give_back', turn })).toMatchObject({ ack: true, acted: false })
    await w.report(w.a, { appVersion: X, turn: { step: 'started', turn, version: X } })
    expect(await deviceRefusedBy(w.a.deviceId)).toBeNull()
    expect(await w.record()).toMatchObject({ turn: null, state: 'stopped', failed: [{ reason: 'back_person' }] })
  })

  it('a no at its second question ends the turn, whichever it is, and refuses nothing: the next till goes', async () => {
    const noes: Array<[string, any]> = [
      ['sells', SELLS],
      ['server_on_trial', { serverOnTrial: async () => true }],
      ['receipt_open', { parts: { ...parts, give: async () => ({ ok: false, given: [], reason: 'receipt_open' }) } }],
      ['busy', { parts: { ...parts, give: async () => ({ ok: false, given: [], reason: 'busy' }) } }],
    ]
    for (const [reason, ctx] of noes) {
      const w = await shop()
      const { turn } = await w.back(w.a)
      expect((await w.confirm(w.a, turn, ctx)).reason).toBe(reason)
      expect({ reason, turn: (await w.record()).turn, refused: await deviceRefusedBy(w.a.deviceId) }).toEqual({ reason, turn: null, refused: null })
      expect((await w.back(w.b)).answer).toBe('yes')
      await clearCollections()
    }
  })

  it('given back before its yes, the till stays where it is: still passed, and the next goes', async () => {
    const w = await shop()
    await DesktopRollout.create({ orgId: w.orgId, version: V, passed: [{ desktopId: w.a.id, at: new Date() }] })
    const { turn } = await w.back(w.a)
    expect(await w.word(w.a, { step: 'give_back', turn })).toMatchObject({ ack: true, acted: true })
    expect((await w.record()).passed).toHaveLength(1)
    const again = await w.back(w.a)
    await w.goes(w.a, again.turn)
    expect(await w.record()).toMatchObject({ passed: [], failed: [{ reason: 'back_person' }] })
  })

  it('a till in its check goes back inside the turn it holds, and a no there ends nothing', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    expect(await w.back(w.a)).toMatchObject({ answer: 'yes', turn })
    expect(await w.record()).toMatchObject({ state: 'stopped', stopReason: 'back_person', turn: { step: 'failed', backTo: X } })
    expect((await w.confirm(w.a, turn, SELLS)).reason).toBe('sells')
    expect((await w.record()).turn.step).toBe('failed')
    expect(await w.back(w.a)).toMatchObject({ answer: 'yes', turn })
    await w.goes(w.a, turn)
    expect((await w.record()).turn).toBeNull()
  })

  it('a till whose hold of a shell from before the turn is in its check gets a turn in its place', async () => {
    const w = await shop()
    await Desktop.updateOne({ _id: w.a.id }, { $set: { appVersion: X } })
    await w.legacy(w.a)
    await w.report(w.a, { appVersion: V, seq: 2, updateTrial: { version: V, since: 'x' } })
    const yes = await w.back(w.a)
    expect(yes.answer).toBe('yes')
    expect((await w.record()).turn).toMatchObject({ name: yes.turn, step: 'asked', back: { by: 'person' } })
  })

  it('an unknown version, one it does not run, and one under the minimum are refused', async () => {
    const w = await shop()
    expect((await w.back(w.a, 'person', 'p', { runs: X })).reason).toBe('stale')
    expect((await w.back(w.a, 'person', 'p', { runs: undefined })).reason).toBe('stale')
    expect((await w.back(w.a, 'person', 'p', { back: { id: 'p', by: 'person', to: 'later' } })).reason).toBe('stale')
    expect((await w.back(w.a, 'person', 'p', {}, { offer: { version: V, minVersion: V } })).reason).toBe('back_below_min')
  })
})

describe('the printer that failed after its turn was given back (row 38)', () => {
  it('goes back by itself: its failed check, and only its own, gives it a turn', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.said(w.a, check('printer_owed', { turn }))
    const failed = check('back', { turn, checks: { page: { result: 'passed' }, bridge: { result: 'passed' }, printer: { result: 'failed' } } })
    // Before the hub has that check, nobody knows why it would go back.
    expect((await w.back(w.a, 'check', failed.id)).reason).toBe('back_not_due')
    await w.said(w.a, failed)
    expect((await w.back(w.b, 'check', failed.id)).reason).toBe('back_not_due')
    expect((await w.back(w.a, 'check', 'another')).reason).toBe('back_not_due')
    const yes = await w.back(w.a, 'check', failed.id)
    expect(yes.answer).toBe('yes')
    await w.goes(w.a, yes.turn)
    expect(await w.record()).toMatchObject({ turn: null, stoppedBy: 'failure', stopReason: 'check_printer' })
  })
})

describe('the rollout of the version it leaves', () => {
  it('stops as the hub hears a person\'s press, once for a press, and says so', async () => {
    const w = await shop()
    expect((await w.back(w.a, 'person', 'p1', {}, SELLS)).reason).toBe('sells')
    expect(await w.view()).toMatchObject({ state: 'stopped', stoppedBy: 'back', stopReason: 'back_person', stoppedTill: w.a.id, stoppedWho: null })
    // Released by an administrator, the same press waiting on stops it no more; the next press does.
    await releaseAgain(w.orgId, V, (await w.record()).rev)
    expect(await w.view()).toMatchObject({ state: 'open', stoppedBy: null, stoppedTill: null })
    await w.back(w.a, 'person', 'p1', {}, SELLS)
    expect((await w.record()).state).toBe('open')
    await w.back(w.a, 'person', 'p2', {}, SELLS)
    expect((await w.record()).state).toBe('stopped')
  })

  it('no second till takes it while one goes back, released in between or not, on the cloud neither', async () => {
    const w = await shop()
    await Desktop.updateOne({ _id: w.c.id }, { $set: { appVersion: X } })
    await w.back(w.a, 'person', 'p1', {}, SELLS)
    await releaseAgain(w.orgId, V, (await w.record()).rev)
    const { turn } = await w.back(w.a, 'person', 'p1')
    expect((await w.record()).state).toBe('stopped')
    expect(await w.install(w.c)).toBe('stopped')
    await releaseAgain(w.orgId, V, (await w.record()).rev)
    expect(await w.install(w.c)).toBe('turn_held')
    expect(await readStop(w.orgId, V)).toBe('stopped')
    await w.confirm(w.a, turn)
    expect(await readStop(w.orgId, V)).toBe('stopped')
    await w.goes(w.a, turn)
    expect(await readStop(w.orgId, V)).toBe('open')
  })

  it('a yes given to another till before the press installs nothing after it', async () => {
    const w = await shop()
    await Desktop.updateOne({ _id: w.c.id }, { $set: { appVersion: X } })
    const yes = await w.ask(w.c)
    await w.back(w.a)
    expect((await w.confirm(w.c, yes.turn)).reason).toBe('stopped')
  })

  it('a till silent on its way back is gone on without, or its turn ended, as after a failed check: its device stays refused', async () => {
    for (const how of ['go on', 'end']) {
      const w = await shop()
      const { turn } = await w.back(w.a)
      await w.confirm(w.a, turn)
      const long = new Date(Date.now() - 16 * MIN)
      await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { 'turn.wayBackAt': long, 'turn.lastWordAt': long } })
      await Desktop.updateOne({ _id: w.a.id }, { $set: { lastSeenAt: long } })
      if (how === 'go on') await goOnWithout(w.orgId, V)
      else await endTillTurn(w.orgId, w.a.id)
      expect({ how, refused: await deviceRefusedBy(w.a.deviceId) }).toEqual({ how, refused: turn })
      expect((await w.back(w.b)).answer).toBe('yes')
      expect(await w.back(w.a)).toMatchObject({ reason: 'turn_ended', turn })
      await clearCollections()
    }
  })
})

describe('an administrator\'s ask (row 92)', () => {
  const fakeWs = () => { const sent: any[] = []; const ws: any = { sent, send: (s: string) => sent.push(JSON.parse(s)), close: () => {} }; ws.raw = ws; return ws }
  const connect = async (t: { token: string }) => {
    const ws = fakeWs()
    handleDesktopOpen(ws)
    await handleDesktopMessage(ws, JSON.stringify({ type: 'desktop:auth', token: t.token }))
    return ws
  }
  const asks = (ws: any) => ws.sent.filter((m: any) => m.type === 'desktop:go-back')
  const beat = (ws: any) => handleDesktopMessage(ws, JSON.stringify({ type: 'desktop:heartbeat', clientTime: new Date().toISOString() }))

  it('is said at each connection, once on each, until the shell acknowledges it; and names the version it goes back from', async () => {
    const w = await shop()
    const first = await connect(w.a)
    expect(asks(first)).toEqual([])
    const { id } = await w.asked(w.a)
    await beat(first)
    await beat(first)
    expect(asks(first)).toEqual([{ type: 'desktop:go-back', id, from: V }])
    const second = await connect(w.a)
    expect(asks(second)).toEqual([{ type: 'desktop:go-back', id, from: V }])
    expect((await w.view()).backAsks).toMatchObject([{ desktopId: w.a.id, state: 'asked', who: 'Maria Petrova' }])
    const { body } = await w.report(w.a, { appVersion: V, seq: 5, wayBackTo: X, wayBackAsk: { id, answer: 'taken' } })
    expect(body).toMatchObject({ wayBackAsk: 'received', wayBackAskId: id })
    expect((await w.view()).backAsks).toMatchObject([{ state: 'taken' }])
    const third = await connect(w.a)
    expect(asks(third)).toEqual([])
    const other = await connect(w.b)
    expect(asks(other)).toEqual([])
    for (const ws of [first, second, third, other]) await handleDesktopClose(ws)
  })

  it('stops the rollout at once, gives the till its turn, and ends once it runs another version', async () => {
    const w = await shop()
    const { id } = await w.asked(w.a)
    expect(await w.view()).toMatchObject({ state: 'stopped', stoppedBy: 'back', stopReason: 'back_admin', stoppedTill: w.a.id, stoppedWho: 'Maria Petrova' })
    expect((await w.back(w.b, 'admin', id)).reason).toBe('back_not_due')
    expect((await w.back(w.a, 'admin', 'made-up')).reason).toBe('back_not_due')
    const yes = await w.back(w.a, 'admin', id)
    expect(yes.answer).toBe('yes')
    await w.goes(w.a, yes.turn)
    expect(await w.view()).toMatchObject({ backAsks: [{ state: 'ended', ended: 'back' }], failed: [{ reason: 'back_admin' }] })
    expect((await w.back(w.a, 'admin', id)).reason).toBe('back_not_due')
  })

  it('a till that moved on to a newer version ends it, unacknowledged too, and that version\'s rollout is not touched', async () => {
    const w = await shop()
    await w.asked(w.a)
    await w.report(w.a, { appVersion: Z, seq: 9 })
    expect((await w.view()).backAsks).toMatchObject([{ state: 'ended', ended: 'moved' }])
    expect(await DesktopRollout.countDocuments({ orgId: w.orgId, version: Z })).toBe(0)
    const ws = await connect(w.a)
    expect(asks(ws)).toEqual([])
    await handleDesktopClose(ws)
  })

  it('one the shell cannot do, or that names a version it does not run, ends with its answer', async () => {
    for (const [answer, reason] of [['cannot', 'kept_installer_invalid'], ['other_version', undefined]]) {
      const w = await shop()
      const { id } = await w.asked(w.a)
      await w.report(w.a, { appVersion: V, seq: 1, wayBackAsk: { id, answer: 'taken' } })
      await w.report(w.a, { appVersion: V, seq: 2, wayBackAsk: { id, answer, reason } })
      expect((await w.view()).backAsks).toMatchObject([{ state: 'ended', ended: answer, why: reason ?? null }])
      await clearCollections()
    }
    const w = await shop()
    // An ask this hub does not know is acknowledged, or the shell says it for ever; a shape it cannot read refuses no report.
    expect((await w.report(w.a, { appVersion: V, wayBackAsk: { id: 'old', answer: 'taken' } })).body.wayBackAsk).toBe('received')
    expect((await w.report(w.a, { appVersion: V, wayBackAsk: { id: 7 } })).body).toMatchObject({ ok: true })
  })

  it('goes with a till that is revoked', async () => {
    const w = await shop()
    await w.asked(w.a)
    await revokeDesktop(w.orgId, w.a.id, String(w.a.id), 'gone')
    expect((await w.view()).backAsks).toEqual([])
  })

  it('is refused for a till with nothing to go back to, on another version, asked already, or under the minimum', async () => {
    const w = await shop()
    const code = (p: Promise<unknown>) => p.then(() => 'asked', (e: any) => e.code)
    await w.report(w.b, { appVersion: V, seq: 1, wayBackTo: null })
    expect(await code(w.asked(w.b))).toBe('no_way_back')
    await w.report(w.b, { appVersion: V, seq: 2, wayBackTo: X })
    expect((await w.row(w.b)).lastPresence.wayBackTo).toBe(X)
    expect(await code(askTillBack(w.orgId, w.b.id, { version: V, reason: 'r', userId: 'u' }, V))).toBe('back_below_min')
    expect(await code(w.asked(w.b, X))).toBe('till_moved')
    expect(await code(w.asked(w.b))).toBe('asked')
    expect(await code(w.asked(w.b))).toBe('already_asked')
    // A shell from before this says none: it is offered none.
    await w.report(w.c, { appVersion: V, seq: 3 })
    expect(await code(w.asked(w.c))).toBe('no_way_back')
    const other = await shop()
    expect(await code(askTillBack(other.orgId, w.a.id, { version: V, reason: 'r', userId: 'u' }))).toBe('desktop_not_found')
  })

  it('the route: an Administrator only, with a reason, in the audit log', async () => {
    const w = await shop()
    const call = async (permissions: string[], body: unknown, role = 'admin') => {
      const u: any = await createTestUser(w.orgId, { role, ...(role === 'admin' ? {} : { permissions }), username: `u-${++n}`, email: `u${n}@test.bg` } as any)
      const token = await signer.sign({ id: String(u._id), orgId: w.orgId, email: u.email, username: u.username, firstName: 'Maria', lastName: 'Petrova', role, operatorCode: '0001', permissions, ownRecordsModules: [] })
      const res = await app.handle(new Request(`http://localhost/api/org/${w.orgId}/desktops/rollout/tills/${w.a.id}/go-back`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, cookie: `${config.jwt.cookieName}=${token}` }, body: JSON.stringify(body),
      }))
      return { status: res.status, body: (await res.json().catch(() => null)) as any }
    }
    const admin = DEFAULT_ROLE_PERMISSIONS.admin
    expect((await call(admin, { version: V, reason: '  ' })).status).toBe(422)
    // One who manages the desktops but is no Administrator: the rest of the page, never this.
    expect(await call(['admin.settings'], { version: V, reason: 'slow' }, 'manager')).toMatchObject({ status: 403, body: { message: expect.stringContaining('Administrator') } })
    expect(await DesktopRollout.countDocuments({ orgId: w.orgId })).toBe(0)
    expect(await call(admin, { version: V, reason: 'slow' })).toMatchObject({ status: 200, body: { ok: true, to: X, delivered: false } })
    expect(await call(admin, { version: V, reason: 'slow' })).toMatchObject({ status: 409, body: { code: 'already_asked' } })
    // Written off the answer's path: waited for, 5 s at most.
    const entry = () => AuditLog.findOne({ orgId: w.orgId, 'changes.field': 'goBack' }).lean()
    for (let i = 0; i < 50 && !(await entry()); i++) await Bun.sleep(100)
    expect(await entry()).toMatchObject({ changes: [{ field: 'goBack', oldValue: V, newValue: `${X}: slow` }] })
  })
})

describe('a till that went back alone, its server not answering (row 88)', () => {
  /** On an org's own server V is the version offered. */
  const offered = () => { config.desktop.releaseVersion = V }

  it('with no word of a turn: the rollout stops, and it counts as passed no more', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.word(w.a, { step: 'verdict', turn, verdict: 'passed', printerAnswered: false })
    await w.report(w.a, { appVersion: X, seq: 9 })
    expect(await w.record()).toMatchObject({ state: 'stopped', stoppedBy: 'back', stopReason: 'back_unsaid', passed: [], failed: [{ reason: 'back_unsaid' }] })
    // Released, the same report again stops nothing.
    await releaseAgain(w.orgId, V, (await w.record()).rev)
    await w.report(w.a, { appVersion: X, seq: 10 })
    expect((await w.record()).state).toBe('open')
  })

  it('one proven, or that owes its printer, counts no more either, and stops it once', async () => {
    for (const outcome of ['proven', 'printer_owed']) {
      const w = await shop()
      const turn = await w.installed(w.a)
      if (outcome === 'proven') await w.word(w.a, { step: 'verdict', turn, verdict: 'passed' })
      await w.said(w.a, check(outcome, { turn }))
      await w.report(w.a, { appVersion: X, seq: 9 })
      expect({ outcome, ...(await w.record()) }).toMatchObject({ outcome, state: 'stopped', passed: [] })
      await releaseAgain(w.orgId, V, (await w.record()).rev)
      await w.report(w.a, { appVersion: X, seq: 10 })
      expect({ outcome, state: (await w.record()).state }).toEqual({ outcome, state: 'open' })
      await clearCollections()
    }
  })

  it('with no record of that version at all, as on the cloud: one is made, stopped, of the version offered only', async () => {
    offered()
    const w = await shop()
    await w.report(w.a, { appVersion: X, seq: 9 })
    expect(await w.record()).toMatchObject({ state: 'stopped', stopReason: 'back_unsaid' })
    await clearCollections()
    config.desktop.releaseVersion = Z
    const old = await shop()
    await old.report(old.a, { appVersion: X, seq: 9 })
    expect(await old.record()).toBeNull()
  })

  it('one whose check came to nothing holds the rollout no more: it is stopped, and *Release again* is enough', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.said(w.a, check('held', { turn }))
    await w.report(w.a, { appVersion: X, seq: 9 })
    await releaseAgain(w.orgId, V, (await w.record()).rev)
    expect(await readStop(w.orgId, V)).toBe('open')
  })

  it('a hold of a shell from before the turn ends with it, never as passed', async () => {
    const w = await shop()
    await Desktop.updateOne({ _id: w.a.id }, { $set: { appVersion: X } })
    await w.legacy(w.a)
    await w.report(w.a, { appVersion: X, seq: 9 })
    expect(await w.record()).toMatchObject({ turn: null, state: 'stopped', passed: [] })
  })

  it('with its word of the turn it holds, or of one the hub has ended: the rollout stops, once for that turn', async () => {
    const w = await shop()
    await Desktop.updateOne({ _id: w.a.id }, { $set: { appVersion: X } })
    const turn = await w.installed(w.a, 'installing')
    const long = new Date(Date.now() - 16 * MIN)
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { 'turn.installingAt': long, 'turn.lastWordAt': long } })
    await Desktop.updateOne({ _id: w.a.id }, { $set: { lastSeenAt: long, appVersion: X } })
    await goOnWithout(w.orgId, V)
    expect(await deviceRefusedBy(w.a.deviceId)).toBe(turn)
    const said = { appVersion: X, turn: { step: 'verdict', turn, version: V, verdict: 'back', reason: 'back_person' } }
    expect((await w.report(w.a, { ...said, seq: 9 })).body.turn).toMatchObject({ ack: true, acted: false })
    expect(await deviceRefusedBy(w.a.deviceId)).toBeNull()
    expect(await w.view()).toMatchObject({ state: 'stopped', stoppedBy: 'back', stopReason: 'back_person', stoppedTill: w.a.id })
    await releaseAgain(w.orgId, V, (await w.record()).rev)
    await w.report(w.a, { ...said, seq: 10 })
    expect((await w.record()).state).toBe('open')
  })

  it('under a turn to go back whose second question got no answer: its word ends it', async () => {
    const w = await shop()
    const { turn } = await w.back(w.a)
    const { body } = await w.report(w.a, { appVersion: X, turn: { step: 'verdict', turn, version: V, verdict: 'back', reason: 'back_person' } })
    expect(body.turn).toMatchObject({ ack: true, acted: true })
    expect((await w.record()).turn).toBeNull()
  })

  it('a report with no word while its turn is past its install ends nothing: the word is owed', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.report(w.a, { appVersion: X, seq: 9 })
    expect(await w.record()).toMatchObject({ state: 'open', turn: { name: turn, step: 'started' } })
  })

  it('a late copy of a report from before the update stops nothing', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.report(w.a, { appVersion: V, seq: 20, clientTime: new Date().toISOString() })
    await w.word(w.a, { step: 'verdict', turn, verdict: 'passed' })
    await Desktop.updateOne({ _id: w.a.id }, { $set: { 'lastPresence.report.takenAt': new Date(Date.now() - 5 * MIN), 'lastPresence.connectedAt': new Date() } })
    const { body } = await w.report(w.a, { appVersion: X, seq: 12, clientTime: new Date(Date.now() - 10 * MIN).toISOString() })
    expect(body.older).toBeUndefined()
    expect(await w.record()).toMatchObject({ state: 'open', passed: [{}] })
  })
})

describe('the route of the first question', () => {
  it('answers a question with `back` as a way back\'s, never as an install\'s of the version it runs', async () => {
    const w = await shop()
    const res = await app.handle(new Request('http://localhost/api/desktop/v1/turn', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${w.a.token}` },
      body: JSON.stringify({ step: 'ask', version: V, runs: V, seq: 3, back: { id: 'p', by: 'person', to: X } }),
    }))
    const body: any = await res.json()
    expect(['runs_version', 'not_offered']).not.toContain(body.reason)
    expect(body.answer).not.toBe('no_turn')
    expect(await w.record()).toMatchObject({ state: 'stopped', stopReason: 'back_person' })
  })
})
