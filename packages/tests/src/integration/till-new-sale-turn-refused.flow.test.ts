import { afterAll, afterEach, beforeAll, expect, it } from 'bun:test'
import { Invoice } from 'db/models'
import { setTurnRefusal } from 'fiscal/device-turn'
import { createApiApp } from '../../../api/src/api.js'
import { refusalOfRecord } from '../../../api/src/lib/till-turn.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { forgetDevices, tillWorld } from '../helpers/till-world'
let app: any
beforeAll(async () => { await setupTestDB(); const api = createApiApp(); app = { handle: (r: Request) => api.handle(new Request(r.url.replace('localhost/org/', 'localhost/api/org/'), r)) } }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() }, 30_000)
/** #1553: only a RETRY waits for its receipt. A new sale the device's turn refuses still ends, and frees the till. */
it('a NEW sale whose turn does not come stands with no receipt, 200, and the till goes on, as before', async () => {
  const w = await tillWorld(app)
  setTurnRefusal(async () => { throw new Error('away') })
  let r: any; try { r = await w.sell(1, {}, 'key-new-000001') } finally { setTurnRefusal(refusalOfRecord) }
  const s: any = await Invoice.findOne({ orgId: w.oid, type: 'cash_sale' }).lean()
  expect(r.status).toBe(200); expect(s.register.fiscal.state).toBe('failed')
  expect((await w.sell(1, {}, 'key-new-000002')).status).toBe(200)
})
