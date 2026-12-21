import { lineKeyOf } from 'config/deliveries'
import { Contact, Delivery, DeliveryCertificate, Invoice } from 'db/models'
import { mongoose } from 'db/connection'
import { sourceDocLabel } from 'reporting/companion-doc.i18n'
import { personNameOf } from '../creator-name.js'
import { listContactId } from '../list-contact-filter.js'
import { endOfDate } from '../local-day.js'
import { buildSearchFilter } from '../search.utils.js'

/**
 * FR-35: what the delivery routes read (`api/src/invoicing/controllers/delivery.controller.ts`): the list, one delivery,
 * a document's certificates, and what a PPP or a CERT prints. The writes are `delivery.service.ts`'s.
 */

const isId = (id: unknown) => mongoose.isValidObjectId(id)
const PAGE_MAX = 500

const nameOfContact = (c: any): string => c ? (c.companyName || [c.firstName, c.lastName].filter(Boolean).join(' ')) : ''

async function contactNames(orgId: string, ids: unknown[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter(Boolean).map(String))]
  if (!unique.length) return new Map()
  const rows: any[] = await Contact.find({ orgId, _id: { $in: unique } }, { companyName: 1, firstName: 1, lastName: 1 }).lean().exec()
  return new Map(rows.map(c => [String(c._id), nameOfContact(c)]))
}

/** Contacts of the org whose name a search finds. */
async function contactIdsFor(orgId: string, q: string): Promise<unknown[]> {
  const filter = buildSearchFilter(q, ['companyName', 'firstName', 'lastName'], {
    lowered: { companyName: 'companyNameLower', firstName: 'firstNameLower', lastName: 'lastNameLower' },
  })
  if (!Object.keys(filter).length) return []
  const rows: any[] = await Contact.find({ orgId, ...filter }, { _id: 1 }).limit(1000).lean().exec()
  return rows.map(c => c._id)
}

async function certificateNumbers(orgId: string, ids: unknown[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter(Boolean).map(String))]
  if (!unique.length) return new Map()
  const rows: any[] = await DeliveryCertificate.find({ orgId, _id: { $in: unique } }, { number: 1 }).lean().exec()
  return new Map(rows.map(c => [String(c._id), c.number]))
}

export interface DeliveryListQuery {
  invoiceId?: string
  contactId?: string
  status?: string
  startDate?: string
  endDate?: string
  q?: string
  search?: string
  page?: string | number
  size?: string | number
  pageSize?: string | number
}

/** `GET /deliveries`: newest first, each with its customer's name and its active certificate's number. */
export async function listDeliveries(orgId: string, query: DeliveryListQuery): Promise<{ deliveries: any[]; total: number; page: number; pageSize: number; truncated?: true }> {
  // FR-30.8: "All" (`size <= 0`, as the grids send it) is the first PAGE_MAX rows, and an answer cut there says so
  // (`truncated`): the grid then falls back to its largest page. It read as 50 rows under "All".
  const asked = query.size ?? query.pageSize
  const all = asked !== undefined && String(asked).trim() !== '' && Number(asked) <= 0
  const page = all ? 1 : Math.max(1, Math.floor(Number(query.page) || 1))
  const size = all ? PAGE_MAX : Math.min(PAGE_MAX, Math.max(1, Math.floor(Number(asked) || 50)))
  const filter: Record<string, any> = { orgId }
  if (query.invoiceId) {
    if (!isId(query.invoiceId)) return { deliveries: [], total: 0, page, pageSize: size }
    filter.invoiceId = query.invoiceId
  }
  const contactId = listContactId(query.contactId)
  if (contactId) filter.contactId = contactId
  if (query.status === 'active' || query.status === 'storno') filter.status = query.status
  if (query.startDate || query.endDate) {
    filter.date = {}
    if (query.startDate) filter.date.$gte = new Date(`${String(query.startDate).slice(0, 10)}T00:00:00.000Z`)
    if (query.endDate) filter.date.$lte = endOfDate(String(query.endDate))
  }
  const q = String(query.q ?? query.search ?? '').trim()
  if (q) {
    const own = buildSearchFilter(q, ['number', 'pppNumber', 'invoiceNumber', 'receivedBy'])
    const contacts = await contactIdsFor(orgId, q)
    const either = [own, ...(contacts.length ? [{ contactId: { $in: contacts } }] : [])].filter(f => Object.keys(f).length)
    if (either.length) filter.$or = either
  }
  const [rows, total]: [any[], number] = await Promise.all([
    Delivery.find(filter).sort({ date: -1, number: -1 }).skip((page - 1) * size).limit(size).lean().exec(),
    Delivery.countDocuments(filter).exec(),
  ])
  const [names, certs] = await Promise.all([contactNames(orgId, rows.map(r => r.contactId)), certificateNumbers(orgId, rows.map(r => r.certificateId))])
  return {
    deliveries: rows.map(r => ({
      ...r,
      contactName: r.contactId ? names.get(String(r.contactId)) ?? '' : '',
      certificateNumber: r.certificateId ? certs.get(String(r.certificateId)) ?? null : null,
    })),
    total,
    page,
    pageSize: size,
    ...(all && total > size ? { truncated: true as const } : {}),
  }
}

/** `GET /deliveries/:id`: the delivery, its document's number and type, and its active certificate. Null: not this org's. */
export async function deliveryDetail(orgId: string, id: string): Promise<Record<string, unknown> | null> {
  if (!isId(id)) return null
  const delivery: any = await Delivery.findOne({ _id: id, orgId }).lean().exec()
  if (!delivery) return null
  const [invoice, certificate, names] = await Promise.all([
    Invoice.findOne({ _id: delivery.invoiceId, orgId }, { invoiceNumber: 1, type: 1, status: 1, issueDate: 1, contactId: 1 }).lean().exec(),
    delivery.certificateId ? DeliveryCertificate.findOne({ _id: delivery.certificateId, orgId }).lean().exec() : null,
    contactNames(orgId, [delivery.contactId]),
  ])
  return { delivery: { ...delivery, contactName: names.get(String(delivery.contactId)) ?? '' }, invoice, certificate }
}

/** `GET /delivery-certificates`: a document's (or the org's latest) certificates, each with its deliveries' numbers. */
export async function listCertificates(orgId: string, query: { invoiceId?: string; status?: string }): Promise<{ certificates: any[] }> {
  const filter: Record<string, any> = { orgId }
  if (query.invoiceId) {
    if (!isId(query.invoiceId)) return { certificates: [] }
    filter.invoiceId = query.invoiceId
  }
  if (query.status === 'active' || query.status === 'storno') filter.status = query.status
  const rows: any[] = await DeliveryCertificate.find(filter).sort({ date: -1, number: -1 }).limit(PAGE_MAX).lean().exec()
  const ids = [...new Set(rows.flatMap(r => (r.deliveryIds || []).map(String)))]
  const dels: any[] = ids.length ? await Delivery.find({ orgId, _id: { $in: ids } }, { number: 1, pppNumber: 1 }).lean().exec() : []
  const byId = new Map(dels.map(d => [String(d._id), d]))
  return {
    certificates: rows.map(r => ({
      ...r,
      deliveries: (r.deliveryIds || []).map((d: unknown) => {
        const one = byId.get(String(d))
        return { _id: d, number: one?.number ?? null, pppNumber: one?.pppNumber ?? null }
      }),
    })),
  }
}

/** What a companion print of a delivery or a certificate takes over from its document (`buildCompanionData`'s `over`). */
export interface CompanionPrintSource {
  invoice: any
  kind: 'ppprotocol' | 'certificate'
  number: string
  over: {
    date: Date
    lines: Array<{ name: string; unit: string; quantity: number }>
    sourceDocs: Array<{ label: string; number: string; date: Date }>
    additionalInfo?: string
    preparedBy?: string
    receivedBy?: string
  }
}

/** Who made it, by the name they carry now; a migrated one keeps the document's signer. */
async function madeBy(orgId: string, doc: any): Promise<{ preparedBy?: string }> {
  if (!doc.createdBy || doc.migrated) return {}
  const name = await personNameOf(orgId, doc.createdBy)
  return name ? { preparedBy: name } : {}
}

const documentRef = (invoice: any, locale: string) => ({ label: sourceDocLabel(invoice.type, locale), number: invoice.invoiceNumber, date: invoice.issueDate })

/** A delivery's PPP: its own lines and quantities, never the document's. Null: not this org's. */
export async function deliveryPrintSource(orgId: string, id: string, locale: string): Promise<CompanionPrintSource | null> {
  if (!isId(id)) return null
  const delivery: any = await Delivery.findOne({ _id: id, orgId }).lean().exec()
  const invoice: any = delivery ? await Invoice.findOne({ _id: delivery.invoiceId, orgId }).lean().exec() : null
  if (!delivery || !invoice) return null
  return {
    invoice,
    kind: 'ppprotocol',
    number: delivery.pppNumber,
    over: {
      date: delivery.date,
      lines: (delivery.lines || []).map((l: any) => ({ name: l.name, unit: l.unit || '', quantity: Number(l.quantity || 0) })),
      sourceDocs: [documentRef(invoice, locale)],
      additionalInfo: delivery.note || '',
      receivedBy: delivery.receivedBy || '',
      ...(await madeBy(orgId, delivery)),
    },
  }
}

/**
 * R7: the old print of a delivered document's companion (`GET invoicing/export/:id?doc=ppprotocol|certificate`) under
 * the number the document carries. When a delivery keeps that PPP (or a certificate that CERT), the print is that
 * delivery's (certificate's): its own lines and quantities, as `GET invoicing/deliveries/:id/print` prints them, never
 * the document's lines as they are now. Null: no delivery or certificate keeps it (the document was not migrated yet),
 * and the old print prints it as before.
 */
export async function legacyCompanionSource(orgId: string, invoiceId: unknown, kind: 'ppprotocol' | 'certificate', number: string, locale: string): Promise<CompanionPrintSource | null> {
  if (kind === 'ppprotocol') {
    const d: any = await Delivery.findOne({ orgId, invoiceId, pppNumber: number }, { _id: 1 }).lean().exec()
    return d ? deliveryPrintSource(orgId, String(d._id), locale) : null
  }
  const c: any = await DeliveryCertificate.findOne({ orgId, invoiceId, number }, { _id: 1 }).lean().exec()
  return c ? certificatePrintSource(orgId, String(c._id), locale) : null
}

/**
 * A certificate's CERT: the union of its deliveries' lines, one row per document line in the document's order, their
 * quantities added; it names the document and each delivery's protocol. Null: not this org's.
 */
export async function certificatePrintSource(orgId: string, id: string, locale: string): Promise<CompanionPrintSource | null> {
  if (!isId(id)) return null
  const cert: any = await DeliveryCertificate.findOne({ _id: id, orgId }).lean().exec()
  if (!cert) return null
  const [invoice, deliveries]: [any, any[]] = await Promise.all([
    Invoice.findOne({ _id: cert.invoiceId, orgId }).lean().exec(),
    Delivery.find({ orgId, _id: { $in: cert.deliveryIds || [] } }).sort({ date: 1, number: 1 }).lean().exec(),
  ])
  if (!invoice) return null
  const union = new Map<string, { name: string; unit: string; quantity: number }>()
  for (const d of deliveries) {
    for (const l of d.lines || []) {
      const row = union.get(l.lineId) ?? { name: l.name, unit: l.unit || '', quantity: 0 }
      row.quantity += Number(l.quantity || 0)
      union.set(l.lineId, row)
    }
  }
  const order = new Map<string, number>((invoice.lines || []).map((l: any, i: number) => [lineKeyOf(l, i), i]))
  const lines = [...union.entries()].sort((a, b) => (order.get(a[0]) ?? 1e9) - (order.get(b[0]) ?? 1e9)).map(([, l]) => l)
  return {
    invoice,
    kind: 'certificate',
    number: cert.number,
    over: {
      date: cert.date,
      lines,
      sourceDocs: [documentRef(invoice, locale), ...deliveries.map(d => ({ label: sourceDocLabel('ppprotocol', locale), number: d.pppNumber, date: d.date }))],
      ...(await madeBy(orgId, cert)),
    },
  }
}
