import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { mongoose } from 'db/connection'
import { Contact, Invoice, POSSession } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { createTestFiscalDevice, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse } from '../helpers/factories'
import { BEFORE, NEXT, Supervised, TillBridge, until } from './supervised'

const enabled = process.env.LGR_TWO_REAL === '1'
/** A contract step that changes nothing in a shop's data: taken off the record, it waits again. */
const CONTRACT_STEP = '0025-leave-balance-year-key'

describe.skipIf(!enabled)('B52: one real API hands over to another, under the real supervisor (FR-20.127)', () => {
  const server = new Supervised()
  let orgId = ''
  let token = ''
  let sessionId = ''
  let productId = ''
  let till: TillBridge
  let other: TillBridge
  const db = () => mongoose.connection.db!

  beforeAll(async () => {
    await server.create()
    await server.start(BEFORE)
    await mongoose.connect(server.mongoUri())
    const org = await createTestOrg()
    orgId = String(org._id)
    const warehouse = await createTestWarehouse(org._id)
    const device = await createTestFiscalDevice(org._id, warehouse._id, { name: 'Till 1', deviceNumber: 'ED123456', manufacturer: 'eltrade', connectionType: 'browser' } as any)
    const second = await createTestFiscalDevice(org._id, (await createTestWarehouse(org._id))._id, { name: 'Till 2', deviceNumber: 'ED654321', manufacturer: 'eltrade', connectionType: 'browser' } as any)
    const product = await createTestProduct(org._id, { name: 'Bolt', sellingPrice: 10, purchasePrice: 4, taxRate: 20 } as any)
    productId = String(product._id)
    await createTestStockLevel(org._id, product._id, warehouse._id, { quantity: 5000, availableQuantity: 5000, avgCost: 4 } as any)
    const cashier = await createTestUser(org._id, { role: 'admin', operatorCode: '0001' } as any)
    token = await (new Elysia().use(jwt({ name: 'jwt', secret: server.secret('api-secrets.env', 'JWT_SECRET') })) as any).decorator.jwt.sign(await tokenize(cashier))
    await db().collection('org_homes').insertOne({ orgId: org._id, home: server.nodeId, epoch: 1, state: 'active', since: new Date() })
    till = new TillBridge(server, orgId, token, 'ED123456')
    other = new TillBridge(server, orgId, token, 'ED654321')
    await till.open()
    await other.open()
    const opened = await server.call('POST', `/api/org/${orgId}/trade/pos/session`, { token, body: { warehouseId: String(warehouse._id), openingBalance: 0, currency: 'EUR' } })
    const body = await opened.json() as any
    expect({ status: opened.status, body }).toMatchObject({ status: 200 })
    sessionId = String(body.session.id ?? body.session._id)
    console.log('devices', String(device._id), String(second._id))
  }, 300_000)

  afterAll(async () => {
    till?.close()
    other?.close()
    await mongoose.disconnect().catch(() => undefined)
    await server.remove()
  }, 120_000)

  test('probe', async () => {
    const watch = await server.watchWrites()
    const t0 = Date.now()
    const pid = await server.standBy()
    console.log('proven', Date.now() - t0, pid)
    const done = await server.ask({ do: 'handOver' })
    console.log(JSON.stringify(done), JSON.stringify((await server.status()).handover))
    await Bun.sleep(3000)
    const w = await watch.stop()
    const by = new Map<string, number>()
    for (const x of w) by.set(`${x.pid}`, (by.get(`${x.pid}`) ?? 0) + 1)
    console.log([...by], w.filter(x => x.pid === null).slice(0, 5), w.length)
    console.log(till.closed, till.registered)
  }, 300_000)
})
