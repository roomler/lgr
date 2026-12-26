import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { mongoose } from 'db/connection'
import { FiscalPresence, Invoice } from 'db/models'
import { createTestOrg, createTestWarehouse, createTestFiscalDevice, createTestProduct, createTestStockLevel, createTestUser } from '../helpers/factories'
import { tokenize } from 'services/biz/auth.service'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { IslResponseCollector } from 'ui-shared/composables/fiscalIslResponse'
import { startTwoPods, type TwoPods } from './harness'

/**
 * FR-20.129 (#1293; rows 77, 78 and 90): the question of a sale page that holds a printer's port and is about to reload, on
 * two real processes of one API. The page's bridge is on pod A, and it asks pod B. The answer is pod A's; from its yes
 * nothing prints on the device, whoever asks and wherever, until a bridge registers it again (on either pod), the page gives
 * the yes back by its question's name, or 2 minutes pass. Runs with `LGR_TWO_NODE=1` (CI), as `two-pods.test.ts`.
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

const enabled = process.env.LGR_TWO_NODE === '1'
type Pod = 'a' | 'b'
const PAGE = 'till-tab-1'

describe.skipIf(!enabled)('a sale page that holds the port asks before it reloads, on two processes (FR-20.129)', () => {
  let pods: TwoPods
  let orgId = ''
  let deviceId = ''
  let productId = ''
  let sessionId = ''
  let token = ''
  let accountant = ''
  let stranger = { orgId: '', token: '' }
  const sim = new EltradeSimulator()
  let bridge: WebSocket | null = null
  let n = 0
  const question = () => `question-${Date.now()}-${++n}`

  const api = (pod: Pod, method: string, path: string, body?: unknown, who = { orgId, token }) =>
    fetch(`${pods[pod].url}/api/org/${who.orgId}${path}`, {
      method,
      headers: { authorization: `Bearer ${who.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    }).then(async r => ({ status: r.status, json: (await r.json().catch(() => null)) as any }))
  const ask = (name: string, o: { pod?: Pod; page?: string } = {}) => api(o.pod ?? 'b', 'POST', `/fiscal/device/${deviceId}/page-reload`, { name, page: o.page ?? PAGE })
  const giveBack = (name: string, pod: Pod = 'b') => api(pod, 'POST', `/fiscal/device/${deviceId}/page-reload-back`, { name })
  const sell = (pod: Pod = 'b') => api(pod, 'POST', `/trade/pos/session/${sessionId}/transaction`, {
    type: 'sale',
    lines: [{ productId, name: 'Болт', quantity: 1, unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 2, lineTotal: 10 }],
    subtotal: 10, discountTotal: 0, taxTotal: 2, total: 12, payments: [{ method: 'cash', amount: 12 }], changeDue: 0,
  })
  const xReport = (pod: Pod = 'b') => api(pod, 'POST', `/fiscal/device/${deviceId}/x-report`)

  /** A browser tab's bridge on `pod`, relaying to the simulated device; the one before is closed first, as at a reload. */
  async function openBridge(pod: Pod, page = PAGE, o: { asks?: boolean } = {}): Promise<void> {
    await closeBridge()
    const ws = new WebSocket(`${pods[pod].url.replace('http', 'ws')}/ws/fiscal-bridge`)
    const registered = new Promise<void>((resolve, reject) => {
      ws.onmessage = async (event) => {
        const msg = JSON.parse(String(event.data))
        if (msg.type === 'fiscal:bridge:registered') resolve()
        if (msg.type === 'fiscal:bridge:error') reject(new Error(msg.message))
        if (msg.type !== 'fiscal:command') return
        const frame = Buffer.from(msg.frame, 'base64')
        const collector = new IslResponseCollector(frame[2])
        collector.push(new Uint8Array(await sim.exchange(frame)))
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'fiscal:response', commandId: msg.commandId, frame: Buffer.from(collector.bytes()).toString('base64') }))
      }
    })
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error('bridge socket failed')) })
    ws.send(JSON.stringify({ type: 'fiscal:bridge:register', deviceNumber: sim.serial, orgId, token, instanceId: page }))
    await registered
    bridge = ws
    // Without `asks: false` this asks for a yes and gives it back, which itself ends a yes that stood.
    if (o.asks === false) return
    // The hub's own look at a device it has just routed takes the device's turn; past it a yes can be given.
    await until(async () => {
      const name = question()
      const yes = (await ask(name, { page })).json?.answer === 'yes'
      await giveBack(name)
      return yes
    }, 'the device to be free')
  }
  async function closeBridge(): Promise<void> {
    if (!bridge) return
    const gone = new Promise<void>(resolve => bridge!.addEventListener('close', () => resolve()))
    bridge.close()
    bridge = null
    await gone
    await until(async () => !await FiscalPresence.exists({ deviceNumber: sim.serial }), 'the presence row to go')
  }
  const until = async (what: () => Promise<boolean>, name: string) => {
    for (let i = 0; i < 150; i++) {
      if (await what()) return
      await Bun.sleep(100)
    }
    throw new Error(`it did not come: ${name}`)
  }
  const refused = (r: { status: number; json: any }) => expect({ status: r.status, code: r.json?.code }).toEqual({ status: 409, code: 'till_updating' })

  beforeAll(async () => {
    pods = await startTwoPods()
    await mongoose.connect(pods.mongoUri)
    const signer = (new Elysia().use(jwt({ name: 'jwt', secret: pods.jwtSecret })) as any).decorator.jwt
    const org = await createTestOrg()
    orgId = String(org._id)
    const wh = await createTestWarehouse(org._id)
    deviceId = String((await createTestFiscalDevice(org._id, wh._id, { name: 'Каса 1', deviceNumber: sim.serial, manufacturer: 'eltrade', connectionType: 'browser', status: 'offline' } as any))._id)
    const product = await createTestProduct(org._id, { name: 'Болт', sellingPrice: 10, purchasePrice: 4, taxRate: 20, unit: 'бр.' } as any)
    productId = String(product._id)
    await createTestStockLevel(org._id, product._id, wh._id, { quantity: 50, availableQuantity: 50, avgCost: 4 } as any)
    token = await signer.sign(await tokenize(await createTestUser(org._id, { role: 'admin', operatorCode: '0001' } as any)))
    accountant = await signer.sign(await tokenize(await createTestUser(org._id, { role: 'accountant' } as any)))
    const other = await createTestOrg()
    stranger = { orgId: String(other._id), token: await signer.sign(await tokenize(await createTestUser(other._id, { role: 'admin' } as any))) }
    await openBridge('a')
    const opened = await api('b', 'POST', '/trade/pos/session', { warehouseId: String(wh._id), openingBalance: 0, currency: 'EUR' })
    expect(opened.status).toBe(200)
    sessionId = String(opened.json.session.id ?? opened.json.session._id)
  }, 300_000)
  afterAll(async () => {
    try { bridge?.close() } catch { /* gone */ }
    await mongoose.disconnect().catch(() => undefined)
    await pods?.stop()
  }, 120_000)
  beforeEach(async () => { await openBridge('a') }, 60_000)
  afterEach(() => { sim.beforeCommand = null })

  it('a yes asked of pod B is pod A\'s: a sale and a report on either pod are refused, nothing is written, and nothing reaches the device', async () => {
    const [receipts, reports, sales] = [sim.receipts.length, sim.reports.length, await Invoice.countDocuments({ orgId })]
    const name = question()
    expect(await ask(name)).toEqual({ status: 200, json: { answer: 'yes', name } })
    const sent = sim.executed.length
    refused(await sell('a'))
    refused(await sell('b'))
    expect((await xReport('b')).status).toBe(409)
    expect([sim.receipts.length, sim.reports.length, await Invoice.countDocuments({ orgId }), sim.executed.length]).toEqual([receipts, reports, sales, sent])

    // Given back: at once.
    expect(await giveBack(name)).toEqual({ status: 200, json: { ack: true, acted: true } })
    expect((await sell('b')).status).toBe(200)
    expect(sim.receipts.length).toBe(receipts + 1)
  }, 60_000)

  for (const pod of ['a', 'b'] as const) {
    it(`until a bridge registers the device again, on pod ${pod}: then it prints`, async () => {
      const name = question()
      expect((await ask(name)).json.answer).toBe('yes')
      refused(await sell())
      const before = sim.receipts.length
      await openBridge(pod, PAGE, { asks: false })
      expect((await sell('b')).status).toBe(200)
      expect(sim.receipts.length).toBe(before + 1)
      // Back on pod A, which gave the yes: the registration there ends what it still kept.
      await openBridge('a', PAGE, { asks: false })
      expect((await sell('b')).status).toBe(200)
    }, 60_000)
  }

  it('while a receipt prints on the device: no; and the receipt ends well', async () => {
    let held = false
    let goOn = () => {}
    const wait = new Promise<void>(resolve => { goOn = resolve })
    sim.beforeCommand = async (cmd) => { if (cmd === 0x31 && !held) { held = true; await wait } }
    const before = sim.receipts.length
    const sale = sell('b')
    await until(async () => held, 'the receipt to be open')
    expect((await ask(question())).json).toEqual({ answer: 'no', why: 'receipt_open' })
    goOn()
    const done = await sale
    expect([done.status, done.json.receiptError ?? null, sim.receipts.length]).toEqual([200, null, before + 1])
  }, 60_000)

  it('a receipt left open on the device, its sale long answered: no, until it is finished', async () => {
    sim.beforeCommand = (cmd) => { if (cmd === 0x38) sim.paper = false }
    const sale = await sell('b')
    sim.beforeCommand = null
    sim.paper = true
    expect(sale.json.transaction.fiscal.state).toBe('unknown')
    await Bun.sleep(500)
    expect((await ask(question())).json).toEqual({ answer: 'no', why: 'receipt_open' })
    expect((await xReport()).status).toBe(200)
    const name = question()
    await until(async () => (await ask(name)).json.answer === 'yes', 'the yes once it is finished')
    await giveBack(name)
  }, 60_000)

  it('a late copy: of a question given back, no yes; of the word, nothing ended in a later yes', async () => {
    const [first, second] = [question(), question()]
    expect((await ask(first)).json.answer).toBe('yes')
    await giveBack(first)
    expect((await ask(first)).json.answer).toBe('no')
    expect((await sell()).status).toBe(200)

    expect((await ask(second)).json.answer).toBe('yes')
    expect((await giveBack(first)).json).toEqual({ ack: true, acted: false })
    refused(await sell())
    await giveBack(second)
  }, 60_000)

  it('the word arrives before its question: that question is no yes any more', async () => {
    const name = question()
    expect((await giveBack(name)).json).toEqual({ ack: true, acted: false })
    expect((await ask(name)).json.answer).toBe('no')
    expect((await sell()).status).toBe(200)
  }, 60_000)

  it('a copy of a question that arrives once the page is back shuts no printer', async () => {
    const name = question()
    expect((await ask(name)).json.answer).toBe('yes')
    await openBridge('a')
    expect((await ask(name)).json.answer).toBe('no')
    expect((await sell()).status).toBe(200)
  }, 60_000)

  it('only the page that holds the port: another tab, and a device no page holds, are answered no', async () => {
    expect((await ask(question(), { page: 'till-tab-2' })).json).toEqual({ answer: 'no', why: 'not_held' })
    expect((await sell()).status).toBe(200)
    await closeBridge()
    expect((await ask(question())).json).toEqual({ answer: 'no', why: 'not_held' })
  }, 60_000)

  it('another org\'s device is not found, its URL refused, and a role that does not sell has no right', async () => {
    const [name, path] = [question(), `/fiscal/device/${deviceId}/page-reload`]
    expect((await api('b', 'POST', path, { name, page: PAGE }, stranger)).status).toBe(404)
    expect((await api('b', 'POST', path, { name, page: PAGE }, { orgId, token: stranger.token })).status).toBe(403)
    expect((await api('b', 'POST', path, { name, page: PAGE }, { orgId, token: accountant })).status).toBe(403)
    expect((await ask(name)).json.answer).toBe('yes')
    expect((await api('b', 'POST', `${path}-back`, { name }, stranger)).status).toBe(404)
    expect((await api('b', 'POST', `${path}-back`, { name }, { orgId, token: accountant })).status).toBe(403)
    refused(await sell())
    await giveBack(name)
  }, 60_000)

  it('for 2 minutes at most: with no word at all it prints again by itself, and not before', async () => {
    const asked = Date.now()
    expect((await ask(question())).json.answer).toBe('yes')
    await Bun.sleep(110_000 - (Date.now() - asked))
    refused(await sell())
    await Bun.sleep(121_000 - (Date.now() - asked))
    expect((await sell()).status).toBe(200)
  }, 180_000)
})
