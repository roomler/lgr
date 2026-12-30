import { FiscalRoute, deviceFromBodyWarehouse, deviceFromOpenSession, deviceFromSession, deviceFromTillSale, deviceFromTillStorno } from 'fiscal/fiscal-route'
import { Elysia, t } from 'elysia'
import { AppAuthService } from '../auth/app-auth.service.js'
import { livePresence } from 'services/biz/fiscal-presence.service'
import { getRepos } from 'services/context'
import { catalogFilter, lookupProductCode } from 'services/biz/product-code-lookup'
import { createAuditEntry } from 'services/biz/audit-log.service'
import { nextRegistryNumber } from 'services/biz/sequence-registry'
import { assertDispatchAvailable } from 'services/biz/invoicing.service'
import { logger } from 'services/logger'
import { Org, POSSession } from 'db/models'
import { loadPosRows } from 'services/biz/cash-register/pos-union'
import { cashRegisterRefusal } from 'services/biz/cash-register/freeze-check'
import {
  RegisterRefusal, SESSION_CLOSING, insertRegisterDocument, isPendingNumber, runSaleSteps, tillSaleDocument,
} from 'services/biz/cash-register/register.service'
import { SALE_CANCELLED, SESSION_CLOSED, neverSent, resumeKeyedSale } from 'services/biz/cash-register/unsent-sale'
import { cancelSale, keyIsRefused } from 'services/biz/cash-register/cancel-sale'
import { unsentSales } from 'services/biz/cash-register/print-later'
import { awayReceipt } from '../lib/away-receipt.js'
import { saleInDoubt, saleProgress } from 'services/biz/cash-register/in-doubt'
import { isDeviceConnected } from 'fiscal/fiscal-device.service'
import { buildSessionReport, reportErrorCode, reportErrorRef, type SessionReport } from 'services/biz/cash-register/session-report'
import { owedZDoor } from '../lib/owed-z.js'
import { otherDevicesSeen } from '../lib/other-devices.js'
import { withOwedBeside } from '../lib/auto-close-device.js'
import {
  carriesLgrsZ, closeIsDead, closeSession, closedAutomatically, deviceName, lgrsZDevice, lgrsZOf, lgrsZOn, expectedTotals, interruptedAnswer, printSessionReport, reopenDeadClose, afterLostReopen, SESSION_PUT_BACK, tellInterruptedOnce, resolveFiscalDeviceForClose, sessionReportDevice, withWhatTheCloseBooks,
} from '../lib/session-close.js'
import { fiscalCapabilities } from 'fiscal/capabilities'
import { accessRefusal, can, grantOf } from 'services/biz/access/evaluate'
import { DEVICE_REPORT_KINDS, printDeviceReport } from 'fiscal/device-command'
import { interruptedDocuments, unfinishedReceipts, unfinishedRefusal } from 'services/biz/cash-register/payment-receipt.service'
import { licenceGate } from 'services/biz/licence/master-licence.service'
import { BULGARIAN_TIME_ZONE, localDayWindow } from 'services/biz/local-day'
import { computePosTotals, roundCents } from 'config/pos-totals'
import { FISCAL_QTY_DECIMALS, QTY_DECIMALS, roundTo } from 'config/price-precision'
import { newSaleRounds } from 'services/biz/line-rounding'
import { IdempotencyError, clientKeyIs, readIdempotencyKey, requestHash, isDuplicateKey, WAIT_MS } from 'services/biz/hot-path-key'
import { withVisibleTrails } from 'services/biz/access/price-trails'
import { typedPriceRefusal } from 'services/biz/sales-lines'
import {
  assertOperatorFor, assertPrinterConnected, assertSaleMayOpen, assertTillTender, deviceRefusal, findKeyedTillDocument, floatInItsOwnTurn, getFiscalContext, owesDeviceFloat, saleResponse, saleRetryContext, stornoDoor, tillContext, tillSettings, zIsTheDevices,
} from '../lib/cash-register-till.js'

// FR-21: the till's device, its receipts and the price a device is given live with the cash-register
// service's till side; re-exported for the tests and callers that import them from here.
export { fiscalUnitPrice } from '../lib/cash-register-till.js'
export { stornoRefundBuckets } from 'services/biz/cash-register/register.service'

// ── FR-09 (#18): end-of-day close ── in `../lib/session-close.ts`, shared with the automatic close (FR-9.11). Re-exported
// for the tests and callers that import them from here.
export { CLOSE_LEASE_MS, CLOSE_METHODS, buildClosingBreakdown, expectedTotals, type ClosingLine, type ExpectedTotals } from '../lib/session-close.js'

/**
 * Recalculate and validate totals from line items (H5: server-side validation).
 * Returns the verified totals or throws on mismatch. `roundsLines`: whether the sale rounds each line (#1537).
 */
function validateTotals(body: any, roundsLines: boolean) {
  // The same function the terminal computes its screen with, so they cannot disagree.
  const { subtotal, discountTotal, taxTotal, total } = computePosTotals(body.lines, roundsLines)

  // The tolerance only serves clients that still round their own way (an open tab from
  // before the shared computation shipped); the current terminal sends exactly `total`.
  if (Math.abs(total - body.total) > 0.02) {
    throw new Error(`Total mismatch: calculated ${total.toFixed(2)}, received ${body.total.toFixed(2)}`)
  }

  const paymentTotal = body.payments.reduce((s: number, p: any) => s + p.amount, 0)
  if (paymentTotal < total - 0.02) {
    throw new Error(`Insufficient payment: total ${total.toFixed(2)}, paid ${paymentTotal.toFixed(2)}`)
  }

  return {
    subtotal,
    discountTotal,
    taxTotal,
    total,
    roundsLines,
    // Never negative: a cent short inside the tolerance is a shortfall, not change owed.
    changeDue: Math.max(0, roundCents(paymentTotal - total)),
  }
}

/**
 * One payment of a sale or a refund. The method is any string here and checked by hand
 * (`assertTillTender`, `stornoDoor`): the schema would refuse one a receipt cannot carry with its
 * own 422, where the till answers `payment_method_not_fiscal` before anything is written.
 */
const TENDER = t.Object({
  method: t.String(),
  amount: t.Number(),
  reference: t.Optional(t.String()),
})

/**
 * #1892: a line sells above 0, to the three decimals a fiscal device takes (half a metre, 0.3 kg). Refused by its code
 * and not by the schema, whose 422 is English and names a field: the till says it in the cashier's words.
 */
function saleQuantityRefusal(lines: Array<{ quantity: number }>) {
  const at = lines.findIndex(l => !(l.quantity > 0) || roundTo(l.quantity, FISCAL_QTY_DECIMALS) !== roundTo(l.quantity, QTY_DECIMALS))
  return at < 0 ? null : { code: 'sale_quantity_invalid', lines: [{ line: at + 1 }], message: `The quantity on line ${at + 1} must be above 0, with at most three decimals. Nothing was sold.` }
}

/** The body of a POS sale. */
const SALE_BODY = t.Object({
  type: t.Union([t.Literal('sale'), t.Literal('return'), t.Literal('exchange')]),
  customerId: t.Optional(t.String()),
  lines: t.Array(t.Object({
    productId: t.String(),
    name: t.String(),
    quantity: t.Number(), // `saleQuantityRefusal` says which, by a code the till has words for
    unitPrice: t.Number(),
    discount: t.Optional(t.Number()),
    taxRate: t.Optional(t.Number()),
    taxAmount: t.Optional(t.Number()),
    lineTotal: t.Number(),
    type: t.Optional(t.String()),
    priceExplanation: t.Optional(t.Array(t.Object({
      // FR-27.11.C.6: `customer`, a hidden level's winning price as the role was told it.
      type: t.Union([t.Literal('base'), t.Literal('tag'), t.Literal('contact'), t.Literal('override'), t.Literal('customer')]),
      label: t.String(),
      price: t.Number(),
    }))),
  })),
  subtotal: t.Number(),
  discountTotal: t.Optional(t.Number()),
  taxTotal: t.Optional(t.Number()),
  total: t.Number(),
  payments: t.Array(TENDER),
  changeDue: t.Optional(t.Number()),
  // ⚠ Accepted and never read. An old tab still sends its switch, and the device decides (`decideSaleMode`).
  nonFiscal: t.Optional(t.Boolean()),
})

// ── The terminals' catalog ──────────────────────────────────────────────────────────────────
// `GET /catalog` is the product grid of the till (PosTerminalView) and of the cash-sale terminal
// (CashSaleTerminal); `GET /catalog/lookup` is the one product Enter adds from their search.
// The grid's filter and the code's rule are `services/biz/product-code-lookup` (FR-33.11): the stock count asks
// the same rule at `GET /warehouse/product/lookup`.

/** Products the way a terminal shows them, with the stock of `warehouseId` when one is given. */
async function toCatalogProducts(orgId: string, items: any[], warehouseId: unknown) {
  const stockMap = new Map<string, number>()
  if (warehouseId && items.length > 0) {
    const productIds = items.map((p: any) => p.id)
    const stockLevels = await getRepos().stockLevels.findMany(
      { orgId, warehouseId, productId: { $in: productIds } } as any,
    )
    for (const sl of stockLevels) {
      stockMap.set(sl.productId, sl.quantity)
    }
  }
  return items.map((p: any) => ({
    productId: p.id,
    productName: p.name,
    sku: p.sku, code: p.code, tariffCode: p.tariffCode, // the codes: columns of the till's product dialog
    barcode: p.barcode,
    unitPrice: p.sellingPrice,
    taxRate: p.taxRate ?? 0,
    unit: p.unit,
    type: p.type,
    category: p.category,
    stockAvailable: stockMap.get(p.id) ?? null,
  }))
}

/**
 * A page of till rows: sorted on `sortBy` (newest first by default) and paged after the union, in
 * the shape these routes always answered (the DAL's page).
 */
function pageOf(rows: any[], query: Record<string, any>) {
  const page = Math.max(0, Number(query.page) || 0)
  const size = query.size !== undefined ? Number(query.size) : 10
  const sortBy = (query.sortBy as string) || 'createdAt'
  const dir = (query.sortOrder as string) === 'asc' ? 1 : -1
  const key = (v: unknown) => (v instanceof Date ? v.getTime() : typeof v === 'string' && sortBy.endsWith('At') ? Date.parse(v) : v) as any
  rows.sort((a, b) => {
    const x = key(a[sortBy])
    const y = key(b[sortBy])
    return (x === y ? 0 : x === undefined || x === null ? -1 : y === undefined || y === null ? 1 : x < y ? -1 : 1) * dir
  })

  const total = rows.length
  const items = size > 0 ? rows.slice(page * size, page * size + size) : rows
  return {
    transactions: items,
    items,
    total,
    page: size > 0 ? page : 0,
    size: size > 0 ? size : items.length,
    totalPages: size > 0 ? Math.ceil(total / size) : 1,
  }
}

export const posController = new Elysia({ prefix: '/org/:orgId/trade/pos' })
  .use(AppAuthService)
  // FR-27.11.C.6: a transaction's stored price trail names no level the role does not see.
  .onAfterHandle(({ response, user }: any) => withVisibleTrails(grantOf(user), response))
  // FR-24.50: the routes that reach a fiscal device say which; one held on another pod runs there.
  .use(FiscalRoute)
  // FR-21.28: the till is refused, with the reason, until its history may be read from documents only.
  .onBeforeHandle(async ({ status }) => {
    const refusal = await cashRegisterRefusal()
    if (refusal) return status(503, refusal)
  })
  // ── POS Catalog (server-side pagination + filters) ──
  .get('/catalog', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    const page = Math.max(0, Number(query.page) || 0)
    const size = Math.min(200, Math.max(1, Number(query.size) || 24))
    const sortBy = (query.sortBy as string) || 'name'
    const sortOrder = (query.sortOrder as string) === 'desc' ? -1 : 1

    const productResult = await r.products.findAll(catalogFilter(orgId, query), { page, size, sort: { [sortBy]: sortOrder } })
    const products = await toCatalogProducts(orgId, productResult.items, query.warehouseId)

    return { products, total: productResult.total, totalPages: productResult.totalPages, page, size }
  }, { isSignIn: true })
  // FR-22.55: the one product Enter adds from the till's or the cash-sale terminal's search —
  // `{ product, matchedBy }`, or `{ product: null }` when the code names nothing unambiguously.
  // `warehouseId`, `category`, `type` and `tags` are the grid's own parameters.
  .get('/catalog/lookup', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const code = typeof query.code === 'string' ? query.code.trim() : ''
    const hit = code ? await lookupProductCode(orgId, code, query) : null
    if (!hit) return { product: null, matchedBy: null }
    const [product] = await toCatalogProducts(orgId, [hit.product], query.warehouseId)
    return { product, matchedBy: hit.matchedBy }
  }, { isSignIn: true })
  // ── Sessions ──
  .post(
    '/session',
    async ({ params: { orgId }, body, user, status, headers }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      const r = getRepos()

      let key: string | undefined
      try {
        key = readIdempotencyKey(headers)
      } catch (e: any) {
        return status(e.statusCode, { code: e.code, message: e.message })
      }
      const hash = key ? requestHash('pos.session.open', body) : undefined
      /** A retried open returns the session it opened — before the "already open" check would refuse it. */
      const replay = async (keyed: any) => {
        if (keyed.requestHash !== hash) {
          return status(422, { code: 'idempotency_key_reused', message: 'This Idempotency-Key was already used for a different request' })
        }
        return { session: await r.posSessions.findById(String(keyed._id)) }
      }
      const asRetry = () => (key ? POSSession.findOne({ orgId, clientKey: clientKeyIs(key) }).lean().exec().then(keyed => keyed && replay(keyed)) : null)
      const replayed = await asRetry()
      if (replayed) return replayed

      const existing = await r.posSessions.findOne({ orgId, cashierId: user.id, status: 'open' } as any)
      // The key once more: a retry that crossed its first attempt missed it above, and meets that attempt's session here.
      if (existing) return (await asRetry()) ?? status(400, { message: 'You already have an open session' })
      /**
       * #454: nor one being closed. A session opened beside a close that then died became a second open
       * session when that close was reopened, and the terminal shows the newest: the older was reachable only
       * once the newer closed. A live close is waited for (`SESSION_CLOSING` says so). A dead one is reopened
       * here, as pressing Close on it would, and the cashier is sent to it: one session, which they close
       * once they have checked the device.
       */
      const closing: any = await POSSession.findOne({ orgId, cashierId: user.id, status: 'closing_control' }).lean().exec()
      if (closing) {
        if (!closeIsDead(closing)) return status(409, { ...SESSION_CLOSING, sessionNumber: closing.sessionNumber })
        // #1349 (eighteenth review): one whose Z was never sent is open again as it was, nothing in doubt: the cashier's
        // session, which the terminal loads (`session_put_back`, nineteenth review: by its code, in the org's language).
        const back = await reopenDeadClose(orgId, closing, user)
        // Nineteenth review: another press reopened it at the same moment: answered by what it left, "may have printed"
        // only when that was in doubt; closed by that press meanwhile, nothing of this cashier's is open, and this goes on.
        const { now, inDoubt } = back ? { now: null, inDoubt: false } : await afterLostReopen(orgId, String(closing._id))
        // One that carries LGR's Z is told so, never "may have printed" (#1349, ninth review).
        if (back === 'in_doubt' || inDoubt) return status(409, { ...interruptedAnswer(now ?? closing), sessionNumber: closing.sessionNumber })
        if (back === 'not_sent' || now?.status === 'open') return status(400, { ...SESSION_PUT_BACK, sessionNumber: closing.sessionNumber })
        if (now?.status === 'closing_control') return status(409, { ...SESSION_CLOSING, sessionNumber: closing.sessionNumber })
      }

      let fiscal: Awaited<ReturnType<typeof getFiscalContext>>
      try {
        fiscal = await getFiscalContext(orgId, body.warehouseId)
      } catch (e: any) {
        return status(503, deviceRefusal(e))
      }

      const sessionNumber = await nextRegistryNumber(orgId, 'pos_session')
      const owesFloat = await owesDeviceFloat(orgId, body.warehouseId, body.openingBalance)

      let session: any
      try {
        session = await r.posSessions.create({
          ...body,
          orgId,
          sessionNumber,
          cashierId: user.id,
          openedAt: new Date(),
          status: 'open',
          totalSales: 0,
          totalReturns: 0,
          totalCash: 0,
          totalCard: 0,
          transactionCount: 0,
          ...(owesFloat ? { deviceFloat: { state: 'pending' } } : {}),
          ...(key ? { clientKey: key, requestHash: hash } : {}),
        } as any)
      } catch (e: any) {
        // A concurrent duplicate of this open won the insert: answer with its session.
        if (!key || !(isDuplicateKey(e) || e?.code === 'DUPLICATE')) throw e
        const keyed = await POSSession.findOne({ orgId, clientKey: clientKeyIs(key) }).lean().exec()
        if (!keyed) throw e
        return replay(keyed)
      }

      createAuditEntry({ orgId, userId: user.id, operatorCode: user.operatorCode, action: 'create', module: 'trade', entityType: 'pos_session', entityId: session.id, entityName: sessionNumber })

      // #473: what opens the drawer on the device's records too. The answer says whether the device has it.
      if (owesFloat && fiscal) {
        await floatInItsOwnTurn(fiscal.deviceId, fiscal.deviceNumber, session.id)
        session = await r.posSessions.findById(session.id)
      }

      return { session }
    },
    {
      isSignIn: true, fiscalDevice: deviceFromBodyWarehouse,
      body: t.Object({
        warehouseId: t.String(),
        openingBalance: t.Number({ minimum: 0 }),
        currency: t.String(),
      }),
    },
  )
  .get('/session', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    const filter: Record<string, any> = { orgId }
    if (query.status) filter.status = query.status
    if (query.cashierId) filter.cashierId = query.cashierId
    // Calendar days in the org's own zone (the pod runs on UTC): the day the session opened in the
    // shop, the last one whole.
    if (query.dateFrom || query.dateTo) {
      const org: any = await Org.findById(orgId, { 'settings.timezone': 1 }).lean().exec()
      const window = localDayWindow(query.dateFrom, query.dateTo, org?.settings?.timezone || BULGARIAN_TIME_ZONE)
      if (window) filter.openedAt = window
    }

    const page = Math.max(0, Number(query.page) || 0)
    const size = query.size !== undefined ? Number(query.size) : 10
    const sortBy = (query.sortBy as string) || 'openedAt'
    const sortOrder = (query.sortOrder as string) === 'asc' ? 1 : -1

    const result = await r.posSessions.findAll(filter, { page, size, sort: { [sortBy]: sortOrder } })
    // #1553: the till asks with its sessions, so that a page that lost its basket shows the sale nothing was sent of.
    const open = query.unsent === 'true' ? result.items.filter((s: any) => s.status === 'open').map((s: any) => s.id) : null
    const items = await withOwedBeside(orgId, result.items) // #1646
    return { sessions: items, ...result, items, ...(open ? { unsentSales: await unsentSales(orgId, open), cancelsSales: true } : {}) }
  }, { isSignIn: true })
  .get('/session/:id', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()
    const session = await r.posSessions.findOne({ id, orgId } as any)
    if (!session) return status(404, { message: 'POS session not found' })
    return { session }
  }, { isSignIn: true })
  /**
   * FR-9.8 — what the operator sees BEFORE committing: the expected amount per method, the
   * fiscal device that will be used, and whether anyone else still has this warehouse open
   * (a Z-report zeroes the DEVICE's fiscal day, not just one session).
   */
  .get('/session/:id/close-preview', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    const session = await r.posSessions.findOne({ id, orgId } as any) as any
    if (!session) return status(404, { message: 'POS session not found' })

    const device = await resolveFiscalDeviceForClose(orgId, String(session.warehouseId))
    const openOnWarehouse = await POSSession.countDocuments({
      orgId, warehouseId: session.warehouseId, status: 'open', _id: { $ne: id },
    }).exec()

    // ⚠ The same story as the close, which finishes what a request that died left before it reads `expected`.
    // A GET writes nothing, so it adds what that would book, by the function that books it, and says which
    // they are. What is left is what the close will refuse over: one still running, and one held for a person.
    const unfinished = await unfinishedReceipts(orgId, id)
    const dead = unfinished.filter(doc => saleProgress(doc) === 'dead')
    const interrupted = await interruptedDocuments(orgId, { sessionId: id })
    const finishes = new Set([...dead, ...interrupted].map(doc => String(doc._id)))
    const connected = !!device && (isDeviceConnected(device.id) || !!(await livePresence({ orgId, deviceNumber: String(device.deviceNumber) })))
    /**
     * #1349 (eleventh and twelfth reviews): what this person's press does on a session that carries LGR's Z printed on
     * this device (`lgrsZOn`, the close's own test): its day is closed, and it closes without a fiscal report, never "print
     * the Z on the device" (a second Z by hand). With the printer gate off and nothing holding the device anybody's press
     * does that; otherwise only a manager's close without a fiscal report does, and a cashier is told to ask one
     * (`askManager`). Thirteenth review: LGR's Z on ANOTHER device A, printed there by an earlier close. A press that runs
     * no Z (the gate off, nothing holding this device) closes as #1266's (`zOnDevice`), and its words name A, whose Z closed
     * the session's day, and this device, whose day is closed by hand if it has the session's sales (`byHandOn`). Any other
     * press is refused (the guard asks of any device): said so, A named (`printedOn`), and a manager's dialog pre-ticks.
     */
    const closesHow = async () => {
      const byHand = await zIsTheDevices(orgId, device, connected)
      if (!device || !carriesLgrsZ(session)) return byHand ? { zOnDevice: true } : {} // #1266: the close runs no Z
      const ask = byHand || can(user, 'till.manage-sessions') ? {} : { askManager: true as const }
      if (lgrsZOn(session, device.id)) return { lgrsZ: { ...lgrsZOf(session), ...ask } }
      const printedOn = await lgrsZDevice(orgId, session)
      return byHand
        ? { zOnDevice: true, lgrsZ: { ...lgrsZOf(session), printedOn, byHandOn: deviceName(device) } }
        : { lgrsZ: { ...lgrsZOf(session), printedOn, ...ask } }
    }

    return {
      expected: expectedTotals(withWhatTheCloseBooks(session, [...dead, ...interrupted])),
      currency: session.currency,
      // What the session sold so far, as its report will print it at close.
      report: buildSessionReport(session, await loadPosRows({ orgId, sessionId: id, withReceipts: true })),
      openSessionsOnWarehouse: openOnWarehouse,
      unfinishedReceipts: unfinishedRefusal(unfinished.filter(doc => !finishes.has(String(doc._id)))).receipts,
      deadSales: dead.map(doc => ({ id: String(doc._id), number: isPendingNumber(doc.invoiceNumber) ? null : doc.invoiceNumber, settles: saleInDoubt(doc) && !neverSent(doc), ...(neverSent(doc) ? { notSent: true } : {}) })),
      // #1553: whose receipt can still be printed, before the close and never after it.
      unsentSales: session.status === 'open' ? (await unsentSales(orgId, [id])).filter(s => !s.running) : [],
      deadDocuments: unfinishedRefusal(interrupted).receipts,
      fiscalDevice: device ? { id: device.id, name: device.name, deviceNumber: device.deviceNumber, connected } : null,
      ...(await closesHow()),
      // #1646: a device other than this one that the session printed on, whose Z the close does not print.
      ...(await otherDevicesSeen(orgId, session, async () => device)),
    }
  }, { isSignIn: true, fiscalDevice: deviceFromSession })

  /**
   * The session's report: the one its close printed (kept on the session), or, while it is open,
   * its figures so far.
   */
  .get('/session/:id/report', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const session = await getRepos().posSessions.findOne({ id, orgId } as any) as any
    if (!session) return status(404, { message: 'POS session not found' })
    return {
      report: session.report ?? buildSessionReport(session, await loadPosRows({ orgId, sessionId: id, withReceipts: true })),
      printedAt: session.reportPrintedAt ?? null,
      error: session.reportError ?? null,
      // #1349 (sixteenth review): the server's own failure, which a page says in the org's language.
      // Seventeenth review: with the ref of its log line, for a person to quote.
      ...(reportErrorCode(session.reportError) ? { errorCode: reportErrorCode(session.reportError), errorRef: reportErrorRef(session.reportError) } : {}),
      // #1646: as it stands now, so that a Z printed since from the device's page is seen.
      ...(await otherDevicesSeen(orgId, session, () => sessionReportDevice(orgId, session))),
    }
  }, { isSignIn: true, fiscalDevice: deviceFromOpenSession })
  /** Print the session's report again, on its warehouse's connected device. */
  .post('/session/:id/report/print', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const session = await getRepos().posSessions.findOne({ id, orgId } as any) as any
    if (!session) return status(404, { message: 'POS session not found' })
    // The close's rule: the cashier who owns the session, or a manager.
    if (String(session.cashierId) !== String(user.id) && !can(user, 'till.manage-sessions')) {
      return status(403, { message: 'Only the session owner or a manager can print its report' })
    }
    const device = await resolveFiscalDeviceForClose(orgId, String(session.warehouseId))
    if (!device) return status(409, { code: 'fiscal_device_not_connected', deviceConfigured: false, message: 'No fiscal printer is set up for this warehouse' })

    const report: SessionReport = session.report ?? buildSessionReport(session, await loadPosRows({ orgId, sessionId: id, withReceipts: true }))
    let owed: Record<string, unknown> | undefined
    // #1349 (seventeenth review): the home guard's refusal (an org moving) answers 409 `org_home_elsewhere`, as itself.
    const error = await printSessionReport(orgId, device.id, report, user.operatorCode, { zOwed: (refusal) => { owed = refusal }, reprint: true })
    if (owed) return status(409, owed)
    if (error) return status(409, { code: 'report_not_printed', ...(reportErrorCode(error) ? { reason: reportErrorCode(error), ref: reportErrorRef(error) } : {}), message: error })
    await POSSession.updateOne({ _id: id, orgId }, { $set: { reportPrintedAt: new Date() }, $unset: { reportError: 1 } }).exec()
    createAuditEntry({
      orgId, userId: user.id, operatorCode: user.operatorCode, action: 'print_session_report',
      module: 'pos', entityType: 'pos_session', entityId: id, entityName: session.sessionNumber,
    })
    return { printed: true }
  }, { isSignIn: true, fiscalDevice: deviceFromSession })
  /**
   * The device a session's reports print on and what it can do, for the POS Sessions menu, and what of the
   * session those reports leave out: its text receipts, which move none of a device's counters. A device not
   * yet fiscalized prints every sale so, and its reports then read zeros against a session that sold (2026-11-06).
   *
   * ⚠ This route has the device page's roles, not the session's read rule: a warehouse manager runs the devices
   * and holds no `pos.read`. What the receipts came to is the session's money, so only a caller who may read
   * the session's report is told it; the rest get the count.
   */
  .get('/session/:id/device-report', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.report')) return status(403, { message: 'Admin or manager required' })
    const session = await getRepos().posSessions.findOne({ id, orgId } as any) as any
    if (!session) return status(404, { message: 'POS session not found' })
    const device = await sessionReportDevice(orgId, session)
    const report: SessionReport = session.report ?? buildSessionReport(session, await loadPosRows({ orgId, sessionId: id, withReceipts: true }))
    // The check the session report's own route answers with (FR-27 P3-5: the role's, as every route's).
    const readsTheMoney = !accessRefusal(user as any, 'GET', '/org/:orgId/trade/pos/session/:id/report')
    return {
      notOnDevice: report.counts.text
        ? { receipts: report.counts.text, amount: readsTheMoney ? report.amounts?.text ?? null : null, currency: report.currency }
        : null,
      device: device
        ? {
            id: device.id, name: device.name, deviceNumber: device.deviceNumber,
            // FR-24.47: held on any pod, from its presence row.
            connected: isDeviceConnected(device.id) || !!(await livePresence({ orgId, deviceNumber: String(device.deviceNumber) })),
            capabilities: fiscalCapabilities(device.manufacturer, device.connectionType),
          }
        : null,
    }
  }, { isSignIn: true })
  /**
   * A report from POS Sessions, on the session's device: an X while it is open, the fiscal memory
   * by date or Z number, the electronic journal, the operator report.
   *
   * ⚠ No Z: a Z runs only through the close (`fiscal/device-command`). The roles are the device
   * page's, so a cashier prints none of these, and the route is its own in `route-permission`:
   * `warehouse_manager` runs devices and holds no `pos.write`.
   */
  .post('/session/:id/device-report', async ({ params: { orgId, id }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.report')) return status(403, { message: 'Admin or manager required' })
    const session = await getRepos().posSessions.findOne({ id, orgId } as any) as any
    if (!session) return status(404, { message: 'POS session not found' })
    // An X reads the device's day as it stands, which belongs to no session but an open one.
    if (body.kind === 'x' && session.status !== 'open') {
      return status(409, { code: 'session_not_open', message: 'An X-report reads the device\'s open day: only an open session has one.' })
    }

    const notConnected = (message: string) => status(409, { code: 'fiscal_device_not_connected', message })
    const device = await sessionReportDevice(orgId, session)
    if (!device) return notConnected('No fiscal printer is set up for this session.')

    return printDeviceReport(status, device, body, {
      notConnected,
      audit: (action, entityName) => createAuditEntry({
        orgId, userId: user.id, operatorCode: user.operatorCode, action,
        module: 'pos', entityType: 'pos_session', entityId: id, entityName,
      }),
    })
  }, {
    isSignIn: true, fiscalDevice: deviceFromSession,
    body: t.Object({
      kind: t.Union(DEVICE_REPORT_KINDS.map(k => t.Literal(k))),
      // A page sends null (or '') for a field left empty; `printDeviceReport` says what is missing.
      startDate: t.Optional(t.Union([t.String(), t.Null()])),
      endDate: t.Optional(t.Union([t.String(), t.Null()])),
      startNumber: t.Optional(t.Union([t.Number(), t.String(), t.Null()])),
      endNumber: t.Optional(t.Union([t.Number(), t.String(), t.Null()])),
      detailed: t.Optional(t.Union([t.Boolean(), t.Null()])),
      operatorNumber: t.Optional(t.Number()),
    }),
  })

  /**
   * FR-9.12 (#1349): the Z a session closed by itself owes its device, printed by hand from POS Sessions (a manager), in
   * case the device came back while nobody sells. It prints in its own turn, as it would first in the next sale's. On an
   * attempt that may have printed (`unknown`), the manager's word after looking at the device: `printed: true`, its last
   * Z is that attempt; `printed: false`, it is not, and it prints now.
   */
  .post('/session/:id/owed-z', async ({ params: { orgId, id }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'till.manage-sessions')) return status(403, { message: 'Only a manager can print a Z-report a session owes' })
    const done = await owedZDoor(orgId, id, body.printed, { userId: String(user.id), operatorCode: user.operatorCode })
    if ('refused' in done) return status(done.refused, done.body)
    // `found`: it had been printed or settled already, and nothing printed now.
    return { session: await getRepos().posSessions.findByIdInOrg(id, orgId), ...(done.found ? { found: true } : {}) }
  }, {
    isSignIn: true, fiscalDevice: deviceFromSession,
    body: t.Object({ printed: t.Optional(t.Boolean()) }),
  })

  /**
   * FR-9.3–9.6 — the real close.
   *
   * Order matters and is the whole point: **the Z-report runs FIRST**, and the session is
   * only marked closed once the device confirms. The old flow closed the session
   * unconditionally and never spoke to the printer at all, so a day could read as closed in
   * LGR while the fiscal device still had it open — exactly the state the ordinance exists
   * to prevent.
   *
   * Backward compatible: the legacy `{ closingBalance }` body still works and maps to
   * `counted.cash` (existing e2e and any API clients depend on it).
   */
  .post(
    '/session/:id/close',
    async ({ params: { orgId, id }, body, user, status, headers }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      const r = getRepos()
      const b = body as any

      let key: string | undefined
      try {
        key = readIdempotencyKey(headers)
      } catch (e: any) {
        return status(e.statusCode, { code: e.code, message: e.message })
      }
      const hash = key ? requestHash(`pos.session.close:${id}`, body) : undefined

      /**
       * The close this key already made, or the one in progress under it. A retry after a
       * successful close gets that close back — never a second Z-report, never "already
       * closed". A close that failed was released (its key cleared), so its retry closes anew.
       */
      const replayClose = async (): Promise<any> => {
        const deadline = Date.now() + WAIT_MS
        for (;;) {
          const s = await POSSession.findOne({ _id: id, orgId }).lean().exec() as any
          if (!s || s.closeClientKey !== key) return null
          if (s.closeRequestHash !== hash) {
            return status(422, { code: 'idempotency_key_reused', message: 'This Idempotency-Key was already used for a different request' })
          }
          if (s.status === 'closed') {
            // The close it already made, with its report — printed then, never again.
            const others = await otherDevicesSeen(orgId, s, () => sessionReportDevice(orgId, s))
            return { session: await r.posSessions.findByIdInOrg(id, orgId), fiscalStatus: s.fiscalStatus, zReportNumber: s.zReportNumber, report: s.report, ...others }
          }
          if (Date.now() >= deadline) {
            return status(409, { code: 'idempotency_in_progress', message: 'This close is still being processed — retry with the same Idempotency-Key.' })
          }
          await new Promise(res => setTimeout(res, 150))
        }
      }

      let session = await r.posSessions.findOne({ id, orgId } as any) as any
      if (!session) return status(404, { message: 'POS session not found' })

      // The cashier who owns the session may close it; anyone else needs a manager role.
      const isManager = can(user, 'till.manage-sessions')
      const mayClose = String(session.cashierId) === String(user.id) || isManager

      // ⚠ A close that died in its Z goes back to `open`, and whoever pressed is told, before anything else
      // reads it: under its own key this waited for a close that was never coming. Both of two presses are
      // told, whichever won the write: the Z may have printed, and only a person looking at the device knows
      // which way on, so neither may run a second Z unasked.
      // #1349 (eighteenth review): one whose Z was never sent (`closeZUnsent`) is put back plainly, nothing to tell, and this
      // press closes it. Nineteenth review: a press that lost the reopen to another at the same moment reads the session
      // again: told "may have printed" only when the winner put it back in doubt. Open again, this press closes it, the way
      // every press on an open session does (one claim wins); being closed by the winner, it says so ("already being closed").
      if (mayClose && closeIsDead(session)) {
        const back = await reopenDeadClose(orgId, session, user)
        const lost = back ? null : await afterLostReopen(orgId, id)
        if (lost?.now) session = lost.now
        if (back === 'in_doubt' || lost?.inDoubt) return status(409, interruptedAnswer(session))
      }
      // FR-9.11: the automatic close died in its Z, or could not record it, and nobody was there: the first press is told.
      // ⚠ Its Z printed and could not be recorded: the session carries LGR's Z, and the person is told the fiscal day is
      // closed, to close again without a fiscal report (`z_not_recorded`), never "if it did not print, close again"
      // (#1349, ninth review).
      if (mayClose && session.status === 'open' && await tellInterruptedOnce(orgId, session)) {
        return status(409, interruptedAnswer(session))
      }

      if (key && session.closeClientKey === key) {
        const replayed = await replayClose()
        if (replayed) return replayed
      }
      if (session.status === 'closed') return status(400, (await closedAutomatically(orgId, id)) ?? { message: 'Session already closed' })
      if (!mayClose) return status(403, { message: 'Only the session owner or a manager can close it' })

      return closeSession({ orgId, id, session, user, body: b, isManager, key, hash, replayClose, status })
    },
    {
      isSignIn: true, fiscalDevice: deviceFromSession,
      body: t.Object({
        /** Legacy single-number form — still accepted, maps to `counted.cash`. */
        closingBalance: t.Optional(t.Number()),
        counted: t.Optional(t.Object({
          cash: t.Number(),
          card: t.Optional(t.Number()),
          other: t.Optional(t.Number()),
        })),
        notes: t.Optional(t.String()),
        closeWithoutFiscal: t.Optional(t.Boolean()),
      }),
    },
  )
  // ── Transactions ──
  // FR-21 (R2): a till sale is a cash-register document, written by the cash-register service
  // (`services/biz/cash-register/register.service.ts`). The request and the answer are the till's as
  // they always were: the answer is the document read back as the POS row it stands for.
  .post(
    '/session/:id/transaction',
    async ({ params: { orgId, id: sessionId }, body, user, status, headers }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      const r = getRepos()

      let key: string | undefined
      try {
        key = readIdempotencyKey(headers)
      } catch (e: any) {
        return status(e.statusCode, { code: e.code, message: e.message })
      }

      const session = await r.posSessions.findOne({ id: sessionId, orgId } as any) as any
      logger.info({ sessionId, orgId, sessionWarehouse: session?.warehouseId, sessionStatus: session?.status }, 'POS transaction: session loaded')
      if (!session) return status(404, { message: 'POS session not found' })

      const hash = key ? requestHash(`pos.sale:${sessionId}`, body) : undefined
      /** The device and the checks that depend on it — for a new sale or a resumed one. */
      const context = (doc?: any) => (doc ? saleRetryContext(orgId, user, session, doc) : tillContext(orgId, user, session, { needsOperator: false }))
      /** One nothing was sent of asks the printer's door again, before anything of it is touched (#1553). */
      const resume = (doc: any) => resumeKeyedSale(doc, hash!, context, c => assertPrinterConnected(orgId, String(session.warehouseId), c)).then(saleResponse)
      const asRetry = () => (key ? findKeyedTillDocument(orgId, key).then(doc => doc && resume(doc)) : null)

      try {
        // ⚠ A keyed retry is answered BEFORE anything is allocated: a sale that already happened
        // must not draw a second УНП, number or receipt — even if the session has closed since (the
        // retry is of a sale made while it was open). A sale an older release rang up is found too.
        const replayed = await asRetry()
        if (replayed) return replayed
        // FR-20.135: its till cancelled it, for it had no answer. One written while that was asked gives way itself (`runSaleSteps`).
        if (key && keyIsRefused(session, key)) return status(409, { ...SALE_CANCELLED })
        const quantity = saleQuantityRefusal(body.lines)
        if (quantity) return status(422, quantity)
        // H5: Server-side total validation. ⚠ After the key: the org may round otherwise than when the sale was made.
        const roundsLines = await newSaleRounds(orgId, body)
        let verified: ReturnType<typeof validateTotals>
        try {
          verified = validateTotals(body, roundsLines)
        } catch (e: any) {
          return status(400, { message: e.message })
        }

        if (session.status === 'closed') return status(400, { ...SESSION_CLOSED })
        // ⚠ Not "closed" alone: one being closed takes nothing new either, and goes on selling if it goes back to open.
        if (session.status !== 'open') return status(409, { ...SESSION_CLOSING })
        // FR-21 R5 (owner, 2026-10-27): a cashier rings into their OWN session — its drawer is theirs,
        // and D-13 joins their back-office sales to it. A retry of a sale already made is answered above.
        if (String(session.cashierId) !== String(user.id)) {
          return status(403, { code: 'session_not_yours', message: 'This session belongs to another cashier. Open your own session to sell.' })
        }
        // A return or an exchange has no cash-register document (FR-21 §6 edge 7): the terminal never
        // sends one, and a sale is reversed by its storno.
        if (body.type !== 'sale') {
          return status(422, { code: 'register_type_unsupported', message: 'Only sales are rung up at the till; a sale is reversed by its storno' })
        }
        // #724 (FR-27 `sales-docs.manual-price`): the till offers no typed price, only the catalogue's and the price
        // menu's (`/pricing/options?all=true`, no client), so a figure none of them is refused for a role that may not
        // type one, before a number or a receipt is drawn. A keyed retry was answered above from the sale it made.
        const typed = await typedPriceRefusal(orgId, user as any, { direction: 'outgoing', lines: body.lines })
        if (typed) return status(403, typed)

        // FR-20.55: a session opened under an expired licence takes the money of what already exists,
        // and rings up nothing new. One already open when the restriction began keeps selling.
        const unlicensed = await licenceGate('POST', '/api/org/:orgId/trade/pos/session/:id/transaction', orgId, body, session.openedAt)
        if (unlicensed) return status(402, unlicensed)

        const c = await context()
        // No sale without a connected printer (2026-10-31): refused before anything is written, so
        // no number or УНП is drawn. A keyed retry is answered above and may still finish.
        await assertPrinterConnected(orgId, String(session.warehouseId), c)
        await assertOperatorFor(user, c.printer)
        assertTillTender(body.payments, verified.total, c.printer)

        // FR-20.49 — Прил. 29 т. 8: no fiscal sale opens on a device not reached in two hours (SUPTO
        // production mode only). ⚠ Here, for a NEW sale only: a keyed retry above is a sale that
        // already opened, and refusing it now would strand its receipt. A stale device is asked first,
        // so what this refuses cannot print a slip either.
        await assertSaleMayOpen(orgId, session.warehouseId, c.printer)

        const settings = await tillSettings(orgId)
        // FR-21.16: refused before a receipt can print, when the org does not let the till sell what
        // the warehouse does not hold. By default it may, as the till always could.
        if (!settings.allowNegativeStock) {
          try {
            await assertDispatchAvailable(orgId, body.lines.map((l: any) => ({
              productId: l.productId, warehouseId: String(session.warehouseId), quantity: l.quantity, description: l.name,
            })))
          } catch (e: any) {
            // The key once more: a retry that crossed its first attempt missed it above, and is short of the stock that attempt took.
            return (await asRetry()) ?? status(400, { code: 'insufficient_stock', message: e.message })
          }
        }

        const document = await tillSaleDocument({
          orgId, user, session: c.session!, baseCurrency: settings.baseCurrency, customerId: body.customerId,
          lines: body.lines, totals: verified, payments: body.payments, printer: c.printer ?? null, away: c.printer ? null : await awayReceipt(orgId, session.warehouseId, body.payments.map((p: any) => p.method)),
        })
        // The УНП is drawn AFTER this document exists (`runSaleSteps`), so of several requests racing
        // on one key, only the one whose insert wins ever draws one.
        const outcome = await insertRegisterDocument(orgId, document, key ? { key, hash: hash! } : undefined)
        if ('existing' in outcome) return await resume(outcome.existing)
        return saleResponse(await runSaleSteps(c, String(outcome.inserted._id), { leased: outcome.inserted }))
      } catch (e: any) {
        if (e instanceof RegisterRefusal) return status(e.statusCode, e.body)
        throw e
      }
    },
    {
      isSignIn: true, fiscalDevice: deviceFromTillSale,
      body: SALE_BODY,
    },
  )
  // FR-20.135 (#1281): "The customer left": what became of the sale with this key, whose answer never came. `transaction`: it
  // was made, and stands. `cancelled`: it was not, and never will be. Anything else decides nothing, and the till keeps it.
  .post('/session/:id/cancel-sale', async ({ params: { orgId, id }, user, status, headers }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const session = await getRepos().posSessions.findByIdInOrg(id, orgId)
    if (!session) return status(404, { message: 'POS session not found' })
    if (String(session.cashierId) !== String(user.id) && !can(user, 'till.manage-sessions')) {
      return status(403, { code: 'session_not_yours', message: 'This session belongs to another cashier, who finishes or cancels its sales.' })
    }
    try {
      const key = readIdempotencyKey(headers)
      if (!key) return status(400, { code: 'idempotency_key_invalid', message: 'Which sale: its Idempotency-Key is missing' })
      const { made } = await cancelSale(orgId, { id: String(session.id), sessionNumber: session.sessionNumber }, key, user, 10_000)
      return made ? saleResponse(made) : { cancelled: true }
    } catch (e: any) {
      if (e instanceof RegisterRefusal) return status(e.statusCode, e.body)
      if (e instanceof IdempotencyError) return status(e.statusCode, { code: e.code, message: e.message })
      throw e
    }
  }, { isSignIn: true, body: t.Object({}) })
  // FR-21.8: the session's till rows from both stores, each once.
  .get('/session/:id/transaction', async ({ params: { orgId, id: sessionId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    return pageOf(await loadPosRows({ orgId, sessionId }), query)
  }, { isSignIn: true })
  // ── Storno (Appendix 29 compliance) ──
  // FR-21.18: a storno is its own `cash_storno` document and the sale stays `paid`, stornoed
  // (`lib/cash-register-till.ts#stornoDoor`, which the journal's storno goes through too).
  .post(
    '/session/:id/storno',
    async ({ params: { orgId, id: sessionId }, body, user, status, headers }) => {
      if (!user) return status(401, { message: 'Unauthorized' })

      // H4: Storno requires manager or admin role
      if (!can(user, 'cash-sales.storno')) {
        return status(403, { message: 'Storno requires manager or admin authorization' })
      }

      let key: string | undefined
      try {
        key = readIdempotencyKey(headers)
      } catch (e: any) {
        return status(e.statusCode, { code: e.code, message: e.message })
      }

      const session = await getRepos().posSessions.findOne({ id: sessionId, orgId } as any) as any
      if (!session) return status(404, { message: 'POS session not found' })

      const out = await stornoDoor({
        orgId, user, originalId: body.originalTransactionId, reason: body.reason, payments: body.payments, lines: body.lines, session,
        key, hash: key ? requestHash(`pos.storno:${sessionId}`, body) : undefined,
      })
      return 'status' in out ? status(out.status, out.body) : out
    },
    {
      isSignIn: true, fiscalDevice: deviceFromTillStorno,
      body: t.Object({
        originalTransactionId: t.String(),
        reason: t.Union([t.Literal('operator_error'), t.Literal('customer_return'), t.Literal('price_reduction'), t.Literal('tax_base_reduction')]),
        payments: t.Optional(t.Array(TENDER)),
        /** FR-23 R3: which lines come back, and how much of each. Absent: all that is left. */
        lines: t.Optional(t.Array(t.Object({ lineId: t.String(), quantity: t.Number() }), { minItems: 1 })),
      }),
    },
  )
  // FR-21.27: `GET /transactions` and `/transactions/:txnId` are gone. The journal
  // (`/cash-register/documents[/:id]`) lists and opens every till sale and storno since R1.
