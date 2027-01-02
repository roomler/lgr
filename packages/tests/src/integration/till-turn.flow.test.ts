import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { AuditLog, Desktop, DesktopRollout, FiscalPresence, Invoice, OrgHome, POSSession } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { readOnlyWrites } from 'db/home/request-context'
import { REPLICATION_META } from 'db/replication/meta.generated'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import {
  allowSalesWithoutPrinter, createTestFiscalDevice, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse,
} from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { beatenAgo } from '../helpers/wall-clock'
import { getRepos } from 'services/context'
import { getNextNumber } from 'services/biz/sequence.service'
import { revokeDesktop, signDesktopToken, updateDesktop } from 'services/biz/desktop/desktop.service'
import { resetDesktopReleaseCache } from 'services/biz/desktop/release-download'
import { setHubAnsweringSince, takePageWord, tillSells } from 'services/biz/desktop/till-sells.service'
import {
  TAKE_BACK_MS, LEGACY_HOLD_MS, LEGACY_PASS_MS, SILENT_AFTER_INSTALL_MS, HEARD_MS, YES_BUDGET_MS, BUSY_AGAIN_SEC, ASK_AGAIN_SEC, askTurn, busyWait,
  deviceRefusedBy, dropDeviceProof, endedTurnOf, legacyManifestTurn, noteReportedVersion, printerProven, takeTurnWord,
  tillRefusedBy, turnFree, turnQuiet, type TurnCtx,
} from 'services/biz/desktop/till-turn.service'
import { NO_END } from 'services/biz/desktop/till-yes-end'
import { tillTurnForGate } from 'services/biz/desktop/till-turn-gate.service'
import { refusalWaits } from 'services/biz/desktop/till-turn-shut'
import { PROOF_EVERY_MS, healthyAnswer, printerAsk, provePrinterByDevice } from 'services/biz/desktop/till-turn-proof.service'
import { CRASH_LOOP, CRASH_LOOP_STUCK, takeCrashReport } from 'services/biz/desktop/till-turn-crash.service'
import { CRASHES_KEPT } from 'services/biz/desktop/till-turn-crashes'
import { markUpdateRequested } from 'services/biz/desktop/till-turn-tell.service'
import { STOP_READ_MS, readStop } from 'services/biz/desktop/till-turn-stop'
import {
  END_TURN_AFTER_MS, RolloutError, endTillTurn, goOnFrom, goOnWithout, releaseAgain as releaseAsRead, releaseTillDevices, rolloutsOf, stopRollout,
} from 'services/biz/desktop/till-turn-page.service'
import { takeUpdateCheck } from 'services/biz/desktop/till-turn-check.service'
import { CONFIRM_ANSWER_MS, RECORD_PART_MS, boundedStepFailed, confirmTurn, type ConfirmCtx, type YesParts } from 'services/biz/desktop/till-turn-confirm.service'
import { POD_ID } from 'services/biz/fiscal-presence.service'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { workInFlight } from 'services/background/work-in-flight'
import { pauseSchedulers, resumeSchedulers, stopSchedulers } from 'services/scheduler/registry'
import { askPrinterAfterUpdate, askPrinterOnce } from '../../../api/src/websocket/till-printer-ask.js'
import { gracefulStop, resetGracefulStopForTests } from '../../../api/src/front/graceful-stop.js'
import { deviceTurn } from 'fiscal/device-turn'
import { getDeviceStatus, getPrinter, registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { IslResponseCollector } from 'ui-shared/composables/fiscalIslResponse'
import {
  DeviceRefusalUnreadError, DeviceUpdatingError, REFUSAL_READ_MS, YES_PART_MS, deviceTurn, giveYesPart, TILL_SHUT_WORDS, setTurnRefusal, takeYesPartBack, yesPartHolds,
} from 'fiscal/device-turn'
import { createApiApp } from '../../../api/src/api.js'
import { receiptOpenOn, tillSellsHere } from '../../../api/src/lib/till-receipts.js'
import { STALE_HOLDER_MS, refusalOfRecord, yesParts } from '../../../api/src/lib/till-turn.js'
import { assertPrinterConnected, tillContext } from '../../../api/src/invoicing/lib/cash-register-till.js'
import { prepareReceipt } from '../../../api/src/invoicing/lib/counter-receipt.js'
import { handleClose, handleMessage } from '../../../api/src/websocket/fiscal-bridge.js'

/**
 * #1287, "The turn" (FR-20 B56): the tills of a shop install one at a time, and never on a till that sells.
 *
 * The turn as one write that one till wins, taken back after 2 minutes and stopped; the order (the admin's first
 * till, a till below the manifest's minimum before the others and alone, the first till's way back); the refusal of
 * the holder's printing from the yes at its second question, at the doors (a sale, a storno, a counter receipt, the
 * door a counter refund passes) and at the device's turn, by its device and by its token, and each served again after
 * `started`, after the turn comes back and after the shell gives it back; a word of an earlier turn acknowledged and
 * acted on in nothing (row 90); the manifest route for a shell from before the turn (row 71); the cloud (row 40); the
 * Desktops page's routes; the gate's answer.
 *
 * ⚠ No `.rejects` / `.resolves` (CLAUDE.md).
 */

let app: any
const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
const registered: string[] = []
const saved = {
  role: config.node.role, id: config.node.id, front: config.front.secret, lan: { ...config.front.lan },
  dir: config.desktop.releasesDir, version: config.desktop.releaseVersion, token: config.outbox.tokenFile,
}
let tmp = ''

beforeAll(async () => {
  await setupTestDB()
  app = createApiApp()
}, 60_000)
afterAll(async () => {
  await teardownTestDB()
}, 60_000)
afterEach(async () => {
  for (const id of registered.splice(0)) unregisterPrinter(id)
  Object.assign(config.node, { role: saved.role, id: saved.id })
  config.front.secret = saved.front
  Object.assign(config.front.lan, saved.lan)
  Object.assign(config.desktop, { releasesDir: saved.dir, releaseVersion: saved.version })
  config.outbox.tokenFile = saved.token
  resetDesktopReleaseCache()
  forgetAllHomes()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  tmp = ''
  await clearCollections()
}, 30_000)

const OFFER = { version: '1.2.3', minVersion: null }
/** FR-20.128: a check that proves the version, with no word of a printer (`no_port`). */
const PROVEN = { id: 'c-1', version: '1.2.3', outcome: 'proven', page: { result: 'passed' }, bridge: { result: 'not_made', reason: 'no_port' }, printer: { result: 'not_made' } } as const

/** 2 × 10.00 net at 20 % → 24.00 to pay. */
function saleBody(productId: string) {
  return {
    type: 'sale',
    lines: [{ productId, name: 'Болт', quantity: 2, unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 4, lineTotal: 20 }],
    subtotal: 20, discountTotal: 0, taxTotal: 4, total: 24, payments: [{ method: 'cash', amount: 24 }], changeDue: 0,
  }
}

/** A shop: one warehouse, its printer on till A, a till B with none, an admin's open session at the printer. */
async function world() {
  setHubAnsweringSince(Date.now() - 10 * 60_000)
  const org = await createTestOrg()
  const orgId = String(org._id)
  const admin = await createTestUser(org._id, { role: 'admin', operatorCode: '0001' } as any)
  const seller = await createTestUser(org._id, { role: 'sales', email: `s-${orgId}@t.test` } as any)
  const sign = (u: any, extra: Record<string, unknown> = {}) => signer.sign({
    id: String(u._id), orgId, email: u.email, username: u.username, firstName: 'T', lastName: 'S', ...extra,
  })
  const adminToken = await sign(admin, { role: 'admin', operatorCode: '0001', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [] })
  const wh = await createTestWarehouse(org._id)
  const product = await createTestProduct(org._id, { sellingPrice: 10, taxRate: 20 } as any)
  await createTestStockLevel(org._id, product._id, wh._id, { quantity: 100 })
  const device = await createTestFiscalDevice(org._id, wh._id, {
    name: 'Eltrade A3', deviceNumber: 'ED123456', manufacturer: 'eltrade', connectionType: 'desktop', status: 'online',
  } as any)
  const deviceId = String(device._id)
  const sim = new EltradeSimulator()
  registerPrinter(deviceId, new EltradeFiscalPrinter(async (frame: Buffer) => sim.exchange(frame), deviceId))
  registered.push(deviceId)
  await FiscalPresence.create({
    orgId: org._id, deviceNumber: device.deviceNumber, deviceId: device._id, kind: 'desktop', label: 'TILL-A',
    podId: POD_ID, podAddr: 'http://pod-a:4001', connId: 'c-a', connectedAt: new Date(), heartbeatAt: new Date(),
  } as any)
  const session = await getRepos().posSessions.create({
    orgId, warehouseId: String(wh._id), cashierId: String(admin._id), sessionNumber: await getNextNumber(orgId, 'POS', 6),
    openedAt: new Date(), status: 'open', openingBalance: 0, currency: 'EUR',
    totalSales: 0, totalReturns: 0, totalCash: 0, totalCard: 0, transactionCount: 0,
  } as any)
  const till = async (name: string, appVersion: string, devices: unknown[]) => {
    const d = await Desktop.create({
      orgId: org._id, name, installationId: `inst-${name}-${Math.random()}`, machineId: `m-${name}`, publicKey: 'x'.repeat(60),
      status: 'active', appVersion, fiscalDeviceIds: devices, lastSeenAt: new Date(),
    })
    return { id: String(d._id), token: signDesktopToken({ desktopId: String(d._id), orgId, keyEpoch: 1 }).token }
  }
  const tillA = await till('TILL-A', '0.2.0', [device._id])
  const tillB = await till('TILL-B', '0.2.0', [])
  const row = async (id: string): Promise<any> => Desktop.findOne({ _id: id, orgId }).lean()
  const ctx = (id: string, over: Partial<TurnCtx> = {}): TurnCtx => ({
    offer: OFFER, cloud: false, serverOnTrial: async () => false, sells: () => tillSellsHere(orgId, id), ...over,
  })
  const sell = async (headers: Record<string, string> = {}) => {
    const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/trade/pos/session/${session.id}/transaction`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}`, ...headers },
      body: JSON.stringify(saleBody(String(product._id))),
    }))
    return { status: res.status, body: (await res.json().catch(() => null)) as any }
  }
  const storno = async (id: string) => {
    const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/trade/pos/session/${session.id}/storno`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ originalTransactionId: id, reason: 'operator_error', payments: [{ method: 'cash', amount: 24 }] }),
    }))
    return { status: res.status, body: (await res.json().catch(() => null)) as any }
  }
  const user = { id: String(admin._id), operatorCode: '0001', role: 'admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin } as any
  return { org, orgId, admin, seller, adminToken, sellerToken: await sign(seller), wh, product, device, deviceId, sim, session, tillA, tillB, row, ctx, sell, storno, user }
}

type World = Awaited<ReturnType<typeof world>>

/** The first and second questions, through the service, as the route asks them: the yes, and its turn's name. */
async function yes(w: World, till: { id: string }, version = OFFER.version, now = Date.now()): Promise<string> {
  const desktop = await w.row(till.id)
  const ctx = w.ctx(till.id, { offer: { version, minVersion: null }, now })
  const asked: any = await askTurn(w.orgId, desktop, { version, wayBack: true }, ctx)
  expect(asked.answer).toBe('yes')
  const confirmed: any = await confirmTurn(w.orgId, desktop, { turn: asked.turn, version }, { ...ctx, parts: yesParts })
  expect(confirmed.answer).toBe('yes')
  return asked.turn
}

const word = async (w: World, till: { id: string }, body: any, now = Date.now()) => takeTurnWord(w.orgId, await w.row(till.id), body, now)
const rollout = (w: World, version = OFFER.version): Promise<any> => DesktopRollout.findOne({ orgId: w.orgId, version }).lean()
/** *Release again* from a page that has just read the rollout (#1494: a stale one is `rollout-stop-button.flow.test.ts`). */
const releaseAgain = async (orgId: string, version: string) => releaseAsRead(orgId, version, (await DesktopRollout.findOne({ orgId, version }).lean())?.rev)

describe('the turn: one write that one till wins, taken back, stopped', () => {
  it('two tills that ask at the same instant: one wins, the other waits (row 47), and the record is one', async () => {
    const w = await world()
    const [a, b]: any[] = await Promise.all([
      askTurn(w.orgId, await w.row(w.tillA.id), { version: '1.2.3', wayBack: true }, w.ctx(w.tillA.id)),
      askTurn(w.orgId, await w.row(w.tillB.id), { version: '1.2.3', wayBack: true }, w.ctx(w.tillB.id)),
    ])
    expect([a.answer, b.answer].sort()).toEqual(['no', 'yes'])
    expect((a.answer === 'no' ? a : b).reason).toBe('turn_held')
    expect(await DesktopRollout.countDocuments({ orgId: w.orgId })).toBe(1)
    // The one that waits is told when the turn is free.
    expect((await rollout(w)).waiting).toHaveLength(1)
  })

  it('a till that sells, an unoffered version, the first till without its way back, the server on trial: no turn', async () => {
    const w = await world()
    const a = await w.row(w.tillA.id)
    const no = async (input: any, over: Partial<TurnCtx> = {}) => ((await askTurn(w.orgId, a, { version: '1.2.3', wayBack: true, ...input }, w.ctx(w.tillA.id, over))) as any).reason
    expect(await no({}, { sells: async () => ({ sells: true, why: ['sale_in_hand'] } as any) })).toBe('sells')
    expect(await no({ version: '9.9.9' })).toBe('not_offered')
    expect(await no({ wayBack: false })).toBe('way_back_needed')
    expect(await no({}, { serverOnTrial: async () => true })).toBe('server_on_trial')
    // A server that cannot say is on trial, never clean.
    expect(await no({}, { serverOnTrial: async () => null })).toBe('server_on_trial')
  })

  it('taken back after 2 minutes without a word, only while `installing` is not acknowledged (rows 78, 89)', async () => {
    const w = await world()
    const t0 = Date.now()
    const first = await yes(w, w.tillA, OFFER.version, t0)
    const b = await w.row(w.tillB.id)
    // The row says 2 minutes: the constant is held to it, so a changed constant cannot move this test with it.
    expect(TAKE_BACK_MS).toBe(2 * 60_000)
    // Within the 2 minutes: held.
    expect(((await askTurn(w.orgId, b, { version: '1.2.3', wayBack: true }, w.ctx(w.tillB.id, { now: t0 + TAKE_BACK_MS - 1000 }))) as any).reason).toBe('turn_held')
    // Past them: the turn is B's, and A's late `installing` is not acknowledged: it installs nothing.
    const later: any = await askTurn(w.orgId, b, { version: '1.2.3', wayBack: true }, w.ctx(w.tillB.id, { now: t0 + TAKE_BACK_MS + 1000 }))
    expect(later.answer).toBe('yes')
    expect(await word(w, w.tillA, { step: 'installing', turn: first, version: '1.2.3' }, t0 + TAKE_BACK_MS + 2000)).toMatchObject({ ack: false, acted: false })

    // Acknowledged `installing`: never taken back, whatever the time (row 41).
    const w2 = await world()
    const t = await yes(w2, w2.tillA, '1.2.3', t0)
    expect(await word(w2, w2.tillA, { step: 'installing', turn: t, version: '1.2.3' }, t0 + 5000)).toMatchObject({ ack: true, acted: true })
    const b2 = await w2.row(w2.tillB.id)
    expect(((await askTurn(w2.orgId, b2, { version: '1.2.3', wayBack: true }, w2.ctx(w2.tillB.id, { now: t0 + 30 * 60_000 }))) as any).reason).toBe('turn_held')
    // `installing` from a till that does not hold the turn is not acknowledged.
    expect(await word(w2, w2.tillB, { step: 'installing', turn: t, version: '1.2.3' })).toMatchObject({ ack: false, acted: false })
  })

  it('a stopped rollout gives no turn; released again, it does', async () => {
    const w = await world()
    await yes(w, w.tillA)
    await DesktopRollout.updateOne({ orgId: w.orgId, version: '1.2.3' }, { $set: { state: 'stopped', turn: null } })
    expect(((await askTurn(w.orgId, await w.row(w.tillB.id), { version: '1.2.3', wayBack: true }, w.ctx(w.tillB.id))) as any).reason).toBe('stopped')
  })
})

describe('the order', () => {
  it('the admin\'s first till goes first; a till below the minimum goes before the others, and still alone', async () => {
    const w = await world()
    await DesktopRollout.create({ orgId: w.org._id, version: '1.2.3', firstTillId: w.tillB.id })
    const a = await w.row(w.tillA.id)
    expect(((await askTurn(w.orgId, a, { version: '1.2.3', wayBack: true }, w.ctx(w.tillA.id))) as any).reason).toBe('first_till')

    const w2 = await world()
    // Till B runs at the minimum; till A, there now, is below it.
    await Desktop.updateOne({ _id: w2.tillB.id }, { $set: { appVersion: '1.0.0' } })
    const min = { offer: { version: '1.2.3', minVersion: '1.0.0' } }
    expect(((await askTurn(w2.orgId, await w2.row(w2.tillB.id), { version: '1.2.3', wayBack: true }, w2.ctx(w2.tillB.id, min))) as any).reason).toBe('below_min_first')
    expect(((await askTurn(w2.orgId, await w2.row(w2.tillA.id), { version: '1.2.3', wayBack: true }, w2.ctx(w2.tillA.id, min))) as any).answer).toBe('yes')
    // Still alone: the other waits for its turn.
    expect(((await askTurn(w2.orgId, await w2.row(w2.tillB.id), { version: '1.2.3', wayBack: true }, w2.ctx(w2.tillB.id, min))) as any).reason).toBe('turn_held')
  })
})

describe('the refusal of the holder\'s printing (row 67)', () => {
  it('a sale, a storno, a counter receipt and the counter refund\'s door refused after the yes, nothing written; the device\'s turn refuses before anything reaches it; all served after `started`', async () => {
    const w = await world()
    const sold = await w.sell()
    expect(sold.status).toBe(200)
    const before = { docs: await Invoice.countDocuments({ orgId: w.orgId }), receipts: w.sim.receipts.length }

    const turn = await yes(w, w.tillA)
    const sale = await w.sell()
    expect(sale.status).toBe(409)
    expect(sale.body.code).toBe('till_updating')
    const st = await w.storno(sold.body.transaction.id)
    expect(st.status).toBe(409)
    expect(st.body.code).toBe('till_updating')
    const doc = { _id: w.org._id, direction: 'outgoing', type: 'invoice', status: 'issued', createdAt: new Date() }
    const counter = await captureRejection(prepareReceipt(w.orgId, w.user, doc, { method: 'cash', amount: 10 } as any, false))
    expect(counter?.body?.code).toBe('till_updating')
    // A counter refund passes the same door, with the context of the device its storno prints on.
    const context = await tillContext(w.orgId, w.user, await getRepos().posSessions.findOne({ id: w.session.id, orgId: w.orgId } as any), { needsOperator: false })
    const refund = await captureRejection(assertPrinterConnected(w.orgId, String(w.wh._id), context))
    expect(refund?.body?.code).toBe('till_updating')
    // Anything else that would print on the device: refused at its turn, before anything reaches it.
    let ran = false
    const other = await captureRejection(deviceTurn(w.deviceId, async () => { ran = true }))
    expect(other).toBeInstanceOf(DeviceUpdatingError)
    expect(ran).toBe(false)
    expect(await Invoice.countDocuments({ orgId: w.orgId })).toBe(before.docs)
    expect(w.sim.receipts.length).toBe(before.receipts)

    expect(await word(w, w.tillA, { step: 'installing', turn, version: '1.2.3' })).toMatchObject({ ack: true, acted: true })
    expect((await w.sell()).status).toBe(409)
    expect(await word(w, w.tillA, { step: 'started', turn, version: '1.2.3' })).toMatchObject({ ack: true, acted: true })
    expect((await w.sell()).status).toBe(200)
  })

  it('served again once the till is heard after its turn came back (#1540), and at once when the shell gives it back', async () => {
    const w = await world()
    const turn = await yes(w, w.tillA)
    expect((await w.sell()).status).toBe(409)
    // Two minutes without a word.
    await DesktopRollout.updateOne({ orgId: w.orgId, 'turn.name': turn }, { $set: { 'turn.lastWordAt': new Date(Date.now() - TAKE_BACK_MS - 1000) } })
    expect((await w.sell()).status).toBe(409)
    expect(await word(w, w.tillA, { step: 'give_back', turn })).toMatchObject({ ack: true, acted: true })
    expect((await w.sell()).status).toBe(200)

    const again = await yes(w, w.tillA, '1.2.4')
    expect((await w.sell()).status).toBe(409)
    expect(await word(w, w.tillA, { step: 'give_back', turn: again })).toMatchObject({ ack: true, acted: true })
    expect((await w.sell()).status).toBe(200)
  })

  it('by the till\'s token behind a shop\'s server: a till with no device of its own', async () => {
    const w = await world()
    config.front.secret = 'front-secret-for-the-test'
    await yes(w, w.tillB)
    const lan = (token: string) => ({ 'x-lgr-source': 'lan', 'x-lgr-desktop-token': token })
    const refused = await w.sell(lan(w.tillB.token))
    expect(refused.status).toBe(409)
    expect(refused.body.code).toBe('till_updating')
    // Another till's request, on a device no yes names, sells.
    expect((await w.sell(lan(w.tillA.token))).status).toBe(200)
  })

  it('the yes is not given while a receipt is open: each process gives its part in one step with its look', async () => {
    const w = await world()
    // A document is printing on the device here: its turn is taken.
    let release!: () => void
    const printing = deviceTurn(w.deviceId, () => new Promise<void>(r => { release = r }))
    await new Promise(r => setTimeout(r, 50))
    const a = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, a, { version: '1.2.3', wayBack: true }, w.ctx(w.tillA.id, { sells: async () => ({ sells: false, why: [] } as any) }))
    expect(asked.answer).toBe('yes')
    const confirmed: any = await confirmTurn(w.orgId, a, { turn: asked.turn, version: '1.2.3' }, { ...w.ctx(w.tillA.id, { sells: async () => ({ sells: false, why: [] } as any) }), parts: yesParts })
    expect(confirmed).toMatchObject({ answer: 'no', reason: 'receipt_open' })
    release()
    await printing
    // The turn ended with nothing installed: nothing is refused.
    expect((await rollout(w)).turn).toBeNull()
    expect((await w.sell()).status).toBe(200)
    // And a part given refuses from that step on, before any record: no turn starts between the look and the yes.
    // The sale's own mark on the device goes with its request's end, right after its answer (#1545).
    expect(await eventually(async () => giveYesPart(w.deviceId, 'part', false))).toBe(true)
    expect(yesPartHolds(w.deviceId)).toBe(true)
    expect(await captureRejection(deviceTurn(w.deviceId, async () => 1))).toBeInstanceOf(DeviceUpdatingError)
    takeYesPartBack(w.deviceId, 'part')
    expect(await deviceTurn(w.deviceId, async () => 1)).toBe(1)
  })
})

describe('#1471 (item 5): a sale while the holder\'s device is offline, from another till\'s window', () => {
  it('a real org refuses it before anything is written (no printer connected); only an org that sells with no printer saves it, with no receipt', async () => {
    const w = await world()
    config.front.secret = 'front-secret-for-the-test'
    const lan = (token: string) => ({ 'x-lgr-source': 'lan', 'x-lgr-desktop-token': token })
    await yes(w, w.tillA)
    // Till A's installer runs: its shell exits, its bridge closes, and its device is held by no process.
    unregisterPrinter(w.deviceId)
    await FiscalPresence.deleteMany({ orgId: w.org._id })
    const before = { docs: await Invoice.countDocuments({ orgId: w.orgId }), receipts: w.sim.receipts.length }

    // The door refuses by the device a sale prints on, and none is connected: a real org's printer gate refuses it.
    const refused = await w.sell(lan(w.tillB.token))
    expect([refused.status, refused.body?.code]).toEqual([409, 'fiscal_device_not_connected'])
    // From the holder's own window: refused by its token.
    const own = await w.sell(lan(w.tillA.token))
    expect([own.status, own.body?.code]).toEqual([409, 'till_updating'])
    expect(await Invoice.countDocuments({ orgId: w.orgId })).toBe(before.docs)

    // The field run's CS-2026-00004: a test org that sells with no connected printer saves the sale, with no receipt.
    await allowSalesWithoutPrinter(w.org._id)
    expect((await w.sell(lan(w.tillB.token))).status).toBe(200)
    expect(await Invoice.countDocuments({ orgId: w.orgId })).toBe(before.docs + 1)
    expect(w.sim.receipts.length).toBe(before.receipts)
  })
})

describe('row 90: a word of an earlier turn, or of a version the turn has left', () => {
  it('is acknowledged and acted on in nothing; a verdict of one is recorded under its version', async () => {
    const w = await world()
    const first = await yes(w, w.tillA)
    // The shell gives the turn back; its first copy is held back on its way.
    expect(await word(w, w.tillA, { step: 'give_back', turn: first })).toMatchObject({ acted: true })
    const second = await yes(w, w.tillA)
    expect(await word(w, w.tillA, { step: 'installing', turn: second, version: '1.2.3' })).toMatchObject({ ack: true, acted: true })
    // The late copy, in the next turn.
    expect(await word(w, w.tillA, { step: 'give_back', turn: first })).toMatchObject({ ack: true, acted: false })
    const r = await rollout(w)
    expect(r.turn).toMatchObject({ name: second, step: 'installing', refusing: true })
    expect(((await askTurn(w.orgId, await w.row(w.tillB.id), { version: '1.2.3', wayBack: true }, w.ctx(w.tillB.id))) as any).reason).toBe('turn_held')
    expect((await w.sell()).status).toBe(409)

    // A word of another version than the turn's: acknowledged, nothing done.
    expect(await word(w, w.tillA, { step: 'started', turn: second, version: '1.2.2' })).toMatchObject({ ack: true, acted: false })
    expect((await rollout(w)).turn.step).toBe('installing')
    // A verdict of the earlier turn: kept under its version, the present turn untouched.
    expect(await word(w, w.tillA, { step: 'verdict', turn: first, version: '1.2.3', verdict: 'failed' })).toMatchObject({ ack: true, acted: false })
    const kept = await rollout(w)
    expect(kept.verdicts.map((v: any) => [v.turn, v.verdict])).toEqual([[first, 'failed']])
    expect(kept.state).toBe('open')

    // The present turn: started, failed, its way back; `started` under the version it left does nothing, under X ends it.
    expect(await word(w, w.tillA, { step: 'started', turn: second, version: '1.2.3' })).toMatchObject({ acted: true })
    expect(await word(w, w.tillA, { step: 'verdict', turn: second, version: '1.2.3', verdict: 'failed', reason: 'page_check', backTo: '0.2.0' })).toMatchObject({ acted: true })
    expect((await rollout(w)).state).toBe('stopped')
    expect(await word(w, w.tillA, { step: 'started', turn: second, version: '1.2.3' })).toMatchObject({ ack: true, acted: false })
    expect((await rollout(w)).turn.step).toBe('failed')
    expect(await word(w, w.tillA, { step: 'started', turn: second, version: '0.2.0' })).toMatchObject({ acted: true })
    expect((await rollout(w)).turn).toBeNull()
  })

  it('a verdict that passed frees the turn for the next till, and tells the tills that wait', async () => {
    const w = await world()
    const t = await yes(w, w.tillA)
    expect(((await askTurn(w.orgId, await w.row(w.tillB.id), { version: '1.2.3', wayBack: true }, w.ctx(w.tillB.id))) as any).reason).toBe('turn_held')
    await word(w, w.tillA, { step: 'installing', turn: t, version: '1.2.3' })
    await word(w, w.tillA, { step: 'started', turn: t, version: '1.2.3' })
    const passed = await word(w, w.tillA, { step: 'verdict', turn: t, version: '1.2.3', verdict: 'passed', printerAnswered: true })
    expect(passed).toMatchObject({ acted: true, notify: [w.tillB.id] })
    const r = await rollout(w)
    expect(r.passed.map((p: any) => String(p.desktopId))).toEqual([w.tillA.id])
    expect(r.printerAnswered).toBe(true)
    expect(((await askTurn(w.orgId, await w.row(w.tillB.id), { version: '1.2.3', wayBack: true }, w.ctx(w.tillB.id))) as any).answer).toBe('yes')
  })
})

/** A cache as a master's supervisor leaves it, offering 1.2.3. */
function masterRelease(minVersion: string | null = null) {
  tmp = mkdtempSync(join(tmpdir(), 'lgr-turn-'))
  const v = join(tmp, '1.2.3')
  mkdirSync(v)
  const setup = 'LGR.Desktop_1.2.3_x64-setup.exe'
  writeFileSync(join(v, setup), 'INSTALLER!')
  writeFileSync(join(v, 'release.json'), JSON.stringify({ version: '1.2.3', notes: null, minVersion, files: [{ name: setup, size: 10 }], updater: { 'windows-x86_64': { file: setup, signature: 'c2ln' } } }))
  writeFileSync(join(tmp, 'current.json'), JSON.stringify({ version: '1.2.3' }))
  config.desktop.releasesDir = tmp
  config.front.lan.url = 'https://10.0.0.5:8443'
  // The supervisor's status: the server is past its own trial.
  config.outbox.tokenFile = join(tmp, 'node-token')
  writeFileSync(join(tmp, 'status.json'), JSON.stringify({ writtenAt: new Date().toISOString(), apiWatch: { underWatch: false } }))
  resetDesktopReleaseCache()
}

async function asMasterHome(orgId: unknown, home = 'node-this-master') {
  Object.assign(config.node, { role: 'master', id: 'node-this-master' })
  await OrgHome.collection.insertOne({ orgId, home, epoch: 1, state: 'active', since: new Date(Date.now() - 60 * 60_000) } as any)
  forgetAllHomes()
}

const v1 = (path: string, token: string, init: RequestInit = {}) =>
  app.handle(new Request(`http://localhost/api/desktop/v1${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers ?? {}) } }))

describe('the routes on a shop\'s server', () => {
  it('ask, confirm, `installing` and `started` on the turn\'s route and the report\'s', async () => {
    const w = await world()
    masterRelease()
    await asMasterHome(w.org._id)
    const ask = await (await v1('/turn', w.tillA.token, { method: 'POST', body: JSON.stringify({ step: 'ask', version: '1.2.3', wayBack: true, window: { open: false, since: new Date().toISOString() } }) })).json()
    expect(ask.answer).toBe('yes')
    const confirm = await (await v1('/turn', w.tillA.token, { method: 'POST', body: JSON.stringify({ step: 'confirm', version: '1.2.3', turn: ask.turn }) })).json()
    expect(confirm).toMatchObject({ answer: 'yes', turn: ask.turn })
    const installing = await (await v1('/self', w.tillA.token, { method: 'PUT', body: JSON.stringify({ appVersion: '0.2.0', seq: 1, turn: { step: 'installing', turn: ask.turn, version: '1.2.3' } }) })).json()
    expect(installing.turn).toEqual({ step: 'installing', turn: ask.turn, ack: true, acted: true })
    const started = await (await v1('/self', w.tillA.token, { method: 'PUT', body: JSON.stringify({ appVersion: '1.2.3', seq: 2, turn: { step: 'started', turn: ask.turn, version: '1.2.3' } }) })).json()
    expect(started.turn).toMatchObject({ ack: true, acted: true })
    // The gate's answer: a till in its turn, its install begun.
    const gate = await tillTurnForGate()
    expect(gate.held).toBe(true)
    expect(gate.installSecsAgo).toBeGreaterThanOrEqual(0)
  })

  it('a server the org has left gives no turn, and writes no record', async () => {
    const w = await world()
    masterRelease()
    await asMasterHome(w.org._id, 'node-another')
    const ask = await (await v1('/turn', w.tillA.token, { method: 'POST', body: JSON.stringify({ step: 'ask', version: '1.2.3', wayBack: true }) })).json()
    expect(ask).toMatchObject({ answer: 'no', reason: 'home_elsewhere' })
    expect(await DesktopRollout.countDocuments({ orgId: w.orgId })).toBe(0)
  })

  it('a shell from before the turn: given the turn by its manifest request, 204 while another holds it, held 20 minutes at most (row 71)', async () => {
    const w = await world()
    masterRelease()
    await asMasterHome(w.org._id)
    const update = (token: string, extra = '') => v1(`/update?platform=windows-x86_64&current=0.2.0${extra}`, token)
    expect((await update(w.tillA.token)).status).toBe(200)
    expect((await update(w.tillB.token)).status).toBe(204)
    // Its next attempt is served again, and holds the turn on.
    expect((await update(w.tillA.token)).status).toBe(200)
    // A shell of the turn is served whatever: it asks for its turn before it installs.
    expect((await update(w.tillB.token, '&turn=1')).status).toBe(200)
    // Past the 20 minutes: the next till's.
    const r = await rollout(w)
    expect(r.turn).toMatchObject({ legacy: true, step: 'asked' })
    await DesktopRollout.updateOne({ _id: r._id }, { $set: { 'turn.legacyUntil': new Date(Date.now() - 1000) } })
    expect((await update(w.tillB.token)).status).toBe(200)
    expect((await update(w.tillA.token)).status).toBe(204)
    // Till B reports the version: installed; with no count of its reports, it passes 5 minutes later.
    await v1('/self', w.tillB.token, { method: 'PUT', body: JSON.stringify({ appVersion: '1.2.3', clientTime: new Date().toISOString() }) })
    const started = await rollout(w)
    expect(started.turn).toMatchObject({ step: 'started', legacy: true })
    expect(turnFree(started.turn, Date.now() + LEGACY_PASS_MS)).toBe(true)
    expect(await legacyManifestTurn(w.orgId, await w.row(w.tillA.id), { version: '1.2.3', minVersion: null }, '0.2.0', Date.now() + LEGACY_PASS_MS + 1000)).toBe('serve')
    expect((await rollout(w)).passed.map((p: any) => String(p.desktopId))).toEqual([w.tillB.id])
    expect(LEGACY_HOLD_MS).toBe(20 * 60_000)
  })
})

describe('the cloud (row 40)', () => {
  it('gives a till its turn only when its shell asks at its start; a shell that cannot install then is answered as before the turn', async () => {
    const w = await world()
    config.desktop.releaseVersion = '1.2.3'
    const ask = async (more: Record<string, unknown>) => (await v1('/turn', w.tillA.token, { method: 'POST', body: JSON.stringify({ step: 'ask', version: '1.2.3', wayBack: true, ...more }) })).json()
    expect(await ask({})).toMatchObject({ answer: 'no_turn' })
    expect(await ask({ startInstall: true })).toMatchObject({ answer: 'no', reason: 'cloud_at_start' })
    expect(await ask({ startInstall: true, atStart: true })).toMatchObject({ answer: 'yes' })
  })
})

describe('a till that asks at its shell\'s start (FR-20.131)', () => {
  it('on the cloud has no other moment while it says so; once it says so no more it installs as built, its window open', async () => {
    const w = await world()
    const desktop = await w.row(w.tillA.id)
    const cloud = w.ctx(w.tillA.id, { cloud: true, sells: async () => ({ sells: true, why: ['cloud_window_open'] }) as any })
    const ask = (startInstall: boolean) => askTurn(w.orgId, desktop, { version: OFFER.version, runs: '0.2.0', wayBack: true, startInstall }, cloud)
    expect(await ask(true)).toMatchObject({ answer: 'no', reason: 'cloud_at_start' })
    // After three starts that missed it: leave to install, once its last fiscal command is ten minutes old (its shell's rule).
    expect(await ask(false)).toEqual({ answer: 'no_turn' })
  })


  const start = async (w: World, till: { token: string }) =>
    (await v1('/turn', till.token, { method: 'POST', body: JSON.stringify({ step: 'ask', version: '1.2.3', runs: '0.2.0', wayBack: true, atStart: true, startInstall: true, window: { open: false, since: new Date().toISOString() } }) })).json()
  const say = async (till: { token: string }, turn: Record<string, unknown>) =>
    (await (await v1('/self', till.token, { method: 'PUT', body: JSON.stringify({ appVersion: '0.2.0', clientTime: new Date().toISOString(), turn }) })).json()).turn

  it('of two that start in the same second one has the turn; `installing` needs no second question, and refuses no print', async () => {
    const w = await world()
    config.desktop.releaseVersion = '1.2.3'
    const answers = await Promise.all([start(w, w.tillA), start(w, w.tillB)])
    expect(answers.map(a => a.answer).sort()).toEqual(['no', 'yes'])
    expect(answers.find(a => a.answer === 'no').reason).toBe('turn_held')
    const [holder, other] = answers[0].answer === 'yes' ? [w.tillA, w.tillB] : [w.tillB, w.tillA]
    const turn = answers.find(a => a.answer === 'yes').turn
    expect(await say(other, { step: 'installing', turn, version: '1.2.3' })).toMatchObject({ ack: false })
    expect(await say(holder, { step: 'installing', turn, version: '1.2.3' })).toMatchObject({ ack: true, acted: true })
    // Its answer lost, the till opened: what it gives back frees the turn, and nothing was refused meanwhile.
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect(await say(holder, { step: 'give_back', turn })).toMatchObject({ ack: true, acted: true })
    expect((await start(w, other)).answer).toBe('yes')
  })

  it('has no turn with a sale, a storno or a receipt of before the restart', async () => {
    const w = await world()
    config.desktop.releaseVersion = '1.2.3'
    for (const state of ['sale', 'storno'] as const) {
      await takePageWord(w.orgId, { load: `l-${state}`, seq: 1, state, build: 'b' } as any, { deviceIds: [w.deviceId] })
      expect(await start(w, w.tillA)).toMatchObject({ answer: 'no', reason: 'sells', why: [`${state}_in_hand`] })
      await takePageWord(w.orgId, { load: `l-${state}`, seq: 2, state: 'idle', build: 'b' } as any, { deviceIds: [w.deviceId] })
    }
    const desktop = await w.row(w.tillA.id)
    const open = w.ctx(w.tillA.id, { cloud: true, sells: () => tillSells(w.orgId, w.tillA.id, { cloud: true, receiptOpen: async () => true }) })
    expect(await askTurn(w.orgId, desktop, { version: '1.2.3', runs: '0.2.0', wayBack: true, atStart: true }, open)).toMatchObject({ answer: 'no', reason: 'sells', why: ['receipt_open'] })
    expect((await start(w, w.tillA)).answer).toBe('yes')
  })
})

describe('#1501: on the cloud a stopped rollout holds its version back from every till of the org', () => {
  const realFetch = globalThis.fetch
  afterEach(() => { globalThis.fetch = realFetch })
  /** lgrai.app offering 1.2.3 (the release's two files answered here), a shop with its record of the version, and another. */
  async function cloud() {
    config.desktop.releaseVersion = '1.2.3'
    const setup = 'LGR.Desktop_1.2.3_x64-setup.exe'
    const signature = 'dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkK'
    const assets = [setup, 'LGR.Desktop_aarch64.app.tar.gz', 'LGR.Desktop_x64.app.tar.gz'].flatMap((name, i) => [
      { id: 2 * i + 1, name, size: 10 }, { id: 2 * i + 2, name: `${name}.sig`, size: signature.length },
    ])
    globalThis.fetch = (async (input: any) => (/\.sig$|\/assets\//.test(String(input))
      ? new Response(signature)
      : Response.json({ tag_name: 'desktop-v1.2.3', draft: false, prerelease: false, assets }))) as unknown as typeof fetch
    const w = await world()
    await DesktopRollout.create({ orgId: w.org._id, version: '1.2.3' })
    const ask = async (till: { token: string }, more: Record<string, unknown> = {}) => {
      const res = await v1('/turn', till.token, { method: 'POST', body: JSON.stringify({ step: 'ask', version: '1.2.3', runs: '0.2.0', wayBack: true, atStart: false, startInstall: false, ...more }) })
      expect(res.status).toBe(200)
      return await res.json() as any
    }
    const manifest = (till: { token: string }, extra = '', query = 'platform=windows-x86_64&current=0.2.0') => v1(`/update?${query}${extra}`, till.token)
    return { w, ask, manifest }
  }
  /** `run` with every read of a rollout's `state` alone (`readStop`'s) made by `read`. */
  async function readingStop<T>(read: (q: any) => Promise<any>, run: () => Promise<T>): Promise<T> {
    const original = DesktopRollout.findOne
    let seen = 0
    ;(DesktopRollout as any).findOne = function (...args: any[]) {
      const q = (original as any).apply(DesktopRollout, args)
      if (args[1]?.state === 1) { seen++; q.exec = () => read(q) }
      return q
    }
    try {
      const result = await run()
      expect(seen).toBeGreaterThan(0)
      return result
    } finally {
      ;(DesktopRollout as any).findOne = original
    }
  }

  it('an ask not at the start, an ask at it, and the manifest of a shell from before the turn; *Release again* gives it back', async () => {
    const { w, ask, manifest } = await cloud()
    for (const till of [w.tillA, w.tillB]) {
      expect(await ask(till)).toMatchObject({ answer: 'no_turn' })
      const served = await manifest(till)
      expect(served.status).toBe(200)
      expect((await served.json()).version).toBe('1.2.3')
    }
    await stopRollout(w.orgId, '1.2.3')
    for (const till of [w.tillA, w.tillB]) {
      expect(await ask(till)).toMatchObject({ answer: 'no', reason: 'stopped', retryAfterSec: ASK_AGAIN_SEC })
      expect(await ask(till, { atStart: true, startInstall: true })).toMatchObject({ answer: 'no', reason: 'stopped' })
      expect((await manifest(till)).status).toBe(204)
      // A shell of the turn is told at its ask, which it makes before it installs.
      expect((await manifest(till, '&turn=1')).status).toBe(200)
    }
    await releaseAgain(w.orgId, '1.2.3')
    for (const till of [w.tillA, w.tillB]) {
      expect(await ask(till)).toMatchObject({ answer: 'no_turn' })
      expect((await manifest(till)).status).toBe(200)
    }
  })

  it('a crash loop of one till holds the next back; a newer version offered is open; another org is untouched', async () => {
    const { w, ask, manifest } = await cloud()
    const report = { kind: 'crash_loop', version: '1.2.3', reason: 'no_rollback_kept', occurredAt: new Date(), reportedAt: new Date() } as const
    await takeCrashReport(w.orgId, await w.row(w.tillA.id), report, OFFER)
    expect(await ask(w.tillB)).toMatchObject({ answer: 'no', reason: 'stopped' })
    expect((await manifest(w.tillB)).status).toBe(204)
    const other = await world()
    expect(await ask(other.tillA)).toMatchObject({ answer: 'no_turn' })
    expect((await manifest(other.tillA)).status).toBe(200)
    // The cloud read it alone: no record is made for an org that has none.
    expect(await DesktopRollout.countDocuments({ orgId: other.orgId })).toBe(0)
    config.desktop.releaseVersion = '1.2.4'
    expect(await ask(w.tillB, { version: '1.2.4' })).toMatchObject({ answer: 'no_turn' })
    // The version fetched before the offer changed is still the stopped one.
    expect(await ask(w.tillB)).toMatchObject({ answer: 'no', reason: 'stopped' })
    expect(await readStop(w.orgId, '1.2.4')).toBe('open')
  })

  it('its own turn, its own hold and a turn the hub ended keep their places before it; an own yes it did not hear ends', async () => {
    const { w, ask } = await cloud()
    const t = await yes(w, w.tillA)
    await stopRollout(w.orgId, '1.2.3')
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
    expect(await ask(w.tillA)).toMatchObject({ answer: 'no', reason: 'stopped' })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()

    await releaseAgain(w.orgId, '1.2.3')
    const t2 = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn: t2, version: '1.2.3' })
    await stopRollout(w.orgId, '1.2.3')
    expect(await ask(w.tillA)).toMatchObject({ answer: 'no', reason: 'own_turn', turn: t2 })
    await endTillTurn(w.orgId, w.tillA.id, Date.now() + END_TURN_AFTER_MS + 1000)
    expect(await ask(w.tillA)).toMatchObject({ answer: 'no', reason: 'turn_ended', turn: t2 })

    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { turn: { name: 'h', desktopId: w.tillB.id, step: 'asked', legacy: true, since: new Date(), lastWordAt: new Date(), legacyUntil: new Date(Date.now() + 60_000), refusing: false, deviceIds: [] } } })
    expect(await ask(w.tillB)).toMatchObject({ answer: 'no', reason: 'own_turn', legacy: true, turn: 'h' })
  })

  it('an ask of the version the till runs is answered `no_turn` though it is stopped: 0.1.18 asks so to learn that its turn is gone', async () => {
    const { w, ask } = await cloud()
    await stopRollout(w.orgId, '1.2.3')
    expect(await ask(w.tillA, { runs: '1.2.3', wayBack: false })).toMatchObject({ answer: 'no_turn' })
  })

  it('a record that cannot be read, or not in time: never the version and never a 500; asked again in 10 s, a 503 to the manifest, and the till sells', async () => {
    const { w, ask, manifest } = await cloud()
    const failing = () => Promise.reject(Object.assign(new Error('connection 7 to 192.0.2.10:27017 closed'), { name: 'MongoNetworkError' }))
    await readingStop(failing, async () => {
      expect(await ask(w.tillA)).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: BUSY_AGAIN_SEC })
      const res = await manifest(w.tillA)
      expect(res.status).toBe(503)
      expect(res.headers.get('retry-after')).toBe(String(BUSY_AGAIN_SEC))
      expect((await w.sell({ 'x-desktop-token': w.tillA.token })).status).toBe(200)
    })
    const never = () => new Promise(() => { /* a read that never comes back */ })
    const began = performance.now()
    expect(await readingStop(never, () => readStop(w.orgId, '1.2.3', 50))).toBe('unread')
    expect(performance.now() - began).toBeLessThan(STOP_READ_MS)
    // Inside the 10 seconds a shell waits for its question.
    expect(STOP_READ_MS).toBeLessThan(5_000)
    expect(await ask(w.tillA)).toMatchObject({ answer: 'no_turn' })
  }, 20_000)

  it('#1507: the ask and the manifest each wait 3 s for that read, and the database is told the same limit', async () => {
    const { w, ask, manifest } = await cloud()
    const limits: unknown[] = []
    const timed = async (run: () => Promise<any>) => {
      const began = performance.now()
      const answer = await run()
      return { answer, took: performance.now() - began }
    }
    const [asked, got] = await readingStop(
      q => { limits.push(q.getOptions().maxTimeMS); return new Promise(() => { /* a read that never comes back */ }) },
      () => Promise.all([timed(() => ask(w.tillA)), timed(() => manifest(w.tillB))]),
    )
    expect(asked.answer).toMatchObject({ answer: 'no', reason: 'busy' })
    expect(got.answer.status).toBe(503)
    for (const { took } of [asked, got]) {
      expect(took).toBeGreaterThan(2_900)
      // Inside the 10 seconds a shell waits for its question.
      expect(took).toBeLessThan(8_000)
    }
    expect(limits).toEqual([3_000, 3_000])
  }, 20_000)

  it('#1507: an ask without `runs`, a manifest request without `current`, and every platform are held back too', async () => {
    const { w, ask, manifest } = await cloud()
    // The till's row says the version already: only the shell's own word (`runs`, `current`) says what it runs.
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { appVersion: '1.2.3' } })
    const requests = ['windows-x86_64', 'darwin-aarch64', 'darwin-x86_64'].flatMap(p => [`platform=${p}`, `platform=${p}&current=0.2.0`])
    for (const [stopped, answer, status] of [[false, { answer: 'no_turn' }, 200], [true, { answer: 'no', reason: 'stopped' }, 204]] as const) {
      if (stopped) await stopRollout(w.orgId, '1.2.3')
      for (const till of [w.tillA, w.tillB]) {
        expect(await ask(till, { runs: undefined })).toMatchObject(answer)
        for (const query of requests) expect([query, (await manifest(till, '', query)).status]).toEqual([query, status])
      }
    }
  })
})

describe('#1507: a yes given before a stop installs nothing after it', () => {
  const say = async (till: { token: string }, body: Record<string, unknown>) =>
    (await (await v1('/self', till.token, { method: 'PUT', body: JSON.stringify({ appVersion: '0.2.0', seq: Date.now(), turn: body }) })).json() as any).turn

  it('on the cloud, at the shell\'s start: `installing` is not acknowledged, the turn is free, and the till sells', async () => {
    const w = await world()
    config.desktop.releaseVersion = '1.2.3'
    const ask = async () => (await v1('/turn', w.tillA.token, { method: 'POST', body: JSON.stringify({ step: 'ask', version: '1.2.3', runs: '0.2.0', wayBack: true, atStart: true, startInstall: true }) })).json() as any
    const { turn } = await ask()
    await stopRollout(w.orgId, '1.2.3')
    expect(await say(w.tillA, { step: 'installing', turn, version: '1.2.3' })).toEqual({ step: 'installing', turn, ack: false, acted: false })
    expect(await rollout(w)).toMatchObject({ state: 'stopped', turn: null })
    expect((await w.sell({ 'x-desktop-token': w.tillA.token })).status).toBe(200)
    // What every shell says then: heard, so it lets the turn go, and its next ask is told why.
    expect(await say(w.tillA, { step: 'give_back', turn })).toEqual({ step: 'give_back', turn, ack: true, acted: false })
    expect(await ask()).toMatchObject({ answer: 'no', reason: 'stopped' })
    await releaseAgain(w.orgId, '1.2.3')
    const again = await ask()
    expect(await say(w.tillA, { step: 'installing', turn: again.turn, version: '1.2.3' })).toMatchObject({ ack: true, acted: true })
  })

  it('on an org\'s own server, after the second question\'s yes: the same, and the till\'s printing is refused until its word (#1540)', async () => {
    const w = await world()
    masterRelease()
    await asMasterHome(w.org._id)
    const t = await yes(w, w.tillA)
    expect((await w.sell()).status).toBe(409)
    await stopRollout(w.orgId, '1.2.3')
    expect(await say(w.tillA, { step: 'installing', turn: t, version: '1.2.3' })).toMatchObject({ ack: false, acted: false })
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
    expect((await word(w, w.tillA, { step: 'give_back', turn: t }))).toMatchObject({ ack: true, acted: false })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect((await rollout(w)).silentRefused ?? []).toEqual([])
  })

  it('the tills that wait for the turn are told it is free', async () => {
    const w = await world()
    const t = await yes(w, w.tillA)
    expect(await askTurn(w.orgId, await w.row(w.tillB.id), { version: '1.2.3', wayBack: true }, w.ctx(w.tillB.id))).toMatchObject({ reason: 'turn_held' })
    await stopRollout(w.orgId, '1.2.3')
    expect((await word(w, w.tillA, { step: 'installing', turn: t, version: '1.2.3' })).notify).toEqual([w.tillB.id])
  })

  it('a stop between the word\'s read and its write is seen; an install acknowledged before the stop is never told to stop', async () => {
    const w = await world()
    const t = await yes(w, w.tillA)
    const original = DesktopRollout.updateOne
    let raced = false
    ;(DesktopRollout as any).updateOne = async function (...args: any[]) {
      if (!raced && args[1]?.$set?.['turn.step'] === 'installing') {
        raced = true
        ;(DesktopRollout as any).updateOne = original
        await stopRollout(w.orgId, '1.2.3')
      }
      return (original as any).apply(DesktopRollout, args)
    }
    try {
      expect(await word(w, w.tillA, { step: 'installing', turn: t, version: '1.2.3' })).toMatchObject({ ack: false, acted: false })
    } finally {
      ;(DesktopRollout as any).updateOne = original
    }
    expect(raced).toBe(true)
    expect((await rollout(w)).turn).toBeNull()

    await releaseAgain(w.orgId, '1.2.3')
    const t2 = await yes(w, w.tillA)
    expect(await word(w, w.tillA, { step: 'installing', turn: t2, version: '1.2.3' })).toMatchObject({ ack: true, acted: true })
    await stopRollout(w.orgId, '1.2.3')
    // Said again, its answer lost: that installer may run.
    expect(await word(w, w.tillA, { step: 'installing', turn: t2, version: '1.2.3' })).toMatchObject({ ack: true, acted: false })
    expect((await rollout(w)).turn).toMatchObject({ name: t2, step: 'installing' })
    expect(await word(w, w.tillA, { step: 'started', turn: t2, version: '1.2.3' })).toMatchObject({ ack: true, acted: true })
  })
})

describe('#1540: no sale on a till whose shell may still keep its printer shut; #1541: a turn that installed nothing asks for no proof', () => {
  const V = OFFER.version
  /** The turn's clock moved back past its 2 minutes, with no word heard. */
  const late = (w: World, turn: string) =>
    DesktopRollout.updateOne({ orgId: w.orgId, 'turn.name': turn }, { $set: { 'turn.lastWordAt': new Date(Date.now() - TAKE_BACK_MS - 1000) } })
  const ask = async (w: World, till: { id: string }, runs = '0.2.0'): Promise<any> =>
    askTurn(w.orgId, await w.row(till.id), { version: V, wayBack: true, runs }, w.ctx(till.id))
  /** The till's bridge, registered on its own socket, as its shell opens it. */
  async function bridge(w: World, till: { token: string }): Promise<any> {
    // The world's presence row names no till: as a till reconnecting would.
    await FiscalPresence.deleteMany({ orgId: w.org._id })
    const ws = bridgeSocket(w.sim)
    await handleMessage(ws, { type: 'fiscal:bridge:register', deviceNumber: w.device.deviceNumber, token: till.token })
    expect(ws.sent.find((m: any) => m.type === 'fiscal:bridge:registered')).toBeTruthy()
    return ws
  }

  it('the field run: yes, no word for 2 minutes: the sale is refused with nothing written, and prints once the word is heard', async () => {
    const w = await world()
    const turn = await yes(w, w.tillA)
    await late(w, turn)
    const before = { invoices: await Invoice.countDocuments({ orgId: w.orgId }), receipts: w.sim.receipts.length }
    const refused = await w.sell()
    expect([refused.status, refused.body.code]).toEqual([409, 'till_updating'])
    expect(await deviceRefusedBy(w.deviceId)).toBe(turn)
    expect(await Invoice.countDocuments({ orgId: w.orgId })).toBe(before.invoices)
    expect(w.sim.receipts.length).toBe(before.receipts)
    expect((await rolloutsOf(w.orgId))[0]).toMatchObject({ turn: null, silentRefused: [w.tillA.id] })
    await word(w, w.tillA, { step: 'give_back', turn })
    expect((await w.sell()).status).toBe(200)
    expect(w.sim.receipts.length).toBe(before.receipts + 1)
  })

  it('the turn is free for another till meanwhile, and the refusal stays with the first until its late word', async () => {
    const w = await world()
    const turn = await yes(w, w.tillA)
    await late(w, turn)
    expect((await ask(w, w.tillB)).answer).toBe('yes')
    expect((await rollout(w)).silentRefused).toMatchObject([{ name: turn, takenBack: true }])
    expect((await w.sell()).status).toBe(409)
    // A late `installing` starts nothing and opens nothing.
    expect(await word(w, w.tillA, { step: 'installing', turn, version: V })).toMatchObject({ ack: false })
    expect((await w.sell()).status).toBe(409)
    expect(await word(w, w.tillA, { step: 'give_back', turn })).toMatchObject({ ack: true, acted: false })
    expect((await w.sell()).status).toBe(200)
  })

  it('a turn of another version taken meanwhile keeps the refusal too', async () => {
    const w = await world()
    const turn = await yes(w, w.tillA)
    await late(w, turn)
    await yes(w, w.tillB, '1.2.4')
    expect(await deviceRefusedBy(w.deviceId)).toBe(turn)
  })

  it('the till\'s own ask frees it: a shell that asks keeps no turn (a shell started again with its state lost)', async () => {
    const w = await world()
    const turn = await yes(w, w.tillA)
    await late(w, turn)
    expect((await ask(w, w.tillB)).answer).toBe('yes')
    expect(await ask(w, w.tillA)).toMatchObject({ answer: 'no', reason: 'turn_held' })
    expect((await w.sell()).status).toBe(200)
  })

  it('an admin\'s release, a device moved off and a revoked till free it, on the turn\'s record as in the list', async () => {
    const w = await world()
    const turn = await yes(w, w.tillA)
    expect((await captureRejection(releaseTillDevices(w.orgId, w.tillA.id)))).toBeInstanceOf(RolloutError)
    await late(w, turn)
    expect(await releaseTillDevices(w.orgId, w.tillA.id)).toEqual([V])
    expect((await w.sell()).status).toBe(200)

    const x = await world()
    await late(x, await yes(x, x.tillA))
    await revokeDesktop(x.orgId, x.tillA.id, String(x.admin._id))
    expect(await deviceRefusedBy(x.deviceId)).toBeNull()

    // Inside the 2 minutes too: nobody would end that refusal later.
    const y = await world()
    await yes(y, y.tillA)
    await revokeDesktop(y.orgId, y.tillA.id, String(y.admin._id))
    expect(await deviceRefusedBy(y.deviceId)).toBeNull()
    const z = await world()
    const turn2 = await yes(z, z.tillA)
    await updateDesktop(z.orgId, z.tillA.id, { fiscalDeviceIds: [] } as any)
    expect(await deviceRefusedBy(z.deviceId)).toBeNull()
    expect(await word(z, z.tillA, { step: 'installing', turn: turn2, version: V })).toMatchObject({ ack: false })
  })

  it('a second question said twice: the sealed yes ends, and its refusal stays until the till asks again', async () => {
    const w = await world()
    const turn = await yes(w, w.tillA)
    const again: any = await confirmTurn(w.orgId, await w.row(w.tillA.id), { turn, version: V }, { ...w.ctx(w.tillA.id), parts: yesParts })
    expect(again).toMatchObject({ reason: 'busy', retryAfterSec: 0 })
    expect(await deviceRefusedBy(w.deviceId)).toBe(turn)
    await ask(w, w.tillA)
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })

  /** The till's yes, its questions numbered as its shell numbers them; the first question is `seq`, the second the next. */
  async function numbered(w: World, till: { id: string }, seq: number): Promise<string> {
    const asked = await askNumbered(w, till, seq)
    expect(asked.answer).toBe('yes')
    const said: any = await confirmTurn(w.orgId, await w.row(till.id), { turn: asked.turn, version: V, seq: seq + 1 }, { ...w.ctx(till.id), parts: yesParts })
    expect(said.answer).toBe('yes')
    return asked.turn
  }
  const askNumbered = async (w: World, till: { id: string }, seq?: number): Promise<any> =>
    askTurn(w.orgId, await w.row(till.id), { version: V, wayBack: true, runs: '0.2.0', seq }, w.ctx(till.id))

  it('a late copy of the FIRST question frees no yes that was heard; the till\'s next one does, and one with no number as before', async () => {
    const w = await world()
    const turn = await numbered(w, w.tillA, 10)
    expect(await askNumbered(w, w.tillA, 10)).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: BUSY_AGAIN_SEC })
    expect(await deviceRefusedBy(w.deviceId)).toBe(turn)
    expect(await word(w, w.tillA, { step: 'installing', turn, version: V })).toMatchObject({ ack: true, acted: true })

    const x = await world()
    const heard = await numbered(x, x.tillA, 10)
    const next = await askNumbered(x, x.tillA, 12)
    expect(next.answer).toBe('yes')
    expect(next.turn).not.toBe(heard)
    expect(await deviceRefusedBy(x.deviceId)).toBeNull()

    const y = await world()
    await numbered(y, y.tillA, 10)
    expect((await askNumbered(y, y.tillA)).answer).toBe('yes')
    expect(await deviceRefusedBy(y.deviceId)).toBeNull()
  })

  it('a late copy frees no yes taken off its record either; past the yes\'s 2 minutes any ask does (a counter begun again)', async () => {
    const w = await world()
    const turn = await numbered(w, w.tillA, 10)
    await confirmTurn(w.orgId, await w.row(w.tillA.id), { turn, version: V, seq: 11 }, { ...w.ctx(w.tillA.id), parts: yesParts })
    expect((await rollout(w)).silentRefused).toMatchObject([{ name: turn, takenBack: true, seq: 11 }])
    expect(await askNumbered(w, w.tillA, 10)).toMatchObject({ answer: 'no', reason: 'busy' })
    expect(await deviceRefusedBy(w.deviceId)).toBe(turn)
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { 'silentRefused.0.yesAt': new Date(Date.now() - TAKE_BACK_MS - 1000) } })
    expect((await askNumbered(w, w.tillA, 1)).answer).toBe('yes')
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()

    const x = await world()
    const kept = await numbered(x, x.tillA, 10)
    await DesktopRollout.updateOne({ orgId: x.orgId, 'turn.name': kept }, { $set: { 'turn.confirmedAt': new Date(Date.now() - TAKE_BACK_MS - 1000) } })
    expect((await askNumbered(x, x.tillA, 1)).answer).toBe('yes')
  })

  it('a till revoked while its record is written by another is released all the same', async () => {
    const w = await world()
    await yes(w, w.tillA)
    // The first two writes of the release lose to another write of the record.
    const real = DesktopRollout.updateOne
    let lost = 0
    ;(DesktopRollout as any).updateOne = function (filter: any, update: any, ...rest: any[]) {
      if (lost < 2 && update?.$set?.turn === null && filter?.rev !== undefined) {
        lost++
        return (async () => {
          await real.call(DesktopRollout, { _id: filter._id }, { $inc: { rev: 1 } })
          return real.call(DesktopRollout, filter, update, ...(rest as []))
        })()
      }
      return real.call(DesktopRollout, filter, update, ...(rest as []))
    }
    try {
      await revokeDesktop(w.orgId, w.tillA.id, String(w.admin._id))
    } finally {
      ;(DesktopRollout as any).updateOne = real
    }
    expect(lost).toBe(2)
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })

  it('a shell from before the turn: it takes the turn after another till\'s yes, whose refusal stays; and its own, taken back, ends', async () => {
    const w = await world()
    const turn = await yes(w, w.tillA)
    await late(w, turn)
    expect(await legacyManifestTurn(w.orgId, await w.row(w.tillB.id), OFFER, '0.2.0')).toBe('serve')
    expect(await deviceRefusedBy(w.deviceId)).toBe(turn)
    // Another till holds the turn, but the first one runs an old shell now: its printer is open.
    expect(await legacyManifestTurn(w.orgId, await w.row(w.tillA.id), OFFER, '0.2.0')).toBe('withhold')
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()

    const x = await world()
    await late(x, await yes(x, x.tillA))
    expect(await legacyManifestTurn(x.orgId, await x.row(x.tillA.id), OFFER, '0.2.0')).toBe('serve')
    expect(await deviceRefusedBy(x.deviceId)).toBeNull()
  })

  it('a yes taken back is no ended turn: no installer ran under it, and only an ended one is named to the till', async () => {
    const w = await world()
    await late(w, await yes(w, w.tillA))
    expect((await ask(w, w.tillB)).answer).toBe('yes')
    expect((await rollout(w)).silentRefused).toHaveLength(1)
    expect(await endedTurnOf(w.orgId, await w.row(w.tillA.id))).toBeNull()
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $push: { silentRefused: { name: 'ended', desktopId: w.tillA.id, deviceIds: [w.deviceId], at: new Date(Date.now() + 1000) } } })
    expect(await endedTurnOf(w.orgId, await w.row(w.tillA.id))).toMatchObject({ reason: 'turn_ended', turn: 'ended' })
  })

  it('no device is moved onto a till whose yes was taken back while its printer may be shut', async () => {
    const w = await world()
    const turn = await yes(w, w.tillA)
    await late(w, turn)
    const other = await createTestFiscalDevice(w.org._id, w.wh._id, { deviceNumber: 'ED999002' } as any)
    const move = () => updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [w.deviceId, String(other._id)] } as any)
    expect((await captureRejection(move()) as any)?.code).toBe('till_updating')
    await word(w, w.tillA, { step: 'give_back', turn })
    expect(await captureRejection(move())).toBeFalsy()
  })

  it('a stop between the yes and `installing`: the till\'s devices stay refused until its `give_back`', async () => {
    const w = await world()
    const turn = await yes(w, w.tillA)
    await stopRollout(w.orgId, V)
    expect(await word(w, w.tillA, { step: 'installing', turn, version: V })).toMatchObject({ ack: false })
    expect(await deviceRefusedBy(w.deviceId)).toBe(turn)
    expect(await word(w, w.tillA, { step: 'give_back', turn })).toMatchObject({ ack: true, acted: false })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })

  it('another till\'s word naming the turn takes no till off the list of those that began to install', async () => {
    const w = await world()
    const turn = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn, version: V })
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { turn: null } })
    await word(w, w.tillB, { step: 'give_back', turn })
    expect((await rollout(w)).deviceTook).toMatchObject([{ turn }])
    await word(w, w.tillA, { step: 'give_back', turn })
    expect((await rollout(w)).deviceTook).toEqual([])
  })

  it('the cashier reads that the till is updating, and past its 2 minutes that it waits and who can release it, in every language', async () => {
    const w = await world()
    const turn = await yes(w, w.tillA)
    expect((await w.sell()).body).toMatchObject({ code: 'till_updating', waits: false })
    await late(w, turn)
    const waits = (await w.sell()).body
    expect(waits).toMatchObject({ code: 'till_updating', waits: true })
    expect(waits.message).toContain('Desktops page')
    // Another till takes the turn: the refusal is on the list now, and said the same.
    expect((await ask(w, w.tillB)).answer).toBe('yes')
    expect((await w.sell()).body).toMatchObject({ waits: true })
    const said = new Set<string>()
    for (const l of ['en', 'bg', 'de', 'mk']) {
      const words: any = await Bun.file(join(import.meta.dir, `../../../ui-shared/src/locales/${l}.json`)).json()
      expect(words.common.tillUpdateWaits).toContain(words.desktops.title)
      said.add(words.common.tillUpdating).add(words.common.tillUpdateWaits)
    }
    expect(said.size).toBe(8)
  })

  it('a till stuck at `installing`, or on its way back, says the same past the 2 minutes, by its device and by its token', async () => {
    const w = await world()
    const turn = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn, version: V })
    expect((await w.sell()).body).toMatchObject({ code: 'till_updating', waits: false })
    const past = { 'turn.lastWordAt': new Date(Date.now() - TAKE_BACK_MS - 1000) }
    for (const step of ['installing', 'going_back']) {
      await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { ...past, 'turn.step': step } })
      expect((await w.sell()).body).toMatchObject({ code: 'till_updating', waits: true })
      expect(await refusalWaits(w.orgId, { desktopId: w.tillA.id }, t => turnQuiet(t, Date.now()))).toBe(true)
      expect(await refusalWaits(w.orgId, { desktopId: w.tillB.id }, t => turnQuiet(t, Date.now()))).toBe(false)
    }
  })

  it('a first question answered no leaves no turn at `asked`: the second question that arrives after it seals nothing', async () => {
    const other = { offer: { version: '1.2.4', minVersion: null } }
    const w = await world()
    const asked: any = await askNumbered(w, w.tillA, 10)
    expect(await askTurn(w.orgId, await w.row(w.tillA.id), { version: V, wayBack: true, runs: '0.2.0', seq: 12 }, w.ctx(w.tillA.id, other))).toMatchObject({ reason: 'not_offered' })
    const confirm = async (x: World, turn: string): Promise<any> =>
      confirmTurn(x.orgId, await x.row(x.tillA.id), { turn, version: V, seq: 11 }, { ...x.ctx(x.tillA.id), parts: yesParts })
    expect(await confirm(w, asked.turn)).toMatchObject({ answer: 'no', reason: 'stale' })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect((await w.sell()).status).toBe(200)

    // It lands between the ask's read and its answer: the yes it sealed ends with that answer.
    const x = await world()
    const first: any = await askNumbered(x, x.tillA, 10)
    const real = DesktopRollout.findOne
    let reads = 0
    ;(DesktopRollout as any).findOne = function (...args: any[]) {
      const q = (real as any).apply(this, args)
      if (!args[0]?.['turn.desktopId'] || ++reads !== 2) return q
      return { lean: async () => { const r = await q.lean(); (DesktopRollout as any).findOne = real; expect((await confirm(x, first.turn)).answer).toBe('yes'); return r } }
    }
    try {
      expect(await askTurn(x.orgId, await x.row(x.tillA.id), { version: V, wayBack: true, runs: '0.2.0', seq: 12 }, x.ctx(x.tillA.id, other))).toMatchObject({ reason: 'not_offered' })
    } finally { (DesktopRollout as any).findOne = real }
    expect(await deviceRefusedBy(x.deviceId)).toBeNull()

    // `busy` ends nothing: the shell asks again and is given the same turn.
    const y = await world()
    const kept: any = await askNumbered(y, y.tillA, 10)
    expect((await askNumbered(y, y.tillA, 12)).turn).toBe(kept.turn)
  })

  it('the route hands on the number of BOTH questions: a late copy of the first frees no yes', async () => {
    const w = await world()
    masterRelease()
    await asMasterHome(w.org._id)
    const post = async (body: Record<string, unknown>) => (await v1('/turn', w.tillA.token, { method: 'POST', body: JSON.stringify({ version: V, runs: '0.2.0', wayBack: true, ...body }) })).json()
    const asked = await post({ step: 'ask', seq: 10 })
    expect(asked).toMatchObject({ answer: 'yes' })
    expect(await post({ step: 'confirm', turn: asked.turn, seq: 11 })).toMatchObject({ answer: 'yes' })
    expect((await rollout(w)).turn.seq).toBe(11)
    expect(await post({ step: 'ask', seq: 10 })).toMatchObject({ answer: 'no', reason: 'busy' })
    expect(await deviceRefusedBy(w.deviceId)).toBe(asked.turn)
  })

  it('a till with no printer on its shell, and a sale that prints nothing, are served after the 2 minutes as before', async () => {
    const w = await world()
    await late(w, await yes(w, w.tillB))
    expect(await tillRefusedBy(w.orgId, { desktopId: w.tillB.id })).toBeNull()
    const x = await world()
    const turn = await yes(x, x.tillA)
    await late(x, turn)
    expect(await tillRefusedBy(x.orgId, { desktopId: x.tillA.id })).toBeNull()
    expect((await ask(x, x.tillB)).answer).toBe('yes')
    expect(await tillRefusedBy(x.orgId, { desktopId: x.tillA.id })).toBeNull()
    expect(await tillRefusedBy(x.orgId, { desktopId: x.tillA.id, deviceId: x.deviceId })).not.toBeNull()
  })

  it('a yes not sealed was never said: it refuses its 2 minutes and no longer', async () => {
    const w = await world()
    const turn = await yes(w, w.tillA)
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { 'turn.sealed': false } })
    expect(await deviceRefusedBy(w.deviceId)).toBe(turn)
    await late(w, turn)
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })

  it('the word on the bridge, beside the ping: heard where the report is lost; of another till or malformed, nothing', async () => {
    const w = await world()
    const turn = await yes(w, w.tillA)
    await late(w, turn)
    const ws = await bridge(w, w.tillA)
    for (const giveBack of ['another', '', 7, 'x'.repeat(65)]) await handleMessage(ws, { type: 'ping', giveBack })
    await settle()
    expect(await deviceRefusedBy(w.deviceId)).toBe(turn)
    await handleMessage(ws, { type: 'ping', giveBack: turn })
    expect(await until(() => deviceRefusedBy(w.deviceId), v => v === null)).toBeNull()
    expect(ws.sent.filter((m: any) => m.type === 'pong')).toHaveLength(5)
    expect(ws.has('fiscal:bridge:error')).toBe(false)
    await handleClose(ws)
  })

  it('a command the shell refused for its update names that cause, and gives no advice about the line', async () => {
    const w = await world()
    // The bridge's own answer, through the hub's handler and the driver, to a sale the door let through.
    const ws = await bridge(w, w.tillA)
    let asked = 0
    ws.send = async (s: string) => {
      const msg = JSON.parse(s)
      if (msg.type !== 'fiscal:command') return
      // #1845: the sale asks again, for a shell that has not heard yet that its question is over. A yes that was said ends that at once.
      if (++asked === 5) {
        const at = new Date()
        await DesktopRollout.create({ orgId: w.orgId, version: OFFER.version, yeses: [{ name: 'said', desktopId: w.tillA.id, deviceIds: [w.deviceId], at, until: new Date(+at + 120_000) }] } as any)
      }
      void handleMessage(ws, { type: 'fiscal:response:error', commandId: msg.commandId, error: 'till_updating' })
    }
    const sold = await w.sell()
    const said = JSON.stringify(sold.body)
    expect(said).toContain(TILL_SHUT_WORDS)
    expect(said).not.toContain('115200')
    expect(asked).toBeGreaterThanOrEqual(5)
    await handleClose(ws)
  })

  it('#1845: a shell that opens a moment later has the same command again, over its bridge, and the receipt prints once', async () => {
    const w = await world()
    const ws = await bridge(w, w.tillA)
    const printer = new EltradeSimulator()
    let asked = 0
    ws.send = (s: string) => {
      const msg = JSON.parse(s)
      if (msg.type !== 'fiscal:command') return
      if (++asked <= 4) return void handleMessage(ws, { type: 'fiscal:response:error', commandId: msg.commandId, error: 'till_updating' })
      void printer.exchange(Buffer.from(msg.frame, 'base64')).then((answer: any) => handleMessage(ws, { type: 'fiscal:response', commandId: msg.commandId, frame: Buffer.from(answer).toString('base64') }))
    }
    const sold = await w.sell()
    expect([sold.status, sold.body.receiptError, printer.executed.filter(c => c.cmd === 0x38).length]).toEqual([200, undefined, 1])
    await handleClose(ws)
  })

  // ── #1541 ──
  const installing = async (w: World, till: { id: string }): Promise<string> => {
    const turn = await yes(w, till)
    expect(await word(w, till, { step: 'installing', turn, version: V })).toMatchObject({ ack: true })
    return turn
  }
  const quiet = (w: World, turn: string) => DesktopRollout.updateOne({ orgId: w.orgId, 'turn.name': turn }, {
    $set: { 'turn.lastWordAt': new Date(Date.now() - END_TURN_AFTER_MS - 1000), 'deviceTook.0.at': new Date(Date.now() - 40 * 60_000) },
  })

  it('given back after `installing`: the next till with a device goes, and so does this one', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    const turn = await installing(w, w.tillA)
    await word(w, w.tillA, { step: 'give_back', turn })
    expect((await ask(w, c)).answer).toBe('yes')
  })

  it('ended by an admin: with the till heard since on the version before, no proof; not heard, it is asked for', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    const turn = await installing(w, w.tillA)
    await quiet(w, turn)
    await endTillTurn(w.orgId, w.tillA.id)
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { lastSeenAt: new Date(Date.now() - 39 * 60_000) } })
    expect(await ask(w, c)).toMatchObject({ reason: 'printer_unproven' })
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { lastSeenAt: new Date() } })
    expect((await ask(w, c)).answer).toBe('yes')
  })

  it('ended by an admin, then its word: `give_back` asks for no proof, `started` does, whatever its row says after', async () => {
    for (const [step, answer] of [['give_back', 'yes'], ['started', 'no']] as const) {
      const w = await world()
      const c = await deviceTillC(w)
      const turn = await installing(w, w.tillA)
      await quiet(w, turn)
      await endTillTurn(w.orgId, w.tillA.id)
      await Desktop.updateOne({ _id: w.tillA.id }, { $set: { lastSeenAt: new Date(step === 'started' ? Date.now() : 0) } })
      await word(w, w.tillA, { step, turn, version: V })
      expect((await ask(w, c)).answer).toBe(answer)
    }
  })

  it('a revoked till that never ran the version leaves no proof; an install whose last word was lost does (its row runs it)', async () => {
    for (const [runs, answer] of [['0.2.0', 'yes'], [V, 'no']] as const) {
      const w = await world()
      const c = await deviceTillC(w)
      const turn = await installing(w, w.tillA)
      await quiet(w, turn)
      await endTillTurn(w.orgId, w.tillA.id)
      await Desktop.updateOne({ _id: w.tillA.id }, { $set: { appVersion: runs, lastSeenAt: new Date(0) } })
      await revokeDesktop(w.orgId, w.tillA.id, String(w.admin._id))
      expect((await ask(w, c)).answer).toBe(answer)
    }
  })

  it('a till that ran it and failed asks for the proof until *Release again* and its own report of the version before (#1672)', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    const turn = await installing(w, w.tillA)
    await word(w, w.tillA, { step: 'started', turn, version: V })
    await word(w, w.tillA, { step: 'verdict', turn, version: V, verdict: 'back' })
    // Released by a hub from before #1672, which keeps nothing of it: as it was.
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { state: 'open', failed: [] } })
    expect(await ask(w, c)).toMatchObject({ reason: 'printer_unproven' })
    // Until #1672 the proof was asked for after *Release again* too, for ever: the till that went back can give none.
    await releaseAgain(w.orgId, V)
    await newFirst(w, c)
  })

  it('a rollout stuck before this update frees itself; one that a till with a device passed does not', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    const at = new Date()
    await DesktopRollout.create({ orgId: w.orgId, version: V, deviceTillTook: true, passed: [{ desktopId: w.tillB.id, turn: 'b', at }] })
    expect((await ask(w, c)).answer).toBe('yes')
    await DesktopRollout.updateOne({ orgId: w.orgId }, { $set: { turn: null }, $push: { passed: { desktopId: w.tillA.id, turn: 'a', at } } })
    expect(await ask(w, c)).toMatchObject({ reason: 'printer_unproven' })
  })
})

describe('the Desktops page\'s routes', () => {
  it('the rollout, Stop, Release again, Go on without it, the first till: an admin\'s, never a seller\'s', async () => {
    const w = await world()
    config.desktop.releaseVersion = '1.2.3'
    const t = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn: t, version: '1.2.3' })
    const call = (path: string, token: string, method = 'POST', body?: unknown) => app.handle(new Request(`http://localhost/api/org/${w.orgId}/desktops/rollout${path}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    }))
    expect((await call('', w.sellerToken, 'GET')).status).toBe(403)
    const view = await (await call('', w.adminToken, 'GET')).json()
    expect(view.offered).toBe('1.2.3')
    expect(view.rollouts[0]).toMatchObject({ version: '1.2.3', state: 'open', turn: { desktopId: w.tillA.id, step: 'installing', refusing: true, silent: false } })
    expect((await call('/1.2.3/stop', w.sellerToken)).status).toBe(403)
    expect((await call('/1.2.3/stop', w.adminToken)).status).toBe(200)
    expect((await rollout(w)).state).toBe('stopped')
    expect((await call('/1.2.3/release', w.adminToken, 'POST', { rev: (await rollout(w)).rev })).status).toBe(200)
    expect((await rollout(w)).state).toBe('open')
    // Go on without it, while the holder was heard from within 15 minutes of its install: refused (mend 2, F2).
    expect((await w.sell()).status).toBe(409)
    const early = await call('/1.2.3/go-on', w.adminToken)
    expect(early.status).toBe(409)
    expect((await early.json()).code).toBe('holder_not_silent')
    expect((await rollout(w)).turn).toMatchObject({ name: t, step: 'installing' })
    // Silent past the 15 minutes: the turn passes on, and the silent till's printing stays refused (N3).
    await DesktopRollout.updateOne({ orgId: w.orgId, 'turn.name': t }, { $set: { 'turn.installingAt': new Date(Date.now() - SILENT_AFTER_INSTALL_MS - 1000) } })
    // Still heard from on the version it installs from (mend 3, F2): not silent, whatever the time since its install.
    expect((await call('/1.2.3/go-on', w.adminToken)).status).toBe(409)
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { lastSeenAt: new Date(Date.now() - HEARD_MS - 1000) } })
    expect((await call('/1.2.3/go-on', w.adminToken)).status).toBe(200)
    expect((await rollout(w)).turn).toBeNull()
    expect((await w.sell()).status).toBe(409)
    expect((await (await call('', w.adminToken, 'GET')).json()).rollouts[0].silentRefused).toEqual([w.tillA.id])
    // Until it speaks again: its `started`, of the turn that passed on, is acknowledged and acted on in nothing.
    expect(await word(w, w.tillA, { step: 'started', turn: t, version: '1.2.3' })).toMatchObject({ ack: true, acted: false })
    expect((await w.sell()).status).toBe(200)
    expect((await call('/1.2.3/first', w.adminToken, 'POST', { desktopId: w.tillB.id })).status).toBe(200)
    expect(String((await rollout(w)).firstTillId)).toBe(w.tillB.id)
    expect((await call('/9.9.9/stop', w.adminToken)).status).toBe(404)
  })

  it('#1507: an org\'s own server shows no card for an offer without a record, and says that it is not the cloud', async () => {
    const w = await world()
    masterRelease()
    await asMasterHome(w.org._id)
    const read = async () => (await app.handle(new Request(`http://localhost/api/org/${w.orgId}/desktops/rollout`, { headers: { authorization: `Bearer ${w.adminToken}` } }))).json() as any
    // Two active tills run 0.2.0: on the cloud this is the card (`rollout-stop-button.flow.test.ts`).
    expect(await read()).toEqual({ offered: '1.2.3', cloud: false, rollouts: [] })
  })
})

describe('the rollout\'s record and the gate\'s answer', () => {
  it('declares what replicates: node-local, written only on the shop\'s home', () => {
    expect(REPLICATION_META.DesktopRollout?.class).toBe('N')
  })

  it('a yes with no turn counts as a till that holds the turn; free, it holds nothing', async () => {
    const w = await world()
    expect(await tillTurnForGate()).toEqual({ held: false, installSince: null, installSecsAgo: null })
    const at = new Date(Date.now() - 60_000)
    await DesktopRollout.create({ orgId: w.org._id, version: '1.2.3', yeses: [{ name: 'per-machine', desktopId: w.tillB.id, deviceIds: [w.deviceId], at, until: NO_END }] })
    const gate = await tillTurnForGate()
    expect(gate.held).toBe(true)
    expect(gate.installSince).toBe(at.toISOString())
    // It refuses the device it names too.
    expect((await w.sell()).status).toBe(409)
  })
})

/** Go on without it, as the route calls it: the refusal it throws, or null. */
const goOn = async (w: World, version: string, now: number): Promise<RolloutError | null> => {
  const e = await captureRejection(goOnWithout(w.orgId, version, now))
  return e instanceof RolloutError ? e : (e ? Promise.reject(e) : null)
}

describe('mend 2: one turn per org, whatever its version (F1)', () => {
  it('a version that changes mid-rollout opens no second turn: ask, the legacy manifest and the cloud at its start all wait', async () => {
    const w = await world()
    const t0 = Date.now()
    const a = await yes(w, w.tillA, '1.2.3', t0)
    expect(await word(w, w.tillA, { step: 'installing', turn: a, version: '1.2.3' }, t0)).toMatchObject({ ack: true })
    // The hub now offers 1.2.4: till B asks for it while A installs 1.2.3.
    const b = await w.row(w.tillB.id)
    const offer = { version: '1.2.4', minVersion: null }
    const asked: any = await askTurn(w.orgId, b, { version: '1.2.4', wayBack: true }, w.ctx(w.tillB.id, { offer, now: t0 + 1000 }))
    expect(asked).toMatchObject({ answer: 'no', reason: 'turn_held', holder: w.tillA.id })
    expect(await legacyManifestTurn(w.orgId, b, offer, '0.2.0', t0 + 1000)).toBe('withhold')
    const cloud: any = await askTurn(w.orgId, b, { version: '1.2.4', wayBack: true, atStart: true }, w.ctx(w.tillB.id, { offer, cloud: true, now: t0 + 1000 }))
    expect(cloud).toMatchObject({ answer: 'no', reason: 'turn_held' })
    expect(await DesktopRollout.countDocuments({ orgId: w.orgId, 'turn.name': { $exists: true } })).toBe(1)
    // The page shows the turn held although its version is no longer the one offered, nor among the newest three.
    for (const v of ['1.2.5', '1.2.6']) await DesktopRollout.create({ orgId: w.org._id, version: v })
    const views = await rolloutsOf(w.orgId, t0 + 1000)
    expect(views.find(v => v.version === '1.2.3')?.turn).toMatchObject({ desktopId: w.tillA.id, step: 'installing' })
    // A's verdict frees the turn, and B is told: it takes 1.2.4.
    await word(w, w.tillA, { step: 'started', turn: a, version: '1.2.3' }, t0 + 2000)
    expect(await word(w, w.tillA, { step: 'verdict', turn: a, version: '1.2.3', verdict: 'passed', printerAnswered: true }, t0 + 3000)).toMatchObject({ acted: true, notify: [w.tillB.id] })
    expect(((await askTurn(w.orgId, b, { version: '1.2.4', wayBack: true }, w.ctx(w.tillB.id, { offer, now: t0 + 4000 }))) as any).answer).toBe('yes')
  })

  it('a turn of another version read free is cleared before the next is taken; two takes of two versions at once: one wins', async () => {
    const w = await world()
    const t0 = Date.now()
    await yes(w, w.tillA, '1.2.3', t0)
    const b = await w.row(w.tillB.id)
    const offer = { version: '1.2.4', minVersion: null }
    // A said nothing for 2 minutes: its turn of 1.2.3 is free, and B's ask for 1.2.4 clears it.
    const later: any = await askTurn(w.orgId, b, { version: '1.2.4', wayBack: true }, w.ctx(w.tillB.id, { offer, now: t0 + TAKE_BACK_MS + 1000 }))
    expect(later.answer).toBe('yes')
    expect((await rollout(w, '1.2.3')).turn).toBeNull()
    expect((await rollout(w, '1.2.4')).turn).toMatchObject({ name: later.turn })

    const w2 = await world()
    const free = { sells: async () => ({ sells: false, why: [] } as any) }
    const [x, y]: any[] = await Promise.all([
      askTurn(w2.orgId, await w2.row(w2.tillA.id), { version: '1.2.3', wayBack: true }, w2.ctx(w2.tillA.id, { ...free, offer: { version: '1.2.3', minVersion: null } })),
      askTurn(w2.orgId, await w2.row(w2.tillB.id), { version: '1.2.4', wayBack: true }, w2.ctx(w2.tillB.id, { ...free, offer: { version: '1.2.4', minVersion: null } })),
    ])
    expect([x.answer, y.answer].sort()).toEqual(['no', 'yes'])
    expect(await DesktopRollout.countDocuments({ orgId: w2.orgId, 'turn.name': { $exists: true } })).toBe(1)
    // The database itself keeps one turn per org: a second record that keeps one is refused.
    const now = new Date()
    const second = await captureRejection(DesktopRollout.create({
      orgId: w2.org._id, version: '1.2.9', turn: { name: 'another', desktopId: w2.tillB.id, since: now, step: 'asked', lastWordAt: now, refusing: false, deviceIds: [] },
    }))
    expect((second as { code?: number })?.code).toBe(11000)
    // A record whose turn is null is no turn: any number of them.
    await DesktopRollout.create({ orgId: w2.org._id, version: '1.2.8' })
  })
})

describe('mend 2: Go on without it only for a silent holder (F2), and the silent till stays refused (N3)', () => {
  it('refused while the holder is heard from; past 15 minutes from its install the turn passes on, and its devices stay refused until it speaks', async () => {
    const w = await world()
    const t0 = Date.now()
    const a = await yes(w, w.tillA, '1.2.3', t0)
    await word(w, w.tillA, { step: 'installing', turn: a, version: '1.2.3' }, t0)
    // Right after `installing`, and just inside the 15 minutes: refused, and the turn stays A's.
    expect((await goOn(w, '1.2.3', t0 + 1000))?.code).toBe('holder_not_silent')
    expect((await goOn(w, '1.2.3', t0 + SILENT_AFTER_INSTALL_MS - 1000))?.statusCode).toBe(409)
    expect(((await askTurn(w.orgId, await w.row(w.tillB.id), { version: '1.2.3', wayBack: true }, w.ctx(w.tillB.id, { now: t0 + 2000 }))) as any).reason).toBe('turn_held')
    expect(SILENT_AFTER_INSTALL_MS).toBe(15 * 60_000)
    // Silent: the turn passes on.
    const at = t0 + SILENT_AFTER_INSTALL_MS + 1000
    expect(await goOn(w, '1.2.3', at)).toBeNull()
    const r = await rollout(w)
    expect(r.turn).toBeNull()
    expect(r.silentRefused.map((x: any) => [String(x.desktopId), x.name, x.deviceIds])).toEqual([[w.tillA.id, a, [w.deviceId]]])
    expect(((await askTurn(w.orgId, await w.row(w.tillB.id), { version: '1.2.3', wayBack: true }, w.ctx(w.tillB.id, { now: at }))) as any).answer).toBe('yes')
    // Its devices stay refused, at the door and at the device's turn.
    expect((await w.sell()).status).toBe(409)
    expect(await captureRejection(deviceTurn(w.deviceId, async () => 1))).toBeInstanceOf(DeviceUpdatingError)
    // Its late `installing` is no speaking again: not acknowledged, and still refused.
    expect(await word(w, w.tillA, { step: 'installing', turn: a, version: '1.2.3' })).toMatchObject({ ack: false })
    expect((await w.sell()).status).toBe(409)
    // Its turn given back is: acknowledged, nothing of the rollout changes, and it prints again.
    expect(await word(w, w.tillA, { step: 'give_back', turn: a })).toMatchObject({ ack: true, acted: false })
    expect((await w.sell()).status).toBe(200)
    expect((await rollout(w)).silentRefused).toEqual([])
  })

  it('the write wins only on the turn read: a turn that moved on to another till is never ended by a stale page', async () => {
    const w = await world()
    const t0 = Date.now()
    const a = await yes(w, w.tillA, '1.2.3', t0)
    await word(w, w.tillA, { step: 'installing', turn: a, version: '1.2.3' }, t0)
    await DesktopRollout.updateOne({ orgId: w.orgId, 'turn.name': a }, { $set: { 'turn.installingAt': new Date(t0 - SILENT_AFTER_INSTALL_MS - 1000) } })
    // The page read A silent; meanwhile A gave its turn back and B took one, now installing.
    const asRead = await rollout(w)
    await word(w, w.tillA, { step: 'give_back', turn: a })
    const b = await yes(w, w.tillB, '1.2.3', t0)
    await word(w, w.tillB, { step: 'installing', turn: b, version: '1.2.3' }, t0)
    await DesktopRollout.updateOne({ orgId: w.orgId, 'turn.name': b }, { $set: { 'turn.installingAt': new Date(t0 - SILENT_AFTER_INSTALL_MS - 1000) } })
    // Neither till heard from since (mend 3, F2): the page's read stands on time alone.
    await Desktop.updateMany({ orgId: w.orgId }, { $set: { lastSeenAt: new Date(t0 - 2 * HEARD_MS) } })
    const e = await captureRejection(goOnFrom(asRead, t0 + 1000))
    expect(e).toBeInstanceOf(RolloutError)
    expect((e as RolloutError).code).toBe('turn_changed')
    expect((await rollout(w)).turn).toMatchObject({ name: b, step: 'installing' })
  })

  it('a holder stuck at `started` is silent 15 minutes after it (F4), and Go on without it reaches it', async () => {
    const w = await world()
    const t0 = Date.now()
    const a = await yes(w, w.tillA, '1.2.3', t0)
    await word(w, w.tillA, { step: 'installing', turn: a, version: '1.2.3' }, t0)
    await word(w, w.tillA, { step: 'started', turn: a, version: '1.2.3' }, t0 + 60_000)
    expect((await goOn(w, '1.2.3', t0 + 60_000 + SILENT_AFTER_INSTALL_MS - 1000))?.code).toBe('holder_not_silent')
    expect((await rolloutsOf(w.orgId, t0 + 60_000 + SILENT_AFTER_INSTALL_MS + 1000))[0].turn?.silent).toBe(true)
    expect(await goOn(w, '1.2.3', t0 + 60_000 + SILENT_AFTER_INSTALL_MS + 1000)).toBeNull()
    // Its printing was no longer refused at `started`: nothing stays refused.
    expect((await rollout(w)).silentRefused).toEqual([])
    expect((await w.sell()).status).toBe(200)
  })
})

describe('mend 2: a shell from before the turn (F3, F4)', () => {
  it('the gate: its turn at `asked` has begun nothing, so the gate stays shut for the hold; once it reports, timed from that report', async () => {
    const w = await world()
    const t0 = Date.now()
    expect(await legacyManifestTurn(w.orgId, await w.row(w.tillA.id), OFFER, '0.2.0', t0)).toBe('serve')
    // 16 minutes on, inside the 20 of its hold: still held, its install not begun (the gate stays shut).
    expect(await tillTurnForGate(t0 + 16 * 60_000)).toEqual({ held: true, installSince: null, installSecsAgo: null })
    // Its hold run out: free.
    expect((await tillTurnForGate(t0 + LEGACY_HOLD_MS + 1000)).held).toBe(false)
    // Reported the version (no count): timed from that report.
    const t1 = t0 + 10 * 60_000
    await noteReportedVersion(w.orgId, w.tillA.id, OFFER.version, t1)
    expect(await tillTurnForGate(t1 + 60_000)).toEqual({ held: true, installSince: new Date(t1).toISOString(), installSecsAgo: 60 })
  })

  it('its report of the version ends no turn (FR-20.128): held 5 minutes for the version\'s own check, then passed, and the next till goes', async () => {
    const w = await world()
    const t0 = Date.now()
    expect(await legacyManifestTurn(w.orgId, await w.row(w.tillA.id), OFFER, '0.2.0', t0)).toBe('serve')
    await noteReportedVersion(w.orgId, w.tillA.id, OFFER.version, t0 + 60_000)
    expect((await rollout(w)).turn).toMatchObject({ legacy: true, step: 'started' })
    const next = async (at: number) => legacyManifestTurn(w.orgId, await w.row(w.tillB.id), OFFER, '0.2.0', at)
    expect(await next(t0 + 60_000 + LEGACY_PASS_MS - 1)).toBe('withhold')
    expect(await next(t0 + 60_000 + LEGACY_PASS_MS)).toBe('serve')
    expect((await rollout(w)).passed.map((p: any) => String(p.desktopId))).toEqual([w.tillA.id])
  })
})

describe('mend 2: the shell builder\'s questions, as ruled', () => {
  it('`back` from `installing` (a crash loop\'s way back that never reached `started`) or from `started`: recorded, the turn ends, the rollout stops', async () => {
    for (const startedFirst of [false, true]) {
      const w = await world()
      const t0 = Date.now()
      const a = await yes(w, w.tillA, '1.2.3', t0)
      await word(w, w.tillA, { step: 'installing', turn: a, version: '1.2.3' }, t0)
      if (startedFirst) await word(w, w.tillA, { step: 'started', turn: a, version: '1.2.3' }, t0 + 1000)
      expect((await w.sell()).status).toBe(startedFirst ? 200 : 409)
      expect(await word(w, w.tillA, { step: 'verdict', turn: a, version: '1.2.3', verdict: 'back', reason: 'rolled_back' }, t0 + 2000)).toMatchObject({ ack: true, acted: true })
      const r = await rollout(w)
      expect(r.turn).toBeNull()
      expect(r).toMatchObject({ state: 'stopped', stoppedBy: 'failure', stopReason: 'rolled_back' })
      expect(r.failed.map((f: any) => [String(f.desktopId), f.turn])).toEqual([[w.tillA.id, a]])
      expect(r.verdicts.map((v: any) => [v.turn, v.verdict])).toEqual([[a, 'back']])
      // Its printing is refused no more, and no other till takes the version.
      expect((await w.sell()).status).toBe(200)
      expect(((await askTurn(w.orgId, await w.row(w.tillB.id), { version: '1.2.3', wayBack: true }, w.ctx(w.tillB.id, { now: t0 + 3000 }))) as any).reason).toBe('stopped')
    }
  })

  it('`passed` without `printerAnswered` ends the turn; no printer is counted as answered', async () => {
    const w = await world()
    const a = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn: a, version: '1.2.3' })
    await word(w, w.tillA, { step: 'started', turn: a, version: '1.2.3' })
    expect(await word(w, w.tillA, { step: 'verdict', turn: a, version: '1.2.3', verdict: 'passed' })).toMatchObject({ acted: true })
    expect(await rollout(w)).toMatchObject({ turn: null, printerAnswered: false, deviceTillTook: true })
  })

  it('the turn\'s notice says `by: turn`, and never overwrites an admin\'s request still being delivered', async () => {
    const w = await world()
    const at = new Date()
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { updateRequestedAt: new Date(at.getTime() - 10_000), updateRequestedBy: 'admin' } })
    await markUpdateRequested(w.orgId, [w.tillA.id, w.tillB.id], at)
    expect((await w.row(w.tillA.id)).updateRequestedBy).toBe('admin')
    expect(await w.row(w.tillB.id)).toMatchObject({ updateRequestedAt: at, updateRequestedBy: 'turn' })
    // An admin's request past its delivery is no longer kept over a notice.
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { updateRequestedAt: new Date(at.getTime() - 5 * 60_000) } })
    await markUpdateRequested(w.orgId, [w.tillA.id], at)
    expect((await w.row(w.tillA.id)).updateRequestedBy).toBe('turn')
  })
})

/** The first question, then the second with its own parts and clock: the confirm's answer. */
async function confirmWith(w: World, parts: YesParts, clock: () => number, now = Date.now()): Promise<{ turn: string; answer: any }> {
  const desktop = await w.row(w.tillA.id)
  const ctx = w.ctx(w.tillA.id, { now })
  const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, ctx)
  expect(asked.answer).toBe('yes')
  return { turn: asked.turn, answer: await confirmTurn(w.orgId, desktop, { turn: asked.turn, version: OFFER.version }, { ...ctx, parts, clock }) }
}

describe('mend 3, F1: the yes is kept while every part of it is alive, or it is no yes', () => {
  it('the budget is well inside a part\'s life', () => {
    expect(YES_PART_MS).toBe(15_000)
    expect(YES_BUDGET_MS).toBeLessThanOrEqual(YES_PART_MS - 5_000)
  })

  it('a slow second device: no yes (`busy`), the turn ends, the parts are back, and a sale on device 1 afterwards is in no yes', async () => {
    const w = await world()
    let at = 0
    const slow: YesParts = {
      // Device 1's part is given here, for real; the second device's reads and hop take the whole budget.
      give: async (orgId, ids, name, left) => {
        const one = await yesParts.give(orgId, ids, name, left)
        at += YES_BUDGET_MS + 1
        return one
      },
      takeBack: yesParts.takeBack,
    }
    const { answer } = await confirmWith(w, slow, () => at)
    expect(answer).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: 0 })
    expect((await rollout(w)).turn).toBeNull()
    expect(yesPartHolds(w.deviceId)).toBe(false)
    expect(await tillRefusedBy(w.orgId, { deviceId: w.deviceId, desktopId: w.tillA.id })).toBeNull()
    expect((await w.sell()).status).toBe(200)
  })

  it('a slow write: kept after the budget, the turn is ended on its own name, and no yes is said', async () => {
    const w = await world()
    let at = 0
    const original = DesktopRollout.updateOne
    let slowed = false
    ;(DesktopRollout as any).updateOne = function (this: unknown, ...args: any[]) {
      const q = (original as any).apply(DesktopRollout, args)
      const update = args[1]?.$set ?? {}
      if (!slowed && update['turn.step'] === 'confirmed') {
        slowed = true
        const exec = q.exec.bind(q)
        // The write comes back after the budget: a part may have run out before the record kept the yes.
        q.exec = async (...a: any[]) => { const res = await exec(...a); at += YES_BUDGET_MS + 1; return res }
      }
      return q
    }
    try {
      const { answer } = await confirmWith(w, yesParts, () => at)
      expect(slowed).toBe(true)
      expect(answer).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: 0 })
    } finally {
      ;(DesktopRollout as any).updateOne = original
    }
    expect((await rollout(w)).turn).toBeNull()
    expect(yesPartHolds(w.deviceId)).toBe(false)
    expect((await w.sell()).status).toBe(200)
  })

  it('the yes is said only once sealed: a confirm that meets a kept yes, sealed or not, ends it, and installing needs the seal', async () => {
    const w = await world()
    const desktop = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    // Another confirm of this turn kept its yes, and has not yet found its budget unspent.
    await DesktopRollout.updateOne({ orgId: w.orgId, 'turn.name': asked.turn }, { $set: { 'turn.step': 'confirmed', 'turn.refusing': true, 'turn.confirmId': 'other', 'turn.sealed': false } })
    expect(await word(w, w.tillA, { step: 'installing', turn: asked.turn, version: OFFER.version })).toMatchObject({ ack: false })
    const again: any = await confirmTurn(w.orgId, desktop, { turn: asked.turn, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts })
    expect(again).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: 0 })
    expect((await rollout(w)).turn).toBeNull()
    // Sealed: a confirm repeated is never answered yes again (#1427 mend 1): the yes is ended, and the till asks again.
    const t = await yes(w, w.tillA)
    expect((await rollout(w)).turn).toMatchObject({ name: t, step: 'confirmed', sealed: true })
    expect(await confirmTurn(w.orgId, desktop, { turn: t, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts }))
      .toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: 0 })
    expect((await rollout(w)).turn).toBeNull()
    // #1540: its shell may have heard it: refused until its word or its next ask.
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
  })

  it('two confirms of one turn at once: one yes at most, a turn left is sealed, and one confirm\'s part is never given back by the other', async () => {
    const w = await world()
    const desktop = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    const both: any[] = await Promise.all([0, 1].map(() => confirmTurn(w.orgId, desktop, { turn: asked.turn, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts })))
    const r = await rollout(w)
    // #1427 mend 1: a yes already kept is never said again: one yes at most, and a turn left is sealed. A yes whose turn
    // the other ended meanwhile is acted on in nothing: the installer starts only on `installing`'s ack.
    expect(both.filter(a => a.answer === 'yes').length).toBeLessThanOrEqual(1)
    if (r.turn) expect(r.turn).toMatchObject({ step: 'confirmed', sealed: true, refusing: true })
    expect((await word(w, w.tillA, { step: 'installing', turn: asked.turn, version: OFFER.version })).ack).toBe(!!r.turn)
    // In the device's process: two parts of one device, each given back only by its own confirm.
    expect(giveYesPart(w.deviceId, 'confirm-a', false)).toBe(true)
    expect(giveYesPart(w.deviceId, 'confirm-b', false)).toBe(true)
    takeYesPartBack(w.deviceId, 'confirm-b')
    expect(yesPartHolds(w.deviceId)).toBe(true)
    takeYesPartBack(w.deviceId, 'confirm-a')
    expect(yesPartHolds(w.deviceId)).toBe(false)
  })
})

describe('mend 3, F2: a holder still heard from on the version it installs from is not silent', () => {
  it('heard at 15.5 minutes on its old version: Go on without it refused; heard on the new one without `started` (row 88): allowed', async () => {
    const w = await world()
    const t0 = Date.now()
    const a = await yes(w, w.tillA, '1.2.3', t0)
    await word(w, w.tillA, { step: 'installing', turn: a, version: '1.2.3' }, t0)
    expect((await rollout(w)).turn.from).toBe('0.2.0')
    // Its shell still reports on 0.2.0, the version it installs from.
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { lastSeenAt: new Date(t0 + 15.5 * 60_000), appVersion: '0.2.0' } })
    const at = t0 + 16 * 60_000
    const refused = await goOn(w, '1.2.3', at)
    expect(refused?.code).toBe('holder_not_silent')
    expect(refused?.message).toContain('90 seconds')
    expect((await rolloutsOf(w.orgId, at))[0].turn?.silent).toBe(false)
    expect(((await askTurn(w.orgId, await w.row(w.tillB.id), { version: '1.2.3', wayBack: true }, w.ctx(w.tillB.id, { now: at }))) as any).reason).toBe('turn_held')
    // Past the 90 seconds: silent.
    expect((await rolloutsOf(w.orgId, t0 + 15.5 * 60_000 + HEARD_MS + 1000))[0].turn?.silent).toBe(true)
    // Heard on the new version, and it never said `started`: it cannot reach its server's check (row 88): silent.
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { lastSeenAt: new Date(at), appVersion: '1.2.3' } })
    expect((await rolloutsOf(w.orgId, at))[0].turn?.silent).toBe(true)
    expect(await goOn(w, '1.2.3', at)).toBeNull()
    expect(((await askTurn(w.orgId, await w.row(w.tillB.id), { version: '1.2.3', wayBack: true }, w.ctx(w.tillB.id, { now: at }))) as any).answer).toBe('yes')
  })
})

describe('mend 3, F3: a till gone on without prints again once it demonstrably works', () => {
  /** A's turn of 1.2.3 gone on without while its printing was refused: its devices stay refused. */
  async function goneOnWithout(w: World, t0: number): Promise<string> {
    const a = await yes(w, w.tillA, '1.2.3', t0)
    await word(w, w.tillA, { step: 'installing', turn: a, version: '1.2.3' }, t0)
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { lastSeenAt: new Date(t0 - 2 * HEARD_MS) } })
    expect(await goOn(w, '1.2.3', t0 + SILENT_AFTER_INSTALL_MS + 1000)).toBeNull()
    expect((await w.sell()).status).toBe(409)
    return a
  }

  it('no later turn while it is kept (#1434 mend 4): its ask is `turn_ended`; its word naming that turn frees it, then a later turn prints after its `started`', async () => {
    const w = await world()
    const t0 = Date.now()
    const a = await goneOnWithout(w, t0)
    const t1 = t0 + 20 * 60_000
    const ctx124 = w.ctx(w.tillA.id, { offer: { version: '1.2.4', minVersion: null }, now: t1 })
    expect(await askTurn(w.orgId, await w.row(w.tillA.id), { version: '1.2.4', wayBack: true, runs: '1.2.3' }, ctx124))
      .toEqual({ answer: 'no', reason: 'turn_ended', turn: a, version: '1.2.3', retryAfterSec: BUSY_AGAIN_SEC })
    // A shell from before the turn on that till gets no hold either.
    expect(await legacyManifestTurn(w.orgId, await w.row(w.tillA.id), { version: '1.2.4', minVersion: null }, '1.2.3', t1)).toBe('withhold')
    // Its `installing` naming the ended turn frees nothing; its `verdict: back` naming it does (acted on in nothing).
    expect(await word(w, w.tillA, { step: 'installing', turn: a, version: '1.2.3' }, t1)).toMatchObject({ ack: false, acted: false })
    expect(await deviceRefusedBy(w.deviceId, t1)).toBe(a)
    expect(await word(w, w.tillA, { step: 'verdict', verdict: 'back', turn: a, version: '1.2.3' }, t1)).toMatchObject({ ack: true, acted: false })
    expect((await rollout(w, '1.2.3')).silentRefused).toEqual([])
    const later = await yes(w, w.tillA, '1.2.4', t1)
    expect(await word(w, w.tillA, { step: 'installing', turn: later, version: '1.2.4' }, t1)).toMatchObject({ ack: true, acted: true })
    expect(await word(w, w.tillA, { step: 'started', turn: later, version: '1.2.4' }, t1 + 60_000)).toMatchObject({ acted: true })
    expect(await word(w, w.tillA, { step: 'verdict', verdict: 'passed', printerAnswered: true, turn: later, version: '1.2.4' }, t1 + 120_000)).toMatchObject({ acted: true })
    const days = t1 + 3 * 24 * 60 * 60_000
    expect(await deviceRefusedBy(w.deviceId, days)).toBeNull()
    expect(await tillRefusedBy(w.orgId, { desktopId: w.tillA.id }, days)).toBeNull()
    expect((await w.sell()).status).toBe(200)
  })

  it('revoking the till, or moving its device off it, releases the refusal; the page shows the record that keeps one', async () => {
    const w = await world()
    const t0 = Date.now()
    await goneOnWithout(w, t0)
    // The record is shown whatever its age: three newer versions since.
    for (const v of ['1.2.5', '1.2.6', '1.2.7']) await DesktopRollout.create({ orgId: w.org._id, version: v })
    expect((await rolloutsOf(w.orgId)).find(v => v.version === '1.2.3')?.silentRefused).toEqual([w.tillA.id])
    // The device moved off A to B: it prints again; A's own token stays refused until A speaks, or is released.
    await updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [] })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect((await w.sell()).status).toBe(200)
    expect(await tillRefusedBy(w.orgId, { desktopId: w.tillA.id })).not.toBeNull()
    await revokeDesktop(w.orgId, w.tillA.id, String(w.admin._id), 'retired')
    expect(await tillRefusedBy(w.orgId, { desktopId: w.tillA.id })).toBeNull()
    expect((await rollout(w, '1.2.3')).silentRefused).toEqual([])
  })

  it('"release its devices" on the Desktops page: an admin\'s, guarded, in our own words, audited', async () => {
    const w = await world()
    const t0 = Date.now()
    await goneOnWithout(w, t0)
    const release = (token: string, id = w.tillA.id) => app.handle(new Request(`http://localhost/api/org/${w.orgId}/desktops/rollout/tills/${id}/release-devices`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}',
    }))
    expect((await release(w.sellerToken)).status).toBe(403)
    const done = await release(w.adminToken)
    expect(done.status).toBe(200)
    expect(await done.json()).toMatchObject({ ok: true, versions: ['1.2.3'] })
    expect((await w.sell()).status).toBe(200)
    const again = await release(w.adminToken)
    expect(again.status).toBe(409)
    expect(await again.json()).toMatchObject({ code: 'nothing_refused' })
    expect((await release(w.adminToken, '0123456789abcdef01234567')).status).toBe(404)
    await new Promise(r => setTimeout(r, 100))
    expect(await AuditLog.countDocuments({ orgId: w.orgId, entityType: 'desktop', entityId: new (Desktop as any).base.Types.ObjectId(w.tillA.id), 'changes.field': 'silentRefused' })).toBe(1)
  })
})

describe('mend 3, F4: a way back counts as an install', () => {
  it('at `failed` the gate and the silence run from the verdict that failed, never from the install (at `going_back` from the way back\'s yes, #1434 mend 2)', async () => {
    const w = await world()
    const t0 = Date.now() - 16 * 60_000
    const a = await yes(w, w.tillA, '1.2.3', t0)
    await word(w, w.tillA, { step: 'installing', turn: a, version: '1.2.3' }, t0)
    await word(w, w.tillA, { step: 'started', turn: a, version: '1.2.3' }, t0 + 60_000)
    const failedAt = t0 + 14 * 60_000
    expect(await word(w, w.tillA, { step: 'verdict', verdict: 'failed', backTo: '0.2.0', turn: a, version: '1.2.3' }, failedAt)).toMatchObject({ acted: true })
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { lastSeenAt: new Date(t0 - 2 * HEARD_MS) } })
    const at = t0 + 15 * 60_000 + 1000
    expect(await tillTurnForGate(at)).toEqual({ held: true, installSince: new Date(failedAt).toISOString(), installSecsAgo: 61 })
    expect((await rolloutsOf(w.orgId, at))[0].turn?.silent).toBe(false)
    expect((await goOn(w, '1.2.3', at))?.code).toBe('holder_not_silent')
    // 15 minutes from the verdict: silent.
    expect((await rolloutsOf(w.orgId, failedAt + SILENT_AFTER_INSTALL_MS + 1000))[0].turn?.silent).toBe(true)
  })
})

describe('mend 3, F5: a device held until just now by another process gets no part in the asking process', () => {
  it('a stale row of another process, recent: `busy`; older than the window: given here', async () => {
    const w = await world()
    // The device's bridge is not on this process; its row is another pod's, heartbeated 30 s ago.
    unregisterPrinter(w.deviceId)
    expect(STALE_HOLDER_MS).toBe(40_000)
    await FiscalPresence.updateOne({ deviceId: w.device._id }, { $set: { podId: 'pod-b#1', podAddr: 'http://pod-b:4001' } })
    await beatenAgo({ deviceId: w.device._id }, 30_000)
    const { answer } = await confirmWith(w, yesParts, () => performance.now())
    expect(answer).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: BUSY_AGAIN_SEC })
    expect((await rollout(w)).turn).toBeNull()
    // Older than twice the presence's window: no process holds it, and the record refuses wherever its bridge comes back.
    await beatenAgo({ deviceId: w.device._id }, STALE_HOLDER_MS + 5_000)
    expect((await confirmWith(w, yesParts, () => performance.now())).answer).toMatchObject({ answer: 'yes' })
  })
})

// ── #1425: the hub side's follow-ups ─────────────────────────────────────────────────────────

/** Wait until `check` holds: what the answer does not wait for (the turn's end, the parts given back) lands after it. */
async function eventually(check: () => Promise<boolean>, ms = 2_000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return true
    await new Promise(r => setTimeout(r, 20))
  }
  return check()
}

/** Hook one kind of `DesktopRollout.updateOne` for the length of `run`: `wrap` gets the query's own `exec`. */
async function hookingUpdate<T>(
  match: (args: any[]) => boolean, wrap: (exec: () => Promise<any>, args: any[]) => Promise<any>, run: () => Promise<T>, times = 1,
): Promise<{ result: T; hooked: number }> {
  const original = DesktopRollout.updateOne
  let hooked = 0
  ;(DesktopRollout as any).updateOne = function (this: unknown, ...args: any[]) {
    const q = (original as any).apply(DesktopRollout, args)
    if (hooked < times && match(args)) {
      hooked++
      const exec = q.exec.bind(q)
      q.exec = () => wrap(exec, args)
    }
    return q
  }
  try {
    return { result: await run(), hooked }
  } finally {
    ;(DesktopRollout as any).updateOne = original
  }
}
const keeping = (args: any[]) => args[1]?.$set?.['turn.step'] === 'confirmed'
const sealing = (args: any[]) => args[1]?.$set?.['turn.sealed'] === true

describe('#1425, item 1: the confirm answers inside the shell\'s wait, and a till\'s own turn is ended at its re-ask', () => {
  it('one deadline from the request\'s arrival: a "does it sell" that never answers is `busy` at once, and the turn ends', async () => {
    const w = await world()
    const desktop = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    const hangs = () => new Promise<never>(() => { /* a hop that never answers */ })
    const t0 = performance.now()
    const answer = await confirmTurn(w.orgId, desktop, { turn: asked.turn, version: OFFER.version }, {
      ...w.ctx(w.tillA.id, { sells: hangs }), parts: yesParts, arrived: t0 - (CONFIRM_ANSWER_MS - 200),
    })
    expect(answer).toMatchObject({ answer: 'no', reason: 'busy', turn: asked.turn, retryAfterSec: 0 })
    expect(performance.now() - t0).toBeLessThan(1_500)
    expect(await eventually(async () => (await rollout(w)).turn === null)).toBe(true)
  }, 10_000)

  it('the steps before the parts count, and a compare-and-set that lost restarts no deadline', async () => {
    const w = await world()
    const desktop = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    let at = 0
    // "Does it sell" takes 3 s each time it is asked.
    const slowSells = async () => { at += 3_000; return { sells: false, why: [] } as any }
    const { result, hooked } = await hookingUpdate(
      keeping,
      // Another write changed the record between the read and the keep: the compare-and-set loses, twice.
      async (exec, args) => { await (DesktopRollout as any).collection.updateOne({ _id: args[0]._id }, { $inc: { rev: 1 } }); return exec() },
      () => confirmTurn(w.orgId, desktop, { turn: asked.turn, version: OFFER.version }, {
        ...w.ctx(w.tillA.id, { sells: slowSells }), parts: yesParts, clock: () => at, arrived: 0,
      }),
      2,
    )
    expect(hooked).toBe(2)
    // 3 + 3 + 3 s of "does it sell" over three reads: past the 8 s, whatever the retries.
    expect(at).toBe(9_000)
    expect(result).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: 0 })
    expect(await eventually(async () => (await rollout(w)).turn === null)).toBe(true)
    expect(yesPartHolds(w.deviceId)).toBe(false)
  })

  it('a seal that answers after the deadline: `busy` in time, asked again at once; the sealed yes stays until the re-ask ends it and gives a turn afresh', async () => {
    const w = await world()
    const desktop = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    const t0 = performance.now()
    const { result, hooked } = await hookingUpdate(
      sealing,
      // The seal lands, and its answer comes back late.
      async exec => { const res = await exec(); await new Promise(r => setTimeout(r, 3_000)); return res },
      () => confirmTurn(w.orgId, desktop, { turn: asked.turn, version: OFFER.version }, {
        ...w.ctx(w.tillA.id), parts: yesParts, arrived: t0 - (CONFIRM_ANSWER_MS - 1_600),
      }),
    )
    expect(hooked).toBe(1)
    // #1427 mend 1: a deadline `busy` is asked again at once.
    expect(result).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: 0 })
    // Answered at the deadline (1.6 s), never when the seal's answer came (3 s after it was sent).
    expect(performance.now() - t0).toBeLessThan(2_500)
    // #1434 mend 3 (ruling 1): the seal landed before the end, which matches only a yes not sealed: the sealed yes
    // stays (refusing), never ended by an undo, until the till's own ask, at once, ends it.
    expect(await eventually(async () => yesPartHolds(w.deviceId) === false, 4_000)).toBe(true)
    expect((await rollout(w)).turn).toMatchObject({ name: asked.turn, step: 'confirmed', sealed: true })
    expect(await deviceRefusedBy(w.deviceId)).toBe(asked.turn)
    // The shell asks again from the first question: a turn given afresh, never `turn_held` by itself.
    const again: any = await askTurn(w.orgId, await w.row(w.tillA.id), { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    expect(again.answer).toBe('yes')
    expect(again.turn).not.toBe(asked.turn)
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect(await word(w, w.tillA, { step: 'installing', turn: asked.turn, version: OFFER.version })).toMatchObject({ ack: false })
    expect(await confirmTurn(w.orgId, desktop, { turn: again.turn, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts }))
      .toEqual({ answer: 'yes', turn: again.turn, version: OFFER.version })
    // Another till still waits for it.
    expect(((await askTurn(w.orgId, await w.row(w.tillB.id), { version: OFFER.version, wayBack: true }, w.ctx(w.tillB.id))) as any).reason).toBe('turn_held')
  }, 15_000)

  it('its own yes kept and not sealed (a confirm it gave up): ended at its next first question, and a turn given afresh', async () => {
    const w = await world()
    const desktop = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    await DesktopRollout.updateOne({ orgId: w.orgId, 'turn.name': asked.turn }, { $set: { 'turn.step': 'confirmed', 'turn.refusing': true, 'turn.deviceIds': [w.deviceId], 'turn.confirmId': 'given-up', 'turn.sealed': false } })
    const again: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    expect(again.answer).toBe('yes')
    expect(again.turn).not.toBe(asked.turn)
    expect((await rollout(w)).turn).toMatchObject({ name: again.turn, step: 'asked', refusing: false })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })
})

describe('#1427, mend 1: a yes the shell did not hear is never trusted; `runs_version` only from the shell\'s own word', () => {
  it('its own sealed turn, asked again while a sale is in hand: ended, and the ask passes every check (`sells`)', async () => {
    const w = await world()
    const t = await yes(w, w.tillA)
    let sellsAsked = 0
    const selling = w.ctx(w.tillA.id, { sells: async () => { sellsAsked++; return { sells: true, why: ['sale_in_hand'] } as any } })
    const again: any = await askTurn(w.orgId, await w.row(w.tillA.id), { version: OFFER.version, wayBack: true }, selling)
    expect(again).toMatchObject({ answer: 'no', reason: 'sells' })
    expect(sellsAsked).toBe(1)
    // Ended by its name: nothing refuses the sale in hand, and the yes it did not hear is acted on in nothing.
    expect((await rollout(w)).turn).toBeNull()
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect(await tillRefusedBy(w.orgId, { desktopId: w.tillA.id })).toBeNull()
    expect(await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })).toMatchObject({ ack: false })
    expect(await confirmTurn(w.orgId, await w.row(w.tillA.id), { turn: t, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts }))
      .toMatchObject({ answer: 'no', reason: 'stale' })
    expect((await w.sell()).status).toBe(200)
    // Free again: a turn given afresh, never the old one.
    const fresh: any = await askTurn(w.orgId, await w.row(w.tillA.id), { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    expect(fresh.answer).toBe('yes')
    expect(fresh.turn).not.toBe(t)
  })

  it('its own turn of another version, sealed or asked: ended at its ask, never `turn_held` by itself', async () => {
    const w = await world()
    const at = (version: string) => w.ctx(w.tillA.id, { offer: { version, minVersion: null } })
    const t = await yes(w, w.tillA, '1.2.3')
    const b: any = await askTurn(w.orgId, await w.row(w.tillA.id), { version: '1.2.4', wayBack: true }, at('1.2.4'))
    expect(b.answer).toBe('yes')
    expect((await rollout(w, '1.2.3')).turn).toBeNull()
    expect((await rollout(w, '1.2.4')).turn).toMatchObject({ name: b.turn, step: 'asked', refusing: false })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect(await word(w, w.tillA, { step: 'installing', turn: t, version: '1.2.3' })).toMatchObject({ ack: false })
    // Its turn of 1.2.4 at `asked`, and it asks for 1.2.5: that one is ended too.
    const c: any = await askTurn(w.orgId, await w.row(w.tillA.id), { version: '1.2.5', wayBack: true }, at('1.2.5'))
    expect(c.answer).toBe('yes')
    expect((await rollout(w, '1.2.4')).turn).toBeNull()
    // Another till still waits for it.
    const other: any = await askTurn(w.orgId, await w.row(w.tillB.id), { version: '1.2.5', wayBack: true }, w.ctx(w.tillB.id, { offer: { version: '1.2.5', minVersion: null } }))
    expect(other).toMatchObject({ answer: 'no', reason: 'turn_held', holder: w.tillA.id })
  })

  it('`runs_version` only when the ask says it runs the version: a row that lags never refuses, and `from` is the shell\'s word', async () => {
    const w = await world()
    // The row still names the version the till went back from.
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { appVersion: OFFER.version } })
    const lagging: any = await askTurn(w.orgId, await w.row(w.tillA.id), { version: OFFER.version, wayBack: true, runs: '1.2.2' }, w.ctx(w.tillA.id))
    expect(lagging.answer).toBe('yes')
    expect((await rollout(w)).turn).toMatchObject({ name: lagging.turn, from: '1.2.2' })
    await word(w, w.tillA, { step: 'give_back', turn: lagging.turn })
    // An older shell says nothing of what it runs: never `runs_version`.
    const older: any = await askTurn(w.orgId, await w.row(w.tillA.id), { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    expect(older.answer).toBe('yes')
    await word(w, w.tillA, { step: 'give_back', turn: older.turn })
    // On the route: `runs` equal to the version asked.
    masterRelease()
    await asMasterHome(w.org._id)
    const said = await (await v1('/turn', w.tillB.token, { method: 'POST', body: JSON.stringify({ step: 'ask', version: '1.2.3', wayBack: true, runs: '1.2.3' }) })).json()
    expect(said).toMatchObject({ answer: 'no', reason: 'runs_version' })
  })

  it('a compare-and-set that lost, then a read past the deadline: `busy`, asked again at once, and the turn is ended', async () => {
    const w = await world()
    const desktop = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    let at = 0
    const { result, hooked } = await hookingUpdate(
      keeping,
      // The keep loses to another write, and its answer comes back past the deadline: the next read is past it too.
      async (exec, args) => { await (DesktopRollout as any).collection.updateOne({ _id: args[0]._id }, { $inc: { rev: 1 } }); const res = await exec(); at = CONFIRM_ANSWER_MS + 1; return res },
      () => confirmTurn(w.orgId, desktop, { turn: asked.turn, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts, clock: () => at, arrived: 0 }),
    )
    expect(hooked).toBe(1)
    expect(result).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: 0 })
    expect(await eventually(async () => (await rollout(w)).turn === null)).toBe(true)
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect(yesPartHolds(w.deviceId)).toBe(false)
  })

  it('`busy` is asked again at once only where the till\'s devices may stay refused: one wait per path', () => {
    expect(BUSY_AGAIN_SEC).toBe(10)
    for (const p of ['deadline', 'late_keep', 'kept_yes_met'] as const) expect(busyWait(p)).toBe(0)
    for (const p of ['parts_held', 'device_moved', 'ended_meanwhile', 'out_of_tries', 'before_read'] as const) expect(busyWait(p)).toBe(BUSY_AGAIN_SEC)
  })

  it('out of tries before anything was kept: `busy` after a short wait, and the turn is ended', async () => {
    const w = await world()
    const desktop = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    const { result, hooked } = await hookingUpdate(
      keeping,
      // Every keep loses to another write.
      async (exec, args) => { await (DesktopRollout as any).collection.updateOne({ _id: args[0]._id }, { $inc: { rev: 1 } }); return exec() },
      () => confirmTurn(w.orgId, desktop, { turn: asked.turn, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts }),
      4,
    )
    expect(hooked).toBe(4)
    expect(result).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: BUSY_AGAIN_SEC })
    expect(await eventually(async () => (await rollout(w)).turn === null)).toBe(true)
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })

  it('a deadline before the record was read: `busy` after a short wait; the turn at `asked` refuses nothing', async () => {
    const w = await world()
    const desktop = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    const answer = await confirmTurn(w.orgId, desktop, { turn: asked.turn, version: OFFER.version }, {
      ...w.ctx(w.tillA.id), parts: yesParts, arrived: performance.now() - CONFIRM_ANSWER_MS - 1,
    })
    expect(answer).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: BUSY_AGAIN_SEC })
    expect((await rollout(w)).turn).toMatchObject({ name: asked.turn, step: 'asked', refusing: false })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })

  it('the token\'s check on the turn\'s route is inside the deadline: its read bounded, 503 `busy` past it', async () => {
    const w = await world()
    masterRelease()
    await asMasterHome(w.org._id)
    const original = Desktop.findById
    const bounds: unknown[] = []
    let hang = false
    ;(Desktop as any).findById = function (...args: any[]) {
      const q = (original as any).apply(Desktop, args)
      const bound = q.maxTimeMS.bind(q)
      q.maxTimeMS = (n: number) => { bounds.push(n); return bound(n) }
      if (hang) { hang = false; q.exec = () => new Promise(() => { /* a read that never answers */ }) }
      return q
    }
    try {
      await v1('/self', w.tillA.token)
      expect(bounds).toEqual([])
      const asked = await (await v1('/turn', w.tillA.token, { method: 'POST', body: JSON.stringify({ step: 'ask', version: '1.2.3', wayBack: true }) })).json()
      expect(asked.answer).toBe('yes')
      expect(bounds[0]).toBe(CONFIRM_ANSWER_MS)
      hang = true
      const t0 = performance.now()
      const res = await v1('/turn', w.tillA.token, { method: 'POST', body: JSON.stringify({ step: 'confirm', version: '1.2.3', turn: asked.turn }) })
      expect(res.status).toBe(503)
      expect(await res.json()).toMatchObject({ code: 'busy' })
      expect(performance.now() - t0).toBeLessThan(CONFIRM_ANSWER_MS + 1_000)
    } finally {
      ;(Desktop as any).findById = original
    }
  }, 15_000)
})

describe('#1425, items 2 and 4: `started` only from a sealed yes; no turn for the version a till runs', () => {
  it('`started` that names a yes kept and not sealed is acknowledged and acted on in nothing; once sealed, it is', async () => {
    const w = await world()
    const asked: any = await askTurn(w.orgId, await w.row(w.tillA.id), { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    await DesktopRollout.updateOne({ orgId: w.orgId, 'turn.name': asked.turn }, { $set: { 'turn.step': 'confirmed', 'turn.refusing': true, 'turn.deviceIds': [w.deviceId], 'turn.confirmId': 'other', 'turn.sealed': false } })
    expect(await word(w, w.tillA, { step: 'started', turn: asked.turn, version: OFFER.version })).toMatchObject({ ack: true, acted: false })
    expect((await rollout(w)).turn).toMatchObject({ step: 'confirmed', refusing: true })
    await DesktopRollout.updateOne({ orgId: w.orgId, 'turn.name': asked.turn }, { $set: { 'turn.sealed': true } })
    expect(await word(w, w.tillA, { step: 'started', turn: asked.turn, version: OFFER.version })).toMatchObject({ ack: true, acted: true })
    expect((await rollout(w)).turn).toMatchObject({ step: 'started', refusing: false })
  })

  it('an ask for the version the till already runs: `runs_version`, and no record is made', async () => {
    const w = await world()
    // #1427 mend 1: by the shell's own word, `runs`.
    expect(await askTurn(w.orgId, await w.row(w.tillA.id), { version: OFFER.version, wayBack: true, runs: OFFER.version }, w.ctx(w.tillA.id)))
      .toMatchObject({ answer: 'no', reason: 'runs_version' })
    expect(await DesktopRollout.countDocuments({ orgId: w.orgId })).toBe(0)
  })
})

describe('#1425, item 3: a device held by no process is refused by the record before any part is asked for', () => {
  it('every process\'s door and device turn read the part while the confirm asks; it is gone with the yes kept, or with the turn', async () => {
    expect(RECORD_PART_MS).toBe(YES_PART_MS)
    const w = await world()
    // No process holds the device: its bridge is down, and its row is gone.
    unregisterPrinter(w.deviceId)
    await FiscalPresence.deleteMany({ deviceId: w.device._id })
    const desktop = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    let seen: any = null
    const watching: YesParts = {
      give: async (orgId, ids, name, left) => {
        // Where the bridge came back meanwhile, another process's door and device turn read the record.
        seen = { device: await deviceRefusedBy(w.deviceId), door: await tillRefusedBy(w.orgId, { deviceId: w.deviceId }) }
        return yesParts.give(orgId, ids, name, left)
      },
      takeBack: yesParts.takeBack,
    }
    const answer = await confirmTurn(w.orgId, desktop, { turn: asked.turn, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: watching })
    expect(seen).toEqual({ device: asked.turn, door: asked.turn })
    expect(answer).toMatchObject({ answer: 'yes', turn: asked.turn })
    // The turn refuses by its devices now; the part kept for the asking is out.
    expect((await rollout(w)).turn.parts ?? []).toEqual([])
    expect(await deviceRefusedBy(w.deviceId)).toBe(asked.turn)
    // A yes not kept: the part goes with the turn, and nothing is refused.
    await word(w, w.tillA, { step: 'give_back', turn: asked.turn })
    const second: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    const refusing: YesParts = { give: async (_o, _ids) => ({ ok: false, given: [], reason: 'receipt_open' }), takeBack: yesParts.takeBack }
    expect(await confirmTurn(w.orgId, desktop, { turn: second.turn, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: refusing }))
      .toMatchObject({ answer: 'no', reason: 'receipt_open' })
    expect((await rollout(w)).turn).toBeNull()
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })
})

describe('#1425, item 5: no device is moved onto a till in its turn', () => {
  async function secondDevice(w: World): Promise<string> {
    const d = await createTestFiscalDevice(w.org._id, w.wh._id, {
      name: 'Eltrade B', deviceNumber: 'ED654321', manufacturer: 'eltrade', connectionType: 'desktop', status: 'online',
    } as any)
    return String(d._id)
  }
  const devicesOf = async (w: World, id: string) => ((await w.row(id)).fiscalDeviceIds ?? []).map(String)

  it('refused in our own words while the turn is live, nothing written; taken once the turn is over', async () => {
    const w = await world()
    const d2 = await secondDevice(w)
    const t = await yes(w, w.tillA)
    const refused = await captureRejection(updateDesktop(w.orgId, w.tillA.id, { name: 'Renamed', fiscalDeviceIds: [w.deviceId, d2] }))
    expect(refused).toMatchObject({ statusCode: 409, code: 'till_updating' })
    expect(String(refused?.message)).toContain('installing an update')
    expect(await devicesOf(w, w.tillA.id)).toEqual([w.deviceId])
    expect((await w.row(w.tillA.id)).name).toBe('TILL-A')
    // A till with no turn takes it; so does this one once its turn is given back.
    await updateDesktop(w.orgId, w.tillB.id, { fiscalDeviceIds: [d2] })
    await updateDesktop(w.orgId, w.tillB.id, { fiscalDeviceIds: [] })
    await word(w, w.tillA, { step: 'give_back', turn: t })
    await updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [w.deviceId, d2] })
    expect(await devicesOf(w, w.tillA.id)).toEqual([w.deviceId, d2])
  })

  it('a move written after the yes read the till\'s devices: the yes is not said, and the turn ends', async () => {
    const w = await world()
    const d2 = await secondDevice(w)
    const desktop = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    const { result, hooked } = await hookingUpdate(
      keeping,
      // A move whose own look found no turn lands just as the record keeps the yes.
      async exec => { const res = await exec(); await Desktop.updateOne({ _id: w.tillA.id }, { $push: { fiscalDeviceIds: d2 } }); return res },
      () => confirmTurn(w.orgId, desktop, { turn: asked.turn, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts }),
    )
    expect(hooked).toBe(1)
    expect(result).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: BUSY_AGAIN_SEC })
    expect((await rollout(w)).turn).toBeNull()
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })

  it('a yes kept between the move\'s look and its write: the move is taken back, and refused', async () => {
    const w = await world()
    const d2 = await secondDevice(w)
    const save = (Desktop as any).prototype.save
    let t = ''
    ;(Desktop as any).prototype.save = async function (this: unknown, ...a: any[]) {
      ;(Desktop as any).prototype.save = save
      // The till's yes, kept while the move was between its look and its write.
      t = await yes(w, w.tillA)
      return save.apply(this, a)
    }
    let refused: any
    try {
      refused = await captureRejection(updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [w.deviceId, d2] }))
    } finally {
      ;(Desktop as any).prototype.save = save
    }
    expect(t).not.toBe('')
    expect(refused).toMatchObject({ statusCode: 409, code: 'till_updating' })
    expect(await devicesOf(w, w.tillA.id)).toEqual([w.deviceId])
    expect((await rollout(w)).turn).toMatchObject({ name: t, step: 'confirmed', sealed: true })
  })
})

describe('#1425, item 6: the interleave of two confirms, and a later turn given back at `asked`', () => {
  it('a second confirm between the first\'s keeping write and its seal: both say no, nothing stays refused', async () => {
    const w = await world()
    const desktop = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    const confirm = () => confirmTurn(w.orgId, desktop, { turn: asked.turn, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts })
    let second: any = null
    const { result: first, hooked } = await hookingUpdate(
      sealing,
      // Forced: the second confirm runs whole after the first kept its yes and before the first seals it.
      async exec => { second = await confirm(); return exec() },
      confirm,
    )
    expect(hooked).toBe(1)
    expect(second).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: 0 })
    expect(first).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: BUSY_AGAIN_SEC })
    expect((await rollout(w)).turn).toBeNull()
    expect(await word(w, w.tillA, { step: 'installing', turn: asked.turn, version: OFFER.version })).toMatchObject({ ack: false })
    expect(yesPartHolds(w.deviceId)).toBe(false)
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect((await w.sell()).status).toBe(200)
  })

  it('a till gone on without asks again: `turn_ended`, never its next turn (#1434 mend 4); its `give_back` naming the ended turn frees it, and the next ask gets one', async () => {
    const w = await world()
    const t0 = Date.now()
    const a = await yes(w, w.tillA, '1.2.3', t0)
    await word(w, w.tillA, { step: 'installing', turn: a, version: '1.2.3' }, t0)
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { lastSeenAt: new Date(t0 - 2 * HEARD_MS) } })
    expect(await goOn(w, '1.2.3', t0 + SILENT_AFTER_INSTALL_MS + 1000)).toBeNull()
    const t1 = t0 + 17 * 60_000
    expect(await deviceRefusedBy(w.deviceId, t1)).toBe(a)
    await DesktopRollout.updateOne({ orgId: w.orgId, version: '1.2.3' }, { $set: { printerAnswered: true } })
    expect(await askTurn(w.orgId, await w.row(w.tillA.id), { version: '1.2.3', wayBack: true }, w.ctx(w.tillA.id, { now: t1 })))
      .toMatchObject({ answer: 'no', reason: 'turn_ended', turn: a, version: '1.2.3' })
    expect((await rollout(w)).turn).toBeNull()
    expect(await deviceRefusedBy(w.deviceId, t1)).toBe(a)
    // Its word naming the ended turn: acknowledged, acted on in nothing, and the till prints again.
    expect(await word(w, w.tillA, { step: 'give_back', turn: a }, t1)).toMatchObject({ ack: true, acted: false })
    expect((await rollout(w)).silentRefused).toEqual([])
    expect(await deviceRefusedBy(w.deviceId, t1)).toBeNull()
    expect(await tillRefusedBy(w.orgId, { desktopId: w.tillA.id }, t1)).toBeNull()
    expect((await w.sell()).status).toBe(200)
    expect(await askTurn(w.orgId, await w.row(w.tillA.id), { version: '1.2.3', wayBack: true }, w.ctx(w.tillA.id, { now: t1 }))).toMatchObject({ answer: 'yes' })
  })
})

describe('#1434, item 1: a till\'s own turn at `installing` or later is answered by its name and step, and the shell has a way out', () => {
  const at = (w: World, version: string, over: Partial<TurnCtx> = {}) => w.ctx(w.tillA.id, { offer: { version, minVersion: null }, ...over })
  const ask = async (w: World, version: string, runs?: string, over: Partial<TurnCtx> = {}): Promise<any> =>
    askTurn(w.orgId, await w.row(w.tillA.id), { version, wayBack: true, ...(runs ? { runs } : {}) }, at(w, version, over))

  it('at `installing`, its install aborted and the name lost: answered `own_turn` by name, version and step, for any version, never `turn_held` by itself; `give_back` naming it frees the till', async () => {
    const w = await world()
    const t = await yes(w, w.tillA)
    expect(await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })).toMatchObject({ ack: true, acted: true })
    const own = { answer: 'no', reason: 'own_turn', turn: t, version: OFFER.version, step: 'installing', retryAfterSec: 0 }
    // The same version, another version, and the version it says it runs: each answered by the turn's name.
    expect(await ask(w, OFFER.version, '0.2.0')).toEqual(own)
    expect(await ask(w, '1.2.4', '0.2.0')).toEqual(own)
    expect(await ask(w, OFFER.version, OFFER.version)).toEqual(own)
    // An older shell (no `runs`) is answered so too.
    expect(await ask(w, OFFER.version)).toEqual(own)
    // Nothing changed meanwhile: its turn holds, its printing is refused, it waits on no list.
    const r = await rollout(w)
    expect(r.turn).toMatchObject({ name: t, step: 'installing', refusing: true })
    expect(r.waiting).toEqual([])
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
    // Another till is still told who holds the turn.
    expect(((await askTurn(w.orgId, await w.row(w.tillB.id), { version: OFFER.version, wayBack: true }, w.ctx(w.tillB.id))) as any))
      .toMatchObject({ answer: 'no', reason: 'turn_held', holder: w.tillA.id })
    // The way out: the turn given back, by its name.
    expect(await word(w, w.tillA, { step: 'give_back', turn: t })).toMatchObject({ ack: true, acted: true })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect((await w.sell()).status).toBe(200)
    // Asked again: a turn afresh (its device took the version, so a printer that answered is said first).
    await DesktopRollout.updateOne({ orgId: w.orgId, version: OFFER.version }, { $set: { printerAnswered: true } })
    const fresh = await ask(w, OFFER.version, '0.2.0')
    expect(fresh.answer).toBe('yes')
    expect(fresh.turn).not.toBe(t)
  })

  it('at `started` and at `going_back`: answered by name and step; `verdict: back` and `started` under the version gone back to end it', async () => {
    const w = await world()
    const t = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })
    await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })
    expect(await ask(w, '1.2.4', '0.2.0')).toMatchObject({ reason: 'own_turn', turn: t, version: OFFER.version, step: 'started', retryAfterSec: 0 })
    // It went back by itself (a crash loop's way back): `back` naming the turn ends it, and the rollout stops.
    expect(await word(w, w.tillA, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'back', reason: 'rolled_back' })).toMatchObject({ ack: true, acted: true })
    expect(await rollout(w)).toMatchObject({ turn: null, state: 'stopped' })

    const w2 = await world()
    const t2 = await yes(w2, w2.tillA)
    await word(w2, w2.tillA, { step: 'installing', turn: t2, version: OFFER.version })
    await word(w2, w2.tillA, { step: 'started', turn: t2, version: OFFER.version })
    await word(w2, w2.tillA, { step: 'verdict', turn: t2, version: OFFER.version, verdict: 'failed', backTo: '0.2.0' })
    // #1434 mend 2: the verdict `failed` keeps the turn at `failed` until the way back's own yes.
    expect(await ask(w2, '1.2.4', '0.2.0')).toMatchObject({ reason: 'own_turn', turn: t2, version: OFFER.version, step: 'failed' })
    expect(await word(w2, w2.tillA, { step: 'started', turn: t2, version: '0.2.0' })).toMatchObject({ ack: true, acted: true })
    expect((await rollout(w2)).turn).toBeNull()
  })

  it('an own legacy hold: ended at an ask that says what it runs (passed when it runs that version); without `runs`, answered by name and ended by its `give_back`', async () => {
    const w = await world()
    const t0 = Date.now()
    expect(await legacyManifestTurn(w.orgId, await w.row(w.tillA.id), OFFER, '0.2.0', t0)).toBe('serve')
    const held = (await rollout(w)).turn
    expect(held).toMatchObject({ legacy: true, step: 'asked' })
    // A shell of the turn that says it runs the version: the hold is over, passed, and the till is asked about afresh.
    expect(await ask(w, '1.2.4', OFFER.version, { now: t0 + 1000 })).toMatchObject({ answer: 'yes' })
    const r = await rollout(w)
    expect(r.turn).toBeNull()
    expect(r.passed.map((p: any) => [String(p.desktopId), p.turn])).toEqual([[w.tillA.id, held.name]])

    const w2 = await world()
    expect(await legacyManifestTurn(w2.orgId, await w2.row(w2.tillA.id), OFFER, '0.2.0', t0)).toBe('serve')
    const held2 = (await rollout(w2)).turn
    const own: any = await askTurn(w2.orgId, await w2.row(w2.tillA.id), { version: OFFER.version, wayBack: true }, w2.ctx(w2.tillA.id, { now: t0 + 1000 }))
    expect(own).toEqual({ answer: 'no', reason: 'own_turn', turn: held2.name, version: OFFER.version, step: 'asked', legacy: true, retryAfterSec: 0 })
    expect(await word(w2, w2.tillA, { step: 'give_back', turn: held2.name }, t0 + 2000)).toMatchObject({ ack: true, acted: true })
    expect((await rollout(w2)).turn).toBeNull()
  })
})

describe('#1434, item 2: a device registered here is this process\'s only while its live presence row is this process\'s own', () => {
  it('a registration left behind, the live row another process\'s: no part here (`busy`), and no count of a receipt from here', async () => {
    const w = await world()
    // The bridge was taken over by another process; this one still has the device registered (not told yet).
    await FiscalPresence.updateOne({ deviceId: w.device._id }, { $set: { podId: 'pod-b#1', podAddr: 'http://pod-b:4001', heartbeatAt: new Date() } })
    expect(await yesParts.give(w.orgId, [w.deviceId], 'n-1434', () => 3_000)).toEqual({ ok: false, given: [], reason: 'busy' })
    expect(yesPartHolds(w.deviceId)).toBe(false)
    // Whether a receipt is open there is that process's to say: unknown here (the till counts as selling).
    expect(await receiptOpenOn(w.orgId, w.deviceId)).toBeNull()
    expect((await tillSellsHere(w.orgId, w.tillA.id))?.sells).toBe(true)
    // Its own row again: the part is given here, and the count is this process's.
    await FiscalPresence.updateOne({ deviceId: w.device._id }, { $set: { podId: POD_ID, podAddr: 'http://pod-a:4001', heartbeatAt: new Date() } })
    expect(await receiptOpenOn(w.orgId, w.deviceId)).toBe(false)
    expect(await yesParts.give(w.orgId, [w.deviceId], 'n-1434', () => 3_000)).toEqual({ ok: true, given: [w.deviceId] })
    takeYesPartBack(w.deviceId, 'n-1434')
  })
})

describe('#1434, N5: a device move refused after its write writes nothing of the request', () => {
  it('a yes kept between the move\'s look and its write: the name, the start page and the devices are as they were', async () => {
    const w = await world()
    const d2 = String((await createTestFiscalDevice(w.org._id, w.wh._id, {
      name: 'Eltrade B', deviceNumber: 'ED654321', manufacturer: 'eltrade', connectionType: 'desktop', status: 'online',
    } as any))._id)
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { startPath: '/pos' } })
    const save = (Desktop as any).prototype.save
    let t = ''
    ;(Desktop as any).prototype.save = async function (this: unknown, ...a: any[]) {
      ;(Desktop as any).prototype.save = save
      t = await yes(w, w.tillA)
      return save.apply(this, a)
    }
    let refused: any
    try {
      // Its device moved off, another moved on, renamed, and a start page of its own: one request.
      refused = await captureRejection(updateDesktop(w.orgId, w.tillA.id, { name: 'Renamed', startPath: '/invoices', fiscalDeviceIds: [d2] }))
    } finally {
      ;(Desktop as any).prototype.save = save
    }
    expect(t).not.toBe('')
    expect(refused).toMatchObject({ statusCode: 409, code: 'till_updating' })
    const row = await w.row(w.tillA.id)
    expect({ name: row.name, nameAdminSet: row.nameAdminSet, startPath: row.startPath, devices: row.fiscalDeviceIds.map(String) })
      .toEqual({ name: 'TILL-A', nameAdminSet: false, startPath: '/pos', devices: [w.deviceId] })
  })
})

describe('#1434, N6: the device\'s turn reads the record\'s word within a deadline, and says a failed read in our own words', () => {
  it('a read that hangs or fails: nothing is sent to the device, and the words are ours', async () => {
    const w = await world()
    let ran = 0
    const run = async () => { ran++; return 'printed' }
    try {
      setTurnRefusal(() => new Promise<string | null>(() => { /* the database never answers */ }))
      const t0 = performance.now()
      const hung = await captureRejection(deviceTurn(w.deviceId, run))
      expect(hung).toBeInstanceOf(DeviceRefusalUnreadError)
      expect(performance.now() - t0).toBeLessThan(REFUSAL_READ_MS + 1_000)
      const failure = Object.assign(new Error('operation exceeded time limit'), { name: 'MongoServerError', code: 50, codeName: 'MaxTimeMSExpired' })
      setTurnRefusal(async () => { throw failure })
      const failed: any = await captureRejection(deviceTurn(w.deviceId, run))
      expect(failed).toBeInstanceOf(DeviceRefusalUnreadError)
      expect(failed).toMatchObject({ code: 'device_busy', reason: 'refusal_unread' })
      expect(String(failed.message)).toContain('could not be read in time')
      expect(String(failed.message)).not.toContain('exceeded time limit')
      expect(ran).toBe(0)
    } finally {
      setTurnRefusal(refusalOfRecord)
    }
    // The record's own read, with its bound on the server: nothing refuses, and the document prints.
    expect(await deviceTurn(w.deviceId, run)).toBe('printed')
  }, REFUSAL_READ_MS + 10_000)
})

describe('#1434, N1 and N2: a bounded step that failed is `busy`, and a `busy` whose end may not have landed is asked again at once', () => {
  const maxTime = () => Object.assign(new Error('operation exceeded time limit'), { name: 'MongoServerError', code: 50, codeName: 'MaxTimeMSExpired' })
  const network = () => Object.assign(new Error('connection 7 to 192.0.2.10:27017 closed'), { name: 'MongoNetworkError' })
  const ending = (args: any[]) => args[1]?.$set?.turn === null && !!args[0]?.['turn.name']
  const keepingPart = (args: any[]) => !!args[1]?.$push?.['turn.parts']

  it('N1: the record\'s part not kept by its `maxTimeMS`, or the seal lost on the network: `busy` at once, never a 500, and the turn ends', async () => {
    const w = await world()
    const desktop = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    const { result, hooked } = await hookingUpdate(keepingPart, async () => { throw maxTime() },
      () => confirmTurn(w.orgId, desktop, { turn: asked.turn, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts }))
    expect(hooked).toBe(1)
    expect(result).toEqual({ answer: 'no', reason: 'busy', retryAfterSec: 0, turn: asked.turn })
    expect(await eventually(async () => (await rollout(w)).turn === null)).toBe(true)

    const again: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    const sealed = await hookingUpdate(sealing, async () => { throw network() },
      () => confirmTurn(w.orgId, desktop, { turn: again.turn, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts }))
    expect(sealed.hooked).toBe(1)
    expect(sealed.result).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: 0 })
    expect(await eventually(async () => (await rollout(w)).turn === null)).toBe(true)
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })

  it('N2: `device_moved` and `out_of_tries` whose end of the turn failed are asked again at once (0); landed, after the short wait', async () => {
    expect(busyWait('device_moved', false)).toBe(0)
    expect(busyWait('out_of_tries', false)).toBe(0)
    expect(busyWait('device_moved')).toBe(BUSY_AGAIN_SEC)
    const w = await world()
    const d2 = String((await createTestFiscalDevice(w.org._id, w.wh._id, {
      name: 'Eltrade B', deviceNumber: 'ED654321', manufacturer: 'eltrade', connectionType: 'desktop', status: 'online',
    } as any))._id)
    const desktop = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    const moved = await hookingUpdate(
      keeping,
      async exec => { const res = await exec(); await Desktop.updateOne({ _id: w.tillA.id }, { $push: { fiscalDeviceIds: d2 } }); return res },
      () => hookingUpdate(ending, async () => { throw network() },
        () => confirmTurn(w.orgId, desktop, { turn: asked.turn, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts })),
    )
    expect(moved.result.hooked).toBe(1)
    expect(moved.result.result).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: 0 })
    // The kept yes still refuses: the till's next ask ends its own turn.
    expect(await deviceRefusedBy(w.deviceId)).toBe(asked.turn)

    const w2 = await world()
    const desktop2 = await w2.row(w2.tillA.id)
    const asked2: any = await askTurn(w2.orgId, desktop2, { version: OFFER.version, wayBack: true }, w2.ctx(w2.tillA.id))
    const tries = await hookingUpdate(
      keeping,
      async (exec, args) => { await (DesktopRollout as any).collection.updateOne({ _id: args[0]._id }, { $inc: { rev: 1 } }); return exec() },
      () => hookingUpdate(ending, async () => { throw network() },
        () => confirmTurn(w2.orgId, desktop2, { turn: asked2.turn, version: OFFER.version }, { ...w2.ctx(w2.tillA.id), parts: yesParts })),
      4,
    )
    expect(tries.hooked).toBe(4)
    expect(tries.result.result).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: 0 })
  })
})

// ── #1434 mend 1: the review's findings ────────────────────────────────────────────────────────

describe('#1434 mend 1: the turn\'s protocol page, held by the hub', () => {
  const ask = async (w: World, till: { id: string }, version: string, runs?: string, over: Partial<TurnCtx> = {}): Promise<any> =>
    askTurn(w.orgId, await w.row(till.id), { version, wayBack: true, ...(runs ? { runs } : {}) }, w.ctx(till.id, { offer: { version, minVersion: null }, ...over }))

  it('F1 (PE): an own turn at `installing` with no word: every ask is `own_turn`, its printing stays refused and the gate held, until its word', async () => {
    const w = await world()
    const t = await yes(w, w.tillA)
    const at = Date.now()
    await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version }, at)
    const installSince = new Date(at).toISOString()
    for (const runs of ['0.2.0', '0.2.0', undefined]) {
      expect(await ask(w, w.tillA, OFFER.version, runs)).toMatchObject({ reason: 'own_turn', turn: t, step: 'installing', retryAfterSec: 0 })
      expect(await deviceRefusedBy(w.deviceId)).toBe(t)
      expect((await w.sell()).body?.code).toBe('till_updating')
      expect(await tillTurnForGate()).toMatchObject({ held: true, installSince })
      expect(await ask(w, w.tillB, OFFER.version)).toMatchObject({ answer: 'no', reason: 'turn_held', holder: w.tillA.id })
    }
    // The hub trusts the word, and only the word: the shell says it once no installer of that turn runs or can start.
    expect(await word(w, w.tillA, { step: 'give_back', turn: t })).toMatchObject({ ack: true, acted: true })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect((await tillTurnForGate()).held).toBe(false)
  })

  it('F3 (PG): an own legacy hold met by an ask that runs another version is answered `own_turn` + `legacy`, refused or not; the hold and the gate stay', async () => {
    for (const kind of ['sells', 'not_offered', 'yes'] as const) {
      const w = await world()
      const t0 = Date.now()
      expect(await legacyManifestTurn(w.orgId, await w.row(w.tillA.id), OFFER, '0.2.0', t0)).toBe('serve')
      const held = (await rollout(w)).turn
      const over: Partial<TurnCtx> = {
        now: t0 + 1000,
        ...(kind === 'sells' ? { sells: async () => ({ sells: true, why: ['sale_in_hand'] } as any) } : {}),
        ...(kind === 'not_offered' ? { offer: OFFER } : {}),
      }
      const x = await ask(w, w.tillA, kind === 'not_offered' ? '9.9.9' : OFFER.version, '0.1.9', over)
      expect(x).toEqual({ answer: 'no', reason: 'own_turn', turn: held.name, version: OFFER.version, step: 'asked', legacy: true, retryAfterSec: 0 })
      expect((await rollout(w)).turn?.name).toBe(held.name)
      expect(await tillTurnForGate(t0 + 2000)).toEqual({ held: true, installSince: null, installSecsAgo: null })
      expect(await ask(w, w.tillB, OFFER.version, '0.2.0', { now: t0 + 2000 })).toMatchObject({ answer: 'no', reason: 'turn_held', holder: w.tillA.id })
    }
  })

  it('P6 (PD): `installing` said again (after `own_turn`, or its answer lost): `ack: true, acted: false`, and its install time is not renewed', async () => {
    const w = await world()
    const t = await yes(w, w.tillA)
    const at = Date.now() - 60_000
    expect(await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version }, at)).toMatchObject({ ack: true, acted: true })
    const own = await ask(w, w.tillA, OFFER.version, '0.2.0')
    expect(own).toMatchObject({ reason: 'own_turn', step: 'installing' })
    expect(await word(w, w.tillA, { step: 'installing', turn: own.turn, version: own.version })).toEqual({ step: 'installing', turn: t, ack: true, acted: false })
    expect((await rollout(w)).turn).toMatchObject({ step: 'installing', installingAt: new Date(at) })
    expect((await tillTurnForGate()).installSince).toBe(new Date(at).toISOString())
  })

  it('P3 (PC): its own sealed yes it did not hear is ended at its ask before any check, so `not_offered`, `runs_version` and `stopped` leave nothing refused', async () => {
    for (const kind of ['not_offered', 'runs_version', 'stopped'] as const) {
      const w = await world()
      const t = await yes(w, w.tillA)
      expect(await deviceRefusedBy(w.deviceId)).toBe(t)
      if (kind === 'stopped') await DesktopRollout.updateOne({ orgId: w.orgId, version: OFFER.version }, { $set: { state: 'stopped' } })
      const x = kind === 'not_offered'
        ? await ask(w, w.tillA, '1.2.4', '0.2.0', { offer: { version: '1.2.5', minVersion: null } })
        : await ask(w, w.tillA, OFFER.version, kind === 'runs_version' ? OFFER.version : '0.2.0')
      expect(x).toMatchObject({ answer: 'no', reason: kind })
      expect((await rollout(w)).turn).toBeNull()
      expect(await deviceRefusedBy(w.deviceId)).toBeNull()
      expect((await w.sell()).status).toBe(200)
    }
  })

  it('P7: `own_turn` at `failed` and at `going_back` names the version gone back to (`backTo`)', async () => {
    const w = await world()
    const t = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })
    await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })
    await word(w, w.tillA, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'failed', backTo: '0.2.0' })
    expect(await ask(w, w.tillA, OFFER.version, OFFER.version))
      .toEqual({ answer: 'no', reason: 'own_turn', turn: t, version: OFFER.version, step: 'failed', backTo: '0.2.0', retryAfterSec: 0 })
    expect(await confirmTurn(w.orgId, await w.row(w.tillA.id), { turn: t, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts })).toMatchObject({ answer: 'yes', turn: t })
    expect(await ask(w, w.tillA, OFFER.version, OFFER.version))
      .toEqual({ answer: 'no', reason: 'own_turn', turn: t, version: OFFER.version, step: 'going_back', backTo: '0.2.0', retryAfterSec: 0 })
  })

  it('F6 (mend 2): a way back counts as an install: from its own sealed yes the till\'s printing is refused, until `started` under the version gone back to', async () => {
    const w = await world()
    const t = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })
    await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })
    expect((await w.sell()).status).toBe(200)
    expect(await word(w, w.tillA, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'failed', backTo: '0.2.0' })).toMatchObject({ ack: true, acted: true })
    // #1434 mend 2 (ruling 1): the verdict refuses nothing; the way back's yes does.
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect(await confirmTurn(w.orgId, await w.row(w.tillA.id), { turn: t, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts })).toMatchObject({ answer: 'yes', turn: t })
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
    expect(await tillRefusedBy(w.orgId, { desktopId: w.tillA.id })).toBe(t)
    const sale = await w.sell()
    expect([sale.status, sale.body?.code]).toEqual([409, 'till_updating'])
    expect(await captureRejection(deviceTurn(w.deviceId, async () => 'printed'))).toBeInstanceOf(DeviceUpdatingError)
    expect((await rolloutsOf(w.orgId))[0].turn).toMatchObject({ step: 'going_back', refusing: true })
    expect(await word(w, w.tillA, { step: 'started', turn: t, version: '0.2.0' })).toMatchObject({ ack: true, acted: true })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect((await w.sell()).status).toBe(200)
  })

  it('F5: a primary stepping down, a write concern not met, a client not connected: `busy` at once, never a 500, and the turn ends', async () => {
    const stepDown = () => Object.assign(new Error('not primary'), { name: 'MongoServerError', code: 10107, codeName: 'NotWritablePrimary' })
    const steppedDown = () => Object.assign(new Error('stepped down'), { name: 'MongoServerError', code: 189, codeName: 'PrimarySteppedDown' })
    const concern = () => Object.assign(new Error('waiting for replication timed out'), { name: 'MongoWriteConcernError', code: 64 })
    const concernIn = () => Object.assign(new Error('write concern'), { name: 'MongoServerError', code: 2, writeConcernError: { code: 64 } })
    const notConnected = () => Object.assign(new Error('Client must be connected'), { name: 'MongoNotConnectedError' })
    for (const e of [stepDown, steppedDown, concern, concernIn, notConnected]) expect(boundedStepFailed(e())).toBe(true)
    // Not every error is the database changing hands: a bug is still a bug.
    expect(boundedStepFailed(Object.assign(new Error('E11000'), { name: 'MongoServerError', code: 11000 }))).toBe(false)
    expect(boundedStepFailed(new TypeError('x is undefined'))).toBe(false)

    const w = await world()
    const desktop = await w.row(w.tillA.id)
    const keepingPart = (args: any[]) => !!args[1]?.$push?.['turn.parts']
    for (const e of [stepDown, concern, notConnected]) {
      const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
      expect(asked.answer).toBe('yes')
      const { result, hooked } = await hookingUpdate(keepingPart, async () => { throw e() },
        () => confirmTurn(w.orgId, desktop, { turn: asked.turn, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts }))
      expect(hooked).toBe(1)
      expect(result).toEqual({ answer: 'no', reason: 'busy', retryAfterSec: 0, turn: asked.turn })
      expect(await eventually(async () => (await rollout(w)).turn === null)).toBe(true)
    }
  })

  it('F4: a move refused after its write undoes only what still holds this request\'s values: another\'s edit meanwhile is kept', async () => {
    const w = await world()
    const d2 = String((await createTestFiscalDevice(w.org._id, w.wh._id, {
      name: 'Eltrade B', deviceNumber: 'ED654321', manufacturer: 'eltrade', connectionType: 'desktop', status: 'online',
    } as any))._id)
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { startPath: '/pos' } })
    const save = (Desktop as any).prototype.save
    let t = ''
    ;(Desktop as any).prototype.save = async function (this: unknown, ...a: any[]) {
      ;(Desktop as any).prototype.save = save
      t = await yes(w, w.tillA)
      const saved = await save.apply(this, a)
      // Another admin, between this request's write and its undo: the name, the start page, and the device moved off
      // this till put on till B.
      await Desktop.updateOne({ _id: w.tillA.id }, { $set: { name: 'Theirs', startPath: '/theirs' } })
      await Desktop.updateOne({ _id: w.tillB.id }, { $addToSet: { fiscalDeviceIds: w.device._id } })
      return saved
    }
    let refused: any
    try {
      refused = await captureRejection(updateDesktop(w.orgId, w.tillA.id, { name: 'Renamed', startPath: '/invoices', fiscalDeviceIds: [d2] }))
    } finally {
      ;(Desktop as any).prototype.save = save
    }
    expect(t).not.toBe('')
    expect(refused).toMatchObject({ statusCode: 409, code: 'till_updating' })
    const row = await w.row(w.tillA.id)
    expect({ name: row.name, startPath: row.startPath, devices: row.fiscalDeviceIds.map(String) }).toEqual({ name: 'Theirs', startPath: '/theirs', devices: [] })
    expect((await w.row(w.tillB.id)).fiscalDeviceIds.map(String)).toEqual([w.deviceId])
  })

  it('F8: the device\'s turn asks the record with its bound, and the record\'s read carries that bound to the server (`maxTimeMS`)', async () => {
    const w = await world()
    expect(REFUSAL_READ_MS).toBe(10_000)
    const original = DesktopRollout.findOne
    const reads: any[] = []
    ;(DesktopRollout as any).findOne = function (this: unknown, ...args: any[]) {
      const q = (original as any).apply(DesktopRollout, args)
      reads.push(q)
      return q
    }
    try {
      expect(await refusalOfRecord(w.deviceId, 1234)).toBeNull()
    } finally {
      ;(DesktopRollout as any).findOne = original
    }
    expect(reads.map(q => q.getOptions().maxTimeMS)).toEqual([1234])
    let bound = 0
    try {
      setTurnRefusal(async (_id, ms) => { bound = ms; return null })
      expect(await deviceTurn(w.deviceId, async () => 'printed')).toBe('printed')
    } finally {
      setTurnRefusal(refusalOfRecord)
    }
    expect(bound).toBe(REFUSAL_READ_MS)
  })
})

describe('#1434 mend 2: the way back asks its own second question; a person\'s way out; `own_turn` first on the cloud', () => {
  /** The till's turn through its verdict `failed`: the turn's name, and the moment of the verdict. */
  async function failedTurn(w: World): Promise<{ t: string; failedAt: number }> {
    const t = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })
    await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })
    const failedAt = Date.now()
    expect(await word(w, w.tillA, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'failed', backTo: '0.2.0' }, failedAt)).toMatchObject({ ack: true, acted: true })
    return { t, failedAt }
  }
  const confirmOf = async (w: World, t: string, over: Partial<TurnCtx> = {}, parts: YesParts = yesParts): Promise<any> =>
    confirmTurn(w.orgId, await w.row(w.tillA.id), { turn: t, version: OFFER.version }, { ...w.ctx(w.tillA.id, over), parts })

  it('ruling 1 (Q1): at `failed` nothing is refused and the gate stays held; a sale in hand at the way back\'s question is `sells` and ends nothing; the free till\'s yes is sealed and refuses', async () => {
    const w = await world()
    const { t, failedAt } = await failedTurn(w)
    const r = await rollout(w)
    expect(r.state).toBe('stopped')
    expect(r.turn).toMatchObject({ name: t, step: 'failed', refusing: false, backTo: '0.2.0' })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect(await tillRefusedBy(w.orgId, { desktopId: w.tillA.id })).toBeNull()
    expect((await w.sell()).status).toBe(200)
    expect(await tillTurnForGate()).toMatchObject({ held: true, installSince: new Date(failedAt).toISOString() })
    // The rollout of that version is stopped; a till asking for the next one waits for this till's turn.
    expect(await askTurn(w.orgId, await w.row(w.tillB.id), { version: '1.2.4', wayBack: true }, w.ctx(w.tillB.id, { offer: { version: '1.2.4', minVersion: null } })))
      .toMatchObject({ answer: 'no', reason: 'turn_held', holder: w.tillA.id })
    // A sale in hand: the same check as an install's, and the turn stays the till's at `failed`, nothing refused.
    expect(await confirmOf(w, t, { sells: async () => ({ sells: true, why: ['sale_in_hand'] } as any) }))
      .toMatchObject({ answer: 'no', reason: 'sells', why: ['sale_in_hand'], turn: t })
    expect((await rollout(w)).turn).toMatchObject({ name: t, step: 'failed', refusing: false })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect((await w.sell()).status).toBe(200)
    // The server on its own trial: the same.
    expect(await confirmOf(w, t, { serverOnTrial: async () => true })).toMatchObject({ answer: 'no', reason: 'server_on_trial' })
    expect((await rollout(w)).turn).toMatchObject({ step: 'failed', refusing: false })
    // The till free: yes, sealed, and its printing refused from that yes.
    expect(await confirmOf(w, t)).toEqual({ answer: 'yes', turn: t, version: OFFER.version, notMade: true })
    const back = (await rollout(w)).turn
    expect(back).toMatchObject({ name: t, step: 'going_back', refusing: true, sealed: true })
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
    expect((await w.sell()).body?.code).toBe('till_updating')
    expect((await tillTurnForGate()).installSince).toBe(new Date(back.wayBackAt).toISOString())
    // Asked again (its answer lost, or a late copy): yes again, never `stale`; nothing renewed but the gate's clock, which
    // moves forward only (#1434 mend 4, ruling 2).
    expect(await confirmOf(w, t)).toEqual({ answer: 'yes', turn: t, version: OFFER.version, notMade: true })
    const again = (await rollout(w)).turn
    expect(again).toMatchObject({ step: 'going_back', refusing: true, sealed: true, confirmId: back.confirmId })
    expect(new Date(again.wayBackAt).getTime()).toBeGreaterThanOrEqual(new Date(back.wayBackAt).getTime())
    // Back on the version before: the turn ends, and the till sells.
    expect(await word(w, w.tillA, { step: 'started', turn: t, version: '0.2.0' })).toMatchObject({ ack: true, acted: true })
    expect((await rollout(w)).turn).toBeNull()
    expect((await w.sell()).status).toBe(200)
  })

  it('ruling 1: a receipt open at the way back\'s question ends nothing; a way back\'s yes kept and not sealed, met by a confirm, goes back to `failed`', async () => {
    const w = await world()
    const { t } = await failedTurn(w)
    const open: YesParts = { give: async () => ({ ok: false, given: [], reason: 'receipt_open' }), takeBack: async () => undefined }
    expect(await confirmOf(w, t, {}, open)).toMatchObject({ answer: 'no', reason: 'receipt_open', turn: t })
    const r = (await rollout(w)).turn
    expect(r).toMatchObject({ name: t, step: 'failed', refusing: false })
    expect(r.parts ?? []).toEqual([])
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    // A way back's yes kept, its seal not written (a confirm that gave up): met, it goes back to `failed`, `busy` at once.
    await DesktopRollout.updateOne({ orgId: w.orgId, 'turn.name': t }, { $set: { 'turn.step': 'going_back', 'turn.refusing': true, 'turn.sealed': false, 'turn.confirmId': 'gave-up', 'turn.wayBackAt': new Date() } })
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
    expect(await confirmOf(w, t)).toMatchObject({ answer: 'no', reason: 'busy', retryAfterSec: 0 })
    expect((await rollout(w)).turn).toMatchObject({ name: t, step: 'failed', refusing: false })
    expect((await rollout(w)).turn.confirmId).toBeUndefined()
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    // Asked again with the till free: the way back's yes.
    expect(await confirmOf(w, t)).toMatchObject({ answer: 'yes', turn: t })
  })

  it('ruling 1: at `failed`, `started` under the version gone back to (a way back with no hub\'s yes) and `verdict: back` end the turn; `give_back` and `installing` do nothing', async () => {
    const w = await world()
    const { t } = await failedTurn(w)
    expect(await word(w, w.tillA, { step: 'give_back', turn: t })).toMatchObject({ ack: true, acted: false })
    expect(await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })).toMatchObject({ ack: false, acted: false })
    expect(await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })).toMatchObject({ ack: true, acted: false })
    expect((await rollout(w)).turn).toMatchObject({ step: 'failed' })
    expect(await word(w, w.tillA, { step: 'started', turn: t, version: '0.2.0' })).toMatchObject({ ack: true, acted: true })
    expect((await rollout(w)).turn).toBeNull()

    const w2 = await world()
    const f2 = await failedTurn(w2)
    expect(await word(w2, w2.tillA, { step: 'verdict', turn: f2.t, version: OFFER.version, verdict: 'back', reason: 'rolled_back' })).toMatchObject({ ack: true, acted: true })
    expect((await rollout(w2)).turn).toBeNull()
  })

  it('ruling 2: "End this till\'s turn": an Administrator\'s only, refused before 15 minutes without a word, audited with the reason, and the next till gets yes', async () => {
    const w = await world()
    const t = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })
    const manager = await createTestUser(w.org._id, { role: 'manager', email: `m-${w.orgId}@t.test` } as any)
    const managerToken = await signer.sign({ id: String(manager._id), orgId: w.orgId, email: manager.email, username: manager.username, firstName: 'T', lastName: 'M' })
    const end = (token: string, id = w.tillA.id, body: unknown = { reason: 'switched off: looked at the till' }) => app.handle(new Request(`http://localhost/api/org/${w.orgId}/desktops/rollout/tills/${id}/end-turn`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))
    expect((await end(w.sellerToken)).status).toBe(403)
    expect((await end(managerToken)).status).toBe(403)
    // One who manages the desktops (admin.settings) but is no Administrator: the rest of the page, never this.
    const settings = await createTestUser(w.org._id, { role: 'manager', permissions: ['admin.settings'], email: `st-${w.orgId}@t.test` } as any)
    const settingsToken = await signer.sign({ id: String(settings._id), orgId: w.orgId, email: settings.email, username: settings.username, firstName: 'T', lastName: 'S' })
    expect((await app.handle(new Request(`http://localhost/api/org/${w.orgId}/desktops/rollout`, { headers: { authorization: `Bearer ${settingsToken}` } }))).status).toBe(200)
    expect((await end(settingsToken)).status).toBe(403)
    // A word of the turn within 15 minutes: refused, in our own words, and nothing changes.
    const early = await end(w.adminToken)
    expect(early.status).toBe(409)
    expect(await early.json()).toMatchObject({ code: 'turn_not_quiet' })
    expect((await rolloutsOf(w.orgId))[0].turn).toMatchObject({ step: 'installing', endable: false })
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
    // No word for 15 minutes, the till heard from all along (its shell cannot say whether its installer runs): Go on
    // without it stays refused, and the end is offered.
    const quiet = new Date(Date.now() - END_TURN_AFTER_MS - 1000)
    await DesktopRollout.updateOne({ orgId: w.orgId, 'turn.name': t }, { $set: { 'turn.lastWordAt': quiet, 'turn.installingAt': quiet } })
    expect((await goOn(w, OFFER.version, Date.now()))?.code).toBe('holder_not_silent')
    expect((await rolloutsOf(w.orgId))[0].turn).toMatchObject({ step: 'installing', endable: true })
    expect(await askTurn(w.orgId, await w.row(w.tillB.id), { version: OFFER.version, wayBack: true }, w.ctx(w.tillB.id)))
      .toMatchObject({ answer: 'no', reason: 'turn_held', holder: w.tillA.id })
    expect((await end(w.adminToken, w.tillA.id, { reason: '   ' })).status).toBe(422)
    // #1434 mend 3 (F6): another org's till, by this org's URL: not found, and nothing changes.
    const other = await createTestOrg()
    const elsewhere = await Desktop.create({
      orgId: other._id, name: 'ELSEWHERE', installationId: `inst-x-${Math.random()}`, machineId: 'm-x', publicKey: 'x'.repeat(60), status: 'active', appVersion: '0.2.0', lastSeenAt: new Date(),
    })
    const foreign = await end(w.adminToken, String(elsewhere._id))
    expect(foreign.status).toBe(404)
    expect(await foreign.json()).toMatchObject({ code: 'desktop_not_found' })
    expect((await rollout(w)).turn).toMatchObject({ name: t, step: 'installing' })
    const done = await end(w.adminToken)
    expect(done.status).toBe(200)
    expect(await done.json()).toEqual({ ok: true, version: OFFER.version })
    expect((await rollout(w)).turn).toBeNull()
    // #1434 mend 3 (F2): the till may still be installing: its devices STAY refused, as after *Go on without it*.
    expect((await rollout(w)).silentRefused).toMatchObject([{ name: t, desktopId: expect.anything(), deviceIds: [w.deviceId] }])
    expect((await rolloutsOf(w.orgId))[0].silentRefused).toEqual([w.tillA.id])
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
    const stillRefused = await w.sell()
    expect([stillRefused.status, stillRefused.body?.code]).toEqual([409, 'till_updating'])
    // The till that waited is told, and gets yes.
    expect((await w.row(w.tillB.id)).updateRequestedBy).toBe('turn')
    expect(await askTurn(w.orgId, await w.row(w.tillB.id), { version: OFFER.version, wayBack: true }, w.ctx(w.tillB.id))).toMatchObject({ answer: 'yes' })
    // The admin, having looked at the till, releases its devices: they print again.
    const released = await app.handle(new Request(`http://localhost/api/org/${w.orgId}/desktops/rollout/tills/${w.tillA.id}/release-devices`, {
      method: 'POST', headers: { authorization: `Bearer ${w.adminToken}`, 'content-type': 'application/json' }, body: JSON.stringify({}),
    }))
    expect(released.status).toBe(200)
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect((await w.sell()).status).toBe(200)
    // Who and why.
    await new Promise(r => setTimeout(r, 100))
    const entry: any = await AuditLog.findOne({ orgId: w.orgId, entityType: 'desktop', 'changes.field': 'turn' }).lean()
    expect(String(entry?.userId)).toBe(String(w.admin._id))
    expect(entry.changes[0]).toMatchObject({ oldValue: `${t} (installing)`, newValue: 'ended by an administrator: switched off: looked at the till' })
    // Nothing held now: refused.
    const none = await end(w.adminToken)
    expect(none.status).toBe(409)
    expect(await none.json()).toMatchObject({ code: 'no_turn_held' })
    expect((await end(w.adminToken, '0123456789abcdef01234567')).status).toBe(404)
  })

  it('ruling 4: a till that holds a turn is answered `own_turn` first on the cloud too, before `no_turn`', async () => {
    const w = await world()
    const t = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })
    const cloud = w.ctx(w.tillA.id, { cloud: true })
    expect(await askTurn(w.orgId, await w.row(w.tillA.id), { version: OFFER.version, wayBack: true, runs: '0.2.0' }, cloud))
      .toEqual({ answer: 'no', reason: 'own_turn', turn: t, version: OFFER.version, step: 'installing', retryAfterSec: 0 })
    // A till that holds none is answered as before.
    expect(await askTurn(w.orgId, await w.row(w.tillB.id), { version: OFFER.version, wayBack: true }, w.ctx(w.tillB.id, { cloud: true }))).toEqual({ answer: 'no_turn' })
  })
})

describe('#1434 mend 3: an undo never touches a sealed turn; End keeps the refusal; a move at `failed`; `started` said again', () => {
  const pause = (ms: number) => new Promise(r => setTimeout(r, ms))
  const backingToFailed = (args: any[]) => args[1]?.$set?.['turn.step'] === 'failed' && !!args[0]?.['turn.name']
  const endingByName = (args: any[]) => args[1]?.$set?.turn === null && !!args[0]?.['turn.name']
  /** The till's turn through its verdict `failed`. */
  async function failedTurn(w: World): Promise<string> {
    const t = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })
    await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })
    expect(await word(w, w.tillA, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'failed', backTo: '0.2.0' })).toMatchObject({ ack: true, acted: true })
    return t
  }
  const confirmOf = async (w: World, t: string, over: Partial<ConfirmCtx> = {}): Promise<any> =>
    confirmTurn(w.orgId, await w.row(w.tillA.id), { turn: t, version: OFFER.version }, { ...w.ctx(w.tillA.id), parts: yesParts, ...over })
  /**
   * A confirm whose seal LANDS and then answers past its deadline (the request arrived 6 s ago: 2 s are left), while
   * the undo it begins in its catch is held 1.5 s before it is written: what the till does meanwhile runs before it.
   */
  async function lateSeal(match: (args: any[]) => boolean, run: () => Promise<any>): Promise<{ first: any; landed: () => boolean }> {
    let landed = false
    const { result } = await hookingUpdate(match, async exec => { await pause(1_500); const r = await exec(); landed = true; return r }, async () => {
      const sealed = await hookingUpdate(sealing, async exec => { const r = await exec(); await pause(2_500); return r }, run)
      expect(sealed.hooked).toBe(1)
      return sealed.result
    })
    return { first: result, landed: () => landed }
  }

  it('ruling 1 (Z1): a way back\'s seal that lands but answers past its deadline stays; asked again at once it is yes, and the late undo touches nothing', async () => {
    const w = await world()
    const t = await failedTurn(w)
    const clock = () => performance.now()
    const { first, landed } = await lateSeal(backingToFailed, () => confirmOf(w, t, { clock, arrived: clock() - 6_000 }))
    expect(first).toEqual({ answer: 'no', reason: 'busy', retryAfterSec: 0, turn: t })
    // Sealed: asked again at once (busy 0), the way back's yes is said again, nothing renewed.
    const sealedTurn = (await rollout(w)).turn
    expect(sealedTurn).toMatchObject({ name: t, step: 'going_back', sealed: true, refusing: true })
    expect(await confirmOf(w, t)).toEqual({ answer: 'yes', turn: t, version: OFFER.version, notMade: true })
    // The first confirm's undo lands after: it matches nothing, and the way back that runs stays refused.
    const saidAgain = (await rollout(w)).turn
    expect(await eventually(async () => landed(), 4_000)).toBe(true)
    expect((await rollout(w)).turn).toMatchObject({ name: t, step: 'going_back', sealed: true, refusing: true, confirmId: sealedTurn.confirmId, wayBackAt: saidAgain.wayBackAt })
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
    expect((await w.sell()).body?.code).toBe('till_updating')
    expect(await askTurn(w.orgId, await w.row(w.tillA.id), { version: OFFER.version, runs: OFFER.version }, w.ctx(w.tillA.id)))
      .toMatchObject({ answer: 'no', reason: 'own_turn', turn: t, step: 'going_back', backTo: '0.2.0' })
    // Back on the version before: the turn ends, and the till sells.
    expect(await word(w, w.tillA, { step: 'started', turn: t, version: '0.2.0' })).toMatchObject({ ack: true, acted: true })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  }, 20_000)

  it('ruling 1 (Z1, its install twin): an install\'s seal that lands late stays until the till\'s own ask ends it; the late undo touches nothing', async () => {
    const w = await world()
    const desktop = await w.row(w.tillA.id)
    const asked: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    const clock = () => performance.now()
    const { first, landed } = await lateSeal(endingByName, () => confirmOf(w, asked.turn, { clock, arrived: clock() - 6_000 }))
    expect(first).toEqual({ answer: 'no', reason: 'busy', retryAfterSec: 0, turn: asked.turn })
    expect(await eventually(async () => landed(), 4_000)).toBe(true)
    // The undo landed after the seal: the sealed yes stays (refusing), never ended by a late undo.
    expect((await rollout(w)).turn).toMatchObject({ name: asked.turn, step: 'confirmed', sealed: true, refusing: true })
    expect(await deviceRefusedBy(w.deviceId)).toBe(asked.turn)
    // The till, told `busy` 0, asks again at once: its own sealed yes it never heard ends there, a new name is given.
    const again: any = await askTurn(w.orgId, desktop, { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))
    expect(again).toMatchObject({ answer: 'yes' })
    expect(again.turn).not.toBe(asked.turn)
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect(await word(w, w.tillA, { step: 'installing', turn: asked.turn, version: OFFER.version })).toMatchObject({ ack: false })
  }, 20_000)

  it('ruling 1: a way back\'s yes kept and not sealed, met by a second confirm, sealed just before that confirm\'s undo: the seal stays, and the second confirm says yes', async () => {
    const w = await world()
    const t = await failedTurn(w)
    await DesktopRollout.updateOne(
      { orgId: w.orgId, 'turn.name': t },
      { $set: { 'turn.step': 'going_back', 'turn.refusing': true, 'turn.sealed': false, 'turn.confirmId': 'first-confirm', 'turn.wayBackAt': new Date(), 'turn.deviceIds': [w.deviceId] } },
    )
    const { result, hooked } = await hookingUpdate(backingToFailed, async exec => {
      // The first confirm's seal lands between this confirm's read and its undo.
      await DesktopRollout.updateOne({ orgId: w.orgId, 'turn.name': t, 'turn.confirmId': 'first-confirm' }, { $set: { 'turn.sealed': true } })
      return exec()
    }, () => confirmOf(w, t))
    expect(hooked).toBe(1)
    expect(result).toEqual({ answer: 'yes', turn: t, version: OFFER.version, notMade: true })
    expect((await rollout(w)).turn).toMatchObject({ name: t, step: 'going_back', sealed: true, refusing: true, confirmId: 'first-confirm' })
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
  })

  it('F4: a fiscal device moved onto a till at `failed` is taken, and its way back\'s yes refuses it; at `going_back` a move on is refused', async () => {
    const w = await world()
    const d2 = String((await createTestFiscalDevice(w.org._id, w.wh._id, {
      name: 'Eltrade B', deviceNumber: 'ED654321', manufacturer: 'eltrade', connectionType: 'desktop', status: 'online',
    } as any))._id)
    const t = await failedTurn(w)
    await updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [w.deviceId, d2] })
    expect(((await w.row(w.tillA.id)).fiscalDeviceIds ?? []).map(String)).toEqual([w.deviceId, d2])
    // The way back's second question reads the till's devices again: its yes refuses both.
    expect(await confirmOf(w, t)).toMatchObject({ answer: 'yes', turn: t })
    expect((await rollout(w)).turn.deviceIds.map(String)).toEqual([w.deviceId, d2])
    expect(await deviceRefusedBy(d2)).toBe(t)
    // At `going_back`, as at an install: a device moved off is taken, one moved on is refused and nothing is written.
    await updateDesktop(w.orgId, w.tillA.id, { fiscalDeviceIds: [w.deviceId] })
    const refused = await captureRejection(updateDesktop(w.orgId, w.tillA.id, { name: 'Renamed', fiscalDeviceIds: [w.deviceId, d2] }))
    expect(refused).toMatchObject({ statusCode: 409, code: 'till_updating' })
    expect(((await w.row(w.tillA.id)).fiscalDeviceIds ?? []).map(String)).toEqual([w.deviceId])
    expect((await w.row(w.tillA.id)).name).toBe('TILL-A')
  })

  it('F5: `started` said again at `started` (its answer lost) is acknowledged and acted on in nothing', async () => {
    const w = await world()
    const t = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })
    expect(await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })).toMatchObject({ ack: true, acted: true })
    const startedAt = (await rollout(w)).turn.startedAt
    expect(await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })).toMatchObject({ ack: true, acted: false })
    expect((await rollout(w)).turn).toMatchObject({ step: 'started', startedAt })
  })
})

describe('#1434 mend 4: an ended turn is not replaced by a new one; a way back\'s yes said again moves the gate\'s clock', () => {
  /** A's turn at `installing`, ended by an Administrator once quiet: its devices stay refused. A printer answered. */
  async function endedTurn(w: World): Promise<string> {
    const t = await yes(w, w.tillA)
    expect(await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })).toMatchObject({ ack: true, acted: true })
    expect(await endTillTurn(w.orgId, w.tillA.id, Date.now() + END_TURN_AFTER_MS + 60_000)).toMatchObject({ turn: t, step: 'installing' })
    // Nothing of the order would keep A waiting: only the ended turn does.
    await DesktopRollout.updateOne({ orgId: w.orgId, version: OFFER.version }, { $set: { printerAnswered: true } })
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
    return t
  }
  const ask = async (w: World, till: { id: string }, over: Partial<TurnCtx> = {}): Promise<any> =>
    askTurn(w.orgId, await w.row(till.id), { version: OFFER.version, wayBack: true, runs: '0.2.0' }, w.ctx(till.id, over))
  const confirmOf = async (w: World, till: { id: string }, turn: string, over: Partial<TurnCtx> = {}): Promise<any> =>
    confirmTurn(w.orgId, await w.row(till.id), { turn, version: OFFER.version }, { ...w.ctx(till.id, over), parts: yesParts })
  const turnEnded = (t: string) => ({ answer: 'no', reason: 'turn_ended', turn: t, version: OFFER.version, retryAfterSec: BUSY_AGAIN_SEC })

  it('ruling 1 (Y2b): End at `installing`, then the shell asks: `turn_ended`, no new turn, its devices refused; another till goes on; `give_back` naming the ended turn frees it, and the next ask gets a turn', async () => {
    const w = await world()
    const t = await endedTurn(w)
    // Its shell, which cannot say whether its installer runs, asks: never a new turn, on the cloud never `no_turn`.
    expect(await ask(w, w.tillA)).toEqual(turnEnded(t))
    expect(await ask(w, w.tillA, { cloud: true })).toEqual(turnEnded(t))
    expect(await confirmOf(w, w.tillA, t)).toEqual(turnEnded(t))
    expect(await DesktopRollout.countDocuments({ orgId: w.orgId, 'turn.name': { $exists: true } })).toBe(0)
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
    expect((await w.sell()).body?.code).toBe('till_updating')
    // Another till of the shop is not held by it: B gets its turn, and gives it back.
    const b = await ask(w, w.tillB)
    expect(b.answer).toBe('yes')
    expect(await word(w, w.tillB, { step: 'give_back', turn: b.turn })).toMatchObject({ ack: true, acted: true })
    expect(await ask(w, w.tillA)).toEqual(turnEnded(t))
    // Its word naming the ended turn (once it knows no installer of it runs): acknowledged, acted on in nothing, freed.
    expect(await word(w, w.tillA, { step: 'give_back', turn: t })).toMatchObject({ ack: true, acted: false })
    expect((await rollout(w)).silentRefused).toEqual([])
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect((await w.sell()).status).toBe(200)
    const next = await ask(w, w.tillA)
    expect(next.answer).toBe('yes')
    expect(next.turn).not.toBe(t)
    expect(await confirmOf(w, w.tillA, next.turn)).toEqual({ answer: 'yes', turn: next.turn, version: OFFER.version })
  })

  it('ruling 1: `started` naming the ended turn frees it too; its `installing` does not', async () => {
    const w = await world()
    const t = await endedTurn(w)
    expect(await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })).toMatchObject({ ack: false, acted: false })
    expect(await ask(w, w.tillA)).toEqual(turnEnded(t))
    expect(await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })).toMatchObject({ ack: true, acted: false })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect((await ask(w, w.tillA)).answer).toBe('yes')
  })

  it('ruling 1: with no word, the admin\'s "release its devices" frees it, and the next ask gets a turn', async () => {
    const w = await world()
    await endedTurn(w)
    expect(await releaseTillDevices(w.orgId, w.tillA.id)).toEqual([OFFER.version])
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
    expect((await ask(w, w.tillA)).answer).toBe('yes')
  })

  it('ruling 1: a word of a later turn of its own frees no refusal kept for an earlier one (a record kept from before this rule)', async () => {
    const w = await world()
    const later = await yes(w, w.tillA, '1.2.4')
    expect(await word(w, w.tillA, { step: 'installing', turn: later, version: '1.2.4' })).toMatchObject({ ack: true, acted: true })
    await DesktopRollout.create({ orgId: w.org._id, version: '1.2.3', silentRefused: [{ name: 'earlier', desktopId: w.tillA.id, deviceIds: [w.deviceId], at: new Date() }] })
    expect(await word(w, w.tillA, { step: 'started', turn: later, version: '1.2.4' })).toMatchObject({ ack: true, acted: true })
    expect(await word(w, w.tillA, { step: 'verdict', verdict: 'passed', printerAnswered: true, turn: later, version: '1.2.4' })).toMatchObject({ ack: true, acted: true })
    expect((await rollout(w, '1.2.3')).silentRefused.map((s: any) => s.name)).toEqual(['earlier'])
    expect(await deviceRefusedBy(w.deviceId)).toBe('earlier')
    // Only its word naming that turn frees it.
    expect(await word(w, w.tillA, { step: 'give_back', turn: 'earlier' })).toMatchObject({ ack: true, acted: false })
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })

  it('ruling 2: a way back\'s sealed yes said again moves the gate\'s clock and the silence forward to it, never back; the refusal stays as it was', async () => {
    const w = await world()
    const t = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })
    await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })
    expect(await word(w, w.tillA, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'failed', backTo: '0.2.0' })).toMatchObject({ acted: true })
    const t0 = Date.now()
    const yesT = { answer: 'yes', turn: t, version: OFFER.version, notMade: true }
    expect(await confirmOf(w, w.tillA, t, { now: t0 })).toEqual(yesT)
    const sealed = (await rollout(w)).turn
    expect(new Date(sealed.wayBackAt).getTime()).toBe(t0)
    expect((await tillTurnForGate(t0 + 1000)).installSince).toBe(new Date(t0).toISOString())
    // Its answer lost, asked again 20 minutes on: yes, and the gate is held 15 minutes from then (until t0 + 35 min).
    const t20 = t0 + 20 * 60_000
    expect(await confirmOf(w, w.tillA, t, { now: t20 })).toEqual(yesT)
    expect(await tillTurnForGate(t0 + 34 * 60_000)).toEqual({ held: true, installSince: new Date(t20).toISOString(), installSecsAgo: 14 * 60 })
    // A late copy from before moves it back nothing.
    expect(await confirmOf(w, w.tillA, t, { now: t0 + 60_000 })).toEqual(yesT)
    expect(new Date((await rollout(w)).turn.wayBackAt).getTime()).toBe(t20)
    // The holder's silence runs from it too: 30 minutes from the first yes, not silent.
    expect((await goOn(w, OFFER.version, t0 + 30 * 60_000))?.code).toBe('holder_not_silent')
    // The refusal is as it was.
    expect((await rollout(w)).turn).toMatchObject({ name: t, step: 'going_back', refusing: true, sealed: true, confirmId: sealed.confirmId })
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
  })
})

describe('#1434 mend 5: a way back\'s yes said again is a word of the turn for "End this till\'s turn" too', () => {
  const confirmOf = async (w: World, till: { id: string }, turn: string, over: Partial<TurnCtx> = {}): Promise<any> =>
    confirmTurn(w.orgId, await w.row(till.id), { turn, version: OFFER.version }, { ...w.ctx(till.id, over), parts: yesParts })

  it('F1 (review 5\'s W1): sealed at t0, said again at t0 + 14 min: End at t0 + 15 min 5 s is refused (`turn_not_quiet`) and the gate held; at t0 + 29 min 10 s it is allowed', async () => {
    const w = await world()
    const t = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })
    await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })
    expect(await word(w, w.tillA, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'failed', backTo: '0.2.0' })).toMatchObject({ acted: true })
    const t0 = Date.now()
    const yesT = { answer: 'yes', turn: t, version: OFFER.version, notMade: true }
    expect(await confirmOf(w, w.tillA, t, { now: t0 })).toEqual(yesT)
    // Its answer lost, asked again 14 minutes on: yes, and that is the till's latest word of its turn.
    const t14 = t0 + 14 * 60_000
    expect(await confirmOf(w, w.tillA, t, { now: t14 })).toEqual(yesT)
    expect(new Date((await rollout(w)).turn.lastWordAt).getTime()).toBe(t14)
    // 15 minutes 5 seconds from the seal, 65 seconds from the yes the till was told: not quiet.
    const early = await captureRejection(endTillTurn(w.orgId, w.tillA.id, t0 + 15 * 60_000 + 5_000))
    expect(early).toBeInstanceOf(RolloutError)
    expect(early).toMatchObject({ statusCode: 409, code: 'turn_not_quiet' })
    expect((await rollout(w)).turn).toMatchObject({ name: t, step: 'going_back', refusing: true, sealed: true })
    expect((await tillTurnForGate(t0 + 15 * 60_000 + 10_000)).held).toBe(true)
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
    // 15 minutes 10 seconds from the repeat: allowed, and its devices stay refused.
    expect(await endTillTurn(w.orgId, w.tillA.id, t0 + 29 * 60_000 + 10_000)).toMatchObject({ turn: t, step: 'going_back' })
    expect((await rollout(w)).turn).toBeNull()
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
  })
})

// ── #1476: the hub lifts `printer_unproven` from what the till's own device answers ──────────────

/** #1476: a third till, C, with a device of its own: the next device till, held `printer_unproven`. */
async function deviceTillC(w: World, name = 'C') {
  const device = await createTestFiscalDevice(w.org._id, w.wh._id, {
    name: `Eltrade ${name}`, deviceNumber: name === 'C' ? 'ED654321' : `ED-${name}`, manufacturer: 'eltrade', connectionType: 'desktop', status: 'online',
  } as any)
  const d = await Desktop.create({
    orgId: w.org._id, name: `TILL-${name}`, installationId: `inst-${name}-${Math.random()}`, machineId: `m-${name}`, publicKey: 'x'.repeat(60),
    status: 'active', appVersion: '0.2.0', fiscalDeviceIds: [device._id], lastSeenAt: new Date(),
  })
  return { id: String(d._id), deviceId: String(device._id) }
}

/** C's first question. */
const askOf = async (w: World, till: { id: string }): Promise<any> =>
  askTurn(w.orgId, await w.row(till.id), { version: OFFER.version, wayBack: true }, w.ctx(till.id))

/** Till A's install of 1.2.3 as a 0.1.18 shell makes it: its new version's report (the row runs 1.2.3), `started`, `passed`. */
async function passA(w: World, more: Record<string, unknown> = {}): Promise<string> {
  const t = await yes(w, w.tillA)
  await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })
  await Desktop.updateOne({ _id: w.tillA.id }, { $set: { appVersion: OFFER.version } })
  await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })
  expect(await word(w, w.tillA, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'passed', ...more })).toMatchObject({ acted: true })
  return t
}

/**
 * #1672: after *Release again* C is the first with a device again, and the proof is asked for of C's own printer: D waits
 * while C holds the turn, and `printer_unproven` once C passed with no word of its printer.
 */
async function newFirst(w: World, c: { id: string }): Promise<void> {
  const d = await deviceTillC(w, 'D')
  const t = await yes(w, c)
  await word(w, c, { step: 'installing', turn: t, version: OFFER.version })
  await Desktop.updateOne({ _id: c.id }, { $set: { appVersion: OFFER.version } })
  await word(w, c, { step: 'started', turn: t, version: OFFER.version })
  expect(await askOf(w, d)).toMatchObject({ reason: 'turn_held' })
  await word(w, c, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'passed' })
  expect(await askOf(w, d)).toMatchObject({ answer: 'no', reason: 'printer_unproven' })
}
/** A's report under the version it went back to: its row runs that one again. */
const reportsBack = (w: World) => Desktop.updateOne({ _id: w.tillA.id }, { $set: { appVersion: '0.2.0' } })

/** A printer A's own bridge registered here: it names its till, as `fiscal-bridge.ts#register` does. */
function heldByA(w: World, printer: any): void {
  registerPrinter(w.deviceId, printer, { orgId: w.orgId, desktopId: w.tillA.id })
}

/** The proof is noted off the answer's path: read until it lands, or 3 s. */
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  let v = await read()
  for (let i = 0; i < 60 && !ok(v); i++) {
    await new Promise(r => setTimeout(r, 50))
    v = await read()
  }
  return v
}
/** Long enough for an answer's note, had it been made, to land. */
const settle = () => new Promise(r => setTimeout(r, 300))

/** A stand-in for a till's bridge socket: each command it is sent, the simulator answers through the hub's handler. */
function bridgeSocket(sim: EltradeSimulator) {
  const sent: any[] = []
  const ws: any = {
    raw: { id: Math.random() },
    sent,
    close: () => {},
    has: (type: string) => sent.some(m => m.type === type),
    send: (s: string) => {
      const msg = JSON.parse(s)
      sent.push(msg)
      if (msg.type !== 'fiscal:command') return
      const frame = Buffer.from(msg.frame, 'base64')
      void (async () => {
        const collector = new IslResponseCollector(frame[2])
        collector.push(new Uint8Array(await sim.exchange(frame)))
        await handleMessage(ws, { type: 'fiscal:response', commandId: msg.commandId, frame: Buffer.from(collector.bytes()).toString('base64') })
      })()
    },
  }
  return ws
}

describe('#1476: the hub lifts `printer_unproven` from what the till\'s own device answers', () => {
  it('a device till updated, its device healthy through its own bridge: the next device till is told, and gets its turn', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    await passA(w)
    // As before: a 0.1.18 shell says no `printerAnswered`, so C waits, with the words it had.
    expect(await askOf(w, c)).toMatchObject({ answer: 'no', reason: 'printer_unproven', retryAfterSec: ASK_AGAIN_SEC })
    expect(await rollout(w)).toMatchObject({ printerAnswered: false, deviceTillTook: true })
    // A's device answers a status read through A's bridge, under 1.2.3.
    heldByA(w, new EltradeFiscalPrinter(async (frame: Buffer) => w.sim.exchange(frame), w.deviceId))
    expect(await getPrinter(w.deviceId).getStatus()).toMatchObject({ connected: true, errors: [] })
    const r = await until(() => rollout(w), x => x.printerAnswered)
    expect(r).toMatchObject({ printerAnswered: true, printerProof: { by: 'device_status', deviceId: w.deviceId } })
    expect(String(r.printerProof.desktopId)).toBe(w.tillA.id)
    // C, which waited for it, is told at once (`by: turn`), and gets its turn.
    expect((await until(() => w.row(c.id), x => x.updateRequestedBy === 'turn')).updateRequestedBy).toBe('turn')
    expect(await askOf(w, c)).toMatchObject({ answer: 'yes' })
  })

  it('a device that answers unhealthy, or not at all, proves nothing; the same device answering healthy then does', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    await passA(w)
    let silent = false
    let status: any = { connected: true, paperPresent: false, fiscalMemoryOk: true, errors: ['out of paper'], warnings: [] }
    heldByA(w, {
      getStatus: async () => {
        if (silent) throw new Error('Fiscal bridge command timeout (60000ms)')
        return status
      },
      readDateTime: async () => { throw new Error('Fiscal bridge command timeout (60000ms)') },
    })
    // Out of paper: answered, and unhealthy.
    expect((await getPrinter(w.deviceId).getStatus()).errors).toEqual(['out of paper'])
    // A read that failed, as a driver says it: `connected: false`.
    status = { connected: false, paperPresent: false, fiscalMemoryOk: false, errors: ['timeout'] }
    expect((await getPrinter(w.deviceId).getStatus()).connected).toBe(false)
    // Silent: no answer at all.
    silent = true
    expect(await captureRejection(getPrinter(w.deviceId).getStatus())).toBeInstanceOf(Error)
    expect(await captureRejection(getPrinter(w.deviceId).readDateTime())).toBeInstanceOf(Error)
    await settle()
    const held = await rollout(w)
    expect(held.printerAnswered).toBe(false)
    expect(held.printerProof ?? null).toBeNull()
    expect(await askOf(w, c)).toMatchObject({ answer: 'no', reason: 'printer_unproven', retryAfterSec: ASK_AGAIN_SEC })
    // The same device, healthy (a warning stops nothing): proven.
    silent = false
    status = { connected: true, paperPresent: true, fiscalMemoryOk: true, errors: [], warnings: ['paper is running low'] }
    await getPrinter(w.deviceId).getStatus()
    expect((await until(() => rollout(w), x => x.printerAnswered)).printerProof).toMatchObject({ by: 'device_status' })
    expect(await askOf(w, c)).toMatchObject({ answer: 'yes' })
  })

  it('what counts as a healthy answer', () => {
    expect(healthyAnswer('getStatus', { connected: true, errors: [] })).toBe(true)
    expect(healthyAnswer('getStatus', { connected: true })).toBe(true)
    expect(healthyAnswer('getStatus', { connected: true, errors: ['fiscal memory is full'] })).toBe(false)
    expect(healthyAnswer('getStatus', { connected: false, errors: [] })).toBe(false)
    expect(healthyAnswer('getStatus', undefined)).toBe(false)
    // A command the device carried out is an answer; opening or closing the transport reaches no device.
    expect(healthyAnswer('closeFiscalReceipt', { fiscalReceiptNumber: '12' })).toBe(true)
    expect(healthyAnswer('readDateTime', new Date())).toBe(true)
    expect(healthyAnswer('connect', undefined)).toBe(false)
    expect(healthyAnswer('disconnect', undefined)).toBe(false)
  })

  it('an answer from before the till ran the version, or while it installs, proves nothing, and none is kept for later; a till gone back neither', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    const t0 = Date.now()
    // Before its turn, under 0.2.0.
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId, t0)).toEqual([])
    const t = await yes(w, w.tillA)
    // B (no device) waits for the turn meanwhile: it is no till the printer's proof names.
    expect(await askOf(w, w.tillB)).toMatchObject({ reason: 'turn_held' })
    await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })
    // While it installs: its new shell's first report may already say 1.2.3 before it can say `started` (section 6).
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { appVersion: OFFER.version } })
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId, t0 + PROOF_EVERY_MS + 1)).toEqual([])
    expect((await rollout(w)).printerAnswered).toBe(false)
    // Passed with no answer since: nothing kept from before counts, and C waits.
    await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })
    expect(await word(w, w.tillA, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'passed' })).toMatchObject({ acted: true })
    expect(await askOf(w, c)).toMatchObject({ reason: 'printer_unproven' })
    // An answer within `PROOF_EVERY_MS` of the last look is not looked at (a receipt is a dozen commands).
    expect(PROOF_EVERY_MS).toBe(30_000)
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId, t0 + PROOF_EVERY_MS + 1000)).toEqual([])
    expect((await rollout(w)).printerAnswered).toBe(false)
    // The first one past it, after the till passed: proven, and C (which waits for it) is named to be told.
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId, t0 + 2 * PROOF_EVERY_MS + 2)).toEqual([c.id])
    expect(await rollout(w)).toMatchObject({ printerAnswered: true, printerProof: { by: 'device_status', deviceId: w.deviceId } })

    // A till that passed and then went back (its row runs 0.2.0 again): its device's answer proves nothing of 1.2.3.
    const w2 = await world()
    const c2 = await deviceTillC(w2)
    await passA(w2)
    await Desktop.updateOne({ _id: w2.tillA.id }, { $set: { appVersion: '0.2.0' } })
    expect(await provePrinterByDevice(w2.orgId, w2.tillA.id, w2.deviceId)).toEqual([])
    expect((await rollout(w2)).printerAnswered).toBe(false)
    expect(await askOf(w2, c2)).toMatchObject({ reason: 'printer_unproven' })
  })

  it('an answer through another till\'s bridge proves nothing: the waiting till\'s own device, a device that is not the bridge\'s till\'s, another org', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    await passA(w)
    // C runs 1.2.3 (installed by hand, say), but did not pass it here.
    await Desktop.updateOne({ _id: c.id }, { $set: { appVersion: OFFER.version } })
    expect(await provePrinterByDevice(w.orgId, c.id, c.deviceId)).toEqual([])
    // A's device under C's name, and under B's, which carries none and passed 1.2.3 itself (a device moved off it, say):
    // not the bridge's till's own device.
    const tb = await yes(w, w.tillB)
    await word(w, w.tillB, { step: 'installing', turn: tb, version: OFFER.version })
    await Desktop.updateOne({ _id: w.tillB.id }, { $set: { appVersion: OFFER.version } })
    await word(w, w.tillB, { step: 'started', turn: tb, version: OFFER.version })
    expect(await word(w, w.tillB, { step: 'verdict', turn: tb, version: OFFER.version, verdict: 'passed' })).toMatchObject({ acted: true })
    expect(await provePrinterByDevice(w.orgId, c.id, w.deviceId)).toEqual([])
    expect(await provePrinterByDevice(w.orgId, w.tillB.id, w.deviceId)).toEqual([])
    // A till of the org named under another org.
    const other = await createTestOrg()
    expect(await provePrinterByDevice(String(other._id), w.tillA.id, w.deviceId)).toEqual([])
    // C's device answering healthy through C's own bridge: nothing either.
    registerPrinter(c.deviceId, new EltradeFiscalPrinter(async (frame: Buffer) => new EltradeSimulator().exchange(frame), c.deviceId), { orgId: w.orgId, desktopId: c.id })
    registered.push(c.deviceId)
    expect((await getPrinter(c.deviceId).getStatus()).connected).toBe(true)
    await settle()
    expect((await rollout(w)).printerAnswered).toBe(false)
    expect(await askOf(w, c)).toMatchObject({ reason: 'printer_unproven' })
  })

  it('a till without a device is unaffected: after a device till passed with no printer proven, it gets its turn', async () => {
    const w = await world()
    await passA(w)
    expect(await rollout(w)).toMatchObject({ printerAnswered: false, deviceTillTook: true })
    expect(await askOf(w, w.tillB)).toMatchObject({ answer: 'yes' })
  })

  it('the shell\'s `printerAnswered` still proves it, and wins: a device\'s answer never writes over it, and it takes the place of one', async () => {
    // The shell first.
    const w = await world()
    const c = await deviceTillC(w)
    const t = await passA(w, { printerAnswered: true })
    expect(await rollout(w)).toMatchObject({ printerAnswered: true, printerProof: { by: 'shell', turn: t } })
    expect(String((await rollout(w)).printerProof.desktopId)).toBe(w.tillA.id)
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId)).toEqual([])
    expect((await rollout(w)).printerProof).toMatchObject({ by: 'shell', turn: t })
    expect(await askOf(w, c)).toMatchObject({ answer: 'yes' })

    // The device first, while its till is at `started` (its own word that it runs the version), then the shell says it.
    const w2 = await world()
    const c2 = await deviceTillC(w2)
    const t2 = await yes(w2, w2.tillA)
    await word(w2, w2.tillA, { step: 'installing', turn: t2, version: OFFER.version })
    await Desktop.updateOne({ _id: w2.tillA.id }, { $set: { appVersion: OFFER.version } })
    await word(w2, w2.tillA, { step: 'started', turn: t2, version: OFFER.version })
    expect(await provePrinterByDevice(w2.orgId, w2.tillA.id, w2.deviceId)).toEqual([])
    // Mend 3 (ruling 2): stored, and not counted yet: A has not passed.
    expect(await rollout(w2)).toMatchObject({ printerAnswered: false, printerProof: { by: 'device_status' } })
    // The turn is A's still: C waits for it, not for a printer.
    expect(await askOf(w2, c2)).toMatchObject({ reason: 'turn_held' })
    await word(w2, w2.tillA, { step: 'verdict', turn: t2, version: OFFER.version, verdict: 'passed', printerAnswered: true })
    expect((await rollout(w2)).printerProof).toMatchObject({ by: 'shell', turn: t2 })
    expect(await askOf(w2, c2)).toMatchObject({ answer: 'yes' })
  })

  it('a till\'s bridge, registered with its desktop token, names its till: what the device answers through it proves the printer', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    await passA(w)
    expect(await askOf(w, c)).toMatchObject({ reason: 'printer_unproven' })
    // The world's presence row names no till: A's bridge takes the device as a till reconnecting would.
    await FiscalPresence.deleteMany({ orgId: w.org._id })
    const ws = bridgeSocket(w.sim)
    try {
      await handleMessage(ws, { type: 'fiscal:bridge:register', deviceNumber: w.device.deviceNumber, token: w.tillA.token })
      expect(ws.has('fiscal:bridge:registered')).toBe(true)
      // The hub's own read after the registration (FR-20.128): through the counted printer, carried by A's bridge to its
      // device and answered.
      await until(async () => ws.has('fiscal:bridge:info'), x => x)
      expect(ws.sent.filter((m: any) => m.type === 'fiscal:command').map((m: any) => m.probe)).toContain(true)
      const r = await until(() => rollout(w), x => x.printerAnswered)
      expect(r.printerProof).toMatchObject({ by: 'device_status', deviceId: w.deviceId })
      expect(String(r.printerProof.desktopId)).toBe(w.tillA.id)
    } finally {
      await handleClose(ws)
    }
  })
})

// ── #1476 mend 1: a proof from a till that went back is dropped; the status read proves; the proof is no request's ──

/** Till A's install of 1.2.3 up to `started` (its row runs 1.2.3), as a 0.1.18 shell makes it: its turn's name. */
async function startA(w: World): Promise<string> {
  const t = await yes(w, w.tillA)
  await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })
  await Desktop.updateOne({ _id: w.tillA.id }, { $set: { appVersion: OFFER.version } })
  await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })
  return t
}

/** A device's proof written by hand: one a process kept when it stopped between a word's write and the proof's drop. */
const leftProof = (w: World, desktopId: string, by: 'device_status' | 'shell' = 'device_status') => DesktopRollout.updateOne(
  { orgId: w.orgId, version: OFFER.version },
  { $set: { printerAnswered: true, printerProof: { by, desktopId, deviceId: w.deviceId, turn: 'x', at: new Date() } } },
)

const fiscalGet = async (w: World, path: string) => {
  const res = await app.handle(new Request(`http://localhost/api/org/${w.orgId}/fiscal/device/${w.deviceId}/${path}`, {
    headers: { authorization: `Bearer ${w.adminToken}` },
  }))
  return { status: res.status, body: (await res.json().catch(() => null)) as any }
}

describe('#1476 mend 1: a device\'s proof from a till that went back is dropped; the status read proves; the proof is no request\'s', () => {
  it('ruling 1 (RVP1): A\'s device answered at `started`, then A said `verdict: back`: the proof is dropped, and after *Release again* it lets nobody go: C is the first again (#1672)', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    await startA(w)
    // A's device answers under 1.2.3 while A is at `started`: kept, to count once A passes (mend 3: not said yet).
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId)).toEqual([])
    expect(await rollout(w)).toMatchObject({ printerAnswered: false, printerProof: { by: 'device_status' } })
    const t = (await rollout(w)).turn.name
    expect(await word(w, w.tillA, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'back', reason: 'rolled_back' })).toMatchObject({ acted: true })
    // Its till went back: the device's answer proved nothing of 1.2.3.
    const back = await rollout(w)
    expect(back).toMatchObject({ state: 'stopped', printerAnswered: false })
    expect(back.printerProof ?? null).toBeNull()
    await releaseAgain(w.orgId, OFFER.version)
    expect(await askOf(w, c)).toMatchObject({ answer: 'no', reason: 'printer_unproven', retryAfterSec: ASK_AGAIN_SEC })
    // A's device answering again (its row still says 1.2.3) proves nothing: A neither holds `started` nor passed.
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId, Date.now() + PROOF_EVERY_MS + 1)).toEqual([])
    expect((await rollout(w)).printerAnswered).toBe(false)
    // C waited above while A's row still ran 1.2.3. Once A reports the version before, C goes, not on A's proof but as the
    // first again (until #1672 it waited for ever), and D waits for C's.
    await reportsBack(w)
    await newFirst(w, c)

    // The control: the same without A's device answering.
    const w2 = await world()
    const c2 = await deviceTillC(w2)
    const t2 = await startA(w2)
    await word(w2, w2.tillA, { step: 'verdict', turn: t2, version: OFFER.version, verdict: 'back' })
    await releaseAgain(w2.orgId, OFFER.version)
    expect(await askOf(w2, c2)).toMatchObject({ answer: 'no', reason: 'printer_unproven' })
    await reportsBack(w2)
    await newFirst(w2, c2)
  })

  it('ruling 1 (RVP2): `verdict: failed` drops it too; a proof that landed at `failed` goes with `started` under the version gone back to', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    const t = await startA(w)
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId)).toEqual([])
    expect((await rollout(w)).printerProof).toMatchObject({ by: 'device_status' })
    expect(await word(w, w.tillA, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'failed', reason: 'ui_dead' })).toMatchObject({ acted: true })
    const failed = await rollout(w)
    expect(failed).toMatchObject({ state: 'stopped', printerAnswered: false, turn: { step: 'failed' } })
    expect(failed.printerProof ?? null).toBeNull()
    // A proof of A left on the record at `failed` (a process that stopped between the verdict's write and its drop):
    // A's `started` under the version it went back to ends the turn, and takes it back.
    await leftProof(w, w.tillA.id)
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { appVersion: '0.2.0' } })
    expect(await word(w, w.tillA, { step: 'started', turn: t, version: '0.2.0' })).toMatchObject({ acted: true })
    const ended = await rollout(w)
    expect(ended.turn ?? null).toBeNull()
    expect(ended.printerAnswered).toBe(false)
    expect(ended.printerProof ?? null).toBeNull()
    await releaseAgain(w.orgId, OFFER.version)
    // #1672: A is back, so C is the first again; the proof A left lets nobody else go.
    await newFirst(w, c)
  })

  it('ruling 1: *Release again* drops a device\'s proof of a till not in `passed` left on the record; it keeps one of a till that passed, and the shell\'s', async () => {
    // Left by a process that stopped between A's `back` and its drop.
    const w = await world()
    const c = await deviceTillC(w)
    const t = await startA(w)
    await word(w, w.tillA, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'back' })
    await leftProof(w, w.tillA.id)
    await releaseAgain(w.orgId, OFFER.version)
    const released = await rollout(w)
    expect(released).toMatchObject({ state: 'open', printerAnswered: false })
    expect(released.printerProof ?? null).toBeNull()
    expect(await askOf(w, c)).toMatchObject({ answer: 'no', reason: 'printer_unproven' })
    await reportsBack(w)
    await newFirst(w, c)

    // A passed and its device proved the printer; C then took the turn and went back: A's proof stays through C's `back`
    // and through *Release again*, and C gets its turn again on it.
    const w2 = await world()
    const c2 = await deviceTillC(w2)
    await passA(w2)
    expect(await provePrinterByDevice(w2.orgId, w2.tillA.id, w2.deviceId)).toEqual([])
    const tc = await yes(w2, c2)
    await word(w2, c2, { step: 'installing', turn: tc, version: OFFER.version })
    await Desktop.updateOne({ _id: c2.id }, { $set: { appVersion: OFFER.version } })
    await word(w2, c2, { step: 'started', turn: tc, version: OFFER.version })
    expect(await word(w2, c2, { step: 'verdict', turn: tc, version: OFFER.version, verdict: 'back' })).toMatchObject({ acted: true })
    const kept = await rollout(w2)
    expect(kept).toMatchObject({ state: 'stopped', printerAnswered: true, printerProof: { by: 'device_status' } })
    expect(String(kept.printerProof.desktopId)).toBe(w2.tillA.id)
    await releaseAgain(w2.orgId, OFFER.version)
    expect(await rollout(w2)).toMatchObject({ printerAnswered: true, printerProof: { by: 'device_status' } })
    await stopRollout(w2.orgId, OFFER.version)
    await releaseAgain(w2.orgId, OFFER.version)
    expect(await rollout(w2)).toMatchObject({ printerAnswered: true, printerProof: { by: 'device_status' } })

    // The shell's proof is never dropped, whoever it names.
    const w3 = await world()
    const t3 = await startA(w3)
    await word(w3, w3.tillA, { step: 'verdict', turn: t3, version: OFFER.version, verdict: 'back' })
    await leftProof(w3, w3.tillA.id, 'shell')
    await releaseAgain(w3.orgId, OFFER.version)
    expect(await rollout(w3)).toMatchObject({ printerAnswered: true, printerProof: { by: 'shell' } })

    // A till already in the version's `passed` (a record that ended its legacy hold as passed, say) that goes back keeps
    // its device's proof: it was proven from its pass.
    const w4 = await world()
    const t4 = await startA(w4)
    expect(await provePrinterByDevice(w4.orgId, w4.tillA.id, w4.deviceId)).toEqual([])
    await DesktopRollout.updateOne({ orgId: w4.orgId, version: OFFER.version }, { $push: { passed: { desktopId: w4.tillA.id, turn: 'legacy', at: new Date() } } })
    expect(await word(w4, w4.tillA, { step: 'verdict', turn: t4, version: OFFER.version, verdict: 'back' })).toMatchObject({ acted: true })
    // Kept, and it counts (`printerProven`); the flag stays as stored: the pass was pushed here by hand, around every
    // write of a pass (`passProof`).
    const kept4 = await rollout(w4)
    expect(kept4).toMatchObject({ printerAnswered: false, printerProof: { by: 'device_status' } })
    expect(printerProven(kept4, Date.now())).toBe(true)
  })

  it('ruling 2 (RVP5): the Devices page\'s status read goes through the counted printer: after A passed, it proves the printer, and C is told', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    await passA(w)
    expect(await askOf(w, c)).toMatchObject({ reason: 'printer_unproven' })
    heldByA(w, new EltradeFiscalPrinter(async (frame: Buffer) => w.sim.exchange(frame), w.deviceId))
    // The service, as the route calls it, then the route itself.
    expect(await getDeviceStatus(w.deviceId)).toMatchObject({ connected: true, errors: [] })
    const r = await until(() => rollout(w), x => x.printerAnswered)
    expect(r).toMatchObject({ printerAnswered: true, printerProof: { by: 'device_status', deviceId: w.deviceId } })
    expect(String(r.printerProof.desktopId)).toBe(w.tillA.id)
    expect((await until(() => w.row(c.id), x => x.updateRequestedBy === 'turn')).updateRequestedBy).toBe('turn')
    expect(await askOf(w, c)).toMatchObject({ answer: 'yes' })

    const w2 = await world()
    await passA(w2)
    heldByA(w2, new EltradeFiscalPrinter(async (frame: Buffer) => w2.sim.exchange(frame), w2.deviceId))
    const read = await fiscalGet(w2, 'status')
    expect(read.status).toBe(200)
    expect(read.body.deviceStatus).toMatchObject({ connected: true })
    expect((await until(() => rollout(w2), x => x.printerAnswered)).printerProof).toMatchObject({ by: 'device_status' })

    // An unhealthy status read proves nothing (the same rule): out of paper.
    const w3 = await world()
    await passA(w3)
    heldByA(w3, { getStatus: async () => ({ connected: true, paperPresent: false, fiscalMemoryOk: true, errors: ['out of paper'], warnings: [] }) })
    expect((await getDeviceStatus(w3.deviceId)).errors).toEqual(['out of paper'])
    await settle()
    expect((await rollout(w3)).printerAnswered).toBe(false)
  })

  it('ruling 3 (RVP4): a read-only route whose device answer proves the printer records no write of it: the proof is no request\'s', async () => {
    const w = await world()
    await passA(w)
    heldByA(w, new EltradeFiscalPrinter(async (frame: Buffer) => w.sim.exchange(frame), w.deviceId))
    readOnlyWrites.clear()
    const read = await fiscalGet(w, 'payment-names')
    expect(read.status).toBe(200)
    expect(Array.isArray(read.body.paymentNames)).toBe(true)
    // The proof is written, off the request.
    expect((await until(() => rollout(w), x => x.printerAnswered)).printerProof).toMatchObject({ by: 'device_status' })
    await settle()
    const rolloutWrites = [...readOnlyWrites.values()].flatMap(s => [...s]).filter(x => x.startsWith('DesktopRollout.'))
    expect(rolloutWrites).toEqual([])
  })
})

// ── #1476 mend 2: a device's proof counts only from a till that passed, however its turn ended ──────────────────────

/** A till with a device of its own, in `passed` of 1.2.3 (a legacy hold ended as passed, say), its row running 1.2.3. */
async function passedDeviceTill(w: World, name: string) {
  const device = await createTestFiscalDevice(w.org._id, w.wh._id, {
    name: `Eltrade ${name}`, deviceNumber: `ED${Math.floor(100000 + Math.random() * 899999)}`, manufacturer: 'eltrade', connectionType: 'desktop', status: 'online',
  } as any)
  const d = await Desktop.create({
    orgId: w.org._id, name, installationId: `inst-${name}-${Math.random()}`, machineId: `m-${name}`, publicKey: 'x'.repeat(60),
    status: 'active', appVersion: OFFER.version, fiscalDeviceIds: [device._id], lastSeenAt: new Date(),
  })
  await DesktopRollout.updateOne({ orgId: w.orgId, version: OFFER.version }, { $push: { passed: { desktopId: d._id, turn: 'legacy', at: new Date() } } })
  return { id: String(d._id), deviceId: String(device._id) }
}

describe('#1476 mend 2: a device\'s proof counts only from a till that passed, however its turn ended', () => {
  it('review 2 (a): *Go on without it* at `started`, then the till\'s `back` on its old turn: C waits `printer_unproven`; the proof is dropped too', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    const t = await startA(w)
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId)).toEqual([])
    expect((await rollout(w)).printerProof).toMatchObject({ by: 'device_status' })
    await goOnFrom(await rollout(w), Date.now() + SILENT_AFTER_INSTALL_MS + 60_000)
    expect((await rollout(w)).turn ?? null).toBeNull()
    // A's `back` names the turn the hub passed on: no turn is touched by it, but the rollout stops (FR-20.128, row 88).
    expect(await word(w, w.tillA, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'back', reason: 'rolled_back' })).toMatchObject({ ack: true, acted: false })
    expect(await askOf(w, c)).toMatchObject({ answer: 'no', reason: 'stopped' })
    // Hygiene: the proof of a till that holds no turn there and did not pass is taken back.
    const after = await rollout(w)
    expect(after).toMatchObject({ state: 'stopped', stopReason: 'rolled_back', printerAnswered: false })
    expect(after.printerProof ?? null).toBeNull()
    await releaseAgain(w.orgId, OFFER.version)
    expect(await askOf(w, c)).toMatchObject({ answer: 'no', reason: 'printer_unproven', retryAfterSec: ASK_AGAIN_SEC })

    // With no word of A at all after it was skipped: its proof stays on the record and counts for nobody (the rule).
    const w2 = await world()
    const c2 = await deviceTillC(w2)
    await startA(w2)
    expect(await provePrinterByDevice(w2.orgId, w2.tillA.id, w2.deviceId)).toEqual([])
    await goOnFrom(await rollout(w2), Date.now() + SILENT_AFTER_INSTALL_MS + 60_000)
    expect(await askOf(w2, c2)).toMatchObject({ answer: 'no', reason: 'printer_unproven' })
    const left = await rollout(w2)
    // Mend 3 (ruling 2): kept, and never said: A did not pass.
    expect(left).toMatchObject({ printerAnswered: false, printerProof: { by: 'device_status' } })
    expect(printerProven(left, Date.now())).toBe(false)
    // Its `failed` on the old turn takes it back as well.
    expect(await word(w2, w2.tillA, { step: 'verdict', turn: left.skipped[0].turn, version: OFFER.version, verdict: 'failed' })).toMatchObject({ acted: false })
    expect((await rollout(w2)).printerProof ?? null).toBeNull()

    // The control: the same without A's device answering.
    const w3 = await world()
    const c3 = await deviceTillC(w3)
    const t3 = await startA(w3)
    await goOnFrom(await rollout(w3), Date.now() + SILENT_AFTER_INSTALL_MS + 60_000)
    await word(w3, w3.tillA, { step: 'verdict', turn: t3, version: OFFER.version, verdict: 'back' })
    await releaseAgain(w3.orgId, OFFER.version)
    expect(await askOf(w3, c3)).toMatchObject({ answer: 'no', reason: 'printer_unproven' })
  })

  it('review 2 (b): *End this till\'s turn* at `started`, then its `started` under the version before: C waits `printer_unproven`; the proof is dropped too', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    const t = await startA(w)
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId)).toEqual([])
    expect(await endTillTurn(w.orgId, w.tillA.id, Date.now() + END_TURN_AFTER_MS + 60_000)).toMatchObject({ turn: t, step: 'started' })
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { appVersion: '0.2.0' } })
    expect(await word(w, w.tillA, { step: 'started', turn: t, version: '0.2.0' })).toMatchObject({ ack: true, acted: false })
    expect(await askOf(w, c)).toMatchObject({ answer: 'no', reason: 'printer_unproven', retryAfterSec: ASK_AGAIN_SEC })
    const after = await rollout(w)
    expect(after.printerAnswered).toBe(false)
    expect(after.printerProof ?? null).toBeNull()

    // The control: the same without A's device answering.
    const w2 = await world()
    const c2 = await deviceTillC(w2)
    const t2 = await startA(w2)
    await endTillTurn(w2.orgId, w2.tillA.id, Date.now() + END_TURN_AFTER_MS + 60_000)
    await word(w2, w2.tillA, { step: 'started', turn: t2, version: '0.2.0' })
    expect(await askOf(w2, c2)).toMatchObject({ answer: 'no', reason: 'printer_unproven' })
  })

  it('the rule at read time: a proof left on the record whose till did not pass gives C `printer_unproven`; one of a till that passed, and the shell\'s, carry C', async () => {
    // No drop ran (written by hand): B never passed 1.2.3.
    const w = await world()
    const c = await deviceTillC(w)
    await passA(w)
    await leftProof(w, w.tillB.id)
    expect(await askOf(w, c)).toMatchObject({ answer: 'no', reason: 'printer_unproven', retryAfterSec: ASK_AGAIN_SEC })
    expect(printerProven(await rollout(w), Date.now())).toBe(false)

    // A passed: its proof carries C.
    const w2 = await world()
    const c2 = await deviceTillC(w2)
    await passA(w2)
    await leftProof(w2, w2.tillA.id)
    expect(printerProven(await rollout(w2), Date.now())).toBe(true)
    expect(await askOf(w2, c2)).toMatchObject({ answer: 'yes' })

    // The shell's proof counts as it always did (it comes only with a `passed`), and so does a record from before #1476.
    const w3 = await world()
    const c3 = await deviceTillC(w3)
    await passA(w3)
    await leftProof(w3, w3.tillB.id, 'shell')
    expect(await askOf(w3, c3)).toMatchObject({ answer: 'yes' })
    expect(printerProven({ printerAnswered: true, printerProof: null, passed: [], turn: null } as any, Date.now())).toBe(true)
    expect(printerProven({ printerAnswered: false, printerProof: null, passed: [], turn: null } as any, Date.now())).toBe(false)
  })

  it('a legacy turn run out after its till reported the version is a pass: its device\'s proof carries C, and the next write keeps the pass', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    await passA(w)
    const startedAt = Date.now() - LEGACY_PASS_MS - 1000
    await DesktopRollout.updateOne({ orgId: w.orgId, version: OFFER.version }, {
      $set: {
        turn: { name: 'legacy-B', desktopId: w.tillB.id, legacy: true, step: 'started', since: new Date(startedAt), startedAt: new Date(startedAt), lastWordAt: new Date(startedAt), refusing: false, deviceIds: [] },
        printerAnswered: true, printerProof: { by: 'device_status', desktopId: w.tillB.id, deviceId: w.deviceId, at: new Date() },
      },
    })
    const r = await rollout(w)
    // Not yet run out, it is no pass (and the turn is held then anyway); run out, it is.
    expect(printerProven(r, startedAt + 1000)).toBe(false)
    expect(printerProven(r, Date.now())).toBe(true)
    expect(await askOf(w, c)).toMatchObject({ answer: 'yes' })
    expect((await rollout(w)).passed.map((p: any) => String(p.desktopId))).toContain(w.tillB.id)
  })

  it('a proof that counts for nobody gives way: a device till that passed proves the printer in its place, and C is told', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    await startA(w)
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId)).toEqual([])
    await goOnFrom(await rollout(w), Date.now() + SILENT_AFTER_INSTALL_MS + 60_000)
    expect(await askOf(w, c)).toMatchObject({ reason: 'printer_unproven' })
    const d = await passedDeviceTill(w, 'TILL-D')
    expect(await provePrinterByDevice(w.orgId, d.id, d.deviceId)).toEqual([c.id])
    const r = await rollout(w)
    expect(r.printerProof).toMatchObject({ by: 'device_status', deviceId: d.deviceId })
    expect(String(r.printerProof.desktopId)).toBe(d.id)
    expect(await askOf(w, c)).toMatchObject({ answer: 'yes' })
    // A proof that counts is never written over: A's device answering again changes nothing.
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId, Date.now() + PROOF_EVERY_MS + 1)).toEqual([])
    expect(String((await rollout(w)).printerProof.desktopId)).toBe(d.id)
  })
})

// ── #1476 mend 3 ─────────────────────────────────────────────────────────────────────────────────

/** A device till that runs 1.2.3 and has not passed it (a legacy hold's till). */
async function deviceTillOnVersion(w: World, name: string) {
  const device = await createTestFiscalDevice(w.org._id, w.wh._id, {
    name: `Eltrade ${name}`, deviceNumber: `ED${Math.floor(100000 + Math.random() * 899999)}`, manufacturer: 'eltrade', connectionType: 'desktop', status: 'online',
  } as any)
  const d = await Desktop.create({
    orgId: w.org._id, name, installationId: `inst-${name}-${Math.random()}`, machineId: `m-${name}`, publicKey: 'x'.repeat(60),
    status: 'active', appVersion: OFFER.version, fiscalDeviceIds: [device._id], lastSeenAt: new Date(),
  })
  return { id: String(d._id), deviceId: String(device._id) }
}

/** A legacy hold of `till` at `started` since `startedAt` (a shell from before the turn that reported the version). */
const legacyStarted = (w: World, till: { id: string }, startedAt: number) => DesktopRollout.updateOne({ orgId: w.orgId, version: OFFER.version }, {
  $set: { turn: { name: `legacy-${till.id}`, desktopId: till.id, legacy: true, step: 'started', since: new Date(startedAt), startedAt: new Date(startedAt), lastWordAt: new Date(startedAt), refusing: false, deviceIds: [] } },
  $inc: { rev: 1 },
})

describe('#1476 mend 3: a waiting till is told when the proof lands; the stored record never says more than counts', () => {
  it('ruling 1 (RV3-P1): C first waited `turn_held` while A installed, then `printer_unproven`: it is kept so, and A\'s device\'s proof tells it', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    const t = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })
    expect(await askOf(w, c)).toMatchObject({ answer: 'no', reason: 'turn_held' })
    const first = (await rollout(w)).waiting.find((x: any) => String(x.desktopId) === c.id)
    expect(first).toMatchObject({ reason: 'turn_held' })
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { appVersion: OFFER.version } })
    await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })
    expect(await word(w, w.tillA, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'passed' })).toMatchObject({ acted: true })
    await new Promise(r => setTimeout(r, 5))
    expect(await askOf(w, c)).toMatchObject({ answer: 'no', reason: 'printer_unproven' })
    // The latest answer is kept: its reason and its time; still one entry for C.
    const kept = (await rollout(w)).waiting.filter((x: any) => String(x.desktopId) === c.id)
    expect(kept).toHaveLength(1)
    expect(kept[0].reason).toBe('printer_unproven')
    expect(kept[0].since.getTime()).toBeGreaterThan(first.since.getTime())
    // A's device answers: C is told.
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId)).toEqual([c.id])
    expect(await askOf(w, c)).toMatchObject({ answer: 'yes' })
  })

  it('ruling 2: a proof at `started` is stored with `printerAnswered` false; that till\'s `passed` sets it, and the device tills that wait go', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    const t = await startA(w)
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId)).toEqual([])
    // Stored, and not said: a pre-#1476 API reads the flag raw.
    const stored = await rollout(w)
    expect(stored).toMatchObject({ printerAnswered: false, printerProof: { by: 'device_status', deviceId: w.deviceId } })
    expect(String(stored.printerProof.desktopId)).toBe(w.tillA.id)
    expect(await askOf(w, c)).toMatchObject({ reason: 'turn_held' })
    const passed = await word(w, w.tillA, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'passed' })
    expect(passed).toMatchObject({ acted: true })
    expect(passed.notify).toContain(c.id)
    expect(await rollout(w)).toMatchObject({ printerAnswered: true, printerProof: { by: 'device_status' } })
    expect(await askOf(w, c)).toMatchObject({ answer: 'yes' })
  })

  it('ruling 2: a skipped or ended till\'s proof never sets `printerAnswered`, whatever it says next', async () => {
    // Skipped (*Go on without it*) at `started`, its proof stored, then a late answer of its device.
    const w = await world()
    const c = await deviceTillC(w)
    await startA(w)
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId)).toEqual([])
    await goOnFrom(await rollout(w), Date.now() + SILENT_AFTER_INSTALL_MS + 60_000)
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId, Date.now() + PROOF_EVERY_MS + 1)).toEqual([])
    expect(await rollout(w)).toMatchObject({ printerAnswered: false, printerProof: { by: 'device_status' } })
    expect(await askOf(w, c)).toMatchObject({ reason: 'printer_unproven' })
    // A word `passed` of its old turn is acted on in nothing, and sets nothing.
    const old = (await rollout(w)).skipped[0].turn
    expect(await word(w, w.tillA, { step: 'verdict', turn: old, version: OFFER.version, verdict: 'passed' })).toMatchObject({ acted: false })
    expect((await rollout(w)).printerAnswered).toBe(false)

    // Ended (*End this till's turn*) at `started`.
    const w2 = await world()
    const c2 = await deviceTillC(w2)
    const t2 = await startA(w2)
    expect(await provePrinterByDevice(w2.orgId, w2.tillA.id, w2.deviceId)).toEqual([])
    expect(await endTillTurn(w2.orgId, w2.tillA.id, Date.now() + END_TURN_AFTER_MS + 60_000)).toMatchObject({ turn: t2 })
    expect(await word(w2, w2.tillA, { step: 'verdict', turn: t2, version: OFFER.version, verdict: 'passed' })).toMatchObject({ acted: false })
    expect(await rollout(w2)).toMatchObject({ printerAnswered: false })
    expect(await askOf(w2, c2)).toMatchObject({ reason: 'printer_unproven' })
  })

  it('ruling 2: a legacy turn run out: the proof writes its pass in the same compare-and-set and says it; one not run out is stored, and the next write\'s pass says it', async () => {
    // Run out at the proof's write: the pass, the flag and the proof in one write; C is told.
    const w = await world()
    const c = await deviceTillC(w)
    await passA(w)
    expect(await askOf(w, c)).toMatchObject({ reason: 'printer_unproven' })
    const d = await deviceTillOnVersion(w, 'TILL-D')
    await legacyStarted(w, d, Date.now() - LEGACY_PASS_MS - 1000)
    expect(await provePrinterByDevice(w.orgId, d.id, d.deviceId)).toEqual([c.id])
    const r = await rollout(w)
    expect(r).toMatchObject({ printerAnswered: true, turn: null, printerProof: { by: 'device_status', deviceId: d.deviceId } })
    expect(r.passed.map((p: any) => String(p.desktopId))).toContain(d.id)
    expect(await askOf(w, c)).toMatchObject({ answer: 'yes' })

    // Not run out at the proof's write: stored, not said; the ask that finds it run out keeps the pass, and says it.
    const w2 = await world()
    const c2 = await deviceTillC(w2)
    await passA(w2)
    const d2 = await deviceTillOnVersion(w2, 'TILL-D')
    const startedAt = Date.now() - LEGACY_PASS_MS - 1000
    await legacyStarted(w2, d2, startedAt)
    expect(await provePrinterByDevice(w2.orgId, d2.id, d2.deviceId, startedAt + 1000)).toEqual([])
    expect(await rollout(w2)).toMatchObject({ printerAnswered: false, printerProof: { by: 'device_status' }, turn: { legacy: true } })
    expect(await askOf(w2, c2)).toMatchObject({ answer: 'yes' })
    const r2 = await rollout(w2)
    expect(r2.printerAnswered).toBe(true)
    expect(r2.passed.map((p: any) => String(p.desktopId))).toContain(d2.id)
  })

  it('ruling 2: a legacy hold ended as passed by its own ask says its device\'s proof; a report of the version that ends one too', async () => {
    // Its ask that runs the version (`ownTurn`).
    const w = await world()
    await passA(w)
    const d = await deviceTillOnVersion(w, 'TILL-D')
    const startedAt = Date.now() - 1000
    await legacyStarted(w, d, startedAt)
    expect(await provePrinterByDevice(w.orgId, d.id, d.deviceId, startedAt + 500)).toEqual([])
    expect((await rollout(w)).printerAnswered).toBe(false)
    expect(await askTurn(w.orgId, await w.row(d.id), { version: OFFER.version, runs: OFFER.version, wayBack: true }, w.ctx(d.id))).toMatchObject({ answer: 'no' })
    const r = await rollout(w)
    expect(r).toMatchObject({ printerAnswered: true, turn: null })
    expect(r.passed.map((p: any) => String(p.desktopId))).toContain(d.id)

    // The version's own check that ends a legacy hold (`takeUpdateCheck`, FR-20.128), its device's proof kept by hand.
    const w2 = await world()
    await passA(w2)
    const d2 = await deviceTillOnVersion(w2, 'TILL-D')
    await DesktopRollout.updateOne({ orgId: w2.orgId, version: OFFER.version }, {
      $set: {
        turn: { name: 'legacy-asked', desktopId: d2.id, legacy: true, step: 'asked', since: new Date(), legacyUntil: new Date(Date.now() + LEGACY_HOLD_MS), lastWordAt: new Date(), refusing: false, deviceIds: [] },
        printerAnswered: false, printerProof: { by: 'device_status', desktopId: d2.id, deviceId: d2.deviceId, at: new Date() },
      },
    })
    await takeUpdateCheck(w2.orgId, await w2.row(d2.id), PROVEN)
    const r2 = await rollout(w2)
    expect(r2).toMatchObject({ printerAnswered: true, turn: null })
    expect(r2.passed.map((p: any) => String(p.desktopId))).toContain(d2.id)
  })
})

// ── #1476 mend 4: the two guards of `passProof` no test caught ────────────────────────────────────

/** D's legacy hold at `asked`, its own device's proof kept on the record (stored, not said: D has not passed). */
const legacyAskedWithProof = (w: World, d: { id: string; deviceId: string }) => DesktopRollout.updateOne({ orgId: w.orgId, version: OFFER.version }, {
  $set: {
    turn: { name: `legacy-asked-${d.id}`, desktopId: d.id, legacy: true, step: 'asked', since: new Date(), legacyUntil: new Date(Date.now() + LEGACY_HOLD_MS), lastWordAt: new Date(), refusing: false, deviceIds: [] },
    printerAnswered: false, printerProof: { by: 'device_status', desktopId: d.id, deviceId: d.deviceId, at: new Date() },
  },
  $inc: { rev: 1 },
})

/** The write that ends a legacy hold as passed (`ownTurn`, `takeUpdateCheck`): the turn cleared, the pass pushed. */
const legacyPassWrite = (args: any[]) => args[1]?.$set?.turn === null && !!args[1]?.$push?.passed

/** D's device proof dropped between that write's read and the write itself (a `back` of D's, *Release again*). */
const dropFirst = (w: World, d: { id: string }) => async (exec: () => Promise<any>) => {
  await dropDeviceProof({ orgId: w.orgId, version: OFFER.version, 'printerProof.desktopId': d.id })
  return exec()
}

describe('#1476 mend 4: a pass says only its own till\'s proof, and only the proof it read', () => {
  it('P5: a device-less till that passes after A was gone on without never says A\'s proof: the flag stays false, the proof A\'s, C waits', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    await startA(w)
    expect(await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId)).toEqual([])
    expect(await rollout(w)).toMatchObject({ printerAnswered: false, printerProof: { by: 'device_status' } })
    await goOnFrom(await rollout(w), Date.now() + SILENT_AFTER_INSTALL_MS + 60_000)
    expect((await rollout(w)).turn ?? null).toBeNull()
    // B, with no device, takes the turn and passes, its shell saying no printer answered.
    const t = await yes(w, w.tillB)
    await word(w, w.tillB, { step: 'installing', turn: t, version: OFFER.version })
    await Desktop.updateOne({ _id: w.tillB.id }, { $set: { appVersion: OFFER.version } })
    await word(w, w.tillB, { step: 'started', turn: t, version: OFFER.version })
    expect(await word(w, w.tillB, { step: 'verdict', turn: t, version: OFFER.version, verdict: 'passed' })).toMatchObject({ acted: true })
    const r = await rollout(w)
    expect(r.passed.map((p: any) => String(p.desktopId))).toContain(w.tillB.id)
    expect(r.printerAnswered).toBe(false)
    expect(r.printerProof).toMatchObject({ by: 'device_status', deviceId: w.deviceId })
    expect(String(r.printerProof.desktopId)).toBe(w.tillA.id)
    expect(printerProven(r, Date.now())).toBe(false)
    expect(await askOf(w, c)).toMatchObject({ answer: 'no', reason: 'printer_unproven', retryAfterSec: ASK_AGAIN_SEC })
  })

  it('P3, `ownTurn`: D\'s proof dropped between its ask\'s read and the pass\'s write: no pass that says a proof gone; its next ask passes it, the flag false', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    await passA(w)
    const d = await deviceTillOnVersion(w, 'TILL-D')
    await legacyAskedWithProof(w, d)
    const ask = async () => askTurn(w.orgId, await w.row(d.id), { version: OFFER.version, runs: OFFER.version, wayBack: true }, w.ctx(d.id))
    const { result, hooked } = await hookingUpdate(legacyPassWrite, dropFirst(w, d), ask)
    expect(hooked).toBe(1)
    // The pass is lost, and the ask answers as if it landed (#1476 mend 4: the next ask passes it).
    expect(result).toMatchObject({ answer: 'no', reason: 'runs_version' })
    const lost = await rollout(w)
    expect(lost.passed.map((p: any) => String(p.desktopId))).not.toContain(d.id)
    expect(lost.printerAnswered).toBe(false)
    expect(lost.printerProof ?? null).toBeNull()
    expect(lost.turn).toMatchObject({ legacy: true, step: 'asked' })
    // The next ask passes D, and says no printer: none counts.
    expect(await ask()).toMatchObject({ answer: 'no', reason: 'runs_version' })
    const r = await rollout(w)
    expect(r.passed.map((p: any) => String(p.desktopId))).toContain(d.id)
    expect(r).toMatchObject({ printerAnswered: false, turn: null })
    expect(printerProven(r, Date.now())).toBe(false)
    expect(await askOf(w, c)).toMatchObject({ answer: 'no', reason: 'printer_unproven' })
  })

  it('P3, `takeUpdateCheck`: D\'s proof dropped between the check\'s read and the pass\'s write: read again, and passed with the flag false', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    await passA(w)
    const d = await deviceTillOnVersion(w, 'TILL-D')
    await legacyAskedWithProof(w, d)
    const { result } = await hookingUpdate(legacyPassWrite, dropFirst(w, d), async () => takeUpdateCheck(w.orgId, await w.row(d.id), PROVEN))
    expect(result).toMatchObject({ received: true })
    const r = await rollout(w)
    expect(r.passed.map((p: any) => String(p.desktopId))).toContain(d.id)
    expect(r).toMatchObject({ printerAnswered: false, turn: null })
    expect(printerProven(r, Date.now())).toBe(false)
    expect(await askOf(w, c)).toMatchObject({ answer: 'no', reason: 'printer_unproven' })
  })
})

// ── #1488: a reported crash loop of the version offered stops its rollout ─────────────────────────

/** When the till says it crash-looped, by its clock, in Unix seconds. */
const CRASH_AT = Math.floor(Date.now() / 1000) - 60

/** The start guard's report as 0.1.18 sends it (`enroll.rs#report_recovery`): no word of the turn. 0.1.17 sends no `seq`. */
const crashReport = (over: Record<string, unknown> = {}, body: Record<string, unknown> = {}) => ({
  appVersion: OFFER.version, clientTime: new Date().toISOString(), seq: 9,
  updateRecovery: { kind: 'crash_loop', version: OFFER.version, fallback: '1.2.2', failedStarts: 3, reason: 'no_rollback_kept', at: CRASH_AT, ...over },
  ...body,
})
/** A crash loop A's kept installer undid, said by the version it went back to. */
const wentBackReport = (over: Record<string, unknown> = {}, body: Record<string, unknown> = {}) =>
  crashReport({ kind: 'rolled_back', reason: '', ...over }, { appVersion: '0.2.0', ...body })
const say = async (till: { token: string }, body: unknown): Promise<any> => {
  const res = await v1('/self', till.token, { method: 'PUT', body: JSON.stringify(body) })
  expect(res.status).toBe(200)
  return res.json()
}
/** A shop with its own server, which offers 1.2.3. Built as the role before it, so one test may make several. */
async function shop(home?: string): Promise<World> {
  Object.assign(config.node, { role: saved.role, id: saved.id })
  forgetAllHomes()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  const w = await world()
  masterRelease()
  await asMasterHome(w.org._id, home)
  return w
}
/** A till past `installing` of 1.2.3. */
async function installing(w: World, till: { id: string }): Promise<string> {
  const t = await yes(w, till)
  expect(await word(w, till, { step: 'installing', turn: t, version: OFFER.version })).toMatchObject({ ack: true })
  return t
}
const installingA = (w: World) => installing(w, w.tillA)
const askB = async (w: World): Promise<any> => askTurn(w.orgId, await w.row(w.tillB.id), { version: OFFER.version, wayBack: true }, w.ctx(w.tillB.id))
/** Its shell went back by itself: the word with the reason every shell of the turn gives (`update.rs`, `went_back(…, "rolled_back")`). */
const back = (t: string) => ({ step: 'verdict', turn: t, version: OFFER.version, verdict: 'back', reason: 'rolled_back' })
/** What a stop is: whether, who, when and why. */
const stopOf = (r: any) => ({ state: r.state, stoppedAt: r.stoppedAt, stoppedBy: r.stoppedBy, stopReason: r.stopReason })
const ids = (list: any[]) => list.map(x => String(x.desktopId))

describe('#1488: a reported crash loop of the version offered stops its rollout, whatever the till could do about it', () => {
  it('no way back (`no_rollback_kept`): the report alone stops it, the reason named; the next till is refused, after the admin ends the turn too; the turn and the refusal stay the till\'s', async () => {
    const w = await shop()
    const t = await installingA(w)
    expect(await say(w.tillA, crashReport())).toMatchObject({ updateRecovery: 'received' })
    const r = await rollout(w)
    expect(r).toMatchObject({ state: 'stopped', stoppedBy: 'failure', stopReason: 'crash_loop_no_way_back' })
    expect(r.failed.map((f: any) => [String(f.desktopId), f.turn, f.reason])).toEqual([[w.tillA.id, t, 'crash_loop_no_way_back']])
    // The report does not say that no installer runs: the turn, and the refusal of its printing, end by its word.
    expect(r.turn).toMatchObject({ name: t, step: 'installing', refusing: true })
    expect(await deviceRefusedBy(w.deviceId)).toBe(t)
    expect(await askB(w)).toMatchObject({ answer: 'no', reason: 'stopped' })
    // What the field run met: the turn ended by an Administrator, the version went to the next till.
    await endTillTurn(w.orgId, w.tillA.id, Date.now() + END_TURN_AFTER_MS + 1000)
    expect((await rollout(w)).turn).toBeNull()
    expect(await askB(w)).toMatchObject({ answer: 'no', reason: 'stopped' })
  })

  it('every way a till says it: any reason, a till that went back by itself, a till that holds no turn, a version no till took yet', async () => {
    for (const reason of ['kept_installer_invalid', 'rollback_failed', 'managed', 'unsupported_platform']) {
      const w = await shop()
      await installingA(w)
      await say(w.tillA, crashReport({ reason }))
      expect(await rollout(w)).toMatchObject({ state: 'stopped', stopReason: 'crash_loop_no_way_back' })
    }
    // Its kept installer put 0.2.0 back, and it says so with no word of a turn.
    const w = await shop()
    expect(await rollout(w)).toBeNull()
    await say(w.tillA, wentBackReport())
    expect(await rollout(w)).toMatchObject({ state: 'stopped', stoppedBy: 'failure', stopReason: 'crash_loop', turn: null })
    expect(await askB(w)).toMatchObject({ answer: 'no', reason: 'stopped' })
  })

  it('a shell from before the turn: its hold ends as failed, never as passed by the same report, and the next till\'s manifest is withheld', async () => {
    // 1.2.3 counts its reports (0.1.18) or does not (0.1.17): both would have passed the till.
    for (const seq of [9, undefined]) {
      const w = await shop()
      const update = async (till: { token: string }) => (await v1('/update?platform=windows-x86_64&current=0.2.0', till.token)).status
      expect(await update(w.tillA)).toBe(200)
      expect(await update(w.tillB)).toBe(204)
      expect((await rollout(w)).turn).toMatchObject({ legacy: true, step: 'asked' })
      expect(await say(w.tillA, crashReport({}, { seq }))).toMatchObject({ updateRecovery: 'received' })
      const r = await rollout(w)
      expect(r).toMatchObject({ state: 'stopped', turn: null, passed: [] })
      expect(ids(r.failed)).toEqual([w.tillA.id])
      // The till that waits is told that the turn is free.
      expect((await w.row(w.tillB.id)).updateRequestedBy).toBe('turn')
      // Its next report of the version passes nobody.
      await say(w.tillA, { appVersion: OFFER.version, clientTime: new Date().toISOString(), seq: 10 })
      expect((await rollout(w)).passed).toEqual([])
      expect(await update(w.tillB)).toBe(204)
    }
  })

  it('another version\'s crash loop, and an install with no way back kept, stop nothing; the reports are taken', async () => {
    const w = await shop()
    const t = await installingA(w)
    const before = await rollout(w)
    expect(await say(w.tillB, crashReport({ version: '1.2.2', fallback: '1.2.1' }, { appVersion: '1.2.2' }))).toMatchObject({ updateRecovery: 'received' })
    expect(await say(w.tillA, crashReport({ kind: 'no_rollback_kept', reason: 'not_served', failedStarts: 0 }))).toMatchObject({ updateRecovery: 'received' })
    expect(await rollout(w)).toEqual(before)
    expect(before).toMatchObject({ state: 'open', turn: { name: t } })
    // No record is made for a version that is not offered.
    expect(await DesktopRollout.countDocuments({ orgId: w.orgId })).toBe(1)
  })

  it('a crash loop of a version since replaced by a newer one touches neither rollout', async () => {
    const w = await shop()
    const newer = { version: '1.2.4', minVersion: null }
    await DesktopRollout.create([{ orgId: w.org._id, version: '1.2.3' }, { orgId: w.org._id, version: '1.2.4' }])
    const before = [await rollout(w), await rollout(w, '1.2.4')]
    const report = { kind: 'crash_loop', version: '1.2.3', reason: 'no_rollback_kept', occurredAt: new Date(CRASH_AT * 1000), reportedAt: new Date() } as const
    expect(await takeCrashReport(w.orgId, await w.row(w.tillA.id), report, newer)).toEqual({ taken: true, notify: [] })
    expect([await rollout(w), await rollout(w, '1.2.4')]).toEqual(before)
  })

  it('a server that cannot say what it offers stops the record the version has, and makes none', async () => {
    const w = await shop()
    const report = { kind: 'crash_loop', version: '1.2.3', reason: 'no_rollback_kept', occurredAt: new Date(CRASH_AT * 1000), reportedAt: new Date() } as const
    const a = await w.row(w.tillA.id)
    expect(await takeCrashReport(w.orgId, a, report, null)).toMatchObject({ taken: true })
    expect(await rollout(w)).toBeNull()
    await DesktopRollout.create({ orgId: w.org._id, version: '1.2.3' })
    expect(await takeCrashReport(w.orgId, a, report, null)).toMatchObject({ taken: true })
    expect(await rollout(w)).toMatchObject({ state: 'stopped', stopReason: 'crash_loop_no_way_back' })
  })

  it('said again, it changes nothing: not a stop that stands, not a rollout released since; a new crash loop stops that one again', async () => {
    const w = await shop()
    await installingA(w)
    await say(w.tillA, crashReport())
    const first = await rollout(w)
    expect(await say(w.tillA, crashReport())).toMatchObject({ updateRecovery: 'received' })
    expect(await rollout(w)).toEqual(first)
    await releaseAgain(w.orgId, OFFER.version)
    const released = await rollout(w)
    expect(await say(w.tillA, crashReport())).toMatchObject({ updateRecovery: 'received' })
    expect(await rollout(w)).toEqual(released)
    expect(released.state).toBe('open')
    // Another crash loop of the same till: news.
    await say(w.tillA, crashReport({ at: CRASH_AT + 30 }))
    expect((await rollout(w)).state).toBe('stopped')
  })

  it('a stop that stands keeps who, when and why: an admin\'s, and another till\'s failure', async () => {
    const w = await shop()
    await installingA(w)
    await stopRollout(w.orgId, OFFER.version, null, Date.now() - 60_000)
    const admins = await rollout(w)
    await say(w.tillA, crashReport())
    const after = await rollout(w)
    expect(stopOf(after)).toEqual(stopOf(admins))
    expect(after).toMatchObject({ stoppedBy: 'admin', stopReason: 'admin' })
    expect(ids(after.failed)).toEqual([w.tillA.id])

    const w2 = await shop()
    await say(w2.tillB, wentBackReport())
    const failure = stopOf(await rollout(w2))
    await say(w2.tillA, crashReport())
    expect(stopOf(await rollout(w2))).toEqual(failure)
  })

  it('one crash loop said by the report and by `verdict: back` inside one release, in either order and of either kind, is one event', async () => {
    // Both in one report, as 0.1.18 says them: stopped, the till named once, the turn ended.
    const w = await shop()
    const t = await installingA(w)
    expect(await say(w.tillA, wentBackReport({}, { turn: back(t) }))).toMatchObject({ updateRecovery: 'received', turn: { ack: true, acted: true } })
    const both = await rollout(w)
    expect(both).toMatchObject({ state: 'stopped', stopReason: 'crash_loop', turn: null })
    expect(ids(both.failed)).toEqual([w.tillA.id])
    expect(both.crashes).toHaveLength(1)
    // The word first, then its report: it dates the one kept, so the report said again after *Release again* is known.
    for (const report of [wentBackReport(), crashReport()]) {
      const w2 = await shop()
      const t2 = await installingA(w2)
      expect(await word(w2, w2.tillA, back(t2))).toMatchObject({ ack: true, acted: true })
      const stop = stopOf(await rollout(w2))
      expect(stop).toMatchObject({ state: 'stopped', stopReason: 'rolled_back' })
      expect(await say(w2.tillA, report)).toMatchObject({ updateRecovery: 'received' })
      const r2 = await rollout(w2)
      expect(stopOf(r2)).toEqual(stop)
      expect(r2.crashes).toHaveLength(1)
      expect(r2.crashes[0]).toMatchObject({ turn: t2, at: new Date(CRASH_AT * 1000) })
      await releaseAgain(w2.orgId, OFFER.version)
      await say(w2.tillA, report)
      expect(await rollout(w2)).toMatchObject({ state: 'open', failed: [] })
    }
  })

  it('mend 1: a report after *Release again* is news, whatever `back` came before it: a newer turn\'s crash loop, one with no turn, or the late report itself', async () => {
    // T1 went back with no report; released; T2 crash-looped, its turn ended by an Administrator before its shell spoke.
    // Till B: it has no device, so nothing but the stop holds its second turn.
    const w = await shop()
    const t1 = await installing(w, w.tillB)
    await word(w, w.tillB, back(t1))
    await releaseAgain(w.orgId, OFFER.version)
    const t2 = await installing(w, w.tillB)
    await endTillTurn(w.orgId, w.tillB.id, Date.now() + END_TURN_AFTER_MS + 1000)
    expect(await say(w.tillB, wentBackReport({}, { turn: back(t2) }))).toMatchObject({ updateRecovery: 'received' })
    const r = await rollout(w)
    expect(r).toMatchObject({ state: 'stopped', stoppedBy: 'failure', stopReason: 'crash_loop' })
    expect(ids(r.failed)).toEqual([w.tillB.id])
    expect(await askOf(w, w.tillA)).toMatchObject({ answer: 'no', reason: 'stopped' })
    // An event of its own on the record: T1's stays without a moment.
    expect(r.crashes.map((c: any) => [c.turn ?? null, c.at?.getTime() ?? null])).toEqual([[t1, null], [null, CRASH_AT * 1000]])
    // No turn since: installed by hand, or the report of T1's own crash loop, late. It cannot be told which: it stops.
    for (const report of [wentBackReport(), crashReport()]) {
      const w2 = await shop()
      await word(w2, w2.tillA, back(await installingA(w2)))
      await releaseAgain(w2.orgId, OFFER.version)
      await say(w2.tillA, report)
      expect(await rollout(w2)).toMatchObject({ state: 'stopped', stoppedBy: 'failure' })
      expect(await askB(w2)).toMatchObject({ answer: 'no', reason: 'stopped' })
    }
  })

  it('mend 1: a `back` after *Release again* is news too, whatever report came before it: it ends the turn, and stops', async () => {
    const w = await shop()
    const t = await installingA(w)
    await say(w.tillA, crashReport())
    await releaseAgain(w.orgId, OFFER.version)
    expect(await word(w, w.tillA, back(t))).toMatchObject({ ack: true, acted: true })
    const r = await rollout(w)
    expect(r).toMatchObject({ state: 'stopped', stoppedBy: 'failure', stopReason: 'rolled_back', turn: null })
    expect(ids(r.failed)).toEqual([w.tillA.id])
    expect(await deviceRefusedBy(w.deviceId)).toBeNull()
  })

  it('mend 1: a newer turn\'s report never dates an earlier turn\'s `back`, on a rollout an admin stopped meanwhile either', async () => {
    const w = await shop()
    const t1 = await installing(w, w.tillB)
    await word(w, w.tillB, back(t1))
    await releaseAgain(w.orgId, OFFER.version)
    const t2 = await installing(w, w.tillB)
    await stopRollout(w.orgId, OFFER.version)
    await say(w.tillB, crashReport())
    const r = await rollout(w)
    expect(r.crashes.map((c: any) => [c.turn, c.at?.getTime() ?? null])).toEqual([[t1, null], [t2, CRASH_AT * 1000]])
    expect(ids(r.failed)).toEqual([w.tillB.id])
  })

  it('mend 1: a stopped version gives its till no turn and no hold, so none comes between two events of one release', async () => {
    const w = await shop()
    await word(w, w.tillA, back(await installingA(w)))
    expect(await askTurn(w.orgId, await w.row(w.tillA.id), { version: OFFER.version, wayBack: true }, w.ctx(w.tillA.id))).toMatchObject({ answer: 'no', reason: 'stopped' })
    expect((await v1('/update?platform=windows-x86_64&current=0.2.0', w.tillA.token)).status).toBe(204)
    expect((await rollout(w)).turn).toBeNull()
  })

  it('mend 1: the holder\'s `back` or `failed` never takes a stop that stands: an admin\'s, or another till\'s crash report', async () => {
    const failed = (t: string) => ({ step: 'verdict', turn: t, version: OFFER.version, verdict: 'failed', reason: 'page_check', backTo: '0.2.0' })
    const admins = (w: World) => stopRollout(w.orgId, OFFER.version, null, Date.now() - 60_000)
    const tillB = (w: World) => say(w.tillB, wentBackReport())
    for (const [stop, verdict] of [[admins, back], [admins, failed], [tillB, back], [tillB, failed]] as const) {
      const w = await shop()
      const t = await installingA(w)
      expect(await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })).toMatchObject({ acted: true })
      await stop(w)
      const stood = await rollout(w)
      expect(await word(w, w.tillA, verdict(t))).toMatchObject({ ack: true, acted: true })
      const r = await rollout(w)
      expect(stopOf(r)).toEqual(stopOf(stood))
      // What the till did is recorded all the same.
      expect(r.failed.filter((f: any) => String(f.desktopId) === w.tillA.id)).toMatchObject([{ turn: t, reason: verdict(t).reason }])
      expect(r.verdicts).toMatchObject([{ turn: t, verdict: verdict(t).verdict }])
      expect(r.turn?.step ?? null).toBe(verdict === failed ? 'failed' : null)
    }
  })

  it('mend 1: a report with no usable moment counts once per release, and stops again after the next', async () => {
    const tenYears = Math.floor(Date.now() / 1000) + 10 * 365 * 86_400
    for (const at of [undefined, 0, -5, tenYears]) {
      const w = await shop()
      await say(w.tillA, crashReport({ at }))
      const first = await rollout(w)
      expect(first).toMatchObject({ state: 'stopped', stopReason: 'crash_loop_no_way_back' })
      await say(w.tillA, crashReport({ at }))
      const again = await rollout(w)
      expect(again.crashes).toEqual(first.crashes)
      expect(again.crashes).toHaveLength(1)
      expect(stopOf(again)).toEqual(stopOf(first))
      await releaseAgain(w.orgId, OFFER.version)
      await say(w.tillA, crashReport({ at }))
      expect(await rollout(w)).toMatchObject({ state: 'stopped', stopReason: 'crash_loop_no_way_back' })
    }
    // A clock some hours ahead still names its moment.
    const w = await shop()
    const ahead = Math.floor(Date.now() / 1000) + 3 * 3600
    await say(w.tillA, crashReport({ at: ahead }))
    await releaseAgain(w.orgId, OFFER.version)
    await say(w.tillA, crashReport({ at: ahead }))
    expect((await rollout(w)).state).toBe('open')
  })

  it('mend 1: the newest crash loops of each till are kept, and no more; the others\' stay', async () => {
    const w = await shop()
    await say(w.tillB, wentBackReport({ at: CRASH_AT - 1000 }))
    for (let n = 0; n < CRASHES_KEPT + 3; n++) await say(w.tillA, crashReport({ at: CRASH_AT - 100 + n }))
    const kept = (await rollout(w)).crashes
    const at = (id: string) => kept.filter((c: any) => String(c.desktopId) === id).map((c: any) => c.at.getTime() / 1000)
    expect(at(w.tillA.id)).toEqual(Array.from({ length: CRASHES_KEPT }, (_, n) => CRASH_AT - 100 + 3 + n))
    expect(at(w.tillB.id)).toEqual([CRASH_AT - 1000])
    // Through the holder's words too.
    const t = 'a-turn'
    await DesktopRollout.updateOne({ orgId: w.org._id }, { $set: { turn: { name: t, desktopId: w.tillA.id, since: new Date(), step: 'installing', lastWordAt: new Date(), refusing: false, deviceIds: [] } } })
    await word(w, w.tillA, back(t))
    const after = (await rollout(w)).crashes.filter((c: any) => String(c.desktopId) === w.tillA.id)
    expect(after).toHaveLength(CRASHES_KEPT)
    expect(after.at(-1)).toMatchObject({ turn: t })
  })

  it('mend 1: the page has words, in every language, for each reason a stop of this kind keeps', async () => {
    const w = await shop()
    await word(w, w.tillA, back(await installingA(w)))
    const wentBack = (await rollout(w)).stopReason
    for (const lang of ['bg', 'en', 'de', 'mk']) {
      const words = (await import(`../../../ui-shared/src/locales/${lang}.json`)).default.desktops.rollout.stopReason
      for (const reason of [wentBack, CRASH_LOOP, CRASH_LOOP_STUCK]) expect(words[reason]).toMatch(/\S+ \S+/)
    }
  })

  it('a till counted as passed that then says the version crash-loops did not pass: its device\'s answer proves no printer for the next', async () => {
    const w = await shop()
    const c = await deviceTillC(w)
    await passA(w)
    await provePrinterByDevice(w.orgId, w.tillA.id, w.deviceId)
    expect(await rollout(w)).toMatchObject({ printerAnswered: true })
    await say(w.tillA, crashReport())
    const r = await rollout(w)
    expect(r).toMatchObject({ state: 'stopped', passed: [], printerAnswered: false })
    expect(r.printerProof ?? null).toBeNull()
    await releaseAgain(w.orgId, OFFER.version)
    expect(await askOf(w, c)).toMatchObject({ answer: 'no', reason: 'printer_unproven' })
  })

  it('a report the rollout could not take is not acknowledged, so the till says it again: every write lost, or the org homed elsewhere', async () => {
    const w = await shop()
    await installingA(w)
    const lost = await hookingUpdate(args => !!args[1]?.$set?.crashes, async () => ({ matchedCount: 0 }), () => say(w.tillA, crashReport()), 4)
    expect(lost.result.updateRecovery).toBeUndefined()
    expect((await rollout(w)).state).toBe('open')
    expect(await say(w.tillA, crashReport())).toMatchObject({ updateRecovery: 'received' })
    expect((await rollout(w)).state).toBe('stopped')

    // Nor does that report pass a till that holds a legacy turn: its hold stays until the report is taken.
    const l = await shop()
    expect((await v1('/update?platform=windows-x86_64&current=0.2.0', l.tillA.token)).status).toBe(200)
    await hookingUpdate(args => !!args[1]?.$set?.crashes, async () => ({ matchedCount: 0 }), () => say(l.tillA, crashReport()), 4)
    expect(await rollout(l)).toMatchObject({ state: 'open', passed: [], turn: { legacy: true, step: 'asked' } })

    const w2 = await shop('node-another')
    const res = await v1('/self', w2.tillA.token, { method: 'PUT', body: JSON.stringify(crashReport()) })
    expect(await res.text()).not.toContain('received')
    expect(await DesktopRollout.countDocuments({ orgId: w2.orgId })).toBe(0)
  })

  it('the page names the till stuck on it, the version that worked before and why there was no way back, until the till runs another version', async () => {
    const w = await shop()
    const t = await installingA(w)
    await say(w.tillA, crashReport())
    // Newer rollouts than the three the page asks for: the stuck till's is among them all the same.
    await endTillTurn(w.orgId, w.tillA.id, Date.now() + END_TURN_AFTER_MS + 1000)
    await releaseTillDevices(w.orgId, w.tillA.id)
    for (const version of ['1.2.4', '1.2.5', '1.2.6']) await DesktopRollout.create({ orgId: w.org._id, version, createdAt: new Date(Date.now() + 1000) })
    const stuck = async () => (await rolloutsOf(w.orgId)).filter(r => r.stuck.length).map(r => [r.version, r.stuck])
    expect(await stuck()).toEqual([[OFFER.version, [{ desktopId: w.tillA.id, name: 'TILL-A', fallback: '1.2.2', reason: 'no_rollback_kept' }]]])
    // 1.2.2 installed by hand: it says how its update ended, and is stuck no more; the version stays stopped.
    await say(w.tillA, { appVersion: '1.2.2', clientTime: new Date().toISOString(), seq: 10, turn: { step: 'verdict', turn: t, version: OFFER.version, verdict: 'back', reason: 'rolled_back' } })
    expect(await stuck()).toEqual([])
    expect(await rollout(w)).toMatchObject({ state: 'stopped', stopReason: 'crash_loop_no_way_back' })
  })
})

describe('#1526: after an update the hub asks the till\'s device itself, and says what is waited for', () => {
  /** A's printer, counting what it is sent. */
  const counted = (over: Record<string, unknown> = {}) => {
    const sent: string[] = []
    const printer = new Proxy({} as any, {
      get: (_t, m: string) => m === 'then' ? undefined : async () => {
        sent.push(m)
        return { connected: true, paperPresent: true, fiscalMemoryOk: true, errors: [], warnings: [], ...over }
      },
    })
    return { sent, printer }
  }
  const held = () => true

  it('nobody sells: the bridge registers, the till says `started` and passes, and the next device till gets its turn', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    await FiscalPresence.deleteMany({ orgId: w.org._id })
    const ws = bridgeSocket(w.sim)
    try {
      await passA(w)
      expect(await askOf(w, c)).toMatchObject({ reason: 'printer_unproven' })
      await handleMessage(ws, { type: 'fiscal:bridge:register', deviceNumber: w.device.deviceNumber, token: w.tillA.token })
      expect(ws.has('fiscal:bridge:registered')).toBe(true)
      let r = await rollout(w)
      for (let i = 0; i < 40 && !r.printerAnswered; i++) { await new Promise(done => setTimeout(done, 250)); r = await rollout(w) }
      expect(r).toMatchObject({ printerAnswered: true, printerProof: { by: 'device_status', deviceId: w.deviceId } })
      expect(await askOf(w, c)).toMatchObject({ answer: 'yes' })
    } finally {
      await handleClose(ws)
    }
  })

  it('it sends a status read and nothing else, once; nothing before the till said it runs the version', async () => {
    const w = await world()
    const { sent, printer } = counted()
    heldByA(w, printer)
    expect(await askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, true, held)).toBe('later')
    expect(sent).toEqual([])
    // An answer from before `started` proves nothing, and holds the next one back by no 30 seconds.
    await getPrinter(w.deviceId).getStatus()
    await settle()
    sent.length = 0
    await startA(w)
    expect(await askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, true, held)).toBe('asked')
    expect(sent).toEqual(['getStatus'])
    expect((await until(() => rollout(w), x => !!x.printerProof)).printerProof).toMatchObject({ by: 'device_status' })
    expect(await askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, true, held)).toBe('over')
    expect(sent).toEqual(['getStatus'])
  })

  it('never while a sale or another fiscal command runs, nor once the bridge is gone', async () => {
    const w = await world()
    const { sent, printer } = counted()
    heldByA(w, printer)
    await startA(w)
    await deviceTurn(w.deviceId, async () => {
      expect(await askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, true, held)).toBe('later')
    }, { printsNothing: true, noOpener: true })
    // A command outside a turn (the clock's), still being carried.
    let answer!: () => void
    const w2 = await world()
    registerPrinter(w2.deviceId, { getStatus: () => new Promise(done => { answer = () => done({ connected: true, errors: [] }) }) } as any)
    const running = getPrinter(w2.deviceId).getStatus()
    expect(await askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, true, held)).toBe('later')
    answer()
    await running
    expect(await askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, true, () => false)).toBe('later')
    expect(sent).toEqual([])
    expect(await askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, true, held)).toBe('asked')
  })

  it('a printer that does not answer holds the rollout, the page names its till, and it is asked on only while a till waits', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    const { sent, printer } = counted({ connected: false, errors: ['no answer'] })
    heldByA(w, printer)
    await passA(w)
    // After the first go: with nobody waiting it is left alone (a command keeps its till in use for ten minutes).
    expect(await askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, false, held)).toBe('later')
    expect((await rolloutsOf(w.orgId))[0].printerAwaited).toEqual([])
    expect(sent).toEqual([])
    expect(await askOf(w, c)).toMatchObject({ reason: 'printer_unproven' })
    expect(await askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, false, held)).toBe('asked')
    await settle()
    expect(await askOf(w, c)).toMatchObject({ reason: 'printer_unproven' })
    expect((await rolloutsOf(w.orgId))[0].printerAwaited).toEqual([w.tillA.id])
    // Switched on: the next look lifts the hold, and the page says nothing of it any more.
    heldByA(w, counted().printer)
    expect(await askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, false, held)).toBe('asked')
    await until(() => rollout(w), x => x.printerAnswered)
    expect((await rolloutsOf(w.orgId))[0].printerAwaited).toEqual([])
    expect(await askOf(w, c)).toMatchObject({ answer: 'yes' })
  })

  it('the read holds the device\'s turn: a sale that comes while it runs waits for its answer', async () => {
    const w = await world()
    const order: string[] = []
    let answer!: () => void
    heldByA(w, { getStatus: () => { order.push('read'); return new Promise(done => { answer = () => { order.push('answered'); done({ connected: true, errors: [] }) } }) } })
    await startA(w)
    const asking = askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, true, held)
    await until(async () => order.length, n => n > 0)
    const sale = deviceTurn(w.deviceId, async () => { order.push('sale') })
    await settle()
    answer()
    await Promise.all([asking, sale])
    expect(order).toEqual(['read', 'answered', 'sale'])
  })

  it('a device that owes a Z is asked its status and prints NOTHING: the Z waits for the next document', async () => {
    const w = await world()
    const sent: string[] = []
    heldByA(w, {
      getStatus: async () => { sent.push('getStatus'); return { connected: true, errors: [] } },
      printDailyZReport: async () => { sent.push('printDailyZReport'); return { reportNumber: '7' } },
    })
    await passA(w)
    // A device held again looks for its owed Z once, a second later (`owed-z.ts#RECONNECT_DELAY_MS`): past that first.
    await new Promise(done => setTimeout(done, 1_300))
    await POSSession.updateOne({ _id: w.session.id }, { $set: {
      status: 'closed', closedAt: new Date(), fiscalStatus: 'owed',
      zOwed: { deviceId: w.device._id, deviceNumber: w.device.deviceNumber, state: 'owed', since: new Date() },
    } })
    const status = async () => (await POSSession.findById(w.session.id).lean() as any).fiscalStatus
    sent.length = 0
    expect(await askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, true, held)).toBe('asked')
    await settle()
    expect(sent).toEqual(['getStatus'])
    expect(await status()).toBe('owed')
    // The debt is real: a document's own turn on this device prints it first.
    await deviceTurn(w.deviceId, async () => {})
    expect(sent).toEqual(['getStatus', 'printDailyZReport'])
    expect(await status()).toBe('closed')
  })

  it('it goes on asking by itself: a printer switched on after the first look is asked again, and then no more', async () => {
    const w = await world()
    const off = counted({ connected: false, errors: ['no answer'] })
    const on = counted()
    heldByA(w, off.printer)
    await passA(w)
    let here = true
    try {
      askPrinterAfterUpdate({ orgId: w.orgId, desktopId: w.tillA.id }, w.deviceId, () => here)
      for (let i = 0; i < 40 && !off.sent.length; i++) await new Promise(done => setTimeout(done, 250))
      expect(off.sent).toEqual(['getStatus'])
      heldByA(w, on.printer)
      let r = await rollout(w)
      for (let i = 0; i < 40 && !r.printerAnswered; i++) { await new Promise(done => setTimeout(done, 250)); r = await rollout(w) }
      expect(r.printerAnswered).toBe(true)
      expect(on.sent).toEqual(['getStatus'])
    } finally {
      here = false
    }
  }, 40_000)

  it('a browser\'s bridge names no till: nothing is set going, and its registration does not fail on it', () => {
    let looked = 0
    expect(() => askPrinterAfterUpdate(undefined, 'any', () => { looked++; return true })).not.toThrow()
    expect(looked).toBe(0)
  })

  it('a till that waits is one heard within five minutes: one gone since keeps the asking up for nobody', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    const { sent, printer } = counted()
    heldByA(w, printer)
    await passA(w)
    expect(await askOf(w, c)).toMatchObject({ reason: 'printer_unproven' })
    const since = new Date((await rollout(w)).waiting[0].since).getTime()
    expect(await printerAsk(w.orgId, w.tillA.id, w.deviceId, since + 5 * 60_000 - 1)).toBe('waited')
    expect(await printerAsk(w.orgId, w.tillA.id, w.deviceId, since + 5 * 60_000)).toBe('wanted')
    await DesktopRollout.updateOne({ orgId: w.orgId, version: OFFER.version }, { $set: { 'waiting.0.since': new Date(since - 6 * 60_000) } })
    expect(await askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, false, held)).toBe('later')
    expect(sent).toEqual([])
  })

  it('a device that is not the till\'s own is not asked: its answer would prove nothing', async () => {
    const w = await world()
    const c = await deviceTillC(w)
    const { sent, printer } = counted()
    registerPrinter(c.deviceId, printer, { orgId: w.orgId, desktopId: w.tillA.id })
    registered.push(c.deviceId)
    await passA(w)
    expect(await askPrinterOnce(w.orgId, w.tillA.id, c.deviceId, true, held)).toBe('later')
    expect(sent).toEqual([])
  })

  it('a till whose row runs the version, but whose record says neither `started` nor passed, is not asked', async () => {
    const w = await world()
    const { sent, printer } = counted()
    heldByA(w, printer)
    const t = await yes(w, w.tillA)
    await word(w, w.tillA, { step: 'installing', turn: t, version: OFFER.version })
    await Desktop.updateOne({ _id: w.tillA.id }, { $set: { appVersion: OFFER.version } })
    expect(await askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, true, held)).toBe('later')
    expect(sent).toEqual([])
    await word(w, w.tillA, { step: 'started', turn: t, version: OFFER.version })
    expect(await askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, true, held)).toBe('asked')
  })

  it('#1283: no read is begun in a handover\'s pause, though it came while the record was being read; after it, one is', async () => {
    const w = await world()
    const { sent, printer } = counted()
    heldByA(w, printer)
    await startA(w)
    try {
      const asking = askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, true, held)
      pauseSchedulers()
      expect(await asking).toBe('later')
      expect(sent).toEqual([])
      resumeSchedulers()
      // The one read, held: a drain counts it by its name while it runs.
      let answer!: () => void
      heldByA(w, { getStatus: () => new Promise(done => { answer = () => done({ connected: true, errors: [] }) }) } as any)
      const read = askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, true, held)
      await until(async () => answer, x => !!x)
      const during = workInFlight().filter(i => i.kind === 'timer').map(i => i.name)
      answer()
      expect({ during, read: await read, after: workInFlight().filter(i => i.kind === 'timer') }).toEqual({ during: ['printer-ask'], read: 'asked', after: [] })
    } finally {
      stopSchedulers()
    }
  })

  it('no read is begun once the process stops, though the stop came while the record was being read', async () => {
    const w = await world()
    const { sent, printer } = counted()
    heldByA(w, printer)
    await startA(w)
    try {
      const asking = askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, true, held)
      const stop = gracefulStop('test', { waitMs: 0, stopCapture: async () => {}, disconnectDevices: async () => {}, exit: () => {} })
      expect(await asking).toBe('over')
      await stop
      expect(sent).toEqual([])
    } finally {
      resetGracefulStopForTests()
    }
    expect(await askPrinterOnce(w.orgId, w.tillA.id, w.deviceId, true, held)).toBe('asked')
  })

  it('a till says how long its last fiscal command keeps it in use, kept by the hub\'s clock; a till that does not say is taken as before', async () => {
    const w = await world()
    const at = { appVersion: '1.2.2', clientTime: new Date().toISOString() }
    const since = new Date().toISOString()
    const before = Date.now()
    await say(w.tillA, { ...at, seq: 11, updateWait: { version: OFFER.version, since, busySecs: 420 } })
    const until1 = (await w.row(w.tillA.id)).lastPresence.updateWait.busyUntil.getTime()
    expect(until1).toBeGreaterThanOrEqual(before + 420_000)
    expect(until1).toBeLessThanOrEqual(Date.now() + 420_000)
    // The next report without it (free, or an older shell): no time is left behind. An unknown field is no refusal.
    // FR-20.131: and whether its next start installs it, which its next report may take back.
    await say(w.tillA, { ...at, seq: 12, updateWait: { version: OFFER.version, since, startInstall: true } })
    expect((await w.row(w.tillA.id)).lastPresence.updateWait.startInstall).toBe(true)
    await say(w.tillA, { ...at, seq: 13, updateWait: { version: OFFER.version, since, laterField: 1 } })
    const kept = (await w.row(w.tillA.id)).lastPresence.updateWait
    expect(kept.startInstall).toBeUndefined()
    expect(kept.version).toBe(OFFER.version)
    expect(kept.busyUntil).toBeUndefined()
  })
})
