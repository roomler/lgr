/**
 * #1481: the reads that reach a fiscal device, and the device's reach they keep (FR-20.6, FR-20.49).
 *
 * Two GETs reached the device and wrote inside the read: `GET …/payment-names` (any read through the counted printer)
 * by `noteAnswered`'s `lastCommunicationAt`, and the status read by its own write of `status`. Neither is the reader's
 * write: it is the device's reach, kept outside the request (`outsideRequest`), so the read-only route records no write
 * (`readOnlyWrites`), still home-guarded by its `orgId` filter below the request, and skipped quietly off the org's home,
 * where the read answers all the same.
 *
 * Over the whole API (`createApiApp()`), since only it enters the request context the write guard reads.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { mongoose } from 'db/connection'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { FiscalDevice, Org, OrgHome } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { currentRequest, readOnlyWrites, runInRequest } from 'db/home/request-context'
import { tokenize } from 'services/biz/auth.service'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestWarehouse, createTestFiscalDevice } from '../helpers/factories'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { noteAnswered, setReachWriterForTests } from 'fiscal/device-reach'

let app: Elysia
const registered: string[] = []
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(createApiApp())
}, 120_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  for (const id of registered.splice(0)) unregisterPrinter(id)
  setReachWriterForTests(null)
  await OrgHome.deleteMany({}).exec()
  forgetAllHomes()
  readOnlyWrites.clear()
  await clearCollections()
}, 30_000)

/** An org with one Eltrade device (a simulator), connected unless asked otherwise; never reached before. */
async function world(opts: { connected?: boolean } = {}) {
  const org = await createTestOrg()
  const wh = await createTestWarehouse(org._id)
  const device = await createTestFiscalDevice(org._id, wh._id, {
    name: 'Каса 1', deviceNumber: 'ED123456', manufacturer: 'eltrade', connectionType: 'browser', status: 'error',
  } as any)
  const orgId = String(org._id)
  const deviceId = String(device._id)
  if (opts.connected !== false) {
    registerPrinter(deviceId, new EltradeFiscalPrinter(new EltradeSimulator().exchange, deviceId))
    registered.push(deviceId)
  }
  const person = await createTestUser(org._id, { role: 'admin' } as any)
  const token = await (signer as any).decorator.jwt.sign(await tokenize(person))

  async function get(path: string) {
    const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/fiscal/device/${deviceId}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    }))
    return { status: res.status, json: (await res.json().catch(() => null)) as any }
  }
  const row = async () => (await FiscalDevice.findById(deviceId).lean().exec()) as any
  return { orgId, deviceId, get, row }
}

/** The org's home is another server (a mirror of it, as far as this node is concerned). */
async function moveAway(orgId: string) {
  await OrgHome.create({ orgId, home: 'node-shop-1', epoch: 1 })
  await Org.updateOne({ _id: orgId }, { $set: { homeEpochHighWater: 1 } }).exec()
  forgetAllHomes()
}

/** `noteAnswered`'s write is not awaited by the answer: wait for it to land. */
async function reachedRow(w: { row: () => Promise<any> }): Promise<any> {
  for (let i = 0; i < 80; i++) {
    const row = await w.row()
    if (row?.lastCommunicationAt) return row
    await Bun.sleep(25)
  }
  return w.row()
}

/** The routes of this device's page that recorded a write in a read. */
const deviceReadsThatWrote = () => [...readOnlyWrites.entries()].filter(([route]) => route.includes('/fiscal/device/'))

describe('at home: the reach is kept, and no read writes', () => {
  test('GET …/payment-names: the row gets lastCommunicationAt, the route records no write', async () => {
    const w = await world()
    const r = await w.get('/payment-names')
    expect(r.status).toBe(200)
    expect(r.json.paymentNames.length).toBe(11)

    const row = await reachedRow(w)
    expect(row.lastCommunicationAt).toBeTruthy()
    expect(deviceReadsThatWrote()).toEqual([])
  })

  test('the reach write names the device\'s org, so the home guard checks that org and never guesses it', async () => {
    const w = await world()
    const filters: any[] = []
    mongoose.set('debug', (collection: string, method: string, filter: any, update: any) => {
      if (collection === FiscalDevice.collection.collectionName && method === 'updateOne' && update?.$set?.lastCommunicationAt) filters.push(filter)
    })
    try {
      expect((await w.get('/payment-names')).status).toBe(200)
      await reachedRow(w)
    } finally {
      mongoose.set('debug', false)
    }
    expect(filters).toHaveLength(1)
    expect(String(filters[0]._id)).toBe(w.deviceId)
    expect(String(filters[0].orgId)).toBe(w.orgId)
  })

  test('GET …/status of a connected device: online and reached now, the route records no write', async () => {
    const w = await world()
    const before = Date.now()
    const r = await w.get('/status')
    expect(r.status).toBe(200)
    expect(r.json.deviceStatus.connected).toBe(true)

    // Written before the answer, outside the request.
    const row = await w.row()
    expect(row.status).toBe('online')
    expect(new Date(row.lastCommunicationAt).getTime()).toBeGreaterThanOrEqual(before - 1000)
    expect(deviceReadsThatWrote()).toEqual([])
  })

  test('GET …/status of a device nothing holds: offline, not reached, the route records no write', async () => {
    const w = await world({ connected: false })
    const r = await w.get('/status')
    expect(r.status).toBe(200)
    expect(r.json.deviceStatus.connected).toBe(false)

    const row = await w.row()
    expect(row.status).toBe('offline')
    expect(row.lastCommunicationAt).toBeFalsy()
    expect(deviceReadsThatWrote()).toEqual([])
  })
})

describe('off the org\'s home: the read answers, nothing is kept', () => {
  test('GET …/status answers the device\'s status; the row is not written', async () => {
    const w = await world()
    await moveAway(w.orgId)

    const r = await w.get('/status')
    expect(r.status).toBe(200)
    expect(r.json.deviceStatus.connected).toBe(true)

    const row = await w.row()
    expect(row.status).toBe('error')
    expect(row.lastCommunicationAt).toBeFalsy()
    expect(deviceReadsThatWrote()).toEqual([])
  })

  test('GET …/payment-names answers; the device\'s reach is not written', async () => {
    const w = await world()
    await moveAway(w.orgId)

    const r = await w.get('/payment-names')
    expect(r.status).toBe(200)
    expect(r.json.paymentNames.length).toBe(11)

    await Bun.sleep(300)
    expect((await w.row()).lastCommunicationAt).toBeFalsy()
    expect(deviceReadsThatWrote()).toEqual([])
  })
})

describe('noteAnswered', () => {
  test('writes outside the request whose command the device answered', async () => {
    const seen: Array<unknown> = []
    setReachWriterForTests(async () => { seen.push(currentRequest()) })
    await runInRequest(
      { readOnly: true, route: 'GET /api/org/:orgId/fiscal/device/:id/payment-names', orgId: '000000000000000000000001', listedWriter: false },
      async () => { noteAnswered('dev-outside', 'readPaymentNames', undefined) },
    )
    expect(seen).toEqual([null])
  })
})
