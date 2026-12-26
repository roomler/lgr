import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Desktop, DesktopRollout } from 'db/models'
import { signDesktopToken } from 'services/biz/desktop/desktop.service'
import { LEGACY_HOLD_MS, LEGACY_PASS_MS, LEGACY_TRIAL_MS, askTurn, legacyManifestTurn, takeTurnWord, turnFree, type TurnCtx } from 'services/biz/desktop/till-turn.service'
import { normalizeUpdateCheck, takeUpdateCheck } from 'services/biz/desktop/till-turn-check.service'
import { goOnWithout, releaseAgain, rolloutsOf } from 'services/biz/desktop/till-turn-page.service'
import { confirmTurn } from 'services/biz/desktop/till-turn-confirm.service'
import { readStop } from 'services/biz/desktop/till-turn-stop'
import { printerAsk } from 'services/biz/desktop/till-turn-proof.service'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup.js'
import { createTestFiscalDevice, createTestOrg, createTestWarehouse } from '../helpers/factories.js'
import { createApiApp } from '../../../api/src/api.js'

/**
 * FR-20.128 (B57): the check after an update (`updateCheck` on `PUT /api/desktop/v1/self`), what the hub keeps of it, and
 * how it moves the turn and the rollout (`docs/architecture/the-turn-protocol.md`, section 4).
 */

const V = '1.2.3'
let app: any
beforeAll(async () => { await setupTestDB(); app = createApiApp() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const ok = { result: 'passed' }
const CHECKS: Record<string, any> = {
  proven: { page: ok, bridge: ok, printer: ok },
  back: { page: ok, bridge: { result: 'failed' }, printer: { result: 'not_made' } },
  printer_owed: { page: ok, bridge: ok, printer: { result: 'not_made', reason: 'silent_before' } },
  held: { page: { result: 'not_made', reason: 'server_changed' }, bridge: ok, printer: ok },
}
let n = 0
const check = (outcome: string, over: Record<string, unknown> = {}) =>
  ({ id: `c-${++n}`, version: V, from: '1.2.2', at: '2026-12-26T10:00:00Z', outcome, checks: CHECKS[outcome], ...over })

/** Two tills with a device each (A, B) and one without (C), all on 1.2.2. */
async function shop() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const wh = await createTestWarehouse(org._id)
  const till = async (name: string, withDevice: boolean) => {
    const device = withDevice ? await createTestFiscalDevice(org._id, wh._id, { name, deviceNumber: `ED-${name}`, manufacturer: 'eltrade', connectionType: 'desktop' } as any) : null
    const d = await Desktop.create({
      orgId: org._id, name, installationId: `i-${name}-${++n}`, machineId: `m-${name}`, publicKey: 'x'.repeat(60), status: 'active',
      appVersion: '1.2.2', fiscalDeviceIds: device ? [device._id] : [], lastSeenAt: new Date(),
    })
    return { id: String(d._id), deviceId: String(device?._id), token: signDesktopToken({ desktopId: String(d._id), orgId, keyEpoch: 1 }).token }
  }
  const [a, b, c] = [await till('A', true), await till('B', true), await till('C', false)]
  const row = async (t: { id: string }): Promise<any> => Desktop.findOne({ _id: t.id, orgId }).lean()
  const ctx: TurnCtx = { offer: { version: V, minVersion: null }, cloud: false, serverOnTrial: async () => false, sells: async () => ({ sells: false, why: [] }) as any }
  const ask = async (t: { id: string }) => askTurn(orgId, await row(t), { version: V, wayBack: true, runs: '1.2.2' }, ctx) as Promise<any>
  const word = async (t: { id: string }, w: any) => takeTurnWord(orgId, await row(t), { version: V, ...w })
  const said = async (t: { id: string }, c: any) => takeUpdateCheck(orgId, await row(t), normalizeUpdateCheck(c)!)
  const record = async (): Promise<any> => DesktopRollout.findOne({ orgId, version: V }).lean()
  /** Installed under a turn, up to `started`. The turn's name. */
  const installed = async (t: { id: string }, upTo: 'installing' | 'started' = 'started'): Promise<string> => {
    const yes = await ask(t)
    expect(yes.answer).toBe('yes')
    await DesktopRollout.updateOne({ orgId, version: V }, { $set: { 'turn.step': 'confirmed', 'turn.sealed': true, 'turn.refusing': true, 'turn.confirmedAt': new Date() } })
    expect((await word(t, { step: 'installing', turn: yes.turn })).ack).toBe(true)
    if (upTo === 'started') expect((await word(t, { step: 'started', turn: yes.turn })).acted).toBe(true)
    await Desktop.updateOne({ _id: t.id, orgId }, { $set: { appVersion: V } })
    return yes.turn
  }
  const report = async (t: { token: string }, body: any) => {
    const res = await app.handle(new Request('http://localhost/api/desktop/v1/self', { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${t.token}` }, body: JSON.stringify(body) }))
    return { status: res.status, body: (await res.json().catch(() => null)) as any }
  }
  /** Served the version by its manifest, as a shell from before the turn, and reported under it. */
  const legacy = async (t: { id: string; token: string }) => {
    expect(await legacyManifestTurn(orgId, await row(t), ctx.offer!, '1.2.2')).toBe('serve')
    expect((await report(t, { appVersion: V, seq: 1 })).status).toBe(200)
  }
  return { orgId, a, b, c, row, ctx, ask, word, said, record, installed, report, legacy }
}

describe('with a turn', () => {
  it('proven: kept, and the turn moves by its word alone', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    expect(await w.said(w.a, check('proven', { turn }))).toEqual({ received: true, notify: [] })
    expect(await w.record()).toMatchObject({ passed: [], turn: { step: 'started' } })
    await w.word(w.a, { step: 'verdict', turn, verdict: 'passed', printerAnswered: true })
    expect(await w.ask(w.b)).toMatchObject({ answer: 'yes' })
    expect((await rolloutsOf(w.orgId))[0].checks).toMatchObject([{ desktopId: w.a.id, outcome: 'proven', printer: ok, holds: false }])
  })

  it('printer_owed: the turn ends at once, a till without a device gets it, one with a device waits; proven later lets it go', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.ask(w.c)
    expect(await w.said(w.a, check('printer_owed', { turn }))).toEqual({ received: true, notify: [w.c.id] })
    expect((await w.record()).turn).toBeNull()
    expect(await w.ask(w.b)).toMatchObject({ answer: 'no', reason: 'printer_unproven' })
    expect((await rolloutsOf(w.orgId))[0].printerAwaited).toEqual([w.a.id])
    // The hub goes on asking that printer: its first answer is what the shell waits for.
    expect(await printerAsk(w.orgId, w.a.id, w.a.deviceId)).toBe('waited')
    const got = await w.ask(w.c)
    expect(got).toMatchObject({ answer: 'yes' })
    await w.word(w.c, { step: 'give_back', turn: got.turn })
    expect((await w.said(w.a, check('proven', { turn }))).notify).toEqual([w.b.id])
    const r = await w.record()
    expect(r.passed.map((p: any) => String(p.desktopId))).toEqual([w.a.id])
    expect(r.printerProof).toMatchObject({ by: 'shell', turn })
    expect(await w.ask(w.b)).toMatchObject({ answer: 'yes' })
  })

  it('held: the turn ends and no till takes the version, by any way in, until Go on without it', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    expect(await w.said(w.a, check('held', { turn }))).toEqual({ received: true, notify: [] })
    expect((await w.record()).turn).toBeNull()
    expect(await w.ask(w.c)).toMatchObject({ answer: 'no', reason: 'held', retryAfterSec: 60 })
    expect(await legacyManifestTurn(w.orgId, await w.row(w.c), w.ctx.offer!, '1.2.2')).toBe('withhold')
    expect(await readStop(w.orgId, V)).toBe('stopped')
    expect((await rolloutsOf(w.orgId))[0]).toMatchObject({ state: 'open', checks: [{ outcome: 'held', holds: true, page: { result: 'not_made', reason: 'server_changed' } }] })
    expect(await goOnWithout(w.orgId, V)).toEqual([w.c.id])
    expect((await rolloutsOf(w.orgId))[0].checks[0].holds).toBe(false)
    expect(await w.ask(w.c)).toMatchObject({ answer: 'yes' })
    expect(await readStop(w.orgId, V)).toBe('open')
  })

  it('held is lifted by the first later check that passes, and turned into a stop by one that fails', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.said(w.a, check('held', { turn }))
    await w.ask(w.c)
    const failed = check('back', { turn })
    await w.said(w.a, failed)
    expect(await w.record()).toMatchObject({ state: 'stopped', stoppedBy: 'failure', stopReason: 'check_bridge', turn: null })
    expect(await w.ask(w.c)).toMatchObject({ reason: 'stopped' })
    await releaseAgain(w.orgId, V, (await w.record()).rev)
    // The same saying again never stops what an admin released since.
    expect((await w.said(w.a, failed)).received).toBe(true)
    expect((await w.record()).state).toBe('open')
    await w.said(w.a, check('held', { turn }))
    expect((await w.said(w.a, check('proven', { turn }))).notify).toEqual([w.c.id])
    expect(await w.ask(w.c)).toMatchObject({ answer: 'yes' })
  })

  it('a hold that comes over another till\'s yes: its second question, and its `installing`, start nothing', async () => {
    const w = await shop()
    const yes = await w.ask(w.c)
    await w.said(w.a, check('held'))
    const parts = { give: async () => 'given', takeBack: async () => undefined } as any
    expect(await confirmTurn(w.orgId, await w.row(w.c), { version: V, turn: yes.turn }, { ...w.ctx, parts, arrived: performance.now() })).toMatchObject({ answer: 'no', reason: 'held' })
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $unset: { checks: '' } })
    const again = await w.ask(w.c)
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { 'turn.step': 'confirmed', 'turn.sealed': true, 'turn.refusing': true } })
    await w.said(w.a, check('held'))
    expect(await w.word(w.c, { step: 'installing', turn: again.turn })).toMatchObject({ ack: false, acted: false })
    expect((await w.record()).turn).toBeNull()
  })

  it('back: the rollout stops, and the till keeps its turn at `failed` by its word', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.said(w.a, check('back', { turn }))
    expect(await w.record()).toMatchObject({ state: 'stopped', turn: { name: turn, step: 'started' } })
    await w.word(w.a, { step: 'verdict', turn, verdict: 'failed' })
    expect(await w.record()).toMatchObject({ stopReason: 'check_bridge', turn: { name: turn, step: 'failed' } })
  })

  it('not acknowledged while its turn has not said `started`, and taken after it', async () => {
    const w = await shop()
    const turn = await w.installed(w.a, 'installing')
    const owed = check('printer_owed', { turn })
    expect((await w.said(w.a, owed)).received).toBe(false)
    expect((await w.record()).turn.step).toBe('installing')
    await w.word(w.a, { step: 'started', turn })
    expect((await w.said(w.a, owed)).received).toBe(true)
  })

  it('row 90: a late copy, of an earlier turn, is acknowledged and moves nothing', async () => {
    const w = await shop()
    const first = await w.installed(w.c)
    await w.word(w.c, { step: 'verdict', turn: first, verdict: 'back' })
    await releaseAgain(w.orgId, V, (await w.record()).rev)
    await Desktop.updateOne({ _id: w.c.id, orgId: w.orgId }, { $set: { appVersion: '1.2.2' } })
    const second = await w.installed(w.c)
    const before = await w.record()
    for (const outcome of ['held', 'printer_owed', 'back']) expect(await w.said(w.c, check(outcome, { turn: first }))).toEqual({ received: true, notify: [] })
    expect(await w.record()).toEqual(before)
    expect(before.turn.name).toBe(second)
  })
})

describe('what a check must not move, or must take with it', () => {
  it('row 90: naming its turn of this version while it holds one of another, it moves nothing', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.said(w.a, check('printer_owed', { turn }))
    await DesktopRollout.create({ orgId: w.orgId, version: '1.2.4', turn: { name: 'later', desktopId: w.a.id, since: new Date(), step: 'installing', lastWordAt: new Date(), deviceIds: [] } } as any)
    const before = await w.record()
    for (const outcome of ['held', 'back', 'proven']) expect(await w.said(w.a, check(outcome, { turn }))).toEqual({ received: true, notify: [] })
    expect(await w.record()).toEqual(before)
  })

  it('a version proven is proven: a late `held` or `back` of that turn holds and stops nothing', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.said(w.a, check('proven', { turn }))
    await w.word(w.a, { step: 'verdict', turn, verdict: 'passed', printerAnswered: true })
    const before = await w.record()
    for (const outcome of ['held', 'back']) expect(await w.said(w.a, check(outcome, { turn }))).toEqual({ received: true, notify: [] })
    expect(await w.record()).toEqual(before)
    expect(await w.ask(w.b)).toMatchObject({ answer: 'yes' })
  })

  it('at `failed` the till keeps its turn to go back in, whatever else a check says', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.word(w.a, { step: 'verdict', turn, verdict: 'failed' })
    for (const outcome of ['held', 'printer_owed']) await w.said(w.a, check(outcome, { turn }))
    expect(await w.record()).toMatchObject({ state: 'stopped', turn: { name: turn, step: 'failed' } })
  })

  it('of a till that passed by its time: `held` and `back` take it out of the passed, and its device\'s proof with it', async () => {
    for (const outcome of ['held', 'back']) {
      const w = await shop()
      await w.legacy(w.a)
      await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: {
        'turn.startedAt': new Date(Date.now() - LEGACY_PASS_MS), printerProof: { by: 'device_status', desktopId: w.a.id, deviceId: w.a.deviceId, at: new Date() },
      } })
      // Run out: the next till takes the turn, and the first is written as passed, its device's proof counted.
      const got = await w.ask(w.b)
      expect(got).toMatchObject({ answer: 'yes' })
      expect(await w.record()).toMatchObject({ printerAnswered: true, passed: [{}], turn: { name: got.turn } })
      await w.said(w.a, check(outcome))
      const r = await w.record()
      // The other till's turn is its own.
      expect(r).toMatchObject({ printerAnswered: false, passed: [], turn: { name: got.turn } })
      expect(r.printerProof).toBeUndefined()
      await clearCollections()
    }
  })

  it('gone on without, a till that says `held` again holds nothing', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await w.said(w.a, check('held', { turn }))
    await goOnWithout(w.orgId, V)
    await w.said(w.a, check('held', { turn }))
    expect((await rolloutsOf(w.orgId))[0].checks).toMatchObject([{ outcome: 'held', holds: false }])
    expect(await w.ask(w.c)).toMatchObject({ answer: 'yes' })
  })

  it('the first till named, at `printer_owed`: the others need not wait for it', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { firstTillId: w.a.id } })
    expect(await w.ask(w.c)).toMatchObject({ reason: 'turn_held' })
    await w.said(w.a, check('printer_owed', { turn }))
    expect(await w.ask(w.c)).toMatchObject({ answer: 'yes' })
  })
})

describe('without a turn: a shell from before the turn installed the version (row 71)', () => {
  it('its report ends no turn: the check does, as passed', async () => {
    const w = await shop()
    await w.legacy(w.a)
    expect((await w.record()).turn).toMatchObject({ legacy: true, step: 'started' })
    expect(await w.ask(w.c)).toMatchObject({ reason: 'turn_held' })
    expect((await w.said(w.a, check('proven'))).notify).toEqual([w.c.id])
    const r = await w.record()
    expect(r).toMatchObject({ turn: null, printerAnswered: true, printerProof: { by: 'shell' } })
    expect(r.passed.map((p: any) => String(p.desktopId))).toEqual([w.a.id])
    expect(await w.ask(w.b)).toMatchObject({ answer: 'yes' })
  })

  it('a version that makes no check passes 5 minutes after its report', async () => {
    const w = await shop()
    await w.legacy(w.a)
    const { turn } = await w.record()
    const at = new Date(turn.startedAt).getTime()
    expect([turnFree(turn, at + LEGACY_PASS_MS - 1), turnFree(turn, at + LEGACY_PASS_MS)]).toEqual([false, true])
    expect(LEGACY_PASS_MS).toBeLessThan(LEGACY_HOLD_MS)
  })

  it('printer_owed: the next till with a device waits, though nobody said `installing`', async () => {
    const w = await shop()
    await w.legacy(w.a)
    await w.said(w.a, check('printer_owed'))
    expect(await w.ask(w.b)).toMatchObject({ reason: 'printer_unproven' })
    expect(await w.ask(w.c)).toMatchObject({ answer: 'yes' })
  })

  it('held: the hold ends and the rollout holds', async () => {
    const w = await shop()
    await w.legacy(w.a)
    await w.said(w.a, check('held'))
    expect((await w.record()).turn).toBeNull()
    expect(await w.ask(w.c)).toMatchObject({ reason: 'held' })
  })

  it('back: the rollout stops, and the hold is its turn at `failed`, told by its own ask, to go back in', async () => {
    const w = await shop()
    await w.legacy(w.a)
    await w.said(w.a, check('back'))
    const r = await w.record()
    expect(r).toMatchObject({ state: 'stopped', stopReason: 'check_bridge', turn: { step: 'failed', legacy: false, refusing: false } })
    expect(await w.ask(w.c)).toMatchObject({ reason: 'stopped' })
    const own = await askTurn(w.orgId, await w.row(w.a), { version: V, runs: V }, w.ctx)
    expect(own).toMatchObject({ reason: 'own_turn', turn: r.turn.name, step: 'failed', backTo: '1.2.2' })
    expect(own).not.toHaveProperty('legacy')
  })
})

/** Rule 6 (`updateTrial`): the till says that its check is under way, so its hold waits for the check, not for 5 minutes. */
describe('without a turn, while the check is under way (`updateTrial`)', () => {
  const MIN = 60_000
  const trial = (over: Record<string, unknown> = {}) => ({ version: V, since: '2001-01-01T00:00:00Z', ...over })
  /** The till's first report under the version, `ago` ago by the hub's clock. */
  async function onTrial(ago: number, updateTrial: unknown = trial(), first = true) {
    const w = await shop()
    expect(await legacyManifestTurn(w.orgId, await w.row(w.a), w.ctx.offer!, '1.2.2')).toBe('serve')
    let seq = 0
    const says = (body: any = {}) => w.report(w.a, { appVersion: V, seq: ++seq, ...body })
    expect((await says(first ? { updateTrial } : {})).status).toBe(200)
    const began = async (ms: number) => DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { 'turn.startedAt': new Date(Date.now() - ms) } })
    await began(ago)
    const manifest = async () => legacyManifestTurn(w.orgId, await w.row(w.c), w.ctx.offer!, '1.2.2')
    return { ...w, says, began, manifest }
  }

  it('checking for 14 minutes, no second till begins, by either way in; the check then ends the hold', async () => {
    const w = await onTrial(14 * MIN)
    expect((await w.says({ updateTrial: trial() })).status).toBe(200)
    expect(await w.ask(w.c)).toMatchObject({ answer: 'no', reason: 'turn_held', holder: w.a.id })
    expect(await w.manifest()).toBe('withhold')
    expect((await rolloutsOf(w.orgId))[0]).toMatchObject({ passed: [], turn: { desktopId: w.a.id, step: 'started' } })
    expect((await w.says({ updateCheck: check('proven') })).body).toMatchObject({ updateCheck: 'received' })
    expect(await w.ask(w.c)).toMatchObject({ answer: 'yes' })
  })

  it('one that never says its verdict ends 16 minutes after its first report, by the hub\'s clock, however often it says it', async () => {
    const w = await onTrial(16 * MIN - 5_000)
    expect(await w.ask(w.c)).toMatchObject({ reason: 'turn_held' })
    await w.began(16 * MIN)
    await w.says({ updateTrial: trial({ since: new Date().toISOString() }) })
    expect(await w.ask(w.c)).toMatchObject({ answer: 'yes' })
    expect((await w.record()).passed.map((p: any) => String(p.desktopId))).toEqual([w.a.id])
    expect(LEGACY_TRIAL_MS).toBe(16 * MIN)
  })

  it('said first on a later report, it holds from then on, still counted from the first', async () => {
    const w = await onTrial(4 * MIN, undefined, false)
    await w.says({ updateTrial: trial() })
    await w.began(14 * MIN)
    expect(await w.ask(w.c)).toMatchObject({ reason: 'turn_held' })
    await w.began(16 * MIN)
    expect(await w.ask(w.c)).toMatchObject({ answer: 'yes' })
  })

  it('its own ask, which says that it runs the version, does not pass it meanwhile', async () => {
    const w = await onTrial(MIN)
    expect(await askTurn(w.orgId, await w.row(w.a), { version: V, runs: V }, w.ctx)).toMatchObject({ answer: 'no', reason: 'runs_version' })
    expect(await w.record()).toMatchObject({ passed: [], turn: { step: 'started' } })
  })

  it('null, another version\'s, one of a turn, or a shape this hub cannot read: 5 minutes as before, and no report refused', async () => {
    for (const other of [null, 'x', 7, {}, { version: 5 }, trial({ version: '9.9.9' }), trial({ turn: 'another' })]) {
      const w = await onTrial(5 * MIN, other)
      expect(await w.ask(w.c)).toMatchObject({ answer: 'yes' })
      await clearCollections()
    }
  })

  it('an older report that comes late says nothing of it', async () => {
    const w = await onTrial(4 * MIN, undefined, false)
    expect((await w.says({ seq: 0, updateTrial: trial() })).body).toMatchObject({ older: true })
    await w.began(5 * MIN)
    expect(await w.ask(w.c)).toMatchObject({ answer: 'yes' })
  })
})

describe('on the report', () => {
  it('stored, then acknowledged by its id; an older report that comes late is not', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    const c = check('printer_owed', { turn, devices: [{ id: w.a.deviceId, bridge: ok, printer: { result: 'not_made', reason: 'silent_before' } }] })
    expect((await w.report(w.a, { appVersion: V, seq: 7, updateCheck: c })).body).toMatchObject({ ok: true, updateCheck: 'received', updateCheckId: c.id })
    expect((await w.record()).checks).toMatchObject([{ id: c.id, turn, devices: [{ id: w.a.deviceId }] }])
    const late = (await w.report(w.a, { appVersion: V, seq: 6, updateCheck: check('held', { turn }) })).body
    expect(late).toMatchObject({ ok: true, older: true })
    expect(late).not.toHaveProperty('updateCheck')
    expect((await w.record()).checks[0].id).toBe(c.id)
  })

  it('the word and the check on one report: the turn passes', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    const { body } = await w.report(w.a, { appVersion: V, seq: 7, turn: { step: 'verdict', turn, version: V, verdict: 'passed', printerAnswered: true }, updateCheck: check('proven', { turn }) })
    expect(body).toMatchObject({ updateCheck: 'received', turn: { ack: true, acted: true } })
    expect(await w.record()).toMatchObject({ turn: null, printerAnswered: true })
  })

  it('a reason this hub does not know is kept as text; a shape it cannot read is not acknowledged, and refuses no report', async () => {
    const w = await shop()
    const strange = check('held', { checks: { ...CHECKS.held, page: { result: 'not_made', reason: `moon_phase${'x'.repeat(60)}` } } })
    expect((await w.report(w.a, { appVersion: V, seq: 1, updateCheck: strange })).body).toMatchObject({ updateCheckId: strange.id })
    expect((await w.record()).checks[0].page.reason).toBe(`moon_phase${'x'.repeat(30)}`)
    for (const [i, bad] of [null, 'x', 7, {}, { ...check('held'), outcome: 'other' }, { ...check('held'), checks: {} }].entries()) {
      const { status, body } = await w.report(w.b, { appVersion: V, seq: i + 1, updateCheck: bad })
      expect(status).toBe(200)
      expect(body).not.toHaveProperty('updateCheck')
    }
    expect((await w.record()).checks).toHaveLength(1)
  })

  it('a report of a shell of today, with no check: answered as before', async () => {
    const w = await shop()
    const turn = await w.installed(w.a)
    const { body } = await w.report(w.a, { appVersion: V, seq: 3, turn: { step: 'verdict', turn, version: V, verdict: 'passed' } })
    expect(body).toMatchObject({ ok: true, turn: { ack: true, acted: true } })
    expect(body).not.toHaveProperty('updateCheck')
    expect(await w.record()).toMatchObject({ turn: null })
    expect((await w.record()).checks).toBeUndefined()
  })
})
