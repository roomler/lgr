import { Elysia } from 'elysia'
import { mongoose } from 'db/connection'
import { FiscalDevice, Invoice, POSSession } from 'db/models'
import { isDeviceConnected, lostHereAt } from './fiscal-device.service.js'
import { holdForBridge, justLost } from './bridge-hold.js'
import { refundBacking, devicesThatCite, printsRefund } from 'services/biz/cash-register/payment-receipt.service'
import { stornoDeviceOf } from 'services/biz/cash-register/storno-device'
import { STILL_AT_WORK } from 'services/biz/cash-register/unsent-sale'
import { printsHere } from 'services/biz/sale-counting'
import { isOurs, livePresence } from 'services/biz/fiscal-presence.service'
import { clientKeyIs } from 'services/biz/hot-path-key'
import { logger } from 'services/logger'

/**
 * FR-24.50–24.52: the request goes to the printer.
 *
 * A route that reaches a fiscal device declares it, `{ fiscalDevice: <resolver> }`, and the resolver
 * names the device from `{ user, params, body }`. Before the handler, after authentication:
 *
 *  - held by THIS process, or by nobody anywhere: the handler runs here (nobody: as today, which is
 *    `getFiscalContext`'s rule for a device that is not connected);
 *  - held by another pod (a live `fiscal_presence` row): the request is forwarded there as a hop and
 *    its answer is this answer. Nothing has been written here, because the check runs before the
 *    handler, and the raw body travels as it came, never re-encoded;
 *  - that pod cannot be reached: 503 `fiscal_holder_unreachable`, nothing written. The terminal
 *    retries under the sale's idempotency key;
 *  - a hop that arrives where the device has just left: 409 `fiscal_holder_moved`, nothing done, and the
 *    person presses again, as the message says. No client retries it. ⚠ A hop is never forwarded again. The retry of a sale that
 *    is made hears 409 `idempotency_in_progress` instead: a till drops its key on any other code, and sells its basket again (#1646).
 *
 * On one pod, and on a master, the row is always this process's part (`isOurs`): nothing is ever forwarded. That
 * includes the row an earlier run of this process left at this address, and on a master at any. When the API restarts, the
 * dead run's row stays live for a few seconds under another `podId`. A hop there would only come back
 * here (lgr#555: on a master it went to the egress proxy, which answered 501).
 *
 * ⚠ The forwarding itself (`forwardHttp` + the hop's HMAC) lives in the API (`api/src`); `unified.ts` hands it
 * in with `setFiscalForwarding`. Without it (a test app, a script) every request runs locally.
 *
 * #869: before any of that, a request that may print (anything but a GET) waits up to 5 s for a device
 * whose bridge has just dropped, so the decision is taken on the bridge that came back, wherever it
 * came back (`bridge-hold.ts`). Nothing has been sent to the device and nothing written while it waits.
 */

export interface FiscalTarget {
  orgId: string
  deviceId: string
  deviceNumber: string
  /** `FiscalDevice.bridgeLostAt`, when the resolver read one (#869). Absent: the hold reads the row itself. */
  lostAt?: Date | null
  /** The request is the retry of a sale that is made and not finished, on its device (#1646). */
  started?: boolean
}

/** `key`: the request's `Idempotency-Key`, as it was sent. */
export type FiscalResolver = (ctx: { user: any; params: any; body: any; key?: string | null }) => Promise<FiscalTarget | null> | FiscalTarget | null

export interface FiscalForwarding {
  /** Send `request` to `podAddr` as a fiscal hop; null when that pod cannot be reached. */
  forward(podAddr: string, request: Request, client: string | null): Promise<Response | null>
  /** This request is a fiscal hop from another pod (verified). */
  isHop(request: Request): boolean
  /** The browser's address, for the hop. */
  clientIp(request: Request): string | null
  /** This process's own address, as its presence rows record it (`podAddr()`), or null. */
  self?(): string | null
}

let forwarding: FiscalForwarding | null = null

export function setFiscalForwarding(f: FiscalForwarding | null): void {
  forwarding = f
}

/** The forwarding `unified.ts` handed in, or null: how a question about a device is asked of its holder (#1286). */
export function fiscalForwarding(): FiscalForwarding | null {
  return forwarding
}

/** This process's own address as its presence rows record it, when the forwarding knows it (#869's waits). */
export function fiscalSelf(): string | null {
  return forwarding?.self?.() ?? null
}

/** #869: a read never waits for a bridge. It says what is true now, and a status poll must not stall. */
const mayWaitForBridge = (request: Request) => request.method !== 'GET' && request.method !== 'HEAD'

/** The raw JSON body of a declared route, kept so a forward carries it byte for byte. */
const rawBodies = new WeakMap<Request, string>()

/** Every resolver a route declares, by name: what the route-table test reads. */
export const FISCAL_RESOLVERS = new WeakSet<FiscalResolver>()

export type FiscalDecision =
  | { run: 'here' }
  | { run: 'there'; podAddr: string }
  | { refuse: 503; code: 'fiscal_holder_unreachable' }
  | { refuse: 409; code: 'fiscal_holder_moved' }

/** Where a request for this device runs (exported for the tests; the macro is its only caller). */
export async function decideFiscal(target: FiscalTarget | null, opts: { hop: boolean; self?: string | null }): Promise<FiscalDecision> {
  if (!target) return { run: 'here' }
  if (isDeviceConnected(target.deviceId)) return { run: 'here' }
  const row = await livePresence({ orgId: target.orgId, deviceNumber: target.deviceNumber })
  // This process's row, or one an earlier run of it left, or any on a master (see the header).
  const mine = !!row && isOurs(row, opts.self)
  if (!row || mine) {
    // Nobody holds it anywhere: the handler's own rule applies. A hop finding it gone moved on.
    return opts.hop && !mine ? { refuse: 409, code: 'fiscal_holder_moved' } : { run: 'here' }
  }
  if (opts.hop) return { refuse: 409, code: 'fiscal_holder_moved' } // a hop is never forwarded again
  if (!row.podAddr) return { refuse: 503, code: 'fiscal_holder_unreachable' }
  return { run: 'there', podAddr: row.podAddr }
}

const MESSAGES = {
  fiscal_holder_unreachable: 'The fiscal device is held by another server process that cannot be reached right now. Nothing was done; try again.',
  fiscal_holder_moved: 'The fiscal device moved to another server process while this request was on its way. Nothing was done; try again.',
} as const

/**
 * The plugin a controller that reaches a fiscal device uses: `.use(FiscalRoute)`, then
 * `{ fiscalDevice: <resolver> }` on each such route. Its auth plugin must be used before it.
 */
export const FiscalRoute = new Elysia({ name: 'Service.FiscalRoute' }).macro({
  fiscalDevice(resolve: FiscalResolver) {
    FISCAL_RESOLVERS.add(resolve)
    return {
      // The raw body, kept for a forward. JSON only: every declared route takes JSON or nothing.
      async parse({ request, contentType }: any) {
        if (!String(contentType ?? '').includes('application/json')) return
        const text = await request.text()
        rawBodies.set(request, text)
        return text ? JSON.parse(text) : {}
      },
      async beforeHandle({ user, params, body, request, status }: any) {
        if (!user) return // the auth plugin answers 401
        const hop = !!forwarding?.isHop(request)
        let target: FiscalTarget | null = null
        try {
          target = await resolve({ user, params, body, key: request.headers.get('idempotency-key') })
        } catch (e: any) {
          logger.warn({ error: e?.message, path: new URL(request.url).pathname }, 'Fiscal route: the device could not be resolved; running here')
          return
        }
        if (target && mayWaitForBridge(request)) await holdForBridge(target, { self: fiscalSelf() })
        if (!forwarding) return
        const decision = await decideFiscal(target, { hop, self: forwarding.self?.() ?? null })
        if ('refuse' in decision && decision.code === 'fiscal_holder_moved' && target?.started) return status(409, { ...STILL_AT_WORK })
        if ('refuse' in decision) return status(decision.refuse, { code: decision.code, message: MESSAGES[decision.code] })
        if (decision.run === 'here') return
        const raw = rawBodies.get(request)
        const forwarded = new Request(request.url, {
          method: request.method,
          headers: request.headers,
          ...(raw !== undefined && request.method !== 'GET' && request.method !== 'HEAD' ? { body: raw } : {}),
        })
        const res = await forwarding.forward(decision.podAddr, forwarded, forwarding.clientIp(request))
        if (!res) {
          return status(503, { code: 'fiscal_holder_unreachable', message: MESSAGES.fiscal_holder_unreachable })
        }
        return res
      },
    }
  },
})

// ── Resolvers: which device a route reaches ─────────────────────────────────────────────────

const oid = (id: unknown) => (typeof id === 'string' && mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : null)

/** A device by its id in the URL (`/fiscal/device/:id/...`). */
export const deviceFromParams: FiscalResolver = async ({ params }) => {
  const _id = oid(params?.id)
  if (!_id) return null
  const d: any = await FiscalDevice.findOne({ _id, orgId: params.orgId }, { deviceNumber: 1, orgId: 1 }).lean().exec()
  return d ? { orgId: String(d.orgId), deviceId: String(d._id), deviceNumber: String(d.deviceNumber) } : null
}

/**
 * The device of a warehouse that a sale there would print on: the one this process holds, else
 * the one a live row holds on another pod, else the one whose bridge has just dropped (#869: the
 * request waits for it), else none (the sale's own rule then applies).
 */
export async function deviceForWarehouse(orgId: string, warehouseId: unknown): Promise<FiscalTarget | null> {
  const wh = oid(String(warehouseId ?? ''))
  if (!wh) return null
  const devices: any[] = await FiscalDevice.find({ orgId, warehouseId: wh, isActive: true }, { deviceNumber: 1, bridgeLostAt: 1 }).lean().exec()
  const local = devices.find(d => isDeviceConnected(String(d._id)))
  const pick = local ?? (await firstHeld(orgId, devices)) ?? lastLost(devices)
  return pick ? { orgId, deviceId: String(pick._id), deviceNumber: String(pick.deviceNumber), ...(pick.bridgeLostAt ? { lostAt: pick.bridgeLostAt } : {}) } : null
}

async function firstHeld(orgId: string, devices: any[]): Promise<any | null> {
  for (const d of devices) if (await livePresence({ orgId, deviceNumber: String(d.deviceNumber) })) return d
  return null
}

/** #869: of the devices whose bridge was lost within the last minute (here, or as their row says), the latest. */
function lastLost(devices: any[]): any | null {
  const at = (d: any) => Math.max(lostHereAt(String(d._id)) ?? 0, d.bridgeLostAt ? new Date(d.bridgeLostAt).getTime() : 0)
  const lost = devices.filter(d => justLost(at(d) || null)).sort((a, b) => at(b) - at(a))
  return lost[0] ?? null
}

/** Opening a session: the warehouse in the body. */
export const deviceFromBodyWarehouse: FiscalResolver = ({ params, body }) => deviceForWarehouse(params.orgId, body?.warehouseId)

/** A session's routes (`/session/:id/...`): the session's warehouse. */
export const deviceFromSession: FiscalResolver = async ({ params }) => {
  const _id = oid(params?.id)
  if (!_id) return null
  const s: any = await POSSession.findOne({ _id, orgId: params.orgId }, { warehouseId: 1 }).lean().exec()
  return s ? deviceForWarehouse(params.orgId, s.warehouseId) : null
}

/**
 * A session's report (#1646): until it is closed, its session's device, as the close's preview, so that both tell the same device
 * from the others. A closed one is told from what is stored, so it runs where it is.
 */
export const deviceFromOpenSession: FiscalResolver = async ({ params }) => {
  const _id = oid(params?.id)
  const s = _id && await POSSession.findOne({ _id, orgId: params.orgId, status: { $ne: 'closed' } }, { warehouseId: 1 }).lean().exec()
  return s ? deviceForWarehouse(params.orgId, s.warehouseId) : null
}

/** A device by its number, wherever it stands now: what a document names (#1640). Null: no such device. */
async function deviceByNumber(orgId: string, deviceNumber: string | undefined): Promise<FiscalTarget | null> {
  if (!deviceNumber) return null
  const d: any = await FiscalDevice.findOne({ orgId, deviceNumber }, { deviceNumber: 1 }).lean().exec()
  return d ? { orgId, deviceId: String(d._id), deviceNumber: String(d.deviceNumber) } : null
}

/**
 * #1640: the device a storno of this sale prints on: the sale's own, by number (`stornoDeviceOf`), as its door asks for it. ⚠ Never
 * the warehouse's: with two in a shop, each held by a process of its own, the storno ran where the other one was, and was refused.
 */
async function deviceOfStorno(orgId: string, saleId: unknown): Promise<FiscalTarget | null> {
  const _id = oid(saleId)
  if (!_id) return null
  const sale: any = await Invoice.findOne({ _id, orgId }, { 'register.isFiscal': 1, 'register.fiscalReceiptNumber': 1, 'register.fiscal.state': 1, 'register.fiscalDeviceNumber': 1 }).lean().exec()
  return deviceByNumber(orgId, stornoDeviceOf(sale))
}

/** The till's storno, of the sale its body names. */
export const deviceFromTillStorno: FiscalResolver = async ctx => (await deviceOfStorno(ctx.params.orgId, ctx.body?.originalTransactionId)) ?? deviceFromSession(ctx)

/** The journal's storno, of the sale its address names. */
export const deviceFromJournalStorno: FiscalResolver = async ctx => (await deviceOfStorno(ctx.params.orgId, ctx.params?.id)) ?? deviceFromJournalDocument(ctx)

/** The device a sale this key already made was given, while that sale is not finished: its retry goes on there (#1640). */
async function deviceOfKeyedSale(orgId: string, key: string | null | undefined): Promise<FiscalTarget | null> {
  if (!key) return null
  const sale: any = await Invoice.findOne({ orgId, clientKey: clientKeyIs(key), type: 'cash_sale', completedAt: { $exists: false } }, { 'register.fiscalDeviceNumber': 1 }).lean().exec()
  const device = await deviceByNumber(orgId, sale?.register?.fiscalDeviceNumber)
  return device && { ...device, started: true }
}

/** A sale at the till: a new one on its session's device, a retry on the one it started on. */
export const deviceFromTillSale: FiscalResolver = async ctx => (await deviceOfKeyedSale(ctx.params.orgId, ctx.key)) ?? deviceFromSession(ctx)

/** A document's session or warehouse: the session named in the body, else the document's own. */
export const deviceFromJournalDocument: FiscalResolver = async ({ params, body }) => {
  const sessionId = oid(body?.sessionId)
  if (sessionId) {
    const s: any = await POSSession.findOne({ _id: sessionId, orgId: params.orgId }, { warehouseId: 1 }).lean().exec()
    return s ? deviceForWarehouse(params.orgId, s.warehouseId) : null
  }
  const _id = oid(params?.id)
  if (!_id) return null
  const doc: any = await Invoice.findOne({ _id, orgId: params.orgId }, { 'register.sessionId': 1, 'register.warehouseId': 1, warehouseId: 1 }).lean().exec()
  if (!doc) return null
  if (doc.register?.sessionId) {
    const s: any = await POSSession.findOne({ _id: doc.register.sessionId, orgId: params.orgId }, { warehouseId: 1 }).lean().exec()
    if (s) return deviceForWarehouse(params.orgId, s.warehouseId)
  }
  return deviceForWarehouse(params.orgId, doc.register?.warehouseId ?? doc.warehouseId)
}

/**
 * FR-23: the settle door asks the device the document printed on, so it runs where that device is. ⚠ The
 * document's own, by number, never its warehouse's: a warehouse can hold two, and with each held on a pod
 * of its own the request would land on the wrong one and read as "not here". A text document, one with no
 * number and a device deactivated are nobody's to ask: the person's word stands, and it runs where it is.
 * One printed by hand on a device the person names is held against that one's last number (#1742).
 */
export const deviceFromSettledDocument: FiscalResolver = async ({ params, body }) => {
  const _id = oid(params?.id)
  if (!_id) return null
  const doc: any = await Invoice.findOne({ _id, orgId: params.orgId }, { 'register.isFiscal': 1, 'register.fiscalDeviceNumber': 1 }).lean().exec()
  const said = body?.byHand === true && typeof body.deviceNumber === 'string' ? body.deviceNumber : undefined
  const deviceNumber = doc?.register?.isFiscal ? said ?? doc.register.fiscalDeviceNumber : undefined
  if (!deviceNumber) return null
  const device: any = await FiscalDevice.findOne({ orgId: params.orgId, deviceNumber }, { deviceNumber: 1, isActive: 1 }).lean().exec()
  return device && device.isActive !== false ? { orgId: params.orgId, deviceId: String(device._id), deviceNumber: String(device.deviceNumber) } : null
}

/** #1553: a sale nothing was sent of prints on its own device; one with no fiscal device on it, on its session's. */
export const deviceFromUnsentSale: FiscalResolver = async ctx => (await deviceFromSettledDocument(ctx)) ?? deviceFromJournalDocument(ctx)

/**
 * `POST /invoices`: a back-office cash sale joins its author's open session (FR-21.31) and prints
 * on that session's device. The device follows from the author, not from the path, which is why
 * a resolver gets `user` and `body`. Any other document reaches no device.
 */
export const deviceFromAuthorSession: FiscalResolver = async ({ params, user, body, key }) => {
  if (body?.type !== 'cash_sale') return null
  return (await deviceOfKeyedSale(params.orgId, key)) ?? deviceOfOpenSession(params.orgId, user?.id)
}

async function openSessionOf(orgId: string, userId: unknown): Promise<any | null> {
  const cashierId = oid(String(userId ?? ''))
  return cashierId && POSSession.findOne({ orgId, cashierId, status: 'open' }, { warehouseId: 1 }).sort({ openedAt: -1 }).lean().exec()
}

async function deviceOfOpenSession(orgId: string, userId: unknown): Promise<FiscalTarget | null> {
  const s: any = await openSessionOf(orgId, userId)
  return s ? deviceForWarehouse(orgId, s.warehouseId) : null
}

/**
 * FR-23: a payment's receipt or a refund's storno whose request died is finished by the next request on
 * its document, on the device it was printing on: that device's counter says whether it printed. It is the only
 * way `PUT /invoices/:id` and `/void` reach a device, so with none unfinished they run where they are.
 *
 * ⚠ The receipt's own device, by number, never its warehouse's: a warehouse can hold two, and the pod
 * this request reached would otherwise decide where it ran.
 */
export const deviceFromDeadReceipt: FiscalResolver = async ({ params }) => {
  const documentId = oid(params?.id)
  if (!documentId) return null
  /**
   * #454: a credit note's door finishes what died on its INVOICE first (`counter-refund.ts#prepareRefund`), so that
   * invoice's receipts are this document's too. Without them the note's request ran where it landed, and a receipt
   * whose device another pod holds was decided away from that device.
   */
  const doc: any = await Invoice.findOne({ _id: documentId, orgId: params.orgId }, { type: 1, relatedInvoiceId: 1 }).lean().exec()
  const ids = doc?.type === 'credit_note' && doc.relatedInvoiceId ? [documentId, doc.relatedInvoiceId] : [documentId]
  const receipt: any = await Invoice.findOne(
    {
      orgId: params.orgId, completedAt: { $exists: false }, 'register.fiscal.inDoubt': { $ne: true },
      $or: [{ type: 'payment_receipt', 'register.paidInvoiceId': { $in: ids } }, { type: 'payment_storno', 'register.refundOf': { $in: ids } }],
    },
    { 'register.fiscalDeviceNumber': 1 },
  ).sort({ _id: 1 }).lean().exec()
  return deviceByNumber(params.orgId, receipt?.register?.fiscalDeviceNumber)
}

/**
 * #1640: a refund on a credit note prints on a device whose receipt it can cite, the first of them that some process holds in
 * the warehouse of the person's session, as its door asks for it (`counter-refund.ts`, `connectedInWarehouse`). None: null, and the
 * session's device answers, naming the one it takes.
 */
async function deviceOfRefund(orgId: string, note: any, userId: unknown): Promise<FiscalTarget | null> {
  const session = await openSessionOf(orgId, userId)
  if (!session) return null
  const cite = devicesThatCite((await refundBacking(orgId, note)).cited)
  if (!cite.length) return null
  const devices: any[] = await FiscalDevice.find({ orgId, warehouseId: session.warehouseId, isActive: true, deviceNumber: { $in: cite } }, { deviceNumber: 1 }).lean().exec()
  for (const n of cite) {
    const d = devices.find(x => x.deviceNumber === n)
    if (d && (isDeviceConnected(String(d._id)) || await livePresence({ orgId, deviceNumber: n }))) return { orgId, deviceId: String(d._id), deviceNumber: n }
  }
  return null
}

/**
 * FR-23: `/invoices/:id/send`, `/payments` and `/receipt`. What a person issues or pays at the counter
 * prints on the device of THEIR open session (D-13), so the device follows from the user, whichever
 * document it is. An invoice's that turns out to print nothing, a bank transfer, runs there all the same: a hop, no more.
 *
 * A credit note's refund alone follows from the receipt it cites (`deviceOfRefund`), and only one that prints: by bank, or where
 * the shop prints nothing, it asks for no device and runs where it is (#1646). It was refused while another process did not answer.
 *
 * ⚠ A dead receipt on the document comes first. Only its own device can prove anything about it, and
 * it is finished before the request does anything else. A print on another device then answers 503
 * from `getFiscalContext`, with nothing written, and the retry finds that receipt gone.
 */
export const deviceFromCounter: FiscalResolver = async (ctx) => {
  const dead = await deviceFromDeadReceipt(ctx)
  if (dead) return dead
  const { orgId, id } = ctx.params
  const note: any = await Invoice.findOne({ _id: oid(id), orgId, type: 'credit_note' }).lean().exec()
  // Its method: the payment's, or at its issue the note's own.
  if (note && !(printsRefund(note, ctx.body?.method ?? note.paymentMethod) && await printsHere(orgId))) return null
  return (note && await deviceOfRefund(orgId, note, ctx.user?.id)) ?? deviceOfOpenSession(orgId, ctx.user?.id)
}
