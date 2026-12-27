import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Desktop, DesktopRollout } from 'db/models'
import { revokeDesktop } from 'services/biz/desktop/desktop.service'
import { askTillBack } from 'services/biz/desktop/till-turn-back.service'
import { takeCrashReport } from 'services/biz/desktop/till-turn-crash.service'
import { LEGACY_PASS_MS, TAKE_BACK_MS, askTurn, legacyManifestTurn, takeTurnWord } from 'services/biz/desktop/till-turn.service'
import { endTillTurn, goOnWithout, nameFirstTill, releaseAgain, rolloutsOf, stopRollout } from 'services/biz/desktop/till-turn-page.service'
import { createTestFiscalDevice, createTestWarehouse } from '../helpers/factories.js'
import { captureRejection } from '../helpers/capture-rejection.js'
import { V, check, tillCheckShop } from '../helpers/till-check-shop.js'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup.js'
import { createApiApp } from '../../../api/src/api.js'

/**
 * #1672: *Release again* in a shop where every till has a fiscal printer begins the order afresh: ONE other till with a
 * device takes the version as the first did, and every other one waits for its printer. Never two unproven at once
 * (`docs/architecture/the-turn-protocol.md`, section 5, "Release again").
 */
const X = '1.2.2'
const MIN = 60_000
let app: any
beforeAll(async () => { await setupTestDB(); app = createApiApp() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

type Till = { id: string; token: string }
/** A and B with a printer each, C with none, and D and E with one each. */
async function shop() {
  const w = await tillCheckShop(app)
  const wh = await createTestWarehouse((await w.row(w.a)).orgId)
  const more = async (name: string) => {
    const device = await createTestFiscalDevice(wh.orgId, wh._id, { name, deviceNumber: `ED-${name}`, manufacturer: 'eltrade', connectionType: 'desktop' } as any)
    const d = await Desktop.create({ orgId: wh.orgId, name, installationId: `i-${name}-${Math.random()}`, machineId: `m-${name}`, publicKey: 'x'.repeat(60), status: 'active', appVersion: X, fiscalDeviceIds: [device._id], lastSeenAt: new Date() } as any)
    return { id: String(d._id), token: '' }
  }
  const says = async (t: { id: string }) => { const a = await w.ask(t); return (a.reason ?? a.answer) as string }
  const runs = (t: { id: string }, appVersion: string) => Desktop.updateOne({ _id: t.id, orgId: w.orgId }, { $set: { appVersion, lastSeenAt: new Date() } })
  /** The till says that it went back, in the report of the version before. */
  const wentBack = async (t: { id: string }, turn: string) => {
    await runs(t, X)
    expect(await w.word(t, { step: 'verdict', turn, verdict: 'back', reason: 'rolled_back' })).toMatchObject({ acted: true })
    expect((await w.record()).state).toBe('stopped')
  }
  const release = async () => releaseAgain(w.orgId, V, (await w.record()).rev)
  const passed = (t: { id: string }, turn: string, more: any = {}) => w.word(t, { step: 'verdict', turn, verdict: 'passed', ...more })
  const page = async () => (await rolloutsOf(w.orgId)).find(r => r.version === V)!
  return { ...w, d: await more('D'), e: await more('E'), says, runs, wentBack, release, passed, page }
}
type Shop = Awaited<ReturnType<typeof shop>>
/** A took the version as the first, went back, and an administrator released it again. */
async function released() {
  const w = await shop()
  await w.wentBack(w.a, await w.installed(w.a))
  await w.release()
  return w
}

describe('#1672: after *Release again* one other till with a printer is the first', () => {
  it('it takes the version, the others wait for its turn, then for its printer; the printer answered, they go', async () => {
    const w = await released()
    const b = await w.installed(w.b)
    expect(await w.says(w.d)).toBe('turn_held')
    await w.passed(w.b, b)
    expect([await w.says(w.d), await w.says(w.e)]).toEqual(['printer_unproven', 'printer_unproven'])
    expect(await w.page()).toMatchObject({ printerAwaited: [w.b.id], printerHeld: [] })
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { printerAnswered: true, printerProof: { by: 'shell', desktopId: w.b.id, at: new Date() } }, $inc: { rev: 1 } })
    expect(await w.says(w.d)).toBe('yes')
  })

  it('it goes back too: the version is stopped again, and the next *Release again* lets the next one try', async () => {
    const w = await released()
    await w.wentBack(w.b, await w.installed(w.b))
    expect(await w.says(w.d)).toBe('stopped')
    await w.release()
    const d = await w.installed(w.d)
    await w.passed(w.d, d)
    expect(await w.says(w.e)).toBe('printer_unproven')
    expect((await w.page()).wentBack!.sort()).toEqual([w.a.id, w.b.id].sort())
  })

  it('the till that went back may be the first again itself, where a person at it says so', async () => {
    const w = await released()
    const a = await w.installed(w.a)
    await w.passed(w.a, a)
    expect(await w.says(w.b)).toBe('printer_unproven')
    expect((await w.page()).wentBack).toEqual([])
  })

  it('its way back is kept, as a first till\'s, also where a till without a printer passed already', async () => {
    const w = await shop()
    await w.passed(w.c, await w.installed(w.c))
    await w.wentBack(w.a, await w.installed(w.a))
    await w.release()
    const ask = async (wayBack: boolean) => askTurn(w.orgId, await w.row(w.b), { version: V, wayBack, runs: X }, w.ctx) as Promise<any>
    expect(await ask(false)).toMatchObject({ answer: 'no', reason: 'way_back_needed' })
    expect(await ask(true)).toMatchObject({ answer: 'yes' })
  })

  it('a first till named that failed is the first no more; one that did not fail stays it', async () => {
    const w = await shop()
    await nameFirstTill(w.orgId, V, w.a.id)
    await w.wentBack(w.a, await w.installed(w.a))
    await w.release()
    expect((await w.page()).firstTillId).toBeNull()
    expect(await w.says(w.b)).toBe('yes')
    await clearCollections()

    const x = await shop()
    await nameFirstTill(x.orgId, V, x.d.id)
    await stopRollout(x.orgId, V)
    await x.release()
    expect((await x.page()).firstTillId).toBe(x.d.id)
    expect(await x.says(x.b)).toBe('first_till')
  })

  it('without *Release again* nothing changes: a till that went back holds the others', async () => {
    const w = await shop()
    await w.wentBack(w.a, await w.installed(w.a))
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { state: 'open' } })
    expect(await w.says(w.b)).toBe('printer_unproven')
  })
})

describe('#1672: never two unproven tills with a printer at once', () => {
  it('two that ask at the same instant: one yes, whichever, ten times over', async () => {
    const w = await released()
    for (let i = 0; i < 10; i++) {
      const said = await Promise.all([w.says(w.b), w.says(w.d), w.says(w.e)])
      expect(said.filter(x => x === 'yes')).toHaveLength(1)
      await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { turn: null }, $inc: { rev: 1 } })
    }
  })

  it('asked beside *Release again*, and beside the new first\'s own verdict: never a second yes', async () => {
    for (let i = 0; i < 5; i++) {
      const w = await shop()
      await w.wentBack(w.a, await w.installed(w.a))
      const [, b, d] = await Promise.all([w.release(), w.says(w.b), w.says(w.d)])
      expect([b, d].filter(x => x === 'yes').length).toBeLessThanOrEqual(1)
      await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { turn: null }, $inc: { rev: 1 } })
      const turn = await w.installed(w.b)
      const [, ...said] = await Promise.all([w.passed(w.b, turn), w.says(w.d), w.says(w.e)])
      for (const x of said) expect(['turn_held', 'printer_unproven']).toContain(x)
      await clearCollections()
    }
  })

  it('*Release again* pressed twice: of one page once; read again, at any step of the new first, it lets nobody else go', async () => {
    const w = await shop()
    await w.wentBack(w.a, await w.installed(w.a))
    const { rev } = await w.record()
    const both = await Promise.all([releaseAgain(w.orgId, V, rev), releaseAgain(w.orgId, V, rev)].map(p => p.then(() => 'released', e => e.code)))
    expect(both.sort()).toEqual(['released', 'rollout_changed'])
    const b = await w.installed(w.b, 'installing')
    await w.release()
    expect(await w.says(w.d)).toBe('turn_held')
    await w.word(w.b, { step: 'started', turn: b })
    await w.release()
    expect(await w.says(w.d)).toBe('turn_held')
    await w.passed(w.b, b)
    await w.release()
    expect(await w.says(w.d)).toBe('printer_unproven')
    // Stopped by a person and released: B runs it, unproven, still.
    await stopRollout(w.orgId, V)
    await w.release()
    expect(await w.says(w.d)).toBe('printer_unproven')
  })

  it('released while the till that failed holds its turn: the others wait until it is back, and go without another press', async () => {
    const w = await shop()
    const a = await w.installed(w.a)
    await w.word(w.a, { step: 'verdict', turn: a, verdict: 'failed', reason: 'check_printer', backTo: X })
    await w.release()
    expect(await w.says(w.b)).toBe('turn_held')
    await w.runs(w.a, X)
    expect(await w.word(w.a, { step: 'started', turn: a, version: X })).toMatchObject({ acted: true })
    expect(await w.says(w.b)).toBe('yes')
  })

  it('a till that runs the version still holds them after *Release again*, until it reports another, or is revoked', async () => {
    for (const how of ['another', 'revoked'] as const) {
      const w = await shop()
      await w.installed(w.a)
      await endTillTurn(w.orgId, w.a.id, Date.now() + 16 * MIN)
      await stopRollout(w.orgId, V)
      await w.release()
      expect(await w.says(w.b)).toBe('printer_unproven')
      expect((await w.page()).printerHeld).toEqual([{ desktopId: w.a.id, why: 'runs' }])
      if (how === 'another') await w.runs(w.a, X)
      else await revokeDesktop(w.orgId, w.a.id, w.b.id)
      expect({ how, b: await w.says(w.b) }).toEqual({ how, b: 'yes' })
      await clearCollections()
    }
  })

  it('one that began to install and was not heard since holds them too: until it is heard, or revoked', async () => {
    for (const how of ['heard', 'revoked'] as const) {
      const w = await shop()
      const turn = await w.installed(w.a, 'installing')
      await w.runs(w.a, X)
      await endTillTurn(w.orgId, w.a.id, Date.now() + 16 * MIN)
      await DesktopRollout.updateOne({ orgId: w.orgId, 'deviceTook.turn': turn }, { $set: { 'deviceTook.$.at': new Date(Date.now() - 40 * MIN) } })
      await Desktop.updateOne({ _id: w.a.id }, { $set: { lastSeenAt: new Date(Date.now() - 39 * MIN) } })
      await stopRollout(w.orgId, V)
      await w.release()
      expect(await w.says(w.b)).toBe('printer_unproven')
      expect((await w.page()).printerHeld).toEqual([{ desktopId: w.a.id, why: 'unheard' }])
      if (how === 'heard') await w.runs(w.a, X)
      else await revokeDesktop(w.orgId, w.a.id, w.b.id)
      expect({ how, b: await w.says(w.b) }).toEqual({ how, b: 'yes' })
      await clearCollections()
    }
  })

  it('the new first\'s turn taken back with nothing installed: the next one may go, and the late `installing` is refused', async () => {
    const w = await released()
    const b = await w.ask(w.b)
    expect(b.answer).toBe('yes')
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { 'turn.lastWordAt': new Date(Date.now() - TAKE_BACK_MS - 1000) } })
    await w.installed(w.d)
    expect(await takeTurnWord(w.orgId, await w.row(w.b), { step: 'installing', turn: b.turn, version: V })).toMatchObject({ ack: false })
    expect(await w.says(w.e)).toBe('turn_held')
  })

  it('*Go on without* the new first, silent at `started`: it runs the version, so the others wait still', async () => {
    const w = await released()
    await w.installed(w.b)
    await goOnWithout(w.orgId, V, Date.now() + 16 * MIN)
    expect(await w.says(w.d)).toBe('printer_unproven')
    expect((await w.page()).printerHeld).toEqual([{ desktopId: w.b.id, why: 'runs' }])
  })

  it('a check that comes to nothing holds the rollout through *Stop* and *Release again*', async () => {
    const w = await released()
    const b = await w.installed(w.b)
    await w.said(w.b, check('held', { turn: b }))
    // E was told to wait for a printer before, and has not asked since: the page says what holds them all, once.
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $push: { waiting: { desktopId: w.e.id, since: new Date(), reason: 'printer_unproven' } } })
    await stopRollout(w.orgId, V)
    await w.release()
    expect(await w.says(w.d)).toBe('held')
    expect((await w.page()).printerHeld).toEqual([])
  })
})

describe('#1672: a shell from before the turn, and a record from before this', () => {
  const manifest = async (w: Shop, t: { id: string }, now?: number) => legacyManifestTurn(w.orgId, await w.row(t), w.ctx.offer!, X, now)

  it('it may be the new first; passed by its time, the others wait for its printer', async () => {
    const w = await released()
    expect(await manifest(w, w.b)).toBe('serve')
    expect(await w.says(w.d)).toBe('turn_held')
    expect((await w.report(w.b as Till, { appVersion: V, seq: 1 })).status).toBe(200)
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { 'turn.startedAt': new Date(Date.now() - LEGACY_PASS_MS - 1000) } })
    expect(await w.says(w.d)).toBe('printer_unproven')
  })

  /** B was given the version by its manifest `ago` minutes ago, and was last seen `seen` minutes ago, on the version before. */
  const servedThenOff = async (ago: number, seen: number) => {
    const w = await released()
    expect(await manifest(w, w.b, Date.now() - ago * MIN)).toBe('serve')
    await Desktop.updateOne({ _id: w.b.id }, { $set: { lastSeenAt: new Date(Date.now() - seen * MIN) } })
    return w
  }

  it('given the version and not heard of since, its 20 minutes over: it may have installed it, so the others wait, and the page names it', async () => {
    for (const how of ['comes back on it', 'comes back without it', 'revoked'] as const) {
      const w = await servedThenOff(25, 24)
      expect({ how, d: await w.says(w.d) }).toEqual({ how, d: 'printer_unproven' })
      expect((await w.page()).printerHeld).toEqual([{ desktopId: w.b.id, why: 'unheard' }])
      if (how === 'comes back on it') await w.report(w.b as Till, { appVersion: V, seq: 1 })
      else if (how === 'comes back without it') await w.report(w.b as Till, { appVersion: X, seq: 1 })
      else await revokeDesktop(w.orgId, w.b.id, w.a.id)
      expect({ how, d: await w.says(w.d) }).toEqual({ how, d: how === 'comes back on it' ? 'turn_held' : 'yes' })
      if (how === 'comes back on it') {
        await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { 'turn.startedAt': new Date(Date.now() - LEGACY_PASS_MS - 1000) } })
        expect(await w.says(w.d)).toBe('printer_unproven')
      }
      await clearCollections()
    }
  })

  it('it may begin to install to the end of its hold: seen before that end says nothing, seen after it does; each request moves the end', async () => {
    const w = await servedThenOff(25, 7)
    expect(await w.says(w.d)).toBe('printer_unproven')
    await Desktop.updateOne({ _id: w.b.id }, { $set: { lastSeenAt: new Date(Date.now() - 4 * MIN) } })
    expect(await w.says(w.d)).toBe('yes')
    await clearCollections()

    const x = await servedThenOff(40, 21)
    expect(await manifest(x, x.b, Date.now() - 22 * MIN)).toBe('serve')
    expect((await x.record()).deviceTook.filter((b: any) => String(b.desktopId) === x.b.id)).toHaveLength(1)
    await Desktop.updateOne({ _id: x.b.id }, { $set: { lastSeenAt: new Date(Date.now() - 3 * MIN) } })
    expect(await x.says(x.d)).toBe('printer_unproven')
  })

  it('it crash-looped inside its hold and went back: stopped, and after *Release again* the next one goes at once', async () => {
    const w = await released()
    expect(await manifest(w, w.b)).toBe('serve')
    await takeCrashReport(w.orgId, await w.row(w.b), { kind: 'rolled_back', version: V, fallback: X, reportedAt: new Date() }, w.ctx.offer)
    expect((await w.record()).state).toBe('stopped')
    await w.release()
    expect(await w.says(w.d)).toBe('yes')
  })

  it('with no *Release again* a hold that ran out holds nobody, as before (a known limit)', async () => {
    const w = await shop()
    expect(await manifest(w, w.b, Date.now() - 25 * MIN)).toBe('serve')
    await Desktop.updateOne({ _id: w.b.id }, { $set: { lastSeenAt: new Date(Date.now() - 24 * MIN) } })
    expect((await w.record()).deviceTook).toBeUndefined()
    expect(await w.says(w.d)).toBe('yes')
  })

  it('one with no printer that was given the version and is off holds nobody', async () => {
    const w = await released()
    expect(await manifest(w, w.c, Date.now() - 25 * MIN)).toBe('serve')
    await Desktop.updateOne({ _id: w.c.id }, { $set: { lastSeenAt: new Date(Date.now() - 24 * MIN) } })
    expect(await w.says(w.d)).toBe('yes')
  })

  it('with a printer of its own it waits for the new first\'s as the others do; with none it goes', async () => {
    const w = await released()
    await w.passed(w.b, await w.installed(w.b))
    expect(await manifest(w, w.d)).toBe('withhold')
    expect((await w.record()).waiting).toMatchObject([{ reason: 'printer_unproven' }])
    expect(await manifest(w, w.c)).toBe('serve')
  })

  it('its check failed, and it went back without a word: *Release again* lets one other go', async () => {
    const w = await shop()
    await w.legacy(w.a)
    await w.report(w.a, { appVersion: V, seq: 2, updateCheck: check('back') })
    await w.release()
    expect(await w.says(w.b)).toBe('turn_held')
    const { turn } = await w.record()
    await w.report(w.a, { appVersion: X, seq: 3, turn: { step: 'started', turn: turn.name, version: X } })
    // Its report of the version before stops nothing more: its check did, before *Release again*.
    expect((await w.record()).state).toBe('open')
    expect(await w.says(w.b)).toBe('yes')
  })

  it('a record of a server before the list, released there: it waits as it did, the page says how to end it, and that ends it', async () => {
    const w = await shop()
    await DesktopRollout.create({ orgId: w.orgId, version: V, deviceTillTook: true, verdicts: [{ desktopId: w.a.id, turn: 'a', verdict: 'back', at: new Date() }] } as any)
    expect(await w.says(w.b)).toBe('printer_unproven')
    expect(await w.page()).toMatchObject({ printerAwaited: [], printerHeld: [{ desktopId: w.a.id, why: 'left' }], wentBack: [] })
    await stopRollout(w.orgId, V)
    await w.release()
    expect((await w.page()).printerHeld).toEqual([])
    const b = await w.installed(w.b)
    await w.passed(w.b, b)
    expect(await w.says(w.d)).toBe('printer_unproven')
  })
})

describe('#1672 mend: a till is heard by its report, not by its socket', () => {
  it('its turn ended at `installing`, it connects before it says what it runs: the others wait for that report', async () => {
    for (const runs of [V, X]) {
      const w = await shop()
      const turn = await w.installed(w.a, 'installing')
      await w.runs(w.a, X)
      await endTillTurn(w.orgId, w.a.id, Date.now() + 16 * MIN)
      await DesktopRollout.updateOne({ orgId: w.orgId, 'deviceTook.turn': turn }, { $set: { 'deviceTook.$.at': new Date(Date.now() - 40 * MIN) } })
      const now = new Date()
      // What `desktop:auth` writes (`websocket/desktop.ts`): the version in the row is still the one before.
      await Desktop.updateOne({ _id: w.a.id }, { $set: { lastSeenAt: now, 'lastPresence.connectedAt': now, 'lastPresence.report': { seq: 1, takenAt: new Date(Date.now() - 41 * MIN) } } })
      expect({ runs, b: await w.says(w.b) }).toEqual({ runs, b: 'printer_unproven' })
      await w.report(w.a, { appVersion: runs, seq: 2 })
      expect({ runs, b: await w.says(w.b) }).toEqual({ runs, b: runs === V ? 'printer_unproven' : 'yes' })
      await clearCollections()
    }
  })
})

describe('#1672 mend: a till below the oldest version accepted', () => {
  const MIN_V = '1.2.1'
  it('that went back holds nobody once released, and *Go on without it* finds nothing to go on without; one that did not try yet holds them', async () => {
    const w = await shop()
    const says = async (t: { id: string }) => { const a: any = await askTurn(w.orgId, await w.row(t), { version: V, wayBack: true, runs: X }, { ...w.ctx, offer: { version: V, minVersion: MIN_V } }); return a.reason ?? a.answer }
    await w.runs(w.a, '1.2.0')
    expect(await says(w.b)).toBe('below_min_first')
    const turn = await w.installed(w.a)
    await w.wentBack(w.a, turn)
    await w.runs(w.a, '1.2.0')
    // Released by a hub that keeps only `failed`, then by this one.
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { state: 'open' } })
    expect(await says(w.c)).toBe('yes')
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { turn: null }, $inc: { rev: 1 } })
    await w.release()
    expect((await captureRejection(goOnWithout(w.orgId, V)) as any).code).toBe('nothing_to_skip')
    expect(await says(w.b)).toBe('yes')
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { turn: null }, $inc: { rev: 1 } })
    // Another one below it, that has not tried: it goes first still.
    await w.runs(w.d, '1.2.0')
    expect(await says(w.b)).toBe('below_min_first')
    expect(await says(w.d)).toBe('yes')
  })
})

describe('#1672: the Desktops page says why nothing moves', () => {
  it('a till that ran it and does not now is `left`; after *Release again* nobody holds, and the tills that went back are named', async () => {
    const w = await shop()
    await w.installed(w.a)
    await endTillTurn(w.orgId, w.a.id, Date.now() + 16 * MIN)
    await w.runs(w.a, X)
    await w.says(w.b)
    expect(await w.page()).toMatchObject({ printerHeld: [{ desktopId: w.a.id, why: 'left' }], wentBack: [] })
    await stopRollout(w.orgId, V)
    expect((await w.page()).printerHeld).toEqual([])
    await w.release()
    expect((await w.page()).printerHeld).toEqual([])
    expect(await w.says(w.b)).toBe('yes')
  })

  it('names a till that went back while the version is open, not one that runs it, holds its turn, or is revoked', async () => {
    const w = await released()
    expect((await w.page()).wentBack).toEqual([w.a.id])
    await w.runs(w.a, V)
    expect((await w.page()).wentBack).toEqual([])
    await w.runs(w.a, X)
    expect(await w.says(w.a)).toBe('yes')
    expect((await w.page()).wentBack).toEqual([])
    await stopRollout(w.orgId, V)
    expect((await w.page()).wentBack).toEqual([])
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { turn: null }, $inc: { rev: 1 } })
    await w.release()
    expect((await w.page()).wentBack).toEqual([w.a.id])
    await revokeDesktop(w.orgId, w.a.id, w.b.id)
    expect((await w.page()).wentBack).toEqual([])
  })

  it('*Release again* pressed before the till is back ends the ask, and the page says what to do again; sold, it is revoked', async () => {
    const w = await shop()
    await w.installed(w.a)
    await endTillTurn(w.orgId, w.a.id, Date.now() + 16 * MIN)
    await Desktop.updateOne({ _id: w.a.id }, { $set: { 'lastPresence.wayBackTo': X } })
    const ask = () => askTillBack(w.orgId, w.a.id, { version: V, reason: 'printing', userId: w.a.id })
    await ask()
    expect((await w.record()).state).toBe('stopped')
    await w.release()
    expect((await w.page()).backAsks).toMatchObject([{ state: 'ended', ended: 'released' }])
    expect(await w.says(w.b)).toBe('printer_unproven')
    expect((await w.page()).printerHeld).toEqual([{ desktopId: w.a.id, why: 'runs' }])
    // Pressed once it runs the version before, as the page says.
    await ask()
    await w.runs(w.a, X)
    await w.release()
    expect(await w.says(w.b)).toBe('yes')
    await clearCollections()

    // Never released, and revoked: the line of the till that ran it, whose two buttons end it.
    const x = await shop()
    await x.installed(x.a)
    await endTillTurn(x.orgId, x.a.id, Date.now() + 16 * MIN)
    await revokeDesktop(x.orgId, x.a.id, x.b.id)
    expect(await x.says(x.b)).toBe('printer_unproven')
    expect((await x.page()).printerHeld).toEqual([{ desktopId: x.a.id, why: 'left' }])
    await stopRollout(x.orgId, V)
    await x.release()
    expect(await x.says(x.b)).toBe('yes')
  })

  it('a till that went back and runs a newer version since is not named; one whose version cannot be read is', async () => {
    const w = await released()
    await w.runs(w.a, '1.2.4')
    expect((await w.page()).wentBack).toEqual([])
    await w.runs(w.a, 'dev')
    expect((await w.page()).wentBack).toEqual([w.a.id])
  })

  it('a till that keeps no version to go back to waits, and the page names it until it may go, runs the version, or the rollout stops', async () => {
    const w = await released()
    const ask = async (t: { id: string }) => { const a: any = await askTurn(w.orgId, await w.row(t), { version: V, wayBack: false, runs: X }, w.ctx); return a.reason ?? a.answer }
    expect([await ask(w.b), await ask(w.c)]).toEqual(['way_back_needed', 'way_back_needed'])
    expect((await w.record()).waiting).toMatchObject([{ reason: 'way_back_needed' }, { reason: 'way_back_needed' }])
    expect((await w.page()).noWayBack!.sort()).toEqual([w.b.id, w.c.id].sort())
    // C, with no printer, passed: B, with one, is still to be the first of those.
    await w.runs(w.c, V)
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $push: { passed: { desktopId: w.c.id, at: new Date() } }, $set: { waiting: [] }, $inc: { rev: 1 } })
    expect(await ask(w.b)).toBe('way_back_needed')
    expect((await w.page()).noWayBack).toEqual([w.b.id])
    await stopRollout(w.orgId, V)
    expect((await w.page()).noWayBack).toEqual([])
    await w.release()
    // D keeps one, takes the turn, passes and its printer answers: B goes.
    const d = await w.installed(w.d)
    expect((await w.page()).noWayBack).toEqual([])
    await w.passed(w.d, d, { printerAnswered: true })
    expect(await ask(w.b)).toBe('yes')
    expect((await w.record()).waiting.map((x: any) => String(x.desktopId))).not.toContain(w.b.id)
  })

  it('a refused *Release again* changes nothing', async () => {
    const w = await shop()
    await w.wentBack(w.a, await w.installed(w.a))
    const before = await w.record()
    expect((await captureRejection(releaseAgain(w.orgId, V, before.rev - 1)) as any).code).toBe('rollout_changed')
    expect(await w.record()).toEqual(before)
  })
})
