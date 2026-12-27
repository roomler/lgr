/** A shop at work on a supervised server (`supervised.ts`), for the handover's tests: two tills, and clients that ask all the time. */
import { expect } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { mongoose } from 'db/connection'
import { Contact, FiscalDevice, FiscalPresence, Invoice, POSSession } from 'db/models'
import { justLost } from 'fiscal/bridge-hold'
import { tokenize } from 'services/biz/auth.service'
import { createTestFiscalDevice, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse } from '../helpers/factories'
import { BEFORE, Supervised, TillBridge, until, type Asked } from './supervised'

/** A contract step that finds nothing to do in a shop: taken off the record, it waits as one no start has run. */
export const CONTRACT_STEP = '0025-leave-balance-year-key'
/** The report a day is closed with, and the payment of a receipt. */
export const Z = 0x45
export const PAYMENT = 0x35

export const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

export interface Answer { at: number; ms: number; status: number; said?: string }

export class Shop {
  readonly server: Supervised
  orgId = ''
  token = ''
  sessionId = ''
  productId = ''
  otherDevice!: mongoose.Types.ObjectId
  /** Sells. */
  till!: TillBridge
  /** Sells nothing: what it prints, the server began by itself. */
  other!: TillBridge
  /** Every sale answered 200, over the shop's whole life. */
  sales: string[] = []

  constructor(o: { soonMs?: number } = {}) {
    this.server = new Supervised(o)
  }

  db() {
    return mongoose.connection.db!
  }

  async open(): Promise<void> {
    const s = this.server
    await s.create()
    await s.start(BEFORE)
    await mongoose.connect(s.mongoUri())
    const org = await createTestOrg()
    this.orgId = String(org._id)
    const warehouse = await createTestWarehouse(org._id)
    const device = { manufacturer: 'eltrade', connectionType: 'browser' }
    await createTestFiscalDevice(org._id, warehouse._id, { ...device, name: 'Till 1', deviceNumber: 'ED123456' } as any)
    const second = await createTestFiscalDevice(org._id, (await createTestWarehouse(org._id))._id, { ...device, name: 'Till 2', deviceNumber: 'ED654321' } as any)
    this.otherDevice = second._id as any
    const product = await createTestProduct(org._id, { name: 'Bolt', sellingPrice: 10, purchasePrice: 4, taxRate: 20 } as any)
    this.productId = String(product._id)
    await createTestStockLevel(org._id, product._id, warehouse._id, { quantity: 5000, availableQuantity: 5000, avgCost: 4 } as any)
    const cashier = await createTestUser(org._id, { role: 'admin', operatorCode: '0001' } as any)
    this.token = await (new Elysia().use(jwt({ name: 'jwt', secret: s.secret('api-secrets.env', 'JWT_SECRET') })) as any).decorator.jwt.sign(await tokenize(cashier))
    // Last, by the driver: from here on only its home writes it.
    await this.db().collection('org_homes').insertOne({ orgId: org._id, home: s.nodeId, epoch: 1, state: 'active', since: new Date() })
    this.till = new TillBridge(s, this.orgId, this.token, 'ED123456')
    this.other = new TillBridge(s, this.orgId, this.token, 'ED654321')
    await this.till.open()
    await this.other.open()
    const opened = await this.call('POST', '/trade/pos/session', { warehouseId: String(warehouse._id), openingBalance: 0, currency: 'EUR' })
    expect(opened).toMatchObject({ status: 200 })
    this.sessionId = String(opened.json.session.id ?? opened.json.session._id)
  }

  async close(): Promise<void> {
    this.till?.close()
    this.other?.close()
    await mongoose.disconnect().catch(() => undefined)
    await this.server.remove()
  }

  async call(method: string, path: string, body?: unknown, key?: string) {
    const r = await this.server.call(method, `/api/org/${this.orgId}${path}`, { token: this.token, body, key })
    return { status: r.status, json: await r.json().catch(() => null) as any }
  }

  /** One sale at the till, 12.00 in cash, its receipt printed before the answer. */
  async sell(key: string = crypto.randomUUID()): Promise<Answer> {
    const at = Date.now()
    const r = await this.call('POST', `/trade/pos/session/${this.sessionId}/transaction`, {
      type: 'sale',
      lines: [{ productId: this.productId, name: 'Bolt', quantity: 1, unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 2, lineTotal: 10 }],
      subtotal: 10, discountTotal: 0, taxTotal: 2, total: 12, payments: [{ method: 'cash', amount: 12 }], changeDue: 0,
    }, key)
    if (r.status === 200) this.sales.push(key)
    return { at, ms: Date.now() - at, status: r.status, ...(r.status === 200 ? {} : { said: JSON.stringify(r.json) }) }
  }

  /** The shop has sold as many as its device printed: each once, none cut. */
  async everySaleOnce(): Promise<void> {
    const sold = await Invoice.find({ orgId: this.orgId, type: 'cash_sale' }).lean().exec() as any[]
    expect({ sold: sold.length, printed: this.till.receipts.length, cut: this.till.sim.receipts.filter(r => r.voided).length })
      .toEqual({ sold: this.sales.length, printed: this.sales.length, cut: 0 })
    expect(new Set(sold.map(s => s.register?.fiscalReceiptNumber)).size).toBe(sold.length)
    expect(this.till.receipts.every(r => r.paid === 12)).toBe(true)
  }

  /**
   * FR-20.136: the API that `gone` left its rows to serves, and the till is still away: its row is gone, its device lost, and a
   * sale sent now waits for the till, which comes back 2 s later.
   */
  async sellsBeforeItsTillIsBack(gone: number): Promise<void> {
    const rows = await FiscalPresence.find().lean().exec() as any[]
    expect(rows.filter(r => r.podId.endsWith(`#${gone}`))).toEqual([])
    const device = await FiscalDevice.findOne({ orgId: this.orgId, deviceNumber: 'ED123456' }).lean().exec() as any
    expect(justLost(device.bridgeLostAt)).toBe(true)
    const sale = this.sell()
    await Bun.sleep(2000)
    this.till.comesBack()
    const sold = await sale
    expect(sold).toMatchObject({ status: 200 })
    expect(sold.ms).toBeGreaterThan(1900)
    console.log(`B50 the till back 2 s after the sale: sold in ${sold.ms} ms`)
  }

  /** The version before serves as it did: `pid`, and it sells and prints. */
  async servesAndPrints(version: string): Promise<number> {
    const status = await until(`version ${version} to serve`, async () => {
      const s = await this.server.status()
      return s.apiVersion === version && s.api?.ok === true && !s.api.standby && s
    })
    const sale = await this.sell()
    expect(sale).toMatchObject({ status: 200 })
    return status.api.pid
  }

  /** A session closed while its device did not answer: the Z it owes prints first in that device's next turn. */
  async owesAZ(): Promise<string> {
    const { _id, sessionNumber, clientKey, ...session } = await POSSession.findById(this.sessionId).lean().exec() as any
    const id = new mongoose.Types.ObjectId()
    await POSSession.collection.insertOne({
      ...session, _id: id, sessionNumber: `POS-OWED-${id}`, status: 'closed', closedAt: new Date(), fiscalStatus: 'owed',
      zOwed: { state: 'owed', deviceId: this.otherDevice, since: new Date() },
    })
    return String(id)
  }

  /** The contract step waits again, as in an update that brings one. */
  async contractStepWaits(): Promise<void> {
    await this.db().collection('_migrations').deleteOne({ _id: CONTRACT_STEP as any })
  }

  async contractStepRan(): Promise<boolean> {
    return !!(await this.db().collection('_migrations').findOne({ _id: CONTRACT_STEP as any }))
  }

  /** Who holds the lease of each job that runs in one process, by its process number; null once it has lapsed. */
  async leases(): Promise<Record<string, { pid: number; left: number }>> {
    const rows = await this.db().collection('scheduler_leases').find().toArray() as any[]
    return Object.fromEntries(rows.map(r => [r._id, { pid: Number(String(r.holder).split('#')[1]), left: r.leaseUntil.getTime() - Date.now() }]))
  }

  /**
   * A request on its way to the API that serves, its body not whole: a drain waits for it. `arrives` sends the rest, and it
   * is refused, 422, once it is read: it wrote nothing, and nothing is at work after it.
   */
  onItsWay() {
    let arrives!: () => void
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"a":'))
        arrives = () => { c.enqueue(new TextEncoder().encode('1}')); c.close() }
      },
    })
    const answer = fetch(`${this.server.url}/api/org/${this.orgId}/invoicing/contact`, { method: 'POST', body, headers: this.server.headers({ 'content-type': 'application/json', authorization: `Bearer ${this.token}` }) }).then(r => r.status)
    return { answer, arrives }
  }

  /** The database takes no write until it is let go: what an API writes waits, and what it reads does not. */
  async databaseHolds(): Promise<() => Promise<void>> {
    const admin = mongoose.connection.getClient().db('admin')
    await admin.command({ fsync: 1, lock: true })
    return async () => { await admin.command({ fsyncUnlock: 1 }) }
  }

  /** `first` hands over, the database held from the drain on. The answer to come, and what lets the database go. */
  async handsOverOnAHeldDatabase(first: number): Promise<{ standby: number; asked: Promise<Asked>; goesOn: () => Promise<void> }> {
    const standby = await this.server.standBy()
    const { answer, arrives } = this.onItsWay()
    await Bun.sleep(200)
    const asked = this.server.ask({ do: 'handOver' })
    await this.handoverIs('draining')
    // What ran when the schedulers were paused ends.
    await Bun.sleep(1000)
    const goesOn = await this.databaseHolds()
    arrives()
    expect(await answer).toBe(422)
    await this.handoverIs('serving')
    expect(alive(first)).toBe(false)
    return { standby, asked, goesOn }
  }

  async handoverIs(state: string): Promise<void> {
    await until(`the handover to be at ${state}`, async () => (await this.server.status()).handover?.state === state, 60_000, 20)
  }

  /** Every job is one's that runs, soon after its start: none waits for the lease of a process that is gone (`dead-holders.ts`). */
  async jobsAreTakenBy(pid: number): Promise<void> {
    const at = Date.now()
    const taken = await until(`the jobs to be ${pid}'s`, async () => { const l = await this.leases(); return Object.values(l).every(x => x.pid === pid) && l }, 15_000)
    expect(Object.keys(taken).length).toBeGreaterThan(5)
    const { schedulers } = (await this.server.status()).api
    console.log(`B52 leases: all ${Object.keys(taken).length} taken, seen ${Date.now() - at} ms after its first sale`)
    expect(schedulers.filter((j: any) => j.skippedLease > 0)).toEqual([])
  }

  /** The shop's clients, all at once, until `stop`: a page every 50 ms, a new customer every 200, sales one after another. */
  work(o: { sells?: boolean } = {}) {
    const [asked, saved, sold]: Answer[][] = [[], [], []]
    const tag = crypto.randomUUID().slice(0, 8)
    let over = false
    let n = 0
    const inFlight = new Set<Promise<unknown>>()
    const send = (into: Answer[], what: () => Promise<{ status: number; json?: any }>) => {
      const at = Date.now()
      const p = what().then(r => into.push({ at, ms: Date.now() - at, status: r.status, ...(r.status === 200 ? {} : { said: JSON.stringify(r.json) }) }), e => into.push({ at, ms: Date.now() - at, status: 0, said: String(e) }))
      inFlight.add(p)
      void p.finally(() => inFlight.delete(p))
    }
    const page = setInterval(() => send(asked, () => this.call('GET', '/fiscal/device')), 50)
    const customer = setInterval(() => { const name = `${tag}-${++n}`; send(saved, () => this.call('POST', '/invoicing/contact', { companyName: name, type: 'customer' })) }, 200)
    const selling = (async () => { while (!over && o.sells !== false) sold.push(await this.sell()) })()
    return {
      asked, saved, sold,
      stop: async () => {
        over = true
        clearInterval(page)
        clearInterval(customer)
        await selling
        await Promise.all(inFlight)
        const customers = (await Contact.find({ orgId: this.orgId, companyName: new RegExp(`^${tag}-`) }).select({ companyName: 1 }).lean().exec() as any[]).map(c => c.companyName)
        return { customers, longest: Math.max(...[asked, saved, sold].flat().map(a => a.ms)), refused: [asked, saved, sold].flat().filter(a => a.status !== 200) }
      },
    }
  }
}
