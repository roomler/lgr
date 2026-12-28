/**
 * #1553, part B: `POST /cash-register/documents/:id/print-receipt`. A person prints the receipt of a till sale nothing was
 * ever sent of. The rules of the sale are the service's (`services/biz/cash-register/print-later.ts`); here is what only a
 * door has: who may, the session, the sale's own device, and who sold it.
 */
import { Invoice, POSSession } from 'db/models'
import { can } from 'services/biz/access/evaluate'
import { createAuditEntry } from 'services/biz/audit-log.service'
import { notByHand } from 'services/biz/cash-register/by-hand'
import { printedByHand } from 'services/biz/cash-register/in-doubt'
import { NO_OPERATOR, atWork, printUnsent, resumeUnsent, sellerOf, withoutReceipt } from 'services/biz/cash-register/print-later'
import { waitsFor } from 'services/biz/cash-register/printer-away'
import { BY_HAND_NOT_ANSWERED, madeWithPrinterAway, notNow } from 'services/biz/cash-register/unsent-sale'
import { RegisterRefusal, SESSION_CLOSING, originOf, type RegisterContext } from 'services/biz/cash-register/register.service'
import { syncOrderForInvoice } from 'services/biz/reservation.service'
import { assertOperatorFor, finishDeadSale, tillContext } from './cash-register-till.js'
import { assertTillNotUpdating } from '../../lib/till-turn.js'

const NOT_WAITING = { code: 'receipt_not_waiting', message: 'There is no receipt to print for this document: it printed, it may have printed, or it was reversed.' }
const SESSION_OVER = {
  code: 'receipt_session_closed',
  message: 'The session of this sale is closed, so its receipt can no longer be printed: it would stand in another day\'s Z report.',
}

const PRINTER_AWAY = { code: 'fiscal_device_not_connected', deviceConfigured: true, message: 'The fiscal printer of this sale is not connected.' }

/** Its invoice was credited, so what the receipt would say was sold has been given back. */
async function creditedByInvoice(orgId: string, doc: any): Promise<boolean> {
  const live = { orgId, status: { $nin: ['voided', 'cancelled'] } }
  const invoices = await Invoice.find({ ...live, 'cashSaleRef.cashSaleId': doc._id }, { _id: 1 }).lean().exec()
  return !!(await Invoice.exists({ ...live, type: 'credit_note', relatedInvoiceId: { $in: [doc._id, ...invoices.map((i: any) => i._id)] } }).exec())
}

/** `noReceiptByHand`: whoever pressed said that the device printed none by hand, asked of a sale made with the printer away (#1712). Prints it, and answers the sale as it stands: printed, or with what the device said. Null: no such sale. Throws `RegisterRefusal`. */
export async function printReceiptLater(orgId: string, user: any, id: string, noReceiptByHand?: boolean): Promise<any | null> {
  const read = (): Promise<any> => Invoice.findOne({ _id: id, orgId, type: 'cash_sale' }).lean().exec()
  let doc = Invoice.base.Types.ObjectId.isValid(id) ? await read() : null
  if (!doc) return null
  const session: any = doc.register?.sessionId ? await POSSession.findOne({ _id: doc.register.sessionId, orgId }).lean().exec() : null
  // The cashier's own drawer, open or not: what is wrong with a closed one is said below. Anybody else decides what
  // happened to money, as at the settle door.
  if (!(session && String(session.cashierId) === String(user.id)) && !can(user, 'cash-sales.settle')) {
    throw new RegisterRefusal(403, { code: 'receipt_not_yours', message: 'Printing the receipt of another session requires manager or admin authorization' })
  }
  if (printedByHand(doc)) throw notByHand('already')
  if (!withoutReceipt(doc) || await creditedByInvoice(orgId, doc)) throw new RegisterRefusal(409, NOT_WAITING)
  if (session?.status !== 'open') throw new RegisterRefusal(409, { ...(session?.status === 'closing_control' ? SESSION_CLOSING : SESSION_OVER) })

  // ⚠ #1712: every press answers it, for the device may have printed one by hand since the last that failed.
  const asked = madeWithPrinterAway(doc)
  if (asked && !noReceiptByHand) throw new RegisterRefusal(409, { ...BY_HAND_NOT_ANSWERED })

  // One whose request died after its print was given up: the rest of its steps first, which print nothing.
  if (doc.register.fiscal.state === 'failed' && !doc.completedAt) {
    if (!atWork(doc)) await finishDeadSale(orgId, user, doc)
    doc = await read()
    if (!doc?.completedAt) throw notNow({ code: 'sale_in_progress', message: 'The sale is still being finished.' })
  }

  const seller = await sellerOf(orgId, doc)
  const deviceNumber = await waitsFor(doc, session.warehouseId)
  const context = async (): Promise<RegisterContext> => ({
    // ⚠ The sale's own device: its УНП names it, and another one's Z is another day's. One that is away with its row in
    // `error`, or held by another process, refuses there in words made for a new sale.
    ...(await tillContext(orgId, seller, session, { needsOperator: false, deviceNumber })
      .catch((e: unknown) => { throw e instanceof RegisterRefusal && e.statusCode === 503 ? new RegisterRefusal(409, { ...PRINTER_AWAY }) : e })),
    // A back-office sale that joined the drawer brings its own work after the dispatch (`cash-register-sale.ts`).
    ...(originOf(doc) === 'backoffice'
      ? { audit: { module: 'invoicing', entityType: 'invoice' }, afterStock: async (d: any) => { await syncOrderForInvoice(orgId, d, seller.id) } }
      : {}),
  })
  // ⚠ Never without a printer, whatever the org's switch: a sale's own retry ends there with no receipt, this one waits.
  const door = async (c: RegisterContext) => {
    await assertTillNotUpdating(orgId, c.printer?.deviceId)
    if (!c.printer) throw new RegisterRefusal(409, { ...PRINTER_AWAY })
    await assertOperatorFor(seller, c.printer).catch((e: unknown) => { throw e instanceof RegisterRefusal ? new RegisterRefusal(409, { ...NO_OPERATOR }) : e })
  }

  let out: { doc: any; ran: boolean }
  if (!doc.completedAt) out = await resumeUnsent(doc, context, door)
  else {
    let c: RegisterContext
    try {
      c = await context()
      await door(c)
    } catch (e) {
      throw e instanceof RegisterRefusal ? notNow(e.body) : e
    }
    out = await printUnsent(c, doc._id)
  }
  const now = out.doc
  if (!out.ran) {
    // The other press of two: the receipt is out, and this one says so without having printed. Or a person said meanwhile
    // that they printed it by hand (#1583), which is not "printed" to whoever pressed.
    if (printedByHand(now)) throw notByHand('already')
    if (now?.register?.fiscal?.state !== 'printed') throw new RegisterRefusal(409, NOT_WAITING)
    return now
  }
  // ⚠ "Printed later" only of one that printed: what failed, or may have printed, is an attempt.
  const isOut = now.register?.fiscal?.state === 'printed'
  createAuditEntry({
    orgId, userId: user.id, operatorCode: user.operatorCode, action: isOut ? 'print_receipt' : 'print_receipt_attempt', module: 'trade', entityType: 'pos_transaction',
    entityId: String(now._id), entityName: now.invoiceNumber, unpNumber: now.register?.unp,
    changes: [{ field: 'fiscal.state', oldValue: doc.register.fiscal.state, newValue: now.register?.fiscal?.state }, ...(asked ? [{ field: 'noReceiptByHand', oldValue: null, newValue: 'yes' }] : [])],
  })
  return now
}
