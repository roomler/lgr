/**
 * #1283 (FR-20 B52): the API that stops waits for its handlers, whose clients may have gone.
 *
 * It waited for Bun's `pendingRequests`, which forgets a request as its client's connection closes while the handler
 * runs on: a sale whose page was closed, or whose connection was cut after 30 s with no answer, was in no count, and a
 * stop in that moment ended the process in the middle of it: the invoice booked, the stock never taken. Here a real API,
 * a real sale held inside its handler by a lock of the database, its client gone, and the stop the supervisor asks.
 * The second part asks the same API what is still at work (`GET /work`, `front/at-work.ts`), as a handover's drain will.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { mongoose } from 'db/connection'
import { BackgroundTask, Invoice, OrgHome, POSSession, StockLevel } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { getRepos } from 'services/context'
import { getNextNumber } from 'services/biz/sequence.service'
import { setupTestDB, teardownTestDB, testDbUri } from '../setup'
import { allowSalesWithoutPrinter, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse } from '../helpers/factories'
import { startNode } from '../two-node/harness'
import type { AtWork } from '../../../api/src/front/at-work'

const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
const NODE_ID = 'master-stophandlers2345'
const SECRET = random()
const KEY = random()
const FRONT = { 'x-lgr-front': SECRET, 'x-lgr-source': 'console' }

let scratch: string
beforeAll(async () => {
  await setupTestDB()
  scratch = mkdtempSync(join(tmpdir(), 'lgr-sh-'))
}, 60_000)
afterAll(async () => {
  if (scratch) rmSync(scratch, { recursive: true, force: true })
  await teardownTestDB()
}, 60_000)

/** A shop that sells with no printer, its session open and stock on the shelf; its home is the master of this test. */
async function shop() {
  const org = await createTestOrg()
  const warehouse = await createTestWarehouse(org._id)
  const user = await createTestUser(org._id, { operatorCode: '0001', role: 'admin' } as any)
  const product = await createTestProduct(org._id, { sellingPrice: 10, taxRate: 20 } as any)
  await createTestStockLevel(org._id, product._id, warehouse._id, { quantity: 100 })
  await allowSalesWithoutPrinter(org._id)
  const orgId = String(org._id)
  const session = await getRepos().posSessions.create({
    orgId, warehouseId: String(warehouse._id), cashierId: String(user._id), sessionNumber: await getNextNumber(orgId, 'POS', 6),
    openedAt: new Date(), status: 'open', openingBalance: 0, currency: 'EUR',
    totalSales: 0, totalReturns: 0, totalCash: 0, totalCard: 0, transactionCount: 0,
  } as any)
  await OrgHome.create({ orgId: org._id, home: NODE_ID, epoch: 1, state: 'active', since: new Date() } as any)
  const token = await (new Elysia().use(jwt({ name: 'jwt', secret: KEY })) as any).decorator.jwt.sign(await tokenize(user) as any)
  const sale = JSON.stringify({
    type: 'sale',
    lines: [{ productId: String(product._id), name: 'Bolt', quantity: 2, unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 4, lineTotal: 20 }],
    subtotal: 20, discountTotal: 0, taxTotal: 4, total: 24, payments: [{ method: 'cash', amount: 24 }], changeDue: 0,
  })
  return { org, user, warehouse, product, sessionId: String(session.id), token, sale, path: `/api/org/${orgId}/trade/pos/session/${session.id}/transaction` }
}

/** What the sale wrote: its invoice, the stock it took, its place in the session. */
async function booked(w: Awaited<ReturnType<typeof shop>>) {
  const level = await StockLevel.findOne({ orgId: w.org._id, productId: w.product._id }).lean().exec() as any
  const session = await POSSession.findById(w.sessionId).lean().exec() as any
  return { invoices: await Invoice.countDocuments({ orgId: w.org._id }), quantity: level.quantity, sales: session.transactionCount }
}

/** The API of this test's master, on its own control socket, and the drain's ask of it. */
async function api(name: string, env: Record<string, string> = {}) {
  const socket = join(scratch, name)
  const node = await startNode('master', scratch, {
    mongoUri: testDbUri(),
    env: { JWT_SECRET: KEY, LGR_FRONT_SECRET: SECRET, LGR_CONTROL_SOCKET: socket, LGR_NODE_ID: NODE_ID, ...env },
    probeHeaders: FRONT,
  })
  const work = async (): Promise<AtWork> => (await fetch('http://lgr-api/work', { unix: socket, headers: { 'x-lgr-front': SECRET } } as any)).json()
  /** The names of what runs, without what this master's own schedulers do meanwhile. */
  const mine = async () => (await work()).work.filter(w => w.what !== 'run').map(w => `${w.what} ${w.name}`)
  /** The drain: asks every 100 ms until two answers in a row say that nothing is at work; how long that took. */
  const drained = async (withinMs: number) => {
    const began = performance.now()
    for (let clean = 0; clean < 2; await Bun.sleep(100)) {
      const said = await work()
      clean = said.idle ? clean + 1 : 0
      if (performance.now() - began > withinMs) throw new Error(`still at work after ${withinMs} ms: ${JSON.stringify(said)}`)
    }
    return performance.now() - began
  }
  return { node, work, mine, drained }
}

/** The level a booking takes from, written by a transaction that stays open: the booking waits for its end. */
async function holdStock(w: Awaited<ReturnType<typeof shop>>) {
  const lock = await mongoose.startSession()
  lock.startTransaction()
  // Raw: the org's home is the API of the test, not this process.
  await StockLevel.collection.updateOne({ orgId: w.org._id, productId: w.product._id }, { $set: { updatedAt: new Date() } }, { session: lock as any })
  return async () => {
    if (lock.inTransaction()) await lock.abortTransaction()
    await lock.endSession()
  }
}

async function until(what: string, cond: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) { if (await cond()) return; await Bun.sleep(50) }
  throw new Error(`never: ${what}`)
}

describe('#1283: what the API says is still at work', () => {
  it('names an answer still being sent, whose handler has settled, until its client has it all', async () => {
    // A file of the web app, more than the sockets between the two hold.
    const ui = join(scratch, 'ui')
    const bytes = 64 * 1024 * 1024
    mkdirSync(join(ui, 'web', 'ui'), { recursive: true })
    writeFileSync(join(ui, 'web', 'index.html'), '<html><head></head><body></body></html>')
    writeFileSync(join(ui, 'web', 'ui', 'big.bin'), Buffer.alloc(bytes))
    const a = await api('c.sock', { LGR_UI_ROOT: ui })
    const { hostname, port } = new URL(a.node.url)
    const client = connect(Number(port), hostname)
    try {
      client.on('error', () => {})
      let got = 0
      client.on('data', d => {
        if (got === 0) client.pause() // it has begun, and its client reads no more of it
        got += d.length
      })
      await a.drained(20_000) // its start-up is over
      client.write(`GET /ui/big.bin HTTP/1.1\r\n${Object.entries({ ...FRONT, host: `${hostname}:${port}` }).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`)
      await until('the answer begins', async () => got > 0)
      await Bun.sleep(500)
      expect(await a.mine()).toEqual(['answer 1 answer'])
      client.resume()
      await until('the client has it all', async () => got > bytes)
      await a.drained(5_000)
    } finally {
      client.destroy()
      await a.node.kill()
    }
  }, 120_000)

  it('names a sale whose client has gone and an import that has answered, and says nothing is once they are booked', async () => {
    const w = await shop()
    // A task of a process that died, its row still in work: nothing here runs it, and it holds no handover.
    await BackgroundTask.create({
      orgId: w.org._id, userId: w.user._id, type: 'doc-import-commit', status: 'processing', progress: 5, startedAt: new Date(),
      owner: { process: 'one-that-died', pod: 'x', heartbeatAt: new Date() },
    } as any)
    const a = await api('b.sock')
    let release = await holdStock(w)
    try {
      await a.drained(20_000) // its start-up is over
      const { hostname, port } = new URL(a.node.url)
      const headers = { ...FRONT, 'content-type': 'application/json', authorization: `Bearer ${w.token}` }

      const client = connect(Number(port), hostname)
      client.on('error', () => {})
      client.write(`POST ${w.path} HTTP/1.1\r\n${Object.entries({ ...headers, host: `${hostname}:${port}`, 'content-length': String(Buffer.byteLength(w.sale)) }).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n${w.sale}`)
      await until('the sale is half booked', async () => (await booked(w)).invoices === 1)
      client.destroy()
      await Bun.sleep(300)
      expect(await a.mine()).toEqual(['request POST /api/org/:id/trade/pos/session/:id/transaction'])
      expect((await booked(w)).quantity).toBe(100)
      await release()
      // The word comes only once the sale is whole, its stock with it.
      await a.drained(5_000)
      expect(await booked(w)).toEqual({ invoices: 1, quantity: 98, sales: 1 })

      release = await holdStock(w)
      const receipt = {
        type: 'receipt', date: '2026-12-01', toWarehouseId: String(w.warehouse._id), notes: 'x', marker: 'x', totalAmount: 20, newProducts: [],
        lines: [{ productId: String(w.product._id), productName: 'x', quantity: 4, unitCost: 5 }],
      }
      const answer = await fetch(`${a.node.url}/api/org/${w.org._id}/doc-import/commit`, { method: 'POST', headers, body: JSON.stringify({ target: 'movement', items: [{ mapped: receipt }] }) })
      const { taskId } = await answer.json() as any
      expect({ status: answer.status, task: typeof taskId }).toEqual({ status: 200, task: 'string' })
      await Bun.sleep(500)
      // It answered, and it works on: with no request in flight, the task alone is named.
      expect(await a.mine()).toEqual(['task doc-import-commit'])
      await release()
      await a.drained(5_000)
      const task = await BackgroundTask.findById(taskId).lean().exec() as any
      expect({ status: task.status, created: task.result?.created, quantity: (await booked(w)).quantity }).toEqual({ status: 'completed', created: 1, quantity: 102 })
    } finally {
      await release()
      await a.node.kill()
    }
  }, 180_000)
})

describe('#1283: a stop while a sale runs whose client has gone', () => {
  it('waits for the handler, and the sale is booked whole before the API ends', async () => {
    const w = await shop()
    const socket = join(scratch, 'a.sock')
    const node = await startNode('master', scratch, {
      mongoUri: testDbUri(),
      env: { JWT_SECRET: KEY, LGR_FRONT_SECRET: SECRET, LGR_CONTROL_SOCKET: socket, LGR_NODE_ID: NODE_ID, LGR_STOP_WAIT_MS: '20000' },
      probeHeaders: FRONT,
    })
    const control = (path: string, method = 'GET') => fetch(`http://lgr-api${path}`, { method, unix: socket, headers: { 'x-lgr-front': SECRET } } as any)
    const pending = async () => ((await (await control('/status')).json()) as any).pendingRequests
    const lock = await mongoose.startSession()
    try {
      // The level the sale takes from is written by a transaction that stays open: the sale's write waits for its end.
      lock.startTransaction()
      await StockLevel.updateOne({ orgId: w.org._id, productId: w.product._id }, { $set: { updatedAt: new Date() } }, { session: lock }).exec()

      const { hostname, port } = new URL(node.url)
      const client = connect(Number(port), hostname)
      client.on('error', () => {})
      const headers = { ...FRONT, host: `${hostname}:${port}`, 'content-type': 'application/json', authorization: `Bearer ${w.token}`, 'content-length': String(Buffer.byteLength(w.sale)) }
      let answer = ''
      client.on('data', d => { answer += d })
      client.write(`POST ${w.path} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n${w.sale}`)
      await Bun.sleep(1500)
      expect({ answer, pending: await pending() }).toEqual({ answer: '', pending: 1 })

      client.destroy()
      await Bun.sleep(300)
      // Bun's own count has forgotten it, and it is half booked: its invoice is there, its stock not taken yet.
      expect(await pending()).toBe(0)
      expect(await booked(w)).toEqual({ invoices: 1, quantity: 100, sales: 1 })

      expect((await control('/stop', 'POST')).status).toBe(202)
      const early = await Promise.race([node.exited.then(() => 'the API ended'), Bun.sleep(1500).then(() => 'it waits')])
      await lock.abortTransaction()
      expect(await node.exited).toBe(0)
      expect({ early, ...await booked(w) }).toEqual({ early: 'it waits', invoices: 1, quantity: 98, sales: 1 })
    } finally {
      if (lock.inTransaction()) await lock.abortTransaction()
      await lock.endSession()
      await node.kill()
    }
  }, 180_000)
})
