/**
 * FR-21 — the till's side of the cash-register service: what only a door with a fiscal device has.
 *
 * `services/biz/cash-register/register.service.ts` runs the steps of every cash-register document,
 * but `services` must not import `fiscal/*` (which imports it). So the till builds the service's
 * `RegisterPrinter` here, from the device connected for the session's warehouse and the operator
 * signed in, and answers in the till's own shape. Two routes storno a sale — the till's
 * `/trade/pos/session/:id/storno` and the journal's `/cash-register/documents/:id/storno` — and
 * both come through `stornoDoor`.
 */
import { FiscalDevice, Invoice, Org, POSSession } from 'db/models'
import { getRepos } from 'services/context'
import { orgDao } from 'services/dao/org.dao'
import { logger } from 'services/logger'
import { toPosTransaction } from 'services/biz/cash-register/mapping'
import { finishInterruptedReceipt, interruptedDocuments, unfinishedReceipts } from 'services/biz/cash-register/payment-receipt.service'
import { registerOpeningFloat, type FloatPrinter } from 'services/biz/cash-register/opening-float'
import { SALE_CANCELLED, SESSION_CLOSED } from 'services/biz/cash-register/unsent-sale'
import { hasReceiptNumber, saleProgress } from 'services/biz/cash-register/in-doubt'
import { asEntity } from 'services/biz/cash-register/pos-union'
import { assertNotPrintedSince, endUnsentPrintOf, endUnsentPrints } from 'services/biz/cash-register/print-later'
import { saleNumberMissing } from 'services/biz/cash-register/by-hand'
import { receiptAwayIn, type ReceiptAway } from 'services/biz/cash-register/printer-away'
import { stornoDeviceAway, stornoDeviceOf } from 'services/biz/cash-register/storno-device'
import { STILL_AT_WORK, madeWithPrinterAway, neverSent, waitsForItsDevice } from 'services/biz/cash-register/unsent-sale'
import { RECEIPT_DEVICE_AWAY, auditStoppedSettlement } from 'services/biz/cash-register/settle.service'
import type { RegisterPrinter } from 'services/biz/cash-register/printer'
import { clientKeyIs, takeLease } from 'services/biz/hot-path-key'
import { POD_ID, isOurs, livePresence } from 'services/biz/fiscal-presence.service'
import {
  RegisterRefusal, SESSION_CLOSING, claimForStorno, markStornoWritten, finishInterruptedStorno, finishSale, insertRegisterDocument, invoicedRefusal, isPendingNumber, newDocumentId, originOf, printedAsText, printedFiscally,
  releaseOrphanClaims, releaseStornoClaim, runStornoSteps, settleKeyedDocument, stornoClaimed, stornoDocument, stornoInDoubtRefusal, stornoRefusal,
  type RegisterContext, type RegisterSession, type RegisterUser,
} from 'services/biz/cash-register/register.service'
import { documentText, fiscalUnitPrice, linesOnDevice, refundText } from 'services/biz/cash-register/receipt-lines'
import { leftByRate, totalOf } from 'services/biz/cash-register/refund-budget'
import { isPlanRefusal, leftByMethod, planStorno, refundOfPart, type StornoPlan } from 'services/biz/cash-register/storno-lines'
import { isDeviceConnected, getPrinter } from 'fiscal/fiscal-device.service'
import { maySaleOpen } from 'fiscal/device-reach'
import { FiscalPaymentMethodError, toFiscalPaymentType, type IFiscalPrinter, type ZReportResult } from 'fiscal/types'
import { fiscalCapabilities, lineNameMaxOf, unsupportedReason } from 'fiscal/capabilities'
import { receiptMode } from 'services/biz/cash-register/receipt-mode'
import { mapTaxRateToVatGroup } from 'fiscal/vat-groups'
import { fiscalOperation } from 'fiscal/in-flight'
import { deviceTurn, inDeviceTurn, lookingAnew, runStoodStill, whileHeld } from 'fiscal/device-turn'
// FR-9.12: a Z a session's close owes its device goes first in each turn on it (installed on import).
import { printOwedZOfDevice, readZEvidence, type ZEvidence } from './owed-z.js'
import { printerForOperation } from 'fiscal/bridge-hold'
import { fiscalSelf } from 'fiscal/fiscal-route'
import { stagedPrint } from 'fiscal/print-stage'
import { roundCents } from 'config/pos-totals'
import { assertTillNotUpdating } from '../../lib/till-turn.js'
import { formatNonFiscalLines } from './cash-register-slip.js'

export { fiscalUnitPrice }


export type FiscalCtx = {
  deviceId: string
  deviceNumber: string
  printer: IFiscalPrinter
  cashOnDeliveryRefusal: string | null
  printsFiscalText: boolean
  lineNameMax?: number
} | null

/** What a cashier reads while the printer is out of the routing (#1287); the screens say it by `fiscal_device_changing`. */
const changing = (name: string) =>
  `The fiscal device "${name}" is being taken off this till, or its connection is just changing. Nothing was done. Wait a few seconds and try again. If it stays so, ask an administrator which till the device is assigned to.`

/** The body a device's refusal is answered with: its words, and its code where the screens have words of their own. */
export const deviceRefusal = (e: any) => ({ ...(e?.code === 'fiscal_device_changing' ? { code: e.code } : {}), message: e.message })

/**
 * Look up the active fiscal device for a warehouse.
 * Returns { deviceId, deviceNumber, printer } if connected, or null if no fiscal device.
 * Throws if a device is configured but in error state (Appendix 29: must block operations).
 *
 * A warehouse can have more than one active device (e.g. a Tremol and an Eltrade while one
 * replaces the other). The CONNECTED one is used — picking an arbitrary one used to send a
 * sale to the unplugged device, which silently printed nothing.
 *
 * `deviceNumber`: that device and no other, wherever it stands now: what a document that started on a
 * device needs, because no other device's counter says anything about it.
 */
export async function getFiscalContext(orgId: string, warehouseId: string, deviceNumber?: string): Promise<FiscalCtx> {
  const r = getRepos()
  const devices = await r.fiscalDevices.findMany((deviceNumber ? { orgId, deviceNumber } : { orgId, warehouseId, isActive: true }) as any) as any[]
  if (!devices?.length) return null

  const device = devices.find(d => isDeviceConnected(d.id))
  logger.info({ deviceIds: devices.map(d => d.id), connectedId: device?.id, warehouseId }, 'getFiscalContext: device lookup result')

  if (!device) {
    const failed = devices.find(d => d.status === 'error')
    if (failed) {
      throw new Error(`Fiscal device "${failed.name}" is in error state. Cannot process sale.`)
    }
    // ⚠ FR-24.52: "held elsewhere" is never "offline". A device another pod holds right now prints
    // there; a request that reached this pod anyway (a route that did not declare its device,
    // FR-24.50) is refused, and never completes without the receipt it should have.
    // ⚠ Any live row, never `isOurs`: on a master that is true of the row an API that is gone left behind, whose bridge is
    // on its way back, and the sale would be finished here without its receipt (FR-20.127, `dead-api-rows.flow.test.ts`).
    for (const d of devices) {
      const row = await livePresence({ orgId, deviceNumber: String(d.deviceNumber) })
      // #1287: held by THIS very process and not routed: its bridge is on its way out, or just coming in.
      if (row?.podId === POD_ID) throw Object.assign(new Error(changing(d.name)), { code: 'fiscal_device_changing' })
      if (row) {
        throw Object.assign(
          new Error(`Fiscal device "${d.name}" is connected to another server process. Nothing was done; try again.`),
          { code: 'fiscal_held_elsewhere' },
        )
      }
    }
    logger.warn({ deviceIds: devices.map(d => d.id), warehouseId }, 'Fiscal device offline, proceeding without fiscal receipt')
    return null
  }

  return {
    deviceId: device.id,
    deviceNumber: device.deviceNumber as string,
    printer: getPrinter(device.id),
    cashOnDeliveryRefusal: unsupportedReason(device.manufacturer, device.connectionType, 'cashOnDelivery'),
    printsFiscalText: unsupportedReason(device.manufacturer, device.connectionType, 'fiscalText') === null,
    lineNameMax: lineNameMaxOf(device.manufacturer, device.connectionType),
  }
}

/**
 * The first of these devices that is connected in this warehouse, when one is. A warehouse can hold two while one
 * replaces the other, and `getFiscalContext` takes whichever it comes to first, so a door that needs a particular
 * one asks for it by number, as a document's own device is found (`deviceFromDeadReceipt`).
 */
export async function connectedInWarehouse(orgId: string, warehouseId: string, deviceNumbers: string[]): Promise<string | undefined> {
  if (!deviceNumbers.length) return undefined
  const devices = await getRepos().fiscalDevices.findMany({ orgId, warehouseId, isActive: true } as any) as any[]
  return deviceNumbers.find(n => devices.some(d => d.deviceNumber === n && isDeviceConnected(d.id)))
}

/** What the customer handed over, per payment: the device computes the change itself. */
const tendered = (doc: any) => (doc.payments || []).map((p: any) => ({ method: p.method, amount: Number(p.tendered ?? p.amount) || 0 }))

/**
 * The till's fiscal device as the cash-register service drives it: the device connected for the
 * session's warehouse, the operator signed in, and what this device needs for a sale.
 */
export function tillPrinter(orgId: string, fiscal: NonNullable<FiscalCtx>, user: RegisterUser, session: { currency?: string } | null): RegisterPrinter {
  const r = getRepos()
  /**
   * #869: the driver every method below talks to. It is chosen again at the start of each outermost operation, before
   * anything of that operation is sent: a document that waited for the device's turn while its bridge dropped and came
   * back prints on the new bridge, and one whose bridge has just dropped waits for it up to 5 s (`bridge-hold.ts`).
   * ⚠ Never changed inside an operation (see `operation`).
   */
  let p = fiscal.printer
  const operatorCode = user.operatorCode as string
  const operatorName = `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim()
  return {
    deviceId: fiscal.deviceId,
    deviceNumber: fiscal.deviceNumber,
    lastReceiptNumber: async () => (p.getLastReceiptNumber ? p.getLastReceiptNumber() : undefined),
    memoryNumber: () => p.fiscalMemoryNumber,
    receiptOpen: async () => p.isReceiptOpen?.(),
    clearLeftovers: async () => p.clearLeftovers?.(),
    async fiscalized() {
      const status = await p.getStatus()
      // A driver reports a read that failed as `connected: false`, which says nothing about the device.
      if (status.connected === false) throw new Error(status.errors?.[0] || 'The device did not answer.')
      return status.fiscalized
    },
    printsText: !!p.openNonFiscalReceipt,
    cashOnDeliveryRefusal: fiscal.cashOnDeliveryRefusal,
    printsFiscalText: fiscal.printsFiscalText,
    lineNameMax: fiscal.lineNameMax,
    async printSale(doc) {
      // Read before the receipt opens: a payment no receipt can carry must not strand an open one.
      const payments = tendered(doc).map((t: any) => ({ type: toFiscalPaymentType(t.method), amount: t.amount }))
      // Every line under its article's name. One the device would add up to another amount is given as that amount,
      // with how it sold as text under it where this device prints text (`linesOnDevice`).
      const lines: any[] = linesOnDevice(doc, documentText(doc, fiscal.lineNameMax), { texts: fiscal.printsFiscalText })
      return stagedPrint(async (reached) => {
        await p.openFiscalReceipt(operatorCode, operatorName, doc.register?.unp)
        await reached('lines')
        for (const line of lines) {
          const taxRate = line.taxRate ?? 0
          await p.printSaleLine(line.description, line.quantity, fiscalUnitPrice(line.unitPrice, taxRate), mapTaxRateToVatGroup(taxRate), line.discount || undefined, taxRate, line.note)
        }
        // FR-23: the invoice a whole payment is for, under its lines. Only ever on a device that can.
        if (doc.register?.receiptText) await p.printFiscalText?.(doc.register.receiptText)
        await reached('paying')
        for (const payment of payments) await p.printPayment(payment.type, payment.amount)
        await reached('closing')
        const { fiscalReceiptNumber } = await p.closeFiscalReceipt()
        return fiscalReceiptNumber
      })
    },
    async printText(doc) {
      const org = await orgDao.findById(orgId) as any
      const locale = org?.settings?.locale || 'en'
      const currency = session?.currency || org?.settings?.baseCurrency || 'EUR'
      const body = {
        lines: (doc.lines || []).map((l: any) => ({ name: l.description, quantity: l.quantity, unitPrice: l.unitPrice })),
        subtotal: doc.subtotal, taxTotal: doc.taxTotal, total: doc.total,
        payments: tendered(doc), changeDue: doc.register?.changeDue || 0,
        // FR-23: the same words a fiscal receipt of this payment prints. A refund's storno says what it reverses there.
        ...(doc.type === 'payment_receipt' || doc.type === 'payment_storno' ? { keepNames: true, receiptText: doc.register?.receiptText } : {}),
        // And a till sale's storno, what it reverses (#467).
        ...(doc.type === 'cash_storno' ? { receiptText: doc.register?.receiptText } : {}),
        // Either storno says so at its head, and that its money went back.
        ...(doc.type === 'cash_storno' || doc.type === 'payment_storno' ? { storno: true } : {}),
      }
      await p.openNonFiscalReceipt!(operatorCode || '1')
      for (const line of formatNonFiscalLines(body, doc.invoiceNumber, operatorName, locale, currency, org?.settings?.timezone || 'Europe/Sofia')) await p.printNonFiscalText!(line)
      await p.closeNonFiscalReceipt!()
    },
    async printStorno(storno, original) {
      // Its own lines and its own total: a refund's storno takes part of a receipt, whichever lines
      // and amounts that printed. A till sale's storno carries the sale's, by the rule the sale printed by.
      const stornoLines = (linesOnDevice(storno, refundText(original ?? storno, fiscal.lineNameMax), { texts: fiscal.printsFiscalText }) as any[]).map((l: any) => ({
        name: l.description,
        quantity: l.quantity,
        // VAT-inclusive, like the sale it reverses (see fiscalUnitPrice)
        price: fiscalUnitPrice(l.unitPrice, l.taxRate ?? 0),
        vatGroup: mapTaxRateToVatGroup(l.taxRate ?? 0),
        taxRate: l.taxRate ?? 0,
        // ⚠ As the sale printed it. Without it a device adds the line up undiscounted, and the driver tenders the difference.
        ...(l.discount ? { discount: l.discount } : {}),
        ...(l.note ? { note: l.note } : {}),
      }))
      const method = refundMethod(storno.payments, original)
      const s = storno.register?.storno || {}
      const result = await p.printStornoReceipt(
        operatorCode, operatorName, storno.register?.unp,
        s.originalReceiptNumber, s.originalDate, s.originalUnp,
        s.reason, stornoLines,
        { type: toFiscalPaymentType(method), amount: storno.total },
      )
      return result.fiscalReceiptNumber
    },
    voids: !!p.cancelFiscalReceipt,
    async abandonReceipt() {
      if (p.cancelFiscalReceipt) return p.cancelFiscalReceipt()
      // Drivers without a cancel keep the old best-effort close. If it goes through, that receipt is
      // real: it must not be recorded as failed.
      await p.closeFiscalReceipt()
      return 'finished'
    },
    async abandonText() {
      await p.closeNonFiscalReceipt?.()
    },
    async reached() {
      await r.fiscalDevices.update(fiscal.deviceId, { lastCommunicationAt: new Date(), status: 'online' } as any)
    },
    async failed() {
      // #1617: it was this run that stood still, and a device marked in error refuses every sale.
      if (await runStoodStill()) return
      await r.fiscalDevices.update(fiscal.deviceId, { status: 'error' } as any)
    },
    // Counted from the moment it is asked for, so a graceful stop waits for one still in the queue.
    // #869: an OUTERMOST operation picks its printer first, in its turn and before its first command. One inside another
    // keeps the printer it is in: a command of the outer one may already have reached the device through it.
    operation: (fn, opts) => {
      if (inDeviceTurn(fiscal.deviceId)) return fiscalOperation(() => deviceTurn(fiscal.deviceId, fn, opts))
      const target = { orgId, deviceId: fiscal.deviceId, deviceNumber: fiscal.deviceNumber }
      return fiscalOperation(() => deviceTurn(fiscal.deviceId, async () => {
        p = await printerForOperation(p, target, { self: fiscalSelf() })
        return fn()
      }, opts))
    },
    stoodStill: runStoodStill,
    async afterStandingStill(stillOurs, run) {
      const alone = await stillOurs().catch((e: any) => {
        logger.warn({ deviceNumber: fiscal.deviceNumber, error: e?.message }, 'Who held the fiscal device meanwhile could not be read: nothing on it is closed')
        return false
      })
      return lookingAnew(alone ? stillOurs : undefined, () => run(alone))
    },
    readServiceCash: p.readServiceCash && (() => p.readServiceCash!()),
    moveServiceCash: p.moveServiceCash && ((amount, held) => whileHeld(held, () => p.moveServiceCash!(amount))),
  }
}

/** How long an open waits for the device's turn over a float, which goes first with the next document if it must. */
const FLOAT_TURN_WAIT_MS = 5_000

/** A device as the float sees it (`opening-float.ts`). */
const floatPrinterOf = (p: IFiscalPrinter, deviceNumber: string): FloatPrinter => ({
  deviceNumber,
  readServiceCash: p.readServiceCash && (() => p.readServiceCash!()),
  moveServiceCash: p.moveServiceCash && ((amount, held) => whileHeld(held, () => p.moveServiceCash!(amount))),
})

/** Whether a session opening with `openingBalance` owes it to a device: one stands in its warehouse that can take it (#473). */
export async function owesDeviceFloat(orgId: string, warehouseId: string, openingBalance: number): Promise<boolean> {
  if (!(openingBalance > 0)) return false
  const devices = await getRepos().fiscalDevices.findMany({ orgId, warehouseId, isActive: true } as any) as any[]
  return devices.some(d => fiscalCapabilities(d.manufacturer, d.connectionType).features.serviceCash)
}

/**
 * A session's opening amount in a turn of its own, at the open. ⚠ The open never waits on it or fails for it:
 * with the device away or busy it stays owed, and goes first in the next document's turn.
 */
export async function floatInItsOwnTurn(deviceId: string, deviceNumber: string, sessionId: string): Promise<void> {
  try {
    const p = getPrinter(deviceId)
    await fiscalOperation(() => deviceTurn(deviceId, () => registerOpeningFloat(floatPrinterOf(p, deviceNumber), sessionId), { waitMs: FLOAT_TURN_WAIT_MS }))
  } catch (e: any) {
    logger.info({ sessionId, deviceNumber, error: e?.message }, 'Opening float waits for the next turn on the device')
  }
}

/**
 * A close's Z, in one turn with the float its session still owes (#473), which goes first: the Z is the last
 * document that can show it, so it waits for the device as long as the Z does. ⚠ Looked at twice: an attempt
 * that lost its answer is settled by the second look's read of `ServIn`, before the Z clears it. A float that
 * does not get there never stops the Z, and the session's report says so.
 */
export function zReportOwingFloat(
  deviceId: string, deviceNumber: string, sessionId: string,
  opts: { waitMs?: number; evidence?: (e: ZEvidence) => void; inTurn?: (opened: unknown) => Promise<void>; beforeZ?: () => Promise<void> } = {},
): Promise<ZReportResult> {
  const p = getPrinter(deviceId)
  return fiscalOperation(() => deviceTurn(deviceId, async (opened) => {
    // FR-9.12: first thing in the turn, once its opener (a Z the device owes) is done: the close renews its lease. What
    // the opener answered (an owed Z it printed) goes with it.
    await opts.inTurn?.(opened)
    for (let look = 0; look < 2; look++) await registerOpeningFloat(floatPrinterOf(p, deviceNumber), sessionId, { closing: true })
    // FR-9.11: a close nobody waits for keeps what the device says before its Z, read in the Z's turn, so a Z whose
    // answer is lost and is owed from then on is not printed twice (`owed-z.ts#judgeLostZ`).
    if (opts.evidence) opts.evidence(await readZEvidence(p))
    // #1349 (eighteenth review): the close's record that its Z goes out, the last write before the command: one that
    // throws sends nothing, and a close that died before it never sent its Z (`closeZUnsent`, `reopenDeadClose`).
    await opts.beforeZ?.()
    return p.printDailyZReport()
  }, opts.waitMs ? { waitMs: opts.waitMs } : {}))
}

/**
 * The tender of a sale or a refund, checked BEFORE anything is written: no number, no УНП, no
 * receipt. Every door that prints comes through these (the till's sale, both storno routes, the
 * back office's sale joined to a session). What they refuse used to reach the device: a bank
 * transfer printed as cash, and cash on delivery refused by the driver with the receipt already open.
 */
function assertFiscalMethods(methods: string[]): void {
  for (const method of methods) {
    try {
      toFiscalPaymentType(method)
    } catch (e) {
      if (!(e instanceof FiscalPaymentMethodError)) throw e
      throw new RegisterRefusal(422, { code: 'payment_method_not_fiscal', method, message: e.message })
    }
  }
}

/** #1712: the receipt a sale with no printer is owed, or null. Cash on delivery is refused as with it connected, where no device of the shop takes it: its print later would fail with the receipt open. */
export async function awayReceipt(orgId: string, warehouseId: unknown, methods: string[]): Promise<ReceiptAway | null> {
  const away = await receiptAwayIn(orgId, warehouseId)
  const refusals = away && methods.includes('cash_on_delivery') ? away.devices.map(d => unsupportedReason(d.manufacturer, d.connectionType, 'cashOnDelivery')) : []
  if (refusals.length && refusals.every(Boolean)) throw new RegisterRefusal(422, { code: 'cod_not_supported', message: refusals[0]! })
  return away
}

/** The device the receipt prints on has somewhere to print this tender. */
function assertDeviceTakes(methods: string[], printer: RegisterPrinter | null | undefined): void {
  if (printer?.cashOnDeliveryRefusal && methods.includes('cash_on_delivery')) {
    throw new RegisterRefusal(422, { code: 'cod_not_supported', message: printer.cashOnDeliveryRefusal })
  }
}

/**
 * Cash on delivery settles the whole amount, exactly. The courier owes it and the drawer never holds
 * it, so a short tender would book the rest as cash taken (`keptByMethod`), and an over-tender
 * would give change out of a drawer that took nothing.
 */
function assertCashOnDeliveryExact(tenders: { method: string; amount: number }[], total: number): void {
  if (!tenders.some(t => t.method === 'cash_on_delivery')) return
  if (tenders.length === 1 && roundCents(tenders[0].amount) === roundCents(total)) return
  throw new RegisterRefusal(422, {
    code: 'cod_amount_mismatch',
    message: `Cash on delivery is the only payment and exactly the total (${roundCents(total).toFixed(2)}): no change is given.`,
  })
}

/** A till sale: every method one a receipt can carry, whichever receipt it prints. */
export function assertTillTender(tenders: { method: string; amount: number }[], total: number, printer: RegisterPrinter | null | undefined): void {
  const methods = tenders.map(t => t.method)
  assertFiscalMethods(methods)
  assertDeviceTakes(methods, printer)
  assertCashOnDeliveryExact(tenders, total)
}

/** A back-office sale joined to a session (D-13) that prints: its `method`, as the till's, whichever receipt the device prints. */
export function assertJoinedSaleTender(method: string, printer: RegisterPrinter | null | undefined): void {
  if (!printer) return
  assertFiscalMethods([method])
  assertDeviceTakes([method], printer)
}

/**
 * A fiscal receipt names its operator, and a text one does not. Only for who has no code is the device asked here,
 * so that it is refused before anything is written. The document's turn asks again, and decides: a device that cannot
 * say counts as fiscal.
 */
export async function assertOperatorFor(user: RegisterUser, printer: RegisterPrinter | null | undefined): Promise<void> {
  if (!printer || user.operatorCode) return
  if ((await receiptMode(printer).catch(() => 'fiscal')) === 'fiscal') {
    throw new RegisterRefusal(400, { message: 'User has no operator code. Contact admin to assign one before using POS with fiscal device.' })
  }
}

/** The one method a storno receipt prints for the whole amount: the first the refund names. */
function refundMethod(refund: { method: string }[] | undefined, original: any): string {
  return refund?.[0]?.method || original?.payments?.[0]?.method || original?.paymentMethod || 'cash'
}

/**
 * A storno: the refund the operator named, and what its receipt prints when it prints one. `total`: what it gives back.
 * `tillSale`: at the till a refund is what a receipt can carry, whichever receipt it prints, as the sale was. A
 * back-office sale prints nothing and has no drawer, so a bank transfer or `other`, which it may have been paid by, are
 * its to name. Anything else is no method at all, and is refused the same way.
 */
function assertStornoTender(refund: { method: string; amount: number }[] | undefined, original: any, printer: RegisterPrinter | null, tillSale: boolean, total = Number(original.total) || 0): void {
  const methods = (refund ?? []).map(p => p.method)
  assertFiscalMethods(tillSale ? methods : methods.filter(m => m !== 'bank_transfer' && m !== 'other'))
  assertCashOnDeliveryExact(refund ?? [], total)
  if (!printer) return
  const method = refundMethod(refund, original)
  assertFiscalMethods([method])
  assertDeviceTakes([method], printer)
}

/**
 * FR-20.49 — Прил. 29 т. 8: no fiscal receipt opens on a device not reached in two hours (SUPTO
 * production mode only). For a NEW document only: a retry of one that already opened must finish.
 */
export async function assertSaleMayOpen(orgId: string, warehouseId: unknown, printer: { deviceId: string } | null | undefined): Promise<void> {
  // FR-9.12: a Z a session closed by itself owes on the device this document prints on (`printer`) prints first. One that
  // does not print refuses the document before anything of it is written, in the words of why. Another device's owed Z
  // refuses nothing here (#1349, fourth review).
  const owed = await printOwedZOfDevice(orgId, printer?.deviceId)
  if (owed) throw new RegisterRefusal(409, owed)
  const verdict = await maySaleOpen(orgId, warehouseId as any)
  if (verdict.ok) return
  throw new RegisterRefusal(409, {
    code: 'fiscal_device_unreached',
    message: `The fiscal device "${verdict.deviceName}" has not answered for more than 2 hours. A sale cannot open until it does (Н-18, Прил. 29 т. 8).`,
    deviceName: verdict.deviceName,
    lastCommunicationAt: verdict.lastCommunicationAt,
  })
}

/** FR-21.31 (D-13): the user's own open session, which their back-office documents join. */
export async function openSessionOf(orgId: string, userId: string): Promise<any | null> {
  return POSSession.findOne({ orgId, cashierId: userId, status: 'open' }).sort({ openedAt: -1 }).lean().exec()
}

/**
 * Why someone with no open session gets no receipt or storno: `what` says what it would have printed.
 * ⚠ One being closed takes nothing new, and it would be no answer to send its cashier to open another.
 */
export async function noOpenSession(orgId: string, userId: string, what: string): Promise<RegisterRefusal> {
  if (await POSSession.exists({ orgId, cashierId: userId, status: 'closing_control' }).exec()) return new RegisterRefusal(409, { ...SESSION_CLOSING })
  return new RegisterRefusal(409, {
    code: 'fiscal_device_not_connected',
    noSession: true,
    message: `Open a session at the till first: ${what} on that session's device. ${PRINTER_GATE_SWITCH}`,
  })
}

/** A session as the service reads it. */
export const registerSession = (s: any): RegisterSession => ({
  id: String(s.id ?? s._id), warehouseId: String(s.warehouseId), cashierId: s.cashierId ? String(s.cashierId) : undefined, currency: s.currency,
})

/** The till's context for a session's warehouse: its device, if one is connected. */
export async function tillContext(orgId: string, user: RegisterUser, session: any, opts: { needsOperator: boolean; deviceNumber?: string }): Promise<RegisterContext> {
  let fiscal: FiscalCtx = null
  try {
    fiscal = await getFiscalContext(orgId, String(session.warehouseId), opts.deviceNumber)
  } catch (e: any) {
    throw new RegisterRefusal(503, deviceRefusal(e))
  }
  if (!user.operatorCode && fiscal && opts.needsOperator) {
    throw new RegisterRefusal(400, { message: 'User has no operator code. Contact admin to assign one before using POS with fiscal device.' })
  }
  return {
    orgId,
    user,
    session: registerSession(session),
    printer: fiscal ? tillPrinter(orgId, fiscal, user, session) : null,
    // The till's own check runs before the print (FR-21.16); after it, the dispatch must not fail.
    allowNegative: true,
    audit: { module: 'trade', entityType: 'pos_transaction' },
  }
}

/** A context with no device: what cannot be proved stays held, and nothing prints. */
export const deviceless = (orgId: string, user: RegisterUser): RegisterContext =>
  ({ orgId, user, session: null, printer: null, audit: { module: 'trade', entityType: 'pos_transaction' } })

/**
 * What finishing a receipt or a storno takes, on any request: the device it was printing on, when that
 * device is here. ⚠ Only that device. Another one's counter says nothing about it, and its УНП would be
 * refused there. A device in error, or held by another pod, proves nothing either, which is no reason
 * to fail the request: the document is held instead, and the person it reaches has a way out.
 */
export async function documentContext(orgId: string, user: RegisterUser, doc: any): Promise<RegisterContext> {
  const session = doc.register?.sessionId ? await POSSession.findOne({ _id: doc.register.sessionId, orgId }).lean().exec() : null
  if (!session || !doc.register?.fiscalDeviceNumber) return deviceless(orgId, user)
  try {
    return await tillContext(orgId, user, session, { needsOperator: false, deviceNumber: doc.register.fiscalDeviceNumber })
  } catch (e) {
    if (e instanceof RegisterRefusal) return deviceless(orgId, user)
    throw e
  }
}

/**
 * What a sale's own retry goes on with: the device it started on, by its number (#1640). Another one's counter says nothing about
 * it, and its УНП names this one. ⚠ With that device in error, or held by another pod, one that was never sent stays as it is, and
 * its till is told so. One that may have printed waits while some process holds the device (`waitsForItsDevice`, #1646), whatever its
 * row says. Held by nobody, in error too, it goes on with no device: its money stands, and a person looks.
 */
export async function saleRetryContext(orgId: string, user: RegisterUser, session: any, sale: any): Promise<RegisterContext> {
  const deviceNumber: string | undefined = sale.register?.fiscalDeviceNumber
  try {
    return await tillContext(orgId, user, session, { needsOperator: false, deviceNumber })
  } catch (e) {
    if (!(e instanceof RegisterRefusal && e.statusCode === 503) || !deviceNumber || neverSent(sale)) throw e
    if (waitsForItsDevice(sale) && await livePresence({ orgId, deviceNumber })) throw new RegisterRefusal(409, { ...STILL_AT_WORK })
    return { ...deviceless(orgId, user), session: registerSession(session), allowNegative: true }
  }
}

/**
 * The till's context on the device that printed this sale (#1640), or the refusal that names it: with it away, another one's
 * is no answer. Before the claim, so nothing is written. ⚠ In the session's warehouse and active, as a refund's is
 * (`connectedInWarehouse`): only a storno that started goes back to its device wherever that stands (`contextOf`).
 */
async function ownDeviceContext(orgId: string, user: RegisterUser, session: any, sale: any, deviceNumber: string): Promise<RegisterContext> {
  const away = (why: Parameters<typeof stornoDeviceAway>[1]) => new RegisterRefusal(409, stornoDeviceAway(sale, why))
  const device = await FiscalDevice.findOne({ orgId, deviceNumber }, { warehouseId: 1, isActive: 1 }).lean().exec()
  if (!device) throw away('missing')
  if (device.isActive === false) throw away('inactive')
  if (String(device.warehouseId) !== String(session.warehouseId)) throw away('moved')
  const context = await tillContext(orgId, user, session, { needsOperator: true, deviceNumber }).catch((e: unknown) => {
    // In error, held by another pod, or on its way out: said below, by what stands now.
    if (e instanceof RegisterRefusal && e.statusCode === 503) return null
    throw e
  })
  if (context?.printer) return context
  // A till that updates has its bridge down: that is why, and it is back in a minute.
  await assertTillNotUpdating(orgId, String(device._id))
  const row = await livePresence({ orgId, deviceNumber })
  throw away(!row ? 'away' : row.podId === POD_ID ? 'changing' : 'held')
}

/**
 * The device a person's word about `doc` has to get past at the settle door, by the number on the document.
 * Null when the word stands: a text document, which leaves no money on a device; one with no number; and a
 * device with no row or deactivated, which is the way out for one gone for good. Otherwise it refuses,
 * with nothing written, until the device can be asked.
 *
 * ⚠ Not `documentContext`. That turns every refusal into "no device", 503s included, which here would read
 * as "the word stands" with the money still on the device, and it needs a session. Not `getFiscalContext`
 * either: a device away whose row reads `error` throws there. A device connected while its row reads
 * `error` is asked here, as it is there, and a document on a closed session, or on none, reaches its device.
 */
export async function settleDevice(orgId: string, user: RegisterUser, doc: any): Promise<RegisterPrinter | null> {
  const deviceNumber = doc.register?.isFiscal ? doc.register.fiscalDeviceNumber : undefined
  if (!deviceNumber) return null
  const device: any = await getRepos().fiscalDevices.findOne({ orgId, deviceNumber } as any)
  // ⚠ Deactivated means said so: a row with no such field has not been, and the money may be on it.
  if (!device || device.isActive === false) return null
  if (isDeviceConnected(device.id)) {
    return tillPrinter(orgId, { deviceId: device.id, deviceNumber, printer: getPrinter(device.id), cashOnDeliveryRefusal: null, printsFiscalText: false }, user, null)
  }
  // ⚠ FR-24.52: held elsewhere is never "not here". The route hops to the holder first, so this is a
  // request no hop reached. A row naming this process, with nothing connected, is a bridge that just went.
  const row = await livePresence({ orgId, deviceNumber: String(deviceNumber) })
  if (row && !isOurs(row)) {
    throw new RegisterRefusal(503, { code: 'fiscal_holder_unreachable', message: `Fiscal device "${device.name}" is connected to another server process. Nothing was done; try again.` })
  }
  throw new RegisterRefusal(409, { ...RECEIPT_DEVICE_AWAY })
}

/**
 * Finish the receipts and stornos of a document, a session or a sale whose request died, before
 * anything else is done with it: a receipt's hold must not outlive it, what printed must not be taken
 * again, and a session must not close over either. True when one was. It prints nothing, and books
 * nothing it cannot prove.
 */
export async function finishInterruptedDocuments(orgId: string, user: RegisterUser, where: string | { sessionId: string } | { ids: unknown[] }): Promise<boolean> {
  let any = false
  for (const { _id } of await interruptedDocuments(orgId, typeof where === 'string' ? { documentId: where } : where)) {
    // ⚠ From here on as the lease's own write read it: what the list read may be another run's since (#1608).
    const doc = await takeLease(Invoice, orgId, _id)
    if (!doc) continue
    try {
      const c = await documentContext(orgId, user, doc)
      await auditStoppedSettlement(c, doc)
      await (doc.type === 'cash_storno' ? finishInterruptedStorno(c, doc) : finishInterruptedReceipt(c, doc))
      any = true
    } catch (e: any) {
      // What it holds stands, and the new request is told one is in progress. Nothing is lost.
      logger.error({ orgId, documentId: String(doc._id), error: e?.message }, 'Interrupted fiscal document could not be finished')
    }
  }
  return any
}

/**
 * Finish the sales of a session whose request died, before anything reads its figures. It prints nothing and
 * books what the sale's own request would have. One that cannot be finished stays what it was, and what it
 * holds stands: the close is refused over it, and the next attempt finds it again.
 */
export async function finishDeadSales(orgId: string, user: RegisterUser, sessionId: string): Promise<void> {
  for (const doc of await unfinishedReceipts(orgId, sessionId)) {
    if (saleProgress(doc) === 'dead') await finishDeadSale(orgId, user, doc)
  }
  await endUnsentPrints(orgId, { 'register.sessionId': sessionId })
}

/** One sale whose request died. True when this request finished it. */
export async function finishDeadSale(orgId: string, user: RegisterUser, dead: any): Promise<boolean> {
  const doc = await takeLease(Invoice, orgId, dead._id)
  if (!doc) return false
  try {
    const c = deviceless(orgId, user)
    // One a person settled, that stopped there: what they said reaches the trail however it ended.
    await auditStoppedSettlement(c, doc)
    await finishSale(c, String(doc._id), doc)
    return true
  } catch (e: any) {
    if (e instanceof RegisterRefusal && e.body.code === SALE_CANCELLED.code) return true // #1721: its till was told so, and it is gone
    logger.error({ orgId, documentId: String(doc._id), error: e?.message }, 'Interrupted sale could not be finished')
    return false
  }
}

/**
 * The document a keyed till request already made (FR-21.10, §6 edge 1). A key an older release put
 * on a POS row travelled with the row into its document (0008/0009 keep `clientKey`), so the
 * documents are the one place to look since R4 (FR-21.27).
 */
export async function findKeyedTillDocument(orgId: string, key: string): Promise<any | null> {
  return Invoice.findOne({ orgId, clientKey: clientKeyIs(key) }).lean().exec()
}

/** What the till answers for a sale: the document as the POS row it stands for, with no number while it has none (#1721). */
export function saleResponse(doc: any) {
  const transaction: any = asEntity(toPosTransaction(doc))
  if (isPendingNumber(transaction.transactionNumber)) transaction.transactionNumber = ''
  return {
    transaction,
    ...(madeWithPrinterAway(doc) ? { receiptCode: 'printer_away' } : {}), // #1712: the till says it in its own words
    ...(transaction.receiptError ? { receiptError: transaction.receiptError } : {}),
    ...(transaction.stockError ? { stockError: transaction.stockError } : {}),
  }
}

/**
 * What the till answers for a storno: the reversal; the 503 of #145 when its receipt is proved not to
 * have printed; and the truth when nobody knows: 409 `storno_in_doubt`, never "was not printed".
 */
export function stornoResponse(doc: any): { status: number; body: Record<string, unknown> } | { transaction: any; stockError?: string; receiptError?: string } {
  const transaction: any = asEntity(toPosTransaction(doc))
  if (doc.register?.fiscal?.inDoubt) return { status: 409, body: stornoInDoubtRefusal(doc) }
  if (doc.status === 'voided' && doc.register?.receiptError) {
    return { status: 503, body: { code: 'fiscal_error', message: `The storno receipt was not printed, so nothing was reversed: ${doc.register.receiptError}` } }
  }
  return {
    transaction,
    ...(transaction.receiptError ? { receiptError: transaction.receiptError } : {}),
    ...(transaction.stockError ? { stockError: transaction.stockError } : {}),
  }
}

export interface StornoDoorInput {
  orgId: string
  user: RegisterUser & { role?: string }
  originalId: string
  reason: string
  payments?: { method: string; amount: number; reference?: string }[]
  /** Which lines come back, and how much of each. Absent: all that is left. */
  lines?: { lineId: string; quantity: number }[]
  /** The session the refund leaves: the till's own, or the one the journal's dialog chose. */
  session: any | null
  key?: string
  hash?: string
}

/**
 * Storno a sale (D-2, §3.5), from the till or from the journal.
 *
 * - **A till sale** goes back through a till: an open session in the sale's own warehouse, so the
 *   refund leaves a drawer of the shop that took the money. ⚠ Its storno receipt prints on the device that
 *   printed the sale, by its number, and on no other (`ownDeviceContext`, #1640): it cites that device's receipt.
 * - **A back-office sale** has no receipt and no drawer: its storno prints nothing and needs no session.
 * - **An imported till day** and **an invoiced sale** are refused (`stornoRefusal`).
 *
 * The sale is claimed atomically, the storno is its own `cash_storno` document, and the sale stays
 * `paid` with `stornoState: 'full'`, or `'partial'` while any of it is left (FR-23 R3). A sale an older
 * release rang up is stornoed as its copy, under the row's id (§6 edge 3).
 */
export async function stornoDoor(input: StornoDoorInput): Promise<ReturnType<typeof stornoResponse>> {
  const { orgId, user, key, hash } = input
  /** A back-office sale and its storno are invoicing's documents, audited as its own. */
  const backOffice = (): RegisterContext => ({ orgId, user, session: null, printer: null, audit: { module: 'invoicing', entityType: 'invoice' } })
  /** ⚠ A retry goes back to the device it started on: no other device's counter says anything about it. */
  const contextOf = (storno: any) => async (): Promise<RegisterContext> => {
    const original: any = await Invoice.findOne({ _id: input.originalId, orgId }).lean().exec()
    if (originOf(original) !== 'pos' || !input.session) return backOffice()
    try {
      return await tillContext(orgId, user, input.session, { needsOperator: printedFiscally(original), deviceNumber: storno.register?.fiscalDeviceNumber })
    } catch (e) {
      // A device in error, or held by another pod, proves nothing, which is no reason to fail the
      // retry: with no device it is `failed` if it never started, and held if it did.
      if (e instanceof RegisterRefusal && e.statusCode === 503) return backOffice()
      throw e
    }
  }
  const answer = (doc: any) => stornoResponse(doc)

  try {
    if (key) {
      const existing = await findKeyedTillDocument(orgId, key)
      if (existing) return answer(await settleKeyedDocument(existing, hash!, contextOf(existing), runStornoSteps))
    }

    // A sale an older release rang up is its copy since 0008/0009, under the same id.
    const read = (): Promise<any> => Invoice.findOne({ _id: input.originalId, orgId }).lean().exec()
    let original: any = Invoice.base.Types.ObjectId.isValid(input.originalId) ? await read() : null
    // What a request that died left on this sale comes first: a claim whose storno was never written, and one
    // that was, which may have printed, or be proved not to.
    if (stornoClaimed(original)) {
      const released = await releaseOrphanClaims(original)
      const finished = await finishInterruptedDocuments(orgId, user, { ids: original.register.stornoedBy ?? [] })
      if (released || finished) original = await read()
    }
    // And what a request that died left of the sale itself: its money stands, and it is booked before anything
    // reverses it, or the refund leaves a drawer that never had it. An imported day is refused as it stands.
    if (saleProgress(original) === 'dead' && originOf(original) !== 'import' && await finishDeadSale(orgId, user, original)) {
      original = await read()
    }
    if (await endUnsentPrintOf(original)) original = await read()
    /** The storno of a racing duplicate of this request, once nothing more is coming: every claim on the sale has its document. */
    const ownOnceWritten = async (): Promise<any | null> => {
      if (!key) return null
      for (let i = 0; i < 40; i++) {
        // ⚠ In this order. The other way round, a storno landing between the two reads was this
        // request's own, found as written and missed as "my key", so it was refused.
        const ids: unknown[] = (await read())?.register?.stornoedBy ?? []
        const written = await Invoice.countDocuments({ _id: { $in: ids }, orgId }).exec()
        const mine = await findKeyedTillDocument(orgId, key)
        if (mine) return mine
        if (written >= ids.length) return null
        await new Promise(res => setTimeout(res, 100))
      }
      return null
    }
    const part = !!input.lines?.length
    const refusal = await stornoRefusal(original, { part })
    if (refusal) {
      // ⚠ A duplicate sent at the same moment can read the sale AFTER the first request claimed it
      // and BEFORE that request wrote its storno, the document that carries the key. It answered
      // "already cancelled" for a storno that went through. So a keyed request waits for its key.
      if (key && stornoClaimed(original)) {
        for (let i = 0; i < 40; i++) {
          // ⚠ In this order. The other way round, a storno landing between the two reads was this
          // request's own, found as "a paid storno" and missed as "my key", so it was refused.
          const reversed = await Invoice.exists({ orgId, type: 'cash_storno', relatedInvoiceId: original._id, status: 'paid' }).exec()
          const ids: unknown[] = (await read())?.register?.stornoedBy ?? []
          const unwritten = ids.length > await Invoice.countDocuments({ _id: { $in: ids }, orgId }).exec()
          const mine = await Invoice.findOne({ orgId, clientKey: clientKeyIs(key) }).lean().exec()
          if (mine) return answer(await settleKeyedDocument(mine, hash!, contextOf(mine), runStornoSteps))
          // An earlier part is "a paid storno" too: this request's own may still be between its claim and its insert.
          if (reversed && !unwritten) break
          await new Promise(res => setTimeout(res, 100))
        }
      }
      throw refusal
    }

    const tillSale = originOf(original) === 'pos'
    let session: any = null
    if (tillSale) {
      session = input.session
      if (!session) {
        throw new RegisterRefusal(400, { code: 'storno_needs_session', message: 'A till sale is reversed in an open session of the warehouse it was sold from' })
      }
      if (session.status === 'closed') throw new RegisterRefusal(400, { ...SESSION_CLOSED })
      if (session.status !== 'open') throw new RegisterRefusal(409, { ...SESSION_CLOSING })
      const soldFrom = original.register?.warehouseId ?? (original.register?.sessionId ? (await POSSession.findById(original.register.sessionId, { warehouseId: 1 }).lean().exec() as any)?.warehouseId : undefined)
      if (soldFrom && String(soldFrom) !== String(session.warehouseId)) {
        throw new RegisterRefusal(400, { code: 'storno_other_warehouse', message: 'A storno must be made in a session of the warehouse the sale was made in' })
      }
    }

    // #1640: with no device on record to go to (a slip, a sale that printed nothing, an old row), the first one connected.
    const own = tillSale ? stornoDeviceOf(original) : undefined
    const c = own ? await ownDeviceContext(orgId, user, session, original, own)
      : tillSale ? await tillContext(orgId, user, session, { needsOperator: printedFiscally(original) }) : backOffice()
    // #1287 (row 67): before the claim, so a storno refused while its till updates writes nothing.
    await assertTillNotUpdating(orgId, c.printer?.deviceId)
    // #281 (owner, 2026-10-27): a sale that printed a FISCAL receipt is reversed by a storno receipt
    // on the device (Н-18). With no device connected it went through printing nothing: the cash left
    // the drawer, the goods came back, and the device's records and the books disagreed. It is
    // refused now, before the claim, so nothing is left behind; a storno whose print FAILS was
    // already refused and voided (#145).
    if (printedFiscally(original) && !c.printer) {
      throw new RegisterRefusal(503, {
        code: 'fiscal_device_unavailable',
        message: 'This sale printed a fiscal receipt: its storno prints a storno receipt on the fiscal device, which is not connected. Connect the device and try again.',
      })
    }
    const printsReceipt = !!c.printer && printedFiscally(original)
    // #1583: before the claim too. The driver refuses it as well, after a storno was numbered and voided, in its own words.
    if (printsReceipt && !hasReceiptNumber(original)) throw new RegisterRefusal(409, saleNumberMissing(original))
    // #467: a sale that printed a slip is reversed by one, on its device, as a refund's storno is. With the device
    // away nothing prints, as before: a slip has no legal weight, and nothing on the device holds the sale.
    const printsSlip = !printsReceipt && !!c.printer?.printsText && printedAsText(original)
    // FR-9.12: a Z the storno's device owes prints first, or the storno is refused before its claim, with nothing written or
    // drawn. Only its own device's (#1349, fourth review).
    const owed = (printsReceipt || printsSlip) && session ? await printOwedZOfDevice(orgId, c.printer?.deviceId) : undefined
    if (owed) throw new RegisterRefusal(409, owed)

    /**
     * What this request takes of the sale as it stands, and how it goes back. All before the claim: a refused
     * refund leaves the sale as it was. `duplicate`: a racing duplicate of it got there first, and that is its answer.
     */
    const prepared = async (): Promise<{ plan: StornoPlan; payments?: StornoDoorInput['payments'] } | { duplicate: any }> => {
      // ⚠ What the operator names is what leaves the drawer, and the device prints the storno's own total whatever
      // it says. So no row below nothing, which the session's buckets drop and a sum would net off, and no sum but
      // the storno's: `{cash, 1000}` on a sale of 12 took 988 out of a drawer that never held it.
      const named = input.payments?.length ? input.payments : undefined
      if (named?.some(p => !((Number(p.amount) || 0) > 0))) {
        throw new RegisterRefusal(422, { code: 'storno_refund_not_positive', message: 'Every row of a refund is above 0. Nothing was reversed.' })
      }
      const assertAddsUp = (total: number) => {
        if (named && Math.round(named.reduce((s, p) => s + (Number(p.amount) || 0), 0) * 100) !== Math.round(total * 100)) {
          throw new RegisterRefusal(422, {
            code: 'storno_refund_mismatch',
            amount: total,
            message: `This storno gives back ${total.toFixed(2)}, and the refund named comes to something else. Nothing was reversed.`,
          })
        }
      }
      const plan = planStorno(original, input.lines)
      if (isPlanRefusal(plan)) {
        const mine = await ownOnceWritten()
        if (mine) return { duplicate: mine }
        throw new RegisterRefusal(plan.statusCode, plan.body)
      }
      if (!plan.partial) {
        assertStornoTender(input.payments, original, printsReceipt ? c.printer! : null, tillSale)
        assertAddsUp(plan.total)
        return { plan, payments: input.payments }
      }
      // ⚠ Lines that fit can still be more than what went back by a refund leaves of their rate: said here, in words a
      // person can use. A line's own parts never come to more than the line, so it takes money gone another way.
      const left = leftByRate(original)
      if ([...plan.want].some(([rate, cents]) => cents > (left.get(rate) || 0))) {
        throw new RegisterRefusal(409, {
          code: 'storno_exceeds_budget',
          left: totalOf(left) / 100,
          message: `These lines come to more than this sale's receipt still holds (${(totalOf(left) / 100).toFixed(2)}). Nothing was reversed.`,
        })
      }
      assertAddsUp(plan.total)
      const ids: unknown[] = original.register?.stornoedBy ?? []
      const stornos: any[] = ids.length ? await Invoice.find({ _id: { $in: ids }, orgId }, { status: 1, payments: 1 }).lean().exec() : []
      const payments = named ?? refundOfPart(leftByMethod(original, stornos), Math.round(plan.total * 100))
      assertStornoTender(payments, original, printsReceipt ? c.printer! : null, tillSale, plan.total)
      return { plan, payments }
    }

    const stornoId = newDocumentId()
    let plan: StornoPlan | undefined
    let payments: StornoDoorInput['payments']
    for (let attempt = 0; attempt < 5; attempt++) {
      const ready = await prepared()
      if ('duplicate' in ready) return answer(await settleKeyedDocument(ready.duplicate, hash!, contextOf(ready.duplicate), runStornoSteps))
      const claimed = await claimForStorno(original, stornoId, ready.plan)
      if (claimed) {
        original = claimed
        plan = ready.plan
        payments = ready.payments
        break
      }
      await assertNotPrintedSince(original)
      // ⚠ All of a sale nothing has touched: lost, it is someone else's by now, and it does not go on as "what is left".
      if (!ready.plan.partial) break
      // A part, on a sale that moved since it read it. The other storno may have taken what this one needs, or left
      // the rest, and which is what the next read says. A duplicate of this request is simply that request's.
      const mine = key ? await findKeyedTillDocument(orgId, key) : null
      if (mine) return answer(await settleKeyedDocument(mine, hash!, contextOf(mine), runStornoSteps))
      original = await read()
      const refused = await stornoRefusal(original, { part })
      if (refused) {
        // What refuses it may be its own duplicate, between that one's claim and its insert.
        const own = await ownOnceWritten()
        if (own) return answer(await settleKeyedDocument(own, hash!, contextOf(own), runStornoSteps))
        throw refused
      }
    }
    if (!plan) {
      // A duplicate of the request that won: wait for its storno, then answer as it does.
      if (key) {
        for (let i = 0; i < 40; i++) {
          const winner = await Invoice.findOne({ orgId, clientKey: clientKeyIs(key) }).lean().exec()
          if (winner) return answer(await settleKeyedDocument(winner, hash!, contextOf(winner), runStornoSteps))
          await new Promise(res => setTimeout(res, 100))
        }
      }
      throw new RegisterRefusal(409, { code: 'storno_in_progress', message: 'This sale is already being reversed' })
    }

    let inserted: any
    try {
      // An invoice claimed between `stornoRefusal` and the claim (see `invoicedRefusal`).
      const invoicedMeanwhile = await invoicedRefusal(original)
      if (invoicedMeanwhile) throw invoicedMeanwhile
      const doc = stornoDocument({
        orgId, user, original, reason: input.reason, payments, plan,
        session: tillSale ? registerSessionOf(session) : null, printsReceipt, printsSlip, printer: c.printer ?? null,
      })
      const outcome = await insertRegisterDocument(orgId, { ...doc, _id: stornoId }, key ? { key, hash: hash! } : undefined)
      if ('existing' in outcome) {
        await releaseStornoClaim(original, stornoId)
        return answer(await settleKeyedDocument(outcome.existing, hash!, contextOf(outcome.existing), runStornoSteps))
      }
      inserted = outcome.inserted
    } catch (e) {
      // Every early exit from here on must give the sale back.
      await releaseStornoClaim(original, stornoId)
      throw e
    }
    // #454: the claim's storno exists. Outside the block above: a failed mark must never give the sale back.
    await markStornoWritten(original, stornoId).catch(err => logger.warn({ err, stornoId: String(stornoId) }, 'Could not mark a storno claim as written'))
    return answer(await runStornoSteps({ ...c, printer: printsReceipt || printsSlip ? c.printer : null }, String(inserted._id), inserted))
  } catch (e: any) {
    if (e instanceof RegisterRefusal) return { status: e.statusCode, body: e.body }
    throw e
  }
}

const registerSessionOf = (s: any) => (s ? registerSession(s) : null)

/**
 * The org's settings the till reads: its base currency, whether it may sell below zero, and
 * whether a sale needs a connected printer.
 */
export async function tillSettings(orgId: string): Promise<{ baseCurrency?: string; allowNegativeStock: boolean; requireConnectedDevice: boolean }> {
  const org: any = await Org.findById(orgId, { 'settings.baseCurrency': 1, 'settings.cashRegister': 1 }).lean().exec()
  return {
    baseCurrency: org?.settings?.baseCurrency,
    // FR-21.16: unset means allowed, which is what the till always did.
    allowNegativeStock: org?.settings?.cashRegister?.allowNegativeStock !== false,
    // Unset means required: only an org that turned it off sells with nothing to print on.
    requireConnectedDevice: org?.settings?.cashRegister?.requireConnectedDevice !== false,
  }
}

/**
 * #1266: a session's close runs no Z when the org sells with nothing connected to print on (the printer gate off) and
 * nothing holds its device: that Z is the device's own, printed on the device by hand. The session closes, for its
 * cashier too, and nothing is sent to the device. regal-sf keeps a device row and prints its Z on the device, which is
 * not connected to LGR: every close of its cashiers answered „Няма връзка с фискалното устройство", and the session
 * stayed open. With the gate on, or the device held, the close runs its Z as before. `connected`: the device is held,
 * here or (the close preview) by another pod, to which the close itself is forwarded.
 */
export async function zIsTheDevices(orgId: string, device: unknown, connected: boolean): Promise<boolean> {
  if (!device || connected) return false
  return !(await tillSettings(orgId)).requireConnectedDevice
}

/** The way out of the printer gate. Every refusal of it says so: an org with no printer has no other. */
export const PRINTER_GATE_SWITCH = 'An organization that prints nothing here turns "A sale needs a connected fiscal printer" off in Settings → Organization → Cash register.'

/**
 * No sale without a connected printer (2026-10-31): a sale that prints — every till sale, and a
 * back-office sale that asked its session's device for a receipt — is refused when nothing would
 * print it, unless the org turned the rule off (a demo or test org with no device). Called before
 * anything is written, so a refused sale draws no number and no УНП.
 */
export async function assertPrinterConnected(orgId: string, warehouseId: string, ctx: { printer?: { deviceId?: string } | null } | null): Promise<void> {
  // #1287 (row 67): the till that carries the device, or whose token the request carries, is updating.
  await assertTillNotUpdating(orgId, ctx?.printer?.deviceId)
  if (ctx?.printer) return
  if (!(await tillSettings(orgId)).requireConnectedDevice) return
  const configured = (await getRepos().fiscalDevices.count({ orgId, warehouseId, isActive: true } as any)) > 0
  throw new RegisterRefusal(409, {
    code: 'fiscal_device_not_connected',
    deviceConfigured: configured,
    message: configured
      ? `The fiscal printer is not connected. Connect it before selling. ${PRINTER_GATE_SWITCH}`
      : `No fiscal printer is set up for this warehouse. Set one up and connect it before selling. ${PRINTER_GATE_SWITCH}`,
  })
}
