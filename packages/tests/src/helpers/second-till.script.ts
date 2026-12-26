import { mongoose } from 'db/connection'
import { Invoice } from 'db/models'
import { createMongoRepositories } from 'dal-mongo'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { initServiceContext } from 'services/context'
import { createApiApp } from '../../../api/src/api.js'
import { autoCloseTick } from '../../../api/src/invoicing/lib/session-auto-close.js'
import { holdServerDevice } from '../../../api/src/websocket/fiscal-server-holds.js'
import { databaseAlwaysHeard } from './database-heard'

/**
 * #1608: the second process of `till-two-processes.flow.test.ts` (`second-till.ts` starts it): the API on the test's own
 * database, with the test's one simulated device behind HTTP. It answers the requests it is handed, and stands still at the
 * place a request names until it is told to go on, as a process whose machine froze there.
 */

/**
 * Where it can stand still: right before the query named here is sent. `held`: only once it wrote its document or took its
 * lease. And of the device's commands, `wire35`: with that one (35h) on its way, past the driver's last look (#1617), and
 * `after31`: once the device answered that one, before the next.
 */
const PLACES: Record<string, (q: { model: string; op: string; filter: any; set: any; push: any; whole: boolean }) => boolean> = {
  // The first read of the document its lease is on (or of the sale it reverses, a moment before).
  lease: q => q.model === 'Invoice' && q.op === 'findOne' && !!q.filter._id && !!q.filter.orgId,
  session: q => q.model === 'POSSession' && q.op === 'findOne' && q.filter.status === 'open' && !!q.filter._id,
  hold: q => !!q.push?.receiptHolds,
  // Of a document that prints nothing, whose session it looks at with no turn to look in.
  'failed-check': q => q.model === 'POSSession' && !!q.filter._id && q.filter.status === 'open' && !q.filter.cashierId,
  number: q => typeof q.set?.invoiceNumber === 'string',
  // The document as its turn on the device finds it: all of it. What a payment asks once it holds its money reads one field.
  turn: q => q.model === 'Invoice' && q.op === 'findOne' && Object.keys(q.filter).join() === '_id' && q.whole,
  unp: q => !!q.set?.['register.unp'],
  mode: q => !!q.set?.['register.fiscal.mode'],
  begin: q => q.set?.['register.fiscal.attemptedAt'] instanceof Date,
  printed: q => q.set?.['register.fiscal.state'] === 'printed',
  failed: q => q.set?.['register.fiscal.state'] === 'failed',
  none: q => q.set?.['register.fiscal']?.state === 'none',
  // A close's claim on its session (#1646).
  claim: q => q.model === 'POSSession' && q.set?.status === 'closing_control',
}
/**
 * Or right after the write named here landed: its money is held on the invoice, its claim is on the receipt it cites, its
 * attempt is begun and nothing of it sent, what the opening float is proved by is written and the float not sent.
 */
const LANDED: Record<string, (push: any, set: any) => boolean> = {
  held: push => !!push?.receiptHolds,
  claimed: push => !!push?.['register.refundClaims'],
  begun: (_, set) => set?.['register.fiscal.attemptedAt'] instanceof Date,
  float: (_, set) => typeof set?.['deviceFloat.serviceInBefore'] === 'number',
}

/**
 * While it stood still its clock went on: past any lease, which the test itself makes lapse, or by what the test says. Only
 * the steady clock, for the wall clock is what this process shares with the test's.
 */
const STOOD_STILL_MS = 130_000
let ahead = 0
const steady = performance.now.bind(performance)
performance.now = () => steady() + ahead
databaseAlwaysHeard()

let place: string | undefined
let held = false
let goOn: (() => void) | undefined
const tell = (m: unknown) => (process as any).send(m)
function standStill(): Promise<void> {
  const at = place
  place = undefined
  return new Promise(resolve => { goOn = resolve; tell({ stopped: at }) })
}

const exec = mongoose.Query.prototype.exec
mongoose.Query.prototype.exec = async function (this: any, ...args: any[]) {
  const update = this.getUpdate?.() ?? {}
  const q = { model: this.model.modelName, op: this.op, filter: this.getFilter(), set: update.$set, push: update.$push, whole: !Object.keys(this.projection() ?? {}).length }
  if (place && held && PLACES[place]?.(q)) await standStill()
  const out = await exec.apply(this, args as any)
  if (place && held && out && LANDED[place]?.(q.push, q.set)) await standStill()
  if (q.model === 'Invoice' && q.op === 'findOneAndUpdate' && q.set?.leaseUntil && q.filter.$or && out) held = true
  return out
} as any
const create = Invoice.create
;(Invoice as any).create = async function (...args: any[]) {
  const out = await (create as any).apply(Invoice, args)
  held = true
  return out
}

await mongoose.connect(process.env.MONGODB_URI!, { autoIndex: false, autoCreate: false })
initServiceContext(await createMongoRepositories({ backend: 'mongo' }))
const api = createApiApp()

let device = ''
process.on('message', async (m: any) => {
  if (m.goOn) { if (!m.onTime) ahead += m.by ?? STOOD_STILL_MS; goOn?.(); return }
  if (m.device) {
    if (device) unregisterPrinter(device)
    device = m.device
    registerPrinter(device, new EltradeFiscalPrinter(async frame => {
      if (place && held && place === `wire${frame[3].toString(16)}`) await standStill()
      const res = await fetch(m.wire, { method: 'POST', body: new Uint8Array(frame), signal: AbortSignal.timeout(60_000) })
      if (!res.ok) throw new Error(await res.text())
      const answer = Buffer.from(await res.arrayBuffer())
      if (place && held && place === `after${frame[3].toString(16)}`) await standStill()
      return answer
    }, device))
    if (m.holds) await holdServerDevice({ ...m.holds, deviceId: device, label: 'the second process' })
    tell({ ready: true })
    return
  }
  if (m.tick) {
    // The automatic close's pass (#1646), which holds no document of its own.
    place = m.stop
    held = true
    return tell({ ticked: (await autoCloseTick(new Date(m.tick))).outcomes })
  }
  place = m.stop
  held = false
  const res = await api.handle(new Request(m.url, { method: m.method, headers: m.headers, body: m.body }))
  tell({ answer: { status: res.status, json: await res.json().catch(() => null) } })
})
process.on('disconnect', () => process.exit(0))
tell({ up: true })
