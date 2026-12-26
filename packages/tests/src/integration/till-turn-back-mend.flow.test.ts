import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { jwt } from '@elysiajs/jwt'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { forgetAllHomes } from 'db/home/home'
import { AuditLog, Desktop, DesktopRollout, OrgHome } from 'db/models'
import { TAKE_BACK_MS, askTurn, deviceRefusedBy } from 'services/biz/desktop/till-turn.service'
import { releaseAgain, rolloutsOf } from 'services/biz/desktop/till-turn-page.service'
import { handleDesktopClose } from '../../../api/src/websocket/desktop.js'
import { createApiApp } from '../../../api/src/api.js'
import { createTestUser } from '../helpers/factories.js'
import { SELLS, X, asks, backShop, beat, connect } from '../helpers/till-back-shop.js'
import { V, check } from '../helpers/till-check-shop.js'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup.js'

/** FR-20.128 (B57, step 3), after its review: `docs/architecture/the-turn-protocol.md`, "A way back that is asked". */

const Z = '1.2.4'
const MIN = 60_000
const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
let app: any
let n = 0
const savedVersion = config.desktop.releaseVersion
const savedNode = { ...config.node }
beforeAll(async () => { await setupTestDB(); app = createApiApp() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { config.desktop.releaseVersion = savedVersion; Object.assign(config.node, savedNode); forgetAllHomes(); await clearCollections() }, 30_000)

async function shop() {
  const w = await backShop(app)
  const release = async () => releaseAgain(w.orgId, V, (await w.record()).rev)
  /** One who signs in and calls the page's own route. */
  const call = async (path: string, body: unknown, role = 'admin', permissions: string[] = DEFAULT_ROLE_PERMISSIONS.admin) => {
    const u: any = await createTestUser(w.orgId, { role, ...(role === 'admin' ? {} : { permissions }), username: `m-${++n}`, email: `m${n}@test.bg` } as any)
    const token = await signer.sign({ id: String(u._id), orgId: w.orgId, email: u.email, username: u.username, firstName: 'Ivan', lastName: 'Ivanov', role, operatorCode: '0001', permissions, ownRecordsModules: [] })
    const res = await app.handle(new Request(`http://localhost/api/org/${w.orgId}/desktops/rollout/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, cookie: `${config.jwt.cookieName}=${token}` }, body: JSON.stringify(body),
    }))
    return { status: res.status, body: (await res.json().catch(() => null)) as any }
  }
  const withdraw = (t: { id: string }, id: string) => call(`tills/${t.id}/go-back/withdraw`, { id })
  const took = (t: { token: string }, id: string, answer = 'taken') => w.report(t, { appVersion: V, seq: ++n + 100, wayBackTo: X, wayBackAsk: { id, answer } })
  return { ...w, release, call, withdraw, took }
}

describe('a press called off inside the till\'s own check (finding 1)', () => {
  it('*Not now* returns the turn to its check, which passes it, and the next till goes', async () => {
    const w = await shop()
    await Desktop.updateMany({ orgId: w.orgId, _id: { $in: [w.b.id, w.c.id] } }, { $set: { appVersion: X } })
    const turn = await w.installed(w.a)
    expect(await w.back(w.a)).toMatchObject({ answer: 'yes', turn })
    expect(await w.word(w.a, { step: 'give_back', turn })).toMatchObject({ ack: true, acted: true })
    const t = (await w.record()).turn
    expect(t).toMatchObject({ name: turn, step: 'started' })
    expect([t.back, t.failedAt, t.backTo]).toEqual([undefined, undefined, undefined])
    // Said again, its answer lost: nothing more.
    expect(await w.word(w.a, { step: 'give_back', turn })).toMatchObject({ ack: true, acted: false })
    expect((await w.record()).turn.step).toBe('started')
    await w.said(w.a, check('proven', { turn }))
    expect(await w.word(w.a, { step: 'verdict', turn, verdict: 'passed', printerAnswered: true })).toMatchObject({ acted: true })
    expect(await w.record()).toMatchObject({ turn: null, passed: [{}] })
    await w.release()
    expect(await w.install(w.c)).toBe('yes')
  })

  it('a check that passes while the press waits ends the turn, by its verdict or by the check alone', async () => {
    for (const how of ['verdict', 'check']) {
      const w = await shop()
      const turn = await w.installed(w.a)
      await w.back(w.a, 'person', 'p')
      if (how === 'verdict') await w.word(w.a, { step: 'verdict', turn, verdict: 'passed' })
      else expect((await w.said(w.a, check('proven', { turn }))).received).toBe(true)
      expect({ how, turn: (await w.record()).turn, passed: (await w.record()).passed.length }).toEqual({ how, turn: null, passed: 1 })
      // The press still stands: a turn of its own, from the first question.
      expect((await w.confirm(w.a, turn)).reason).toBe('stale')
      expect((await w.back(w.a, 'person', 'p')).answer).toBe('yes')
      await clearCollections()
    }
  })

  it('a check that FAILED meanwhile keeps the turn for the way back, as built', async () => {
    for (const how of ['verdict', 'check']) {
      const w = await shop()
      const turn = await w.installed(w.a)
      await w.back(w.a)
      if (how === 'verdict') expect(await w.word(w.a, { step: 'verdict', turn, verdict: 'failed', backTo: X })).toMatchObject({ acted: true })
      else await w.said(w.a, check('back', { turn }))
      expect({ how, ...(await w.word(w.a, { step: 'give_back', turn })) }).toMatchObject({ how, ack: true, acted: false })
      expect((await w.record()).turn.step).toBe('failed')
      await clearCollections()
    }
  })
})

describe('an ask withdrawn, made again, and ended by *Release again* (finding 2)', () => {
  it('is withdrawn after `taken`: its shell is told once on each socket until it drops it, and it may be asked again', async () => {
    const w = await shop()
    const { id } = await w.asked(w.a)
    await w.took(w.a, id)
    const ws = await connect(w.a)
    expect(asks(ws)).toEqual([])
    expect((await w.withdraw(w.a, id)).status).toBe(200)
    await beat(ws)
    await beat(ws)
    expect(asks(ws)).toEqual([{ type: 'desktop:go-back-withdrawn', id }])
    expect((await w.view()).backAsks).toMatchObject([{ id, state: 'ended', ended: 'withdrawn', endedBy: 'Ivan Ivanov' }])
    expect((await w.back(w.a, 'admin', id)).reason).toBe('back_not_due')
    // Asked again before the shell dropped the first: both are said, the withdrawal first.
    const again = await w.asked(w.a)
    expect(again.id).not.toBe(id)
    const second = await connect(w.a)
    expect(asks(second)).toEqual([{ type: 'desktop:go-back-withdrawn', id }, { type: 'desktop:go-back', id: again.id, from: V }])
    expect((await w.view()).backAsks).toHaveLength(1)
    expect((await w.took(w.a, id, 'withdrawn')).body).toMatchObject({ wayBackAsk: 'received', wayBackAskId: id })
    const third = await connect(w.a)
    expect(asks(third)).toEqual([{ type: 'desktop:go-back', id: again.id, from: V }])
    expect((await w.back(w.a, 'admin', again.id)).answer).toBe('yes')
    for (const s of [ws, second, third]) await handleDesktopClose(s)
  })

  it('one whose `taken` was on its way as it was withdrawn is told too; one never taken is said no more', async () => {
    const w = await shop()
    const { id } = await w.asked(w.a)
    await w.withdraw(w.a, id)
    const first = await connect(w.a)
    expect(asks(first)).toEqual([])
    await w.took(w.a, id)
    await beat(first)
    expect(asks(first)).toEqual([{ type: 'desktop:go-back-withdrawn', id }])
    await handleDesktopClose(first)
  })

  it('not once its turn is given, nor by its id twice; an Administrator only, and audited', async () => {
    const w = await shop()
    const { id } = await w.asked(w.a)
    const { turn } = await w.back(w.a, 'admin', id)
    expect(await w.withdraw(w.a, id)).toMatchObject({ status: 409, body: { code: 'back_turn_given' } })
    await w.word(w.a, { step: 'give_back', turn })
    expect(await w.call(`tills/${w.a.id}/go-back/withdraw`, { id }, 'manager', ['admin.settings'])).toMatchObject({ status: 403, body: { message: expect.stringContaining('Administrator') } })
    expect(await w.withdraw(w.b, id)).toMatchObject({ status: 409, body: { code: 'ask_over' } })
    expect((await w.withdraw(w.a, id)).status).toBe(200)
    expect(await w.withdraw(w.a, id)).toMatchObject({ status: 409, body: { code: 'ask_over' } })
    const entry = () => AuditLog.findOne({ orgId: w.orgId, 'changes.newValue': 'withdrawn' }).lean()
    for (let i = 0; i < 50 && !(await entry()); i++) await Bun.sleep(100)
    expect(String((await entry())?.entityId)).toBe(w.a.id)
    expect(await entry()).toMatchObject({ changes: [{ field: 'goBack', oldValue: V, newValue: 'withdrawn' }] })
  })

  it('*Release again* ends every open ask, its shell is told, and a turn it was given and has not gone in', async () => {
    const w = await shop()
    const [a, b] = [await w.asked(w.a), await w.asked(w.b)]
    await w.took(w.a, a.id)
    const { turn } = await w.back(w.a, 'admin', a.id)
    const ws = await connect(w.a)
    expect((await w.call(`${V}/release`, { rev: (await w.record()).rev })).status).toBe(200)
    expect((await w.view()).backAsks!.map(x => x.ended)).toEqual(['released', 'released'])
    expect(asks(ws)).toEqual([{ type: 'desktop:go-back-withdrawn', id: a.id }])
    expect((await w.confirm(w.a, turn)).reason).toBe('stale')
    for (const [t, id] of [[w.a, a.id], [w.b, b.id]] as const) expect((await w.back(t, 'admin', id)).reason).toBe('back_not_due')
    expect((await w.record()).state).toBe('open')
    await handleDesktopClose(ws)
  })

  it('*Release again*: a till in its check goes on with it, and one whose yes was said still goes', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    const first = await w.asked(w.a)
    await w.back(w.a, 'admin', first.id)
    await w.release()
    expect((await w.record()).turn).toMatchObject({ name: turn, step: 'started' })
    const second = await w.asked(w.a)
    await w.back(w.a, 'admin', second.id)
    await w.confirm(w.a, turn)
    await w.release()
    expect((await w.record()).turn).toMatchObject({ name: turn, step: 'going_back' })
    await w.report(w.a, { appVersion: X, seq: 999, turn: { step: 'started', turn, version: X } })
    expect(await w.view()).toMatchObject({ turn: null, state: 'open', backAsks: [{ ended: 'back' }] })
  })
})

describe('a way back that could not be made (section 7)', () => {
  it('only a way back\'s yes says that the hub knows the word', async () => {
    const w = await shop()
    const { turn } = await w.back(w.a)
    expect((await w.confirm(w.a, turn)).notMade).toBe(true)
    expect((await w.confirm(w.a, turn)).notMade).toBe(true)
    const other = await shop()
    await Desktop.updateOne({ _id: other.a.id }, { $set: { appVersion: X } })
    const yes = await other.ask(other.a)
    expect(yes.notMade).toBeUndefined()
    const second = await other.confirm(other.a, yes.turn)
    expect([second.answer, second.notMade]).toEqual(['yes', undefined])
    expect((await other.record()).turn.step).toBe('confirmed')
  })

  it('ends the turn and its refusal, tells the next till, keeps the stop, and the page says why until it left or was released', async () => {
    const w = await shop()
    const { turn } = await w.back(w.a)
    await w.back(w.b, 'person', 'pb')
    await w.confirm(w.a, turn)
    expect(await deviceRefusedBy(w.a.deviceId)).toBe(turn)
    const said = { appVersion: V, wayBackTo: X, turn: { step: 'back_not_made', turn, version: V, reason: 'installer_did_not_start' } }
    expect((await w.report(w.a, { ...said, seq: 5 })).body.turn).toEqual({ step: 'back_not_made', turn, ack: true, acted: true })
    expect(await deviceRefusedBy(w.a.deviceId)).toBeNull()
    expect((await w.row(w.b)).updateRequestedBy).toBe('turn')
    expect(await w.view()).toMatchObject({ turn: null, state: 'stopped', failed: [], backNotMade: [{ desktopId: w.a.id, reason: 'installer_did_not_start', to: X }] })
    // Its answer lost, said again: acknowledged, nothing more. A person may press again.
    expect((await w.report(w.a, { ...said, seq: 6 })).body.turn).toMatchObject({ ack: true, acted: false })
    const again = await w.back(w.a)
    expect(again.answer).toBe('yes')
    await w.goes(w.a, again.turn)
    expect((await w.view()).backNotMade).toEqual([])
  })

  it('at any other step it changes nothing', async () => {
    const w = await shop()
    const { turn } = await w.back(w.a)
    expect(await w.word(w.a, { step: 'back_not_made', turn })).toMatchObject({ ack: true, acted: false })
    expect((await w.record()).turn).toMatchObject({ name: turn, step: 'asked' })
  })

  it('the same ask, or the same failed check, does not try again by itself', async () => {
    const w = await shop()
    const { id } = await w.asked(w.a)
    const { turn } = await w.back(w.a, 'admin', id)
    await w.confirm(w.a, turn)
    await w.word(w.a, { step: 'back_not_made', turn, reason: 'installer_ended' })
    expect((await w.view()).backAsks).toMatchObject([{ ended: 'cannot', why: 'installer_ended' }])
    expect((await w.back(w.a, 'admin', id)).reason).toBe('back_not_due')

    // A check that failed inside its turn, whether the hub had it before that word or gets it after.
    for (const first of ['check', 'word']) {
      const s = await shop()
      const own = await s.installed(s.a)
      const failed = check('back', { turn: own })
      if (first === 'check') await s.said(s.a, failed)
      await s.word(s.a, { step: 'verdict', turn: own, verdict: 'failed', backTo: X })
      expect((await s.confirm(s.a, own)).notMade).toBe(true)
      await s.word(s.a, { step: 'back_not_made', turn: own })
      if (first === 'word') await s.said(s.a, failed)
      expect({ first, reason: (await s.back(s.a, 'check', failed.id)).reason }).toEqual({ first, reason: 'back_not_due' })
    }
  })

  it('of a till in its check: the check still passes it', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.back(w.a)
    await w.confirm(w.a, turn)
    const proven = check('proven', { turn })
    // Going back: kept once that is over.
    expect((await w.said(w.a, proven)).received).toBe(false)
    await w.word(w.a, { step: 'back_not_made', turn })
    expect((await w.said(w.a, proven)).received).toBe(true)
    expect((await w.record()).passed).toHaveLength(1)
  })
})

describe('a press, again and again (item 7)', () => {
  it('stops the rollout once, given its turn or not; a new press does again; the page says at which till and when', async () => {
    const w = await shop()
    for (let i = 0; i < 4; i++) {
      const { turn } = await w.back(w.b, 'person', 'one')
      expect({ i, state: (await w.record()).state }).toEqual({ i, state: i ? 'open' : 'stopped' })
      await w.confirm(w.b, turn, SELLS)
      if (!i) await w.release()
    }
    const { turn } = await w.back(w.b, 'person', 'one')
    await w.goes(w.b, turn)
    expect((await w.record()).state).toBe('open')
    await w.back(w.a, 'person', 'two')
    expect(await w.view()).toMatchObject({ state: 'stopped', stopReason: 'back_person', stoppedTill: w.a.id, stoppedAt: expect.any(String), backPresses: [{ desktopId: w.b.id, times: 1 }, { desktopId: w.a.id, times: 1 }] })
    await w.back(w.a, 'person', 'three')
    expect((await w.view()).backPresses).toMatchObject([{}, { desktopId: w.a.id, times: 2 }])
    expect((await rolloutsOf(w.orgId, Date.now() + 25 * 60 * MIN)).find(r => r.version === V)!.backPresses).toEqual([])
  })

  it('a press that went alone under the turn it was given stops a released rollout no more', async () => {
    const w = await shop()
    const { turn } = await w.back(w.a)
    await w.release()
    await w.report(w.a, { appVersion: X, seq: 9, turn: { step: 'verdict', turn, version: V, verdict: 'back', reason: 'back_person' } })
    expect(await w.record()).toMatchObject({ turn: null, state: 'open' })
  })
})

describe('the review\'s smaller findings', () => {
  it('4: a turn to go back that ran out holds up no check', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.said(w.a, check('printer_owed', { turn }))
    await w.back(w.a)
    const proven = check('proven', { turn })
    expect((await w.said(w.a, proven)).received).toBe(false)
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { 'turn.lastWordAt': new Date(Date.now() - TAKE_BACK_MS - 1000) } })
    expect((await w.said(w.a, proven)).received).toBe(true)
    expect((await w.record()).passed).toHaveLength(1)
  })

  it('5: a process that stopped after the report was kept: the next report stops the rollout, once', async () => {
    const w = await shop()
    config.desktop.releaseVersion = V
    // As the report's own write leaves the row.
    await Desktop.updateOne({ _id: w.a.id }, { $set: { appVersion: X, 'lastPresence.leftVersion': V } })
    await w.report(w.a, { appVersion: X, seq: 9 })
    expect(await w.record()).toMatchObject({ state: 'stopped', stopReason: 'back_unsaid' })
    expect((await w.row(w.a)).lastPresence.leftVersion).toBeUndefined()
    await w.release()
    await w.report(w.a, { appVersion: X, seq: 10 })
    expect((await w.record()).state).toBe('open')
  })

  it('5: the report itself keeps what it left, in the write that names the older version', async () => {
    const w = await shop()
    const kept: any[] = []
    const real = Desktop.updateOne.bind(Desktop)
    ;(Desktop as any).updateOne = (f: any, u: any, ...o: any[]) => { if (u?.$set?.appVersion) kept.push(u.$set); return (real as any)(f, u, ...o) }
    try { await w.report(w.a, { appVersion: X, seq: 9 }) } finally { (Desktop as any).updateOne = real }
    expect(kept).toMatchObject([{ appVersion: X, 'lastPresence.leftVersion': V }])
  })

  it('5: a late copy of a report with no number stops nothing; where the till does run it, its next report does', async () => {
    for (const after of [V, X]) {
      const w = await shop()
      config.desktop.releaseVersion = V
      const at = Date.now()
      await w.report(w.a, { appVersion: V, clientTime: new Date(at).toISOString() })
      await Desktop.updateOne({ _id: w.a.id }, { $set: { 'lastPresence.report.takenAt': new Date(at - 5 * MIN), 'lastPresence.connectedAt': new Date() } })
      expect((await w.report(w.a, { appVersion: X, clientTime: new Date(at - 10 * MIN).toISOString() })).body.older).toBeUndefined()
      expect(await w.record()).toBeNull()
      await w.report(w.a, { appVersion: after, clientTime: new Date(at + 1000).toISOString() })
      expect({ after, state: (await w.record())?.state ?? 'none' }).toEqual({ after, state: after === X ? 'stopped' : 'none' })
      expect((await w.row(w.a)).lastPresence.leftVersion).toBeUndefined()
      await clearCollections()
    }
  })

  it('5: a till whose row names another version waits, and no record is made of what it says', async () => {
    const w = await shop()
    expect(await w.back(w.a, 'person', 'q', { version: '9.9.9', runs: '9.9.9' })).toMatchObject({ reason: 'busy', retryAfterSec: 10 })
    expect(await DesktopRollout.countDocuments({ orgId: w.orgId })).toBe(0)
  })

  it('5: a press given up waits on the page no more; one that asks still does', async () => {
    const w = await shop()
    await w.back(w.a, 'person', 'p', {}, SELLS)
    expect((await w.view()).waiting).toMatchObject([{ desktopId: w.a.id }])
    const later = async (min: number) => (await rolloutsOf(w.orgId, Date.now() + min * MIN)).find(r => r.version === V)!.waiting
    expect(await later(4)).toHaveLength(1)
    expect(await later(6)).toEqual([])
    // One that waits to install is told by the hub, however long it waits.
    await Desktop.updateOne({ _id: w.c.id }, { $set: { appVersion: X } })
    await w.release()
    await askTurn(w.orgId, await w.row(w.c), { version: V, wayBack: true, runs: X }, { ...w.ctx, ...SELLS })
    expect(await later(60)).toMatchObject([{ desktopId: w.c.id }])
  })

  it('section 9: every `sells` says why, `unknown` where the hub could not read it', async () => {
    const w = await shop()
    const blind = { sells: async () => null }
    expect(await w.back(w.a, 'person', 'p', {}, blind)).toMatchObject({ reason: 'sells', why: ['unknown'] })
    const { turn } = await w.back(w.a, 'person', 'p')
    expect(await w.confirm(w.a, turn, blind)).toMatchObject({ reason: 'sells', why: ['unknown'] })
    expect(await w.back(w.a, 'person', 'p', {}, SELLS)).toMatchObject({ why: ['sale_in_hand'] })
  })

  it('an ask for the next version is not held by a press called off', async () => {
    const w = await shop()
    await Desktop.updateOne({ _id: w.c.id }, { $set: { appVersion: X } })
    const turn = await w.installed(w.a)
    await w.back(w.a)
    await w.word(w.a, { step: 'give_back', turn })
    await w.word(w.a, { step: 'verdict', turn, verdict: 'passed', printerAnswered: true })
    expect((await askTurn(w.orgId, await w.row(w.c), { version: Z, wayBack: true, runs: X }, { ...w.ctx, offer: { version: Z, minVersion: null } })).answer).toBe('yes')
  })
})

describe('the last mends, before the merge', () => {
  it('F1: *Release again* after a way back not made hides it on the page, and the check that passes then still counts', async () => {
    const w = await shop()
    await Desktop.updateMany({ orgId: w.orgId, _id: { $in: [w.b.id, w.c.id] } }, { $set: { appVersion: X } })
    const turn = await w.installed(w.a)
    await w.back(w.a)
    await w.confirm(w.a, turn)
    await w.word(w.a, { step: 'back_not_made', turn, reason: 'called_off' })
    expect((await w.view()).backNotMade).toHaveLength(1)
    await w.release()
    expect((await w.view()).backNotMade).toEqual([])
    expect(await w.install(w.b)).toBe('printer_unproven')
    expect((await w.said(w.a, check('proven', { turn }))).received).toBe(true)
    expect((await w.record()).passed).toHaveLength(1)
    expect(await w.install(w.b)).toBe('yes')
    // The next way back not made is told again.
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { turn: null } })
    const next = await w.back(w.a)
    await w.confirm(w.a, next.turn)
    await w.word(w.a, { step: 'back_not_made', turn: next.turn, reason: 'installer_ended' })
    expect((await w.view()).backNotMade).toMatchObject([{ reason: 'installer_ended' }])
  })

  it('F1: of a version no longer offered, a released one keeps no card on the page', async () => {
    const w = await shop()
    const { turn } = await w.back(w.a)
    await w.confirm(w.a, turn)
    await w.word(w.a, { step: 'back_not_made', turn })
    for (const v of ['1.2.5', '1.2.6', '1.2.7', '1.2.8', '1.2.9', '1.2.10']) await DesktopRollout.create({ orgId: w.orgId, version: v })
    expect(await w.view()).toBeDefined()
    await w.release()
    expect(await w.view()).toBeUndefined()
  })

  it('F2: while a yes is being made no word but `back` is acknowledged; the yes undone, it counts', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.back(w.a)
    // As the second question's first write leaves it: kept, not sealed.
    const making = { 'turn.step': 'going_back', 'turn.sealed': false, 'turn.confirmId': 'c', 'turn.refusing': true }
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: making })
    const words = [{ step: 'verdict', verdict: 'passed', printerAnswered: true }, { step: 'verdict', verdict: 'failed' }, { step: 'give_back' }, { step: 'back_not_made' }]
    for (const word of words) expect({ word, ...(await w.word(w.a, { ...word, turn })) }).toMatchObject({ word, ack: false, acted: false })
    expect(await w.record()).toMatchObject({ verdicts: [], turn: { name: turn, step: 'going_back' } })
    // The yes undone, as its confirm does it.
    expect((await w.confirm(w.a, turn)).reason).toBe('busy')
    expect((await w.record()).turn).toMatchObject({ step: 'failed', back: { inCheck: true } })
    expect(await w.word(w.a, { ...words[0], turn })).toMatchObject({ ack: true, acted: true })
    expect(await w.record()).toMatchObject({ turn: null, passed: [{}] })

    const gone = await shop()
    const its = (await gone.back(gone.a)).turn
    await DesktopRollout.updateOne({ orgId: gone.orgId }, { $set: making })
    expect(await gone.word(gone.a, { step: 'verdict', turn: its, verdict: 'back', reason: 'back_person' })).toMatchObject({ ack: true, acted: true })
  })

  it('a late `give_back` ends no yes that was said', async () => {
    for (const own of [true, false]) {
      const w = await shop()
      if (own) await w.installed(w.a)
      const { turn } = await w.back(w.a)
      await w.confirm(w.a, turn)
      expect({ own, ...(await w.word(w.a, { step: 'give_back', turn })) }).toMatchObject({ own, ack: true, acted: false })
      expect((await w.record()).turn).toMatchObject({ name: turn, step: 'going_back', sealed: true })
      expect(await deviceRefusedBy(w.a.deviceId)).toBe(turn)
    }
  })

  it('F3: a check that FAILED before the press leaves nothing to go on with', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.said(w.a, check('back', { turn }))
    expect((await w.back(w.a)).turn).toBe(turn)
    const t = (await w.record()).turn
    expect([t.step, t.back.by, t.back.inCheck]).toEqual(['failed', 'person', undefined])
    expect(await w.word(w.a, { step: 'give_back', turn })).toMatchObject({ ack: true, acted: false })
    await w.said(w.a, check('proven', { turn }))
    expect(await w.word(w.a, { step: 'verdict', turn, verdict: 'passed' })).toMatchObject({ acted: false })
    expect(await w.record()).toMatchObject({ passed: [], turn: { name: turn, step: 'failed' } })
    // A failed check of an EARLIER turn says nothing of this one.
    const s = await shop()
    const first = await s.installed(s.a)
    await s.said(s.a, check('back', { turn: 'an-earlier-turn' }))
    await DesktopRollout.updateOne({ orgId: s.orgId }, { $set: { checks: [{ ...check('back', { turn: 'an-earlier-turn' }), desktopId: s.a.id, at: new Date() }] } })
    await s.back(s.a)
    expect((await s.record()).turn).toMatchObject({ name: first, back: { inCheck: true } })
  })

  it('F4: a till whose row names another version hears that its home is elsewhere, never `busy` for ever', async () => {
    const w = await shop()
    await Desktop.updateOne({ _id: w.a.id }, { $set: { appVersion: X } })
    Object.assign(config.node, { role: 'master', id: 'node-this-master' })
    await OrgHome.collection.insertOne({ orgId: (await w.row(w.a)).orgId, home: 'node-another', epoch: 1, state: 'active', since: new Date(Date.now() - 60 * MIN) } as any)
    forgetAllHomes()
    const res = await app.handle(new Request('http://localhost/api/desktop/v1/turn', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${w.a.token}` },
      body: JSON.stringify({ step: 'ask', version: V, runs: V, seq: 1, back: { id: 'p', by: 'person', to: X } }),
    }))
    expect({ status: res.status, body: await res.json() }).toMatchObject({ status: 200, body: { answer: 'no', reason: 'home_elsewhere', retryAfterSec: 60 } })
  })
})
