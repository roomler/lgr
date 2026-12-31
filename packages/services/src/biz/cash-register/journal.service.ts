/**
 * FR-21.12 — the cash-register journal: every cash-register sale and storno, one row shape.
 *
 * What it lists: every `cash_sale` and `cash_storno` document — the till's
 * (`register.origin: 'pos'`), the back office's and the PlusMinus imports' — and the receipt of
 * every payment on an invoice (`payment_receipt`, FR-23): number, УНП, amount and the invoice it paid;
 * and the storno of every refund on a credit note (`payment_storno`): the credit note, and what it cites.
 *
 * Until R4 it also listed the POS rows no document had copied yet. Since R3 every row has its
 * document and `postransactions` is frozen, so the journal reads the documents only (FR-21.27);
 * the server refuses it until that holds (`freeze-check.ts`, FR-21.28). A row's `store` is
 * always `'invoice'` now; the field stays for the UI that still branches on it.
 *
 * The journal is mounted at `/invoicing/cash-sales`, for the till and the back office alike (D-10).
 */
import { Contact, FiscalDevice, Invoice, POSSession, StockMovement, User, Warehouse } from 'db/models'
import { documentDayWindow, BULGARIAN_TIME_ZONE, type DocumentDayWindow } from '../local-day.js'
import { LEASE_MS } from '../hot-path-key.js'
import { numberOfDeviceLeft, slipDevicesOf, type SlipDevice } from './by-hand-device.js'
import { whyNotByHand, mayTakeBackByHand } from './by-hand.js'
import { alsoPrintedCorrectable, cameOutOf, mayHaveOf, mayTakeBack, typedAndReversed } from './own-receipt.js'
import { receiptNumberCited, type CameOutAnswer } from './settle.service.js'
import { moneyMissing, momentTyped, numberUnread, printedByHand, receiptNumberMissing, saleInDoubt } from './in-doubt.js'
import { sameReceipt } from './record-printed.js'
import { madeWithPrinterAway, neverSent } from './unsent-sale.js'
import { atWork, withoutReceipt } from './print-later.js'
import { isPendingNumber } from './pending-number.js'
import { saleLines } from './storno-lines.js'
import { PAYMENT_RECEIPT, PAYMENT_STORNO, TILL_DOCUMENT_TYPES } from './pos-union.js'
import { documentLineAmounts } from 'config/line-amounts'
import { invoicedCashSaleIds, invoicingByCashSale } from '../cash-sale-invoice.service.js'
import { productIdsForList } from '../product-list-filter.js'

export type JournalKind = 'sale' | 'storno' | 'payment' | 'refund'
export type JournalOrigin = 'pos' | 'backoffice' | 'import'
export type JournalStatus = 'completed' | 'partial' | 'stornoed' | 'voided' | 'inDoubt'
/** `takenBack` (#1617): a voided storno whose goods had come back, and were taken back out of stock. */
export type JournalStock = 'moved' | 'takenBack' | 'error' | 'none'

export interface JournalQuery {
  orgId: string
  search?: string
  kind?: JournalKind
  origin?: JournalOrigin
  status?: JournalStatus
  fiscalState?: string
  sessionId?: string
  warehouseId?: string
  cashierId?: string
  contactId?: string
  paymentMethod?: string
  /** Owner, 2026-12-07: the sales with an article on a line that the product search finds (`productIdsForList`). */
  productSearch?: string
  /** Owner, 2026-12-08: the sales with an article of this category on a line (`productIdsForList`). */
  productCategory?: string
  /**
   * #171: sales an invoice was issued for (`yes`), or not (`no`). Only a cash sale held as a
   * document can be invoiced, so `yes` lists no POS row; neither lists a storno.
   */
  invoiced?: 'yes' | 'no'
  /** Calendar dates (`YYYY-MM-DD`) in `timeZone`. */
  dateFrom?: string
  dateTo?: string
  timeZone?: string
  page?: number
  size?: number
  sortBy?: 'date' | 'number' | 'total'
  sortOrder?: 'asc' | 'desc'
}

export interface JournalPayment {
  method: string
  /** What was kept. */
  amount: number
  /** What was handed over, when it differs. */
  tendered?: number
}

export interface JournalRow {
  id: string
  /** Which store the row was read from: always `invoice` since R4 (`pos` until the copy). */
  store: 'invoice' | 'pos'
  number: string
  kind: JournalKind
  origin: JournalOrigin
  status: JournalStatus
  /** The moment of the sale; an imported day carries only its date. */
  date: string
  /** An imported day's documents have no time of day. */
  hasTime: boolean
  currency: string
  subtotal: number
  discountTotal: number
  taxTotal: number
  total: number
  payments: JournalPayment[]
  paymentLabel: string
  contactId?: string
  contactName?: string
  /** For the invoicing journal's "send by email" (FR-10), prefilled like the invoice list's. */
  contactEmail?: string
  sessionId?: string
  sessionNumber?: string
  warehouseId?: string
  warehouseName?: string
  cashierId?: string
  cashierName?: string
  fiscal: {
    isFiscal: boolean
    state?: string
    unp?: string
    receiptNumber?: string
    deviceNumber?: string
    /** #1583: its name, where a person is asked for a slip of that device. */
    deviceName?: string
    printedAt?: string
    /** Its receipt number was typed off the slip by a person, who can correct it until something cites it. */
    numberTyped?: boolean
    /** #1617, on the page: a storno or an invoice cites its number, so nobody corrects or brings one (`receiptNumberCited`). An invoice made before the number carries none, and cites nothing. */
    numberCited?: boolean
    /** #1617: and so were its date and time (`in-doubt.ts#momentTyped`): they are corrected with it. */
    momentTyped?: boolean
    /** A fiscal receipt that stands printed with no number from the device: a person can bring it off the slip. */
    numberMissing?: boolean
    /** #1617: its number could not be read, and its page says so. A storno's too, which nobody can bring one. */
    numberUnread?: boolean
    /** #1583: a person printed its receipt on the device by hand and said so: LGR did not print it. */
    byHand?: boolean
    /** #1608: LGR's own receipt came out after all, beside one by hand or a sale reversed with nothing printed (#1617). Its number, where the device or a person gave one. `correctable`, on the page: a person typed it, or it has none. `said`: what a person who looked answered, and then nothing is asked. `mayTakeBack` (#1632), on the page: "reversed", said of it now, could be undone, for its number is one a person typed. */
    alsoPrinted?: { receiptNumber?: string; at: string; correctable?: boolean; said?: CameOutAnswer; mayTakeBack?: boolean }
    /** #1608: LGR's own receipt may have come out after a person settled the sale: only the device's counter says so. */
    mayHavePrinted?: { receiptNumber?: string; at: string }
    /** #1632: numbers a person typed for LGR's own receipt, said to be reversed since: one typed wrong is taken back. On the document's page. */
    takeBack?: string[]
    /** #1617: a receipt of it came out that it does not stand printed with: its own number is another, or it was given up. `said`: what a person who looked answered. */
    cameOut?: { receiptNumber?: string; at: string; said?: CameOutAnswer }
    /** #1608: a storno or a payment that printed, whose money was left out: one press books it, and nobody looks at the device. */
    moneyMissing?: boolean
    /** #1583: its receipt did not print, so whoever may settle can say that it was printed by hand. */
    failedReceipt?: boolean
    /** #1742, on the page of such a sale made with the printer away: the devices its receipt by hand can be of. More than one: the person says which. */
    slipDevices?: SlipDevice[]
    /** #1751, on the page: the sale has no receipt, and its УНП is of this device, which does not stand in its warehouse any more. */
    numberOf?: SlipDevice
    /** #1553: a sale nothing was ever sent of to the printer: no receipt, and nobody has to look at the device. */
    notSent?: boolean
    /** #1712: it was made while the shop's printer was away, so its receipt may be one by hand: whoever prints it is asked first. */
    printerAway?: boolean
    /** #1712: that it was printed by hand can be taken back. */
    byHandBack?: boolean
    /** #1553: its session is open, so its receipt can be printed: by this cashier, whose session it is, or who may settle. */
    printableBy?: string
  }
  stock: JournalStock
  reference?: string
  /** On a storno: the sale it reverses. On a refund's storno: the receipt it cites. */
  relatedId?: string
  /** On a sale: the stornos that reverse it. On a receipt or a sale a refund cites: those too. */
  stornoedBy?: string[]
  /**
   * #171: on a cash sale held as a document, the invoices issued for it and how far it is invoiced.
   * FR-23: on a payment's receipt, the invoice it paid. On a refund's storno, the credit note.
   */
  invoices?: Array<{ id: string; number: string; status: string }>
  invoicingState?: 'none' | 'partial' | 'full'
}

export interface JournalPage {
  rows: JournalRow[]
  total: number
  page: number
  size: number
  totalPages: number
}

const IMPORT_TAG = 'cash-register-import'
const SALES_ANALYSIS = /^salesAnalysis:/
const oid = (v: unknown) => new Invoice.base.Types.ObjectId(String(v))
const isOid = (v: unknown) => typeof v === 'string' && Invoice.base.Types.ObjectId.isValid(v)
const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Where a document came from, for documents written before `register.origin` existed. */
export function originOf(doc: any): JournalOrigin {
  if (doc.register?.origin) return doc.register.origin
  if ((doc.tags || []).includes(IMPORT_TAG) || SALES_ANALYSIS.test(doc.reference || '')) return 'import'
  return 'backoffice'
}

function windowOf(q: JournalQuery): DocumentDayWindow | null {
  return documentDayWindow(q.dateFrom, q.dateTo, q.timeZone || BULGARIAN_TIME_ZONE)
}

/**
 * A receipt's state. A till sale rung before the receipt became a recorded step carries none:
 * its receipt number says whether it printed. Without that, "Printed" would leave out the
 * whole older history, and "None" would claim it.
 */
function fiscalStateOf(state: string | undefined, receiptNumber: string | undefined): string {
  return state || (receiptNumber ? 'printed' : 'none')
}

function fiscalStateMatch(state: string, stateField: string, receiptField: string): Record<string, any> {
  if (state !== 'printed' && state !== 'none') return { [stateField]: state }
  return { $or: [
    { [stateField]: state },
    { [stateField]: { $exists: false }, [receiptField]: state === 'printed' ? { $nin: [null, ''] } : { $in: [null, ''] } },
  ] }
}

// ── The document side ───────────────────────────────────────────────────────

const KIND_TYPE: Record<JournalKind, string> = { sale: 'cash_sale', storno: 'cash_storno', payment: PAYMENT_RECEIPT, refund: PAYMENT_STORNO }
const kindOf = (doc: any): JournalKind => (doc.type === 'cash_storno' ? 'storno' : doc.type === PAYMENT_RECEIPT ? 'payment' : doc.type === PAYMENT_STORNO ? 'refund' : 'sale')

function documentMatch(q: JournalQuery, invoiced: any[] | null, productIds: string[] | null = null): Record<string, any> | null {
  const and: Record<string, any>[] = [{ orgId: oid(q.orgId) }, { type: { $in: TILL_DOCUMENT_TYPES } }]
  if (q.kind) and.push({ type: KIND_TYPE[q.kind] })
  if (invoiced) and.push({ type: 'cash_sale', _id: q.invoiced === 'yes' ? { $in: invoiced } : { $nin: invoiced } })
  if (q.origin === 'pos') and.push({ 'register.origin': 'pos' })
  if (q.origin === 'import') {
    and.push({ $or: [
      { 'register.origin': 'import' },
      { 'register.origin': { $exists: false }, $or: [{ tags: IMPORT_TAG }, { reference: { $regex: SALES_ANALYSIS } }] },
    ] })
  }
  if (q.origin === 'backoffice') {
    and.push({ $or: [
      { 'register.origin': 'backoffice' },
      { 'register.origin': { $exists: false }, tags: { $ne: IMPORT_TAG }, reference: { $not: SALES_ANALYSIS } },
    ] })
  }
  if (q.status === 'completed') and.push({ status: 'paid', 'register.stornoState': { $nin: ['full', 'partial'] } })
  if (q.status === 'partial') and.push({ 'register.stornoState': 'partial' })
  if (q.status === 'stornoed') and.push({ 'register.stornoState': 'full' })
  if (q.status === 'voided') and.push({ status: 'voided' })
  if (q.fiscalState) and.push(fiscalStateMatch(q.fiscalState, 'register.fiscal.state', 'register.fiscalReceiptNumber'))
  if (q.sessionId) {
    if (!isOid(q.sessionId)) return null
    and.push({ 'register.sessionId': oid(q.sessionId) })
  }
  if (q.cashierId) {
    if (!isOid(q.cashierId)) return null
    and.push({ $or: [{ 'register.cashierId': oid(q.cashierId) }, { 'register.cashierId': { $exists: false }, createdBy: oid(q.cashierId) }] })
  }
  if (q.warehouseId) {
    if (!isOid(q.warehouseId)) return null
    and.push({ $or: [{ 'register.warehouseId': oid(q.warehouseId) }, { 'lines.warehouseId': oid(q.warehouseId) }] })
  }
  if (q.contactId) {
    if (!isOid(q.contactId)) return null
    and.push({ contactId: oid(q.contactId) })
  }
  if (q.paymentMethod) {
    const m = q.paymentMethod
    and.push({ $or: [
      { 'payments.method': m },
      { 'payments.0': { $exists: false }, paymentMethod: m },
      // A cash sale recorded with no payment row and no method was paid in cash at the till.
      ...(m === 'cash' ? [{ 'payments.0': { $exists: false }, paymentMethod: { $in: [null, ''] } }] : []),
    ] })
  }
  if (q.search) {
    const re = { $regex: escapeRegex(q.search.trim()), $options: 'i' }
    and.push({ $or: [{ invoiceNumber: re }, { 'register.unp': re }, { reference: re }] })
  }
  if (productIds) {
    if (!productIds.length) return null
    and.push({ 'lines.productId': { $in: productIds.map(oid) } })
  }
  const w = windowOf(q)
  if (w) and.push({ issueDate: w })
  return { $and: and }
}

// ── Rows ────────────────────────────────────────────────────────────────────

function documentStatus(doc: any): JournalStatus {
  if (doc.status === 'voided') return 'voided'
  if (doc.register?.fiscal?.inDoubt || (saleInDoubt(doc) && !neverSent(doc))) return 'inDoubt'
  if (doc.register?.stornoState === 'full') return 'stornoed'
  if (doc.register?.stornoState === 'partial') return 'partial'
  return 'completed'
}

/** The methods as words, not as keys: "cash on delivery". The journal's page shows them translated. */
function label(payments: JournalPayment[]): string {
  return [...new Set(payments.map(p => p.method.replace(/_/g, ' ')))].join(' + ')
}

/** LGR's receipt beside the number the document has, unless it is the same one: a person who corrects it answers the question. */
function secondReceipt(key: 'alsoPrinted' | 'mayHavePrinted', its: any, number: string | undefined) {
  if (!its || sameReceipt(its.receiptNumber, number)) return {}
  return { [key]: { ...(its.receiptNumber ? { receiptNumber: its.receiptNumber as string } : {}), at: new Date(its.at).toISOString(), ...(its.said ? { said: its.said.answer as CameOutAnswer } : {}) } }
}

/** The same of any document, with what a person who looked said of it (#1617). */
function cameOut(doc: any): Pick<JournalRow['fiscal'], 'cameOut'> {
  const its = cameOutOf(doc)
  if (!its) return {}
  return { cameOut: { ...(its.receiptNumber ? { receiptNumber: its.receiptNumber } : {}), at: new Date(its.at).toISOString(), ...(its.said ? { said: its.said.answer } : {}) } }
}

/**
 * The voided stornos among these whose returned goods were all taken back (`storno-goods.ts`), by whoever took them: a movement of
 * theirs stands on record all the same, beside the one that reversed it, and it read as stock that moved (#1617).
 */
async function goodsTakenBack(orgId: string, docs: any[]): Promise<Set<string>> {
  const voided = docs.filter(d => d?.type === 'cash_storno' && d.status === 'voided')
  if (!voided.length) return new Set()
  const movements: any[] = await StockMovement.find({
    orgId: oid(orgId), type: 'return', invoiceId: { $in: voided.map(d => d._id) },
  }, { invoiceId: 1, reversedBy: 1 }).lean().exec()
  return new Set(voided.filter((d) => {
    const its = movements.filter(m => String(m.invoiceId) === String(d._id))
    return its.length > 0 && its.every(m => m.reversedBy)
  }).map(d => String(d._id)))
}

function fromDocument(doc: any, moved: Set<string>, takenBack: Set<string>): JournalRow {
  const reg = doc.register || {}
  const origin = originOf(doc)
  const payments: JournalPayment[] = (doc.payments || []).length
    ? doc.payments.map((p: any) => ({ method: p.method, amount: round2(p.amount), ...(p.tendered !== undefined ? { tendered: round2(p.tendered) } : {}) }))
    // A document recorded without payment rows: its header method, or cash at the till.
    : doc.status === 'paid' ? [{ method: doc.paymentMethod || 'cash', amount: round2(doc.total) }] : []
  const id = String(doc._id)
  return {
    id,
    store: 'invoice',
    number: isPendingNumber(doc.invoiceNumber) ? '' : doc.invoiceNumber,
    kind: kindOf(doc),
    origin,
    status: documentStatus(doc),
    date: new Date(doc.issueDate || doc.createdAt).toISOString(),
    hasTime: origin === 'pos',
    currency: doc.currency || 'EUR',
    subtotal: round2(doc.subtotal),
    discountTotal: round2(doc.discountTotal),
    taxTotal: round2(doc.taxTotal),
    total: round2(doc.total),
    payments,
    paymentLabel: label(payments),
    ...(doc.contactId ? { contactId: String(doc.contactId) } : {}),
    ...(reg.sessionId ? { sessionId: String(reg.sessionId) } : {}),
    ...(reg.warehouseId || doc.lines?.find((l: any) => l.warehouseId)?.warehouseId
      ? { warehouseId: String(reg.warehouseId || doc.lines.find((l: any) => l.warehouseId).warehouseId) }
      : {}),
    cashierId: String(reg.cashierId || doc.createdBy),
    fiscal: {
      isFiscal: !!reg.isFiscal,
      state: fiscalStateOf(reg.fiscal?.state, reg.fiscalReceiptNumber),
      ...(reg.unp ? { unp: reg.unp } : {}),
      // One a person has to settle has the counter's number at best, which may be another receipt's (#1608).
      ...(reg.fiscalReceiptNumber && !receiptNumberMissing(doc) && (!reg.fiscal?.inDoubt || moneyMissing(doc)) ? { receiptNumber: reg.fiscalReceiptNumber } : {}),
      ...(reg.fiscalDeviceNumber ? { deviceNumber: reg.fiscalDeviceNumber } : {}),
      ...(reg.printedAt ? { printedAt: new Date(reg.printedAt).toISOString() } : {}),
      ...(reg.fiscal?.inDoubt || (saleInDoubt(doc) && !neverSent(doc)) ? { inDoubt: true } : {}),
      ...(moneyMissing(doc) ? { moneyMissing: true } : {}),
      // #1553: proved, so nobody is asked: no receipt, nothing was sent.
      ...(withoutReceipt(doc) && !atWork(doc) ? { notSent: true, ...(madeWithPrinterAway(doc) ? { printerAway: true } : {}) } : {}),
      ...(momentTyped(doc) ? { momentTyped: true } : {}),
      ...(reg.settled?.receiptNumber ? { numberTyped: true } : {}),
      ...(receiptNumberMissing(doc) ? { numberMissing: true } : {}),
      ...(numberUnread(doc) ? { numberUnread: true } : {}),
      ...(printedByHand(doc) ? { byHand: true, ...(mayTakeBackByHand(doc) ? { byHandBack: true } : {}) } : {}),
      // The same number is the same slip: whoever typed it had LGR's own in hand.
      ...secondReceipt('alsoPrinted', reg.settled?.alsoPrinted, reg.settled?.receiptNumber),
      ...secondReceipt('mayHavePrinted', mayHaveOf(doc), reg.settled?.receiptNumber),
      ...cameOut(doc),
      ...(whyNotByHand(doc) === null ? { failedReceipt: true } : {}),
    },
    stock: takenBack.has(id) ? 'takenBack' : reg.stockError ? 'error' : moved.has(id) || reg.movementId ? 'moved' : 'none',
    ...(doc.reference ? { reference: doc.reference } : {}),
    ...((doc.type === 'cash_storno' || doc.type === PAYMENT_STORNO) && (reg.storno?.originalId || doc.relatedInvoiceId)
      ? { relatedId: String(reg.storno?.originalId || doc.relatedInvoiceId) }
      : {}),
    ...(reg.stornoedBy?.length || reg.refundClaims?.length
      ? { stornoedBy: [...new Set([...(reg.stornoedBy ?? []), ...(reg.refundClaims ?? []).map((c: any) => c.stornoId)].map(String))] }
      : {}),
    ...(doc.type === PAYMENT_RECEIPT
      ? { invoices: [{ id: String(reg.paidInvoiceId), number: reg.paidInvoiceNumber || '', status: 'paid' }], invoicingState: 'full' as const }
      : {}),
    ...(doc.type === PAYMENT_STORNO
      ? { invoices: [{ id: String(reg.refundOf), number: reg.refundOfNumber || '', status: 'paid' }], invoicingState: 'full' as const }
      : {}),
  }
}

/** Names for the ids the rows carry, batched. */
async function hydrate(orgId: string, rows: JournalRow[]): Promise<void> {
  const ids = (k: keyof JournalRow) => [...new Set(rows.map(r => r[k]).filter(Boolean).map(String))].filter(isOid).map(oid)
  // Its page asks for a slip of that device: one by hand, or LGR's own (#1617).
  const ofItsDevice = (r: JournalRow) => !!(r.fiscal.failedReceipt || r.fiscal.byHand || r.fiscal.alsoPrinted || r.fiscal.mayHavePrinted)
  const slipOf = rows.filter(r => r.fiscal.deviceNumber && ofItsDevice(r)).map(r => r.fiscal.deviceNumber!)
  const [contacts, users, warehouses, sessions, devices] = await Promise.all([
    Contact.find({ _id: { $in: ids('contactId') }, orgId: oid(orgId) }, { companyName: 1, firstName: 1, lastName: 1, email: 1 }).lean().exec(),
    User.find({ _id: { $in: ids('cashierId') }, orgId: oid(orgId) }, { firstName: 1, lastName: 1, username: 1 }).lean().exec(),
    Warehouse.find({ _id: { $in: ids('warehouseId') }, orgId: oid(orgId) }, { name: 1 }).lean().exec(),
    POSSession.find({ _id: { $in: ids('sessionId') }, orgId: oid(orgId) }, { sessionNumber: 1, status: 1, cashierId: 1 }).lean().exec(),
    slipOf.length ? FiscalDevice.find({ orgId: oid(orgId), deviceNumber: { $in: slipOf } }, { name: 1, deviceNumber: 1 }).lean().exec() : [],
  ])
  const name = (list: any[], f: (x: any) => string) => new Map(list.map((x: any) => [String(x._id), f(x)]))
  const contactName = name(contacts, c => c.companyName || `${c.firstName || ''} ${c.lastName || ''}`.trim())
  const contactEmail = name(contacts, c => c.email || '')
  const userName = name(users, u => `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.username || '')
  const warehouseName = name(warehouses, w => w.name || '')
  const sessionNumber = name(sessions, s => s.sessionNumber || '')
  const openTill = name(sessions.filter((s: any) => s.status === 'open'), s => String(s.cashierId))
  const deviceName = new Map<unknown, string>(devices.map((d: any) => [d.deviceNumber, d.name]))
  for (const r of rows) {
    if (ofItsDevice(r) && deviceName.get(r.fiscal.deviceNumber)) r.fiscal.deviceName = deviceName.get(r.fiscal.deviceNumber)
    if (r.contactId) {
      r.contactName = contactName.get(r.contactId) || ''
      if (contactEmail.get(r.contactId)) r.contactEmail = contactEmail.get(r.contactId)
    }
    if (r.cashierId) r.cashierName = userName.get(r.cashierId) || ''
    if (r.warehouseId) r.warehouseName = warehouseName.get(r.warehouseId) || ''
    if (r.sessionId) r.sessionNumber = sessionNumber.get(r.sessionId) || ''
    if (r.fiscal.notSent && r.sessionId && openTill.has(r.sessionId)) r.fiscal.printableBy = openTill.get(r.sessionId)
  }

  // #171: the invoices issued for a cash sale, read back from them (the link lives only on them).
  const cashSales = rows.filter(r => r.store === 'invoice' && r.kind === 'sale')
  if (cashSales.length) {
    const invoicing = await invoicingByCashSale(orgId, cashSales.map(r => r.id))
    for (const r of cashSales) {
      const inv = invoicing.get(r.id)
      r.invoices = inv?.invoices || []
      r.invoicingState = inv?.state || 'none'
    }
  }
}

// ── The page ────────────────────────────────────────────────────────────────

/** One page of the journal, sorted and paged by the database. */
export async function listJournal(q: JournalQuery): Promise<JournalPage> {
  const page = Math.max(0, Number(q.page) || 0)
  // The grid's "All" is `size=0`: as many as one page may hold.
  const requested = q.size === undefined ? 25 : Number(q.size)
  const size = !Number.isFinite(requested) || requested <= 0 ? 500 : Math.min(500, Math.floor(requested))
  const dir = q.sortOrder === 'asc' ? 1 : -1
  const by = q.sortBy || 'date'

  const invoiced = q.invoiced === 'yes' || q.invoiced === 'no' ? await invoicedCashSaleIds(q.orgId) : null
  const productIds = await productIdsForList(q.orgId, { productSearch: q.productSearch, productCategory: q.productCategory })
  const docMatch = documentMatch(q, invoiced, productIds)
  const docSort: Record<string, 1 | -1> = by === 'number' ? { invoiceNumber: dir, _id: dir } : by === 'total' ? { total: dir, _id: dir } : { issueDate: dir, createdAt: dir, _id: dir }

  const [docs, total] = await Promise.all([
    docMatch ? Invoice.find(docMatch).sort(docSort).skip(page * size).limit(size).lean().exec() : Promise.resolve([]),
    docMatch ? Invoice.countDocuments(docMatch).exec() : Promise.resolve(0),
  ])

  const movedIds = new Set(
    (await StockMovement.distinct('invoiceId', { orgId: oid(q.orgId), invoiceId: { $in: (docs as any[]).map(d => d._id) } }).exec())
      .map(String),
  )
  const takenBack = await goodsTakenBack(q.orgId, docs)
  const rows = (docs as any[]).map(d => fromDocument(d, movedIds, takenBack))
  await hydrate(q.orgId, rows)
  return { rows, total, page, size, totalPages: Math.ceil(total / size) }
}

export interface JournalLine {
  productId?: string
  description: string
  quantity: number
  unit?: string
  unitPrice: number
  discount: number
  taxRate: number
  taxAmount: number
  /** Gross. */
  lineTotal: number
  warehouseId?: string
  /** A line no product matched (an imported free-text line): it counts, and moves no stock. */
  unmatched: boolean
  /** On a sale, what a storno names it by (R3). */
  lineId?: string
  /** On a sale: what its stornos took back, and what is left to return. */
  returned?: number
  left?: number
  /** On a sale: what the whole line is worth to a storno, in cents, and what its stornos took. What a part gives back is read off these. */
  value?: number
  taken?: number
}

export interface JournalDocument {
  row: JournalRow
  lines: JournalLine[]
  notes?: string
  /** The storno chain, both ways. */
  related: JournalRow[]
  movements: { id: string; number: string; type: string; status: string }[]
  session?: { id: string; number: string; status: string; journalEntryId?: string }
}

/** One journal entry in full: its lines, its storno chain, its stock and its session. */
export async function getJournalDocument(orgId: string, id: string): Promise<JournalDocument | null> {
  if (!isOid(id)) return null
  const doc: any = await Invoice.findOne({ _id: oid(id), orgId: oid(orgId), type: { $in: TILL_DOCUMENT_TYPES } }).lean().exec()
  if (!doc) return null

  const moved = new Set((await StockMovement.distinct('invoiceId', { orgId: oid(orgId), invoiceId: doc._id }).exec()).map(String))
  const journalRow = fromDocument(doc, moved, await goodsTakenBack(orgId, [doc]))
  if (journalRow.fiscal.alsoPrinted && await alsoPrintedCorrectable(doc)) journalRow.fiscal.alsoPrinted.correctable = true
  if (journalRow.fiscal.alsoPrinted && await mayTakeBack(doc)) journalRow.fiscal.alsoPrinted.mayTakeBack = true
  const typedWrong = await typedAndReversed(doc)
  if (typedWrong.length) journalRow.fiscal.takeBack = typedWrong
  if ((journalRow.fiscal.numberTyped || journalRow.fiscal.numberMissing) && await receiptNumberCited(doc)) journalRow.fiscal.numberCited = true
  const slipDevices = journalRow.fiscal.failedReceipt ? await slipDevicesOf(doc) : null
  if (slipDevices?.length) journalRow.fiscal.slipDevices = slipDevices
  const numberOf = journalRow.fiscal.failedReceipt && journalRow.fiscal.notSent ? await numberOfDeviceLeft(doc) : null
  if (numberOf) journalRow.fiscal.numberOf = numberOf
  const budget = doc.type === 'cash_sale' ? new Map(saleLines(doc).map(l => [l.index, l])) : null
  const lines: JournalLine[] = (doc.lines || []).map((l: any, i: number) => {
    const b = budget?.get(i)
    // At full precision: the page rounds them as it shows them (#1368), as every print does.
    const money = documentLineAmounts(l, doc)
    return {
      ...(l.productId ? { productId: String(l.productId) } : {}),
      description: l.description, quantity: l.quantity, unit: l.unit, unitPrice: l.unitPrice,
      discount: l.discount || 0, taxRate: l.taxRate || 0, taxAmount: money.tax, lineTotal: money.gross,
      ...(l.warehouseId ? { warehouseId: String(l.warehouseId) } : {}),
      unmatched: !l.productId,
      ...(b ? { lineId: b.key, returned: b.returned / 1000, left: b.left / 1000, value: b.value, taken: b.taken } : {}),
    }
  })

  // The storno chain: the sale a storno reverses, and the stornos of a sale.
  const relatedIds = [journalRow.relatedId, ...(journalRow.stornoedBy || [])].filter(Boolean) as string[]
  const relatedDocs: any[] = relatedIds.length
    ? await Invoice.find({ _id: { $in: relatedIds.map(oid) }, orgId: oid(orgId), type: { $in: TILL_DOCUMENT_TYPES } }).lean().exec()
    : []
  const related = relatedDocs.map(d => fromDocument(d, new Set(), new Set()))
  // ⚠ A claim whose storno was never written reversed nothing, and past a lease nothing is coming. Read as
  // stornoed its page offers no storno, and only a press releases one on a sale whose session has closed
  // (`releaseOrphanClaims`): nobody could have left that state. A GET writes nothing, so it only says so.
  const isOrphan = (id: string) => {
    if (relatedDocs.some(d => String(d._id) === id)) return false
    const at = (doc.register?.stornoClaims ?? []).find((c: any) => String(c.stornoId) === id)?.at ?? doc.register?.cancelledAt
    return !!at && new Date(at).getTime() < Date.now() - LEASE_MS
  }
  if ((journalRow.status === 'stornoed' || journalRow.status === 'partial') && journalRow.stornoedBy?.some(isOrphan)) {
    if (!relatedDocs.length) journalRow.status = 'completed'
    // Lines that claim held read as returned, and a press takes them back; the sale is not all back while it reads so.
    else if ((doc.register?.stornoClaims ?? []).length) journalRow.status = 'partial'
  }

  const movementFilter = { orgId: oid(orgId), $or: [{ invoiceId: doc._id }, ...(doc.register?.movementId ? [{ _id: doc.register.movementId }] : [])] }
  const movements = (await StockMovement.find(movementFilter, { movementNumber: 1, type: 1, status: 1 }).lean().exec())
    .map((m: any) => ({ id: String(m._id), number: m.movementNumber, type: m.type, status: m.status }))

  let session: JournalDocument['session']
  if (journalRow.sessionId) {
    const s: any = await POSSession.findOne({ _id: oid(journalRow.sessionId), orgId: oid(orgId) }, { sessionNumber: 1, status: 1, journalEntryId: 1 }).lean().exec()
    if (s) session = { id: String(s._id), number: s.sessionNumber, status: s.status, ...(s.journalEntryId ? { journalEntryId: String(s.journalEntryId) } : {}) }
  }

  await hydrate(orgId, [journalRow, ...related])
  return { row: journalRow, lines, ...(doc?.notes ? { notes: doc.notes } : {}), related, movements, ...(session ? { session } : {}) }
}
