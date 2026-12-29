import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Desktop, DesktopRollout } from 'db/models'
import { signDesktopToken } from 'services/biz/desktop/desktop.service'
import { setHubAnsweringSince } from 'services/biz/desktop/till-sells.service'
import { tillTurnForGate } from 'services/biz/desktop/till-turn-gate.service'
import { releaseTillDevices, rolloutsOf } from 'services/biz/desktop/till-turn-page.service'
import { TAKE_BACK_MS, deviceRefusedBy, releaseSilentRefused, tillRefusedBy } from 'services/biz/desktop/till-turn.service'
import type { ConfirmCtx, YesParts } from 'services/biz/desktop/till-turn-confirm.service'
import { NO_END, confirmAlone, takeAloneWord } from 'services/biz/desktop/till-yes-alone.service'
import { createApiApp } from '../../../api/src/api.js'
import { handleDesktopClose, handleDesktopMessage, handleDesktopOpen, tellSells, tickDesktops } from '../../../api/src/websocket/desktop.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { createTestFiscalDevice, createTestOrg, createTestWarehouse } from '../helpers/factories'

/**
 * FR-20 B59 (#1290): the second question of a till that somebody else installs, with no turn. Yes only when it does not
 * sell and no receipt is open; its devices refused from the yes until `started`, until it is given back, or for 2 minutes
 * with no `installing`; every word by its question's name (row 90); the gate counts it as a turn held (row 84).
 *
 * ⚠ No `.rejects` / `.resolves` (CLAUDE.md).
 */
const Y = '1.2.3'
const Q1 = '11111111-1111-4111-8111-111111111111'
const Q2 = '22222222-2222-4222-8222-222222222222'
let app: any

beforeAll(async () => { await setupTestDB(); app = createApiApp() })
afterEach(async () => { setHubAnsweringSince(null); await clearCollections() })
afterAll(teardownTestDB)

async function world() {
  setHubAnsweringSince(Date.now() - 10 * 60_000)
  const org = await createTestOrg()
  const orgId = String(org._id)
  const wh = await createTestWarehouse(org._id)
  const device = await createTestFiscalDevice(org._id, wh._id, { name: 'A3', deviceNumber: 'ED123456', manufacturer: 'eltrade', connectionType: 'desktop' } as any)
  const deviceId = String(device._id)
  const make = async (name: string, devices: unknown[]) => Desktop.create({
    orgId: org._id, name, installationId: `inst-${name}`, machineId: `m-${name}`, publicKey: 'x'.repeat(60), status: 'active', appVersion: '1.2.2', fiscalDeviceIds: devices, lastSeenAt: new Date(),
  } as any)
  const till: any = await make('TILL-M', [device._id])
  const other: any = await make('TILL-O', [])
  const token = signDesktopToken({ desktopId: String(till._id), orgId, keyEpoch: 1 }).token
  const taken: string[] = []
  const parts: YesParts = { give: async (_o, ids) => ({ ok: true, given: ids }), takeBack: async (_o, _i, name) => { taken.push(name) } }
  const ctx = (over: Partial<ConfirmCtx> = {}): ConfirmCtx => ({ offer: null, cloud: false, serverOnTrial: async () => false, sells: async () => ({ sells: false, why: [] }) as any, parts, ...over })
  const ask = (question: string, over: Partial<ConfirmCtx> = {}, who = till): Promise<any> => confirmAlone(orgId, who, { question, version: Y }, ctx(over))
  const say = (step: any, turn: string, at?: number, version = Y, who = till) => takeAloneWord(orgId, who, { step, turn, version }, at)
  const record = (): Promise<any> => DesktopRollout.findOne({ orgId, version: Y }).lean()
  const v1 = async (path: string, method: string, body: unknown) => (await app.handle(new Request(`http://localhost/api/desktop/v1${path}`, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  }))).json()
  return { orgId, deviceId, till, other, token, taken, ask, say, record, v1 }
}

describe('the second question with no turn', () => {
  it('yes names the question, refuses the device and the till, and the gate counts it as a turn held', async () => {
    const w = await world()
    expect(await w.ask(Q1)).toEqual({ answer: 'yes', turn: Q1, version: Y })
    expect(await deviceRefusedBy(w.deviceId)).toBe(Q1)
    expect(await tillRefusedBy(w.orgId, { desktopId: String(w.till._id) })).not.toBeNull()
    expect((await tillTurnForGate()).held).toBe(true)
    // The parts are given back once the record refuses.
    expect(w.taken).toEqual([Q1])
  })

  it('no on a till that sells, on one that cannot say, with a receipt open, or with the server on trial: nothing is refused', async () => {
    const w = await world()
    expect(await w.ask(Q1, { sells: async () => ({ sells: true, why: ['sale'] }) as any })).toMatchObject({ answer: 'no', reason: 'sells', why: ['sale'] })
    expect(await w.ask(Q1, { sells: async () => null })).toMatchObject({ answer: 'no', reason: 'sells' })
    expect(await w.ask(Q1, { serverOnTrial: async () => null })).toMatchObject({ answer: 'no', reason: 'server_on_trial' })
    // Not one of them left a card for a version this hub may never have offered.
    expect(await w.record()).toBeNull()
    expect(await w.ask(Q1, { parts: { give: async () => ({ ok: false, given: [], reason: 'receipt_open' }), takeBack: async () => {} } })).toMatchObject({ answer: 'no', reason: 'receipt_open' })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })

  it('the record refuses BEFORE a holder is asked for its part: no receipt begins between the two', async () => {
    const w = await world()
    let during: string | null = null
    await w.ask(Q1, { parts: { give: async (_o, ids) => { during = await deviceRefusedBy(w.deviceId); return { ok: true, given: ids } }, takeBack: async () => {} } })
    expect(during as string | null).toBe(Q1)
  })

  it('an answer that was lost is asked again by the same name, and is the same yes; a later question ends it', async () => {
    const w = await world()
    await w.ask(Q1)
    expect(await w.ask(Q1)).toMatchObject({ answer: 'yes', turn: Q1 })
    expect((await w.record()).yeses).toHaveLength(1)
    expect(await w.ask(Q2)).toMatchObject({ answer: 'yes', turn: Q2 })
    expect((await w.record()).yeses.map((y: any) => y.name)).toEqual([Q2])
  })

  it('2 minutes with no `installing`: printing again, and an `installing` after them is not acknowledged', async () => {
    const w = await world()
    await w.ask(Q1)
    const late = Date.now() + TAKE_BACK_MS + 1000
    expect(await deviceRefusedBy(w.deviceId, late)).toBeNull()
    expect(await w.say('installing', Q1, late)).toMatchObject({ ack: false, acted: false })
    expect(await w.ask(Q1, { now: late })).toMatchObject({ answer: 'no', reason: 'taken_back' })
  })

  it('`installing` keeps the refusal until `started`, hours later too, and is never a second yes', async () => {
    const w = await world()
    await w.ask(Q1)
    expect(await w.say('installing', Q1, undefined, '9.9.9')).toMatchObject({ ack: false })
    expect(await w.say('installing', Q1)).toEqual({ step: 'installing', turn: Q1, ack: true, acted: true })
    expect(await w.say('installing', Q1)).toMatchObject({ ack: true, acted: false })
    expect(await deviceRefusedBy(w.deviceId, Date.now() + 5 * 3600_000)).toBe(Q1)
    expect(new Date((await w.record()).yeses[0].until).getTime()).toBe(NO_END.getTime())
    expect(await w.ask(Q1)).toMatchObject({ answer: 'no', reason: 'stale' })
    expect(await w.say('started', Q1)).toMatchObject({ ack: true, acted: true })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect((await tillTurnForGate()).held).toBe(false)
  })

  it('row 90: a word of an earlier question, or of another till, ends nothing of the yes that stands', async () => {
    const w = await world()
    await w.ask(Q1)
    await w.ask(Q2)
    expect(await w.say('give_back', Q1)).toBeNull()
    expect(await w.say('give_back', Q2, undefined, Y, w.other)).toBeNull()
    expect(await deviceRefusedBy(w.deviceId)).toBe(Q2)
    expect(await w.say('give_back', Q2)).toMatchObject({ ack: true, acted: true })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })
})

describe('a till that says nothing after `installing` (row 41)', () => {
  const MIN = 60_000
  const shown = async (w: any, now: number) => (await rolloutsOf(w.orgId, now)).find(r => r.version === Y)?.alone ?? []
  async function installing() {
    const w = await world()
    await w.ask(Q1)
    await w.say('installing', Q1)
    return { ...w, id: String(w.till._id) }
  }
  /** The till's `installing` was `minutes` ago. */
  const back = (w: any, minutes: number) => DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { 'yeses.0.at': new Date(Date.now() - minutes * MIN) } }).exec()

  it('the page shows it from its `installing`, and as silent after 15 minutes, whatever newer rollouts there are', async () => {
    const w = await world()
    await w.ask(Q1)
    expect(await shown(w, Date.now())).toEqual([])
    await w.say('installing', Q1)
    const id = String(w.till._id)
    expect(await shown(w, Date.now())).toMatchObject([{ desktopId: id, silent: false }])
    for (const version of ['2.0.0', '2.0.1', '2.0.2']) await DesktopRollout.create({ orgId: w.orgId, version })
    expect(await shown(w, Date.now() + 16 * MIN)).toMatchObject([{ desktopId: id, silent: true }])
    await w.say('started', Q1)
    expect(await shown(w, Date.now() + 16 * MIN)).toEqual([])
  })

  it('an administrator releases it after 15 minutes and not before; its late `started` is acknowledged and changes nothing', async () => {
    const w = await installing()
    expect(await captureRejection(releaseTillDevices(w.orgId, w.id))).toMatchObject({ statusCode: 409, code: 'still_installing' })
    expect(await deviceRefusedBy(w.deviceId)).toBe(Q1)
    await back(w, 16)
    expect(await releaseTillDevices(w.orgId, w.id)).toEqual([Y])
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect(await tillRefusedBy(w.orgId, { desktopId: w.id })).toBeNull()
    expect(await w.v1('/self', 'PUT', { appVersion: Y, turn: { step: 'started', turn: Q1, version: Y } })).toMatchObject({ turn: { ack: true, acted: false } })
    expect(await captureRejection(releaseTillDevices(w.orgId, w.id))).toMatchObject({ statusCode: 409, code: 'nothing_refused' })
  })

  it('a till revoked frees its device at once, and a device moved off it is refused no more, the till still is', async () => {
    const w = await installing()
    await releaseSilentRefused(w.orgId, w.id, [w.deviceId])
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect(await tillRefusedBy(w.orgId, { desktopId: w.id })).not.toBeNull()
    const v = await installing()
    await releaseSilentRefused(v.orgId, v.id, undefined, true)
    expect(await deviceRefusedBy(v.deviceId)).toBeNull()
    expect((await tillTurnForGate()).held).toBe(true)
    expect(await tillRefusedBy(v.orgId, { desktopId: v.id })).toBeNull()
  })

  it('the gate times the install from `installing`, and waits for a yes under which none has begun', async () => {
    const w = await world()
    await w.ask(Q1)
    expect(await tillTurnForGate()).toEqual({ held: true, installSince: null, installSecsAgo: null })
    await w.say('installing', Q1)
    expect((await tillTurnForGate()).installSecsAgo).toBeLessThan(5)
  })
})

describe('the routes and the socket', () => {
  it('`POST /turn` with a `question`, and its words on `PUT /self`: the device\'s turn refuses, and serves again', async () => {
    const w = await world()
    const yes = await w.v1('/turn', 'POST', { step: 'confirm', version: Y, question: Q1 })
    expect(yes).toMatchObject({ answer: 'yes', turn: Q1, version: Y })
    expect(await w.v1('/self', 'PUT', { appVersion: '1.2.2', turn: { step: 'installing', turn: Q1, version: Y } })).toMatchObject({ turn: { ack: true, acted: true } })
    // A word of no question of this till: acknowledged, but never an `installing`.
    expect(await w.v1('/self', 'PUT', { appVersion: '1.2.2', turn: { step: 'installing', turn: Q2, version: Y } })).toMatchObject({ turn: { ack: false } })
    expect(await w.v1('/self', 'PUT', { appVersion: '1.2.2', turn: { step: 'give_back', turn: Q2 } })).toMatchObject({ turn: { ack: true, acted: false } })
    expect(await deviceRefusedBy(w.deviceId)).toBe(Q1)
    expect(await w.v1('/self', 'PUT', { appVersion: Y, turn: { step: 'started', turn: Q1, version: Y } })).toMatchObject({ turn: { ack: true, acted: true } })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })

  it('says whether the till sells to a shell that asked: at its sign-in and when it changes, and to no other', async () => {
    const w = await world()
    const socket = () => { const sent: any[] = []; const raw = {}; return { raw, sent, send: (m: any) => sent.push(typeof m === 'string' ? JSON.parse(m) : m), close: () => {} } }
    const said = (s: any) => s.sent.filter((m: any) => m.type === 'desktop:sells').map((m: any) => m.sells)
    const asks = socket(); const old = socket()
    for (const [s, more] of [[asks, { sells: true }], [old, {}]] as const) {
      handleDesktopOpen(s)
      await handleDesktopMessage(s, { type: 'desktop:auth', token: w.token, ...more })
    }
    // Just connected, its window not known: it counts as selling (row 40).
    expect(said(asks)).toEqual([true])
    expect(said(old)).toEqual([])
    await tellSells(asks)
    expect(said(asks)).toEqual([true])
    await handleDesktopMessage(asks, { type: 'desktop:heartbeat', clientTime: new Date().toISOString(), window: { open: false, since: new Date().toISOString() } })
    tickDesktops()
    for (let i = 0; i < 50 && said(asks).length < 2; i++) await Bun.sleep(20)
    expect(said(asks)).toEqual([true, false])
    await handleDesktopClose(asks); await handleDesktopClose(old)
  })
})
