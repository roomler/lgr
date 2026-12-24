import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { orgYearNow, createTestContact, createTestInvoice, createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { Delivery, DeliveryCertificate, Identity, Invoice, Org, OrgHome, Role, Sequence, StockMovement, User } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { sessionFor } from 'services/biz/auth.service'
import { forgetMember, forgetRole } from 'services/biz/access/live'
import { keepDeliveredLineIds, voidUnfinished } from 'config/deliveries'
import { adoptLegacyCompanions } from 'services/biz/deliveries/delivery.service'
import { deliveriesFromCompanionNumbers } from 'migrations/migrations/0034-deliveries-from-companion-numbers'

/**
 * FR-35: deliveries of a sales document (DEL, each with its one PPP), and the certificates (CERT) over them.
 *
 * What the spec's "Done when" asks of the backend: create, partial, over-delivery refused, storno frees quantities,
 * a certificate over several, tenancy, home writes, the migration idempotent. Prints are asked for as Excel: the same
 * route as the PDF, with no browser to launch. NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const sign = (claims: object): Promise<string> => (signer as any).decorator.jwt.sign(claims)
const YEAR = orgYearNow() // the org's year, never the server's (#1442)
const del = (n: number) => `DEL-${YEAR}-${String(n).padStart(5, '0')}`
const ppp = (n: number) => `PPP-${YEAR}-${String(n).padStart(5, '0')}`
const cert = (n: number) => `CERT-${YEAR}-${String(n).padStart(5, '0')}`

let app: Elysia
let passwordHash: string

beforeAll(async () => {
  await setupTestDB()
  passwordHash = await Bun.password.hash('test123')
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  forgetAllHomes()
  await clearCollections()
}, 30_000)

async function member(org: any, role: string) {
  const email = `${role}-${Math.random().toString(36).slice(2, 8)}@deliveries.test`
  const identity = await Identity.create({ email, firstName: 'F', lastName: role, isActive: true, passwordSetBy: 'self', password: passwordHash } as any)
  const user = await createTestUser(org._id, { role, email, identityId: identity._id } as any)
  return { user, token: await sign(await sessionFor(user, identity)) }
}

const line = (description: string, quantity: number) => ({
  description, quantity, unit: 'pcs', unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 2 * quantity, lineTotal: 12 * quantity,
})

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const contact = await createTestContact(org._id)
  const admin = await member(org, 'admin')

  async function call(method: string, path: string, body?: any, token: string = admin.token, inOrg: string = orgId) {
    const res = await app.handle(new Request(`http://localhost/api/org/${inOrg}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }))
    const type = res.headers.get('content-type') || ''
    return {
      status: res.status,
      number: res.headers.get('x-document-number') ? decodeURIComponent(res.headers.get('x-document-number')!) : null,
      json: type.includes('json') ? await res.json().catch(() => null) as any : null,
    }
  }
  /** An issued invoice of two lines: 10 bolts and 4 nuts, paid by bank transfer. */
  const invoice = (overrides: Record<string, unknown> = {}) =>
    createTestInvoice(org._id, contact._id, {
      status: 'sent', paymentMethod: 'bank_transfer', lines: [line('Bolt M8', 10), line('Nut M8', 4)], ...overrides,
    } as any)
  const lineIds = async (id: unknown): Promise<string[]> =>
    ((await Invoice.findById(id).lean().exec()) as any).lines.map((l: any) => String(l._id))
  const stored = async (id: unknown) => {
    const d: any = await Invoice.findById(id).lean().exec()
    return { status: d?.deliveryStatus ?? null, deliveries: d?.deliveryCount ?? null, certificates: d?.certificateCount ?? null }
  }
  const drawn = async (prefix: string) =>
    ((await Sequence.findOne({ orgId, prefix, year: YEAR }).lean().exec()) as any)?.lastNumber ?? 0
  const deliver = (invoiceId: unknown, lines: Array<[string, number]>, extra: Record<string, unknown> = {}, token?: string) =>
    call('POST', '/invoicing/deliveries', { invoiceId: String(invoiceId), lines: lines.map(([lineId, quantity]) => ({ lineId, quantity })), ...extra }, token)

  return { org, orgId, contact, admin, call, invoice, lineIds, stored, drawn, deliver }
}

describe('a delivery and its protocol', () => {
  it('a full delivery issues DEL and PPP together, keeps the lines it hands over, and marks the document delivered', async () => {
    const w = await world()
    const inv = await w.invoice()
    const [bolt, nut] = await w.lineIds(inv._id)

    const res = await w.deliver(inv._id, [[bolt!, 10], [nut!, 4]], { receivedBy: 'Ivan Petrov', note: 'At the gate' })

    expect(res.status).toBe(200)
    expect([res.json.delivery.number, res.json.delivery.pppNumber, res.json.delivery.status]).toEqual([del(1), ppp(1), 'active'])
    expect(res.json.delivery.lines.map((l: any) => [l.name, l.quantity])).toEqual([['Bolt M8', 10], ['Nut M8', 4]])
    expect(res.json.certificate).toBeNull()
    expect(res.json.state).toEqual({ deliveryStatus: 'full', deliveryCount: 1, certificateCount: 0 })
    expect(await w.stored(inv._id)).toEqual({ status: 'full', deliveries: 1, certificates: 0 })
    // R1: paperwork only. No stock moved.
    expect(await StockMovement.countDocuments({ orgId: w.orgId })).toBe(0)
  }, 60_000)

  it('a partial delivery leaves the rest deliverable; a second one for the rest, with a certificate, makes it full', async () => {
    const w = await world()
    const inv = await w.invoice()
    const [bolt, nut] = await w.lineIds(inv._id)

    const first = await w.deliver(inv._id, [[bolt!, 6]])
    expect(first.status).toBe(200)
    expect(await w.stored(inv._id)).toEqual({ status: 'partial', deliveries: 1, certificates: 0 })

    const view = await w.call('GET', `/invoices/${inv._id}/deliveries`)
    expect(view.status).toBe(200)
    expect(view.json.lines.map((l: any) => [l.lineId, l.delivered, l.remaining])).toEqual([[bolt, 6, 4], [nut, 0, 4]])
    expect([view.json.deliveryStatus, view.json.required, view.json.inScope]).toEqual(['partial', true, true])

    const second = await w.deliver(inv._id, [[bolt!, 4], [nut!, 4]], { withCertificate: true })
    expect(second.status).toBe(200)
    expect([second.json.delivery.number, second.json.delivery.pppNumber, second.json.certificate.number]).toEqual([del(2), ppp(2), cert(1)])
    expect(second.json.delivery.certificateId).toBe(String(second.json.certificate._id))
    expect(await w.stored(inv._id)).toEqual({ status: 'full', deliveries: 2, certificates: 1 })
  }, 60_000)

  it('refuses an over-delivery (422 over_delivered), and a refused delivery draws no number', async () => {
    const w = await world()
    const inv = await w.invoice()
    const [bolt, nut] = await w.lineIds(inv._id)
    await w.deliver(inv._id, [[bolt!, 7]])

    const over = await w.deliver(inv._id, [[nut!, 1], [bolt!, 3.5]])
    expect(over.status).toBe(422)
    expect([over.json.code, over.json.lineId, over.json.remaining, over.json.asked]).toEqual(['over_delivered', bolt, 3, 3.5])

    for (const [lines, code] of [
      [[], 'no_lines'],
      [[['nope', 1]], 'unknown_line'],
      [[[nut!, 0]], 'invalid_quantity'],
      [[[nut!, 1], [nut!, 1]], 'duplicate_line'],
    ] as Array<[Array<[string, number]>, string]>) {
      const r = await w.deliver(inv._id, lines)
      expect([r.status, r.json?.code]).toEqual([422, code])
    }
    expect([await w.drawn('DELIVERY'), await w.drawn('PP_PROTOCOL')]).toEqual([1, 1])
    expect(await Delivery.countDocuments({ orgId: w.orgId })).toBe(1)
  }, 60_000)

  it('two deliveries of the whole rest at once: one is made, the other refused', async () => {
    const w = await world()
    const inv = await w.invoice()
    const [bolt, nut] = await w.lineIds(inv._id)

    const [a, b] = await Promise.all([w.deliver(inv._id, [[bolt!, 10], [nut!, 4]]), w.deliver(inv._id, [[bolt!, 10], [nut!, 4]])])

    expect([a.status, b.status].sort()).toEqual([200, 422])
    expect([a, b].find(r => r.status === 422)!.json.code).toBe('over_delivered')
    expect(await Delivery.countDocuments({ orgId: w.orgId, status: 'active' })).toBe(1)
    expect(await w.stored(inv._id)).toEqual({ status: 'full', deliveries: 1, certificates: 0 })
  }, 60_000)

  it('only a sales invoice, credit note or debit note that is issued and not voided is delivered', async () => {
    const w = await world()
    const proforma = await w.invoice({ type: 'proforma', invoiceNumber: `PRF-${Date.now()}` })
    const draft = await w.invoice({ status: 'draft' })
    const voided = await w.invoice({ status: 'voided' })
    const note = await w.invoice({ type: 'credit_note' })

    for (const [doc, code] of [[proforma, 'not_in_scope'], [draft, 'not_issued'], [voided, 'document_voided']] as const) {
      const [first] = await w.lineIds(doc._id)
      const r = await w.deliver(doc._id, [[first!, 1]])
      expect([r.status, r.json?.code]).toEqual([422, code])
    }
    const [noteLine] = await w.lineIds(note._id)
    expect((await w.deliver(note._id, [[noteLine!, 1]])).status).toBe(200)
  }, 60_000)

  it('prints its PPP with its own lines and quantities, under its number, every time the same', async () => {
    const w = await world()
    const inv = await w.invoice()
    const [bolt] = await w.lineIds(inv._id)
    const made = await w.deliver(inv._id, [[bolt!, 3]], { withCertificate: true })
    const id = made.json.delivery._id

    const p1 = await w.call('GET', `/invoicing/deliveries/${id}/print?format=xlsx&locale=bg`)
    const p2 = await w.call('GET', `/invoicing/deliveries/${id}/print?format=xlsx&locale=bg`)
    const c = await w.call('GET', `/invoicing/delivery-certificates/${made.json.certificate._id}/print?format=xlsx&locale=bg`)

    expect([p1.status, p1.number, p2.number]).toEqual([200, ppp(1), ppp(1)])
    expect([c.status, c.number]).toEqual([200, cert(1)])
    expect([await w.drawn('PP_PROTOCOL'), await w.drawn('CERTIFICATE')]).toEqual([1, 1])
  }, 60_000)

  it('lists and finds a delivery by its numbers and its document, and reads one with its document and certificate', async () => {
    const w = await world()
    const inv = await w.invoice()
    const other = await w.invoice()
    const [bolt] = await w.lineIds(inv._id)
    const [otherBolt] = await w.lineIds(other._id)
    const made = await w.deliver(inv._id, [[bolt!, 1]], { withCertificate: true })
    await w.deliver(other._id, [[otherBolt!, 1]])

    const all = await w.call('GET', '/invoicing/deliveries')
    expect([all.status, all.json.total]).toEqual([200, 2])
    const byPpp = await w.call('GET', `/invoicing/deliveries?q=${ppp(1)}`)
    expect(byPpp.json.deliveries.map((d: any) => d.number)).toEqual([del(1)])
    expect(byPpp.json.deliveries[0].certificateNumber).toBe(cert(1))
    const byDoc = await w.call('GET', `/invoicing/deliveries?invoiceId=${other._id}`)
    expect(byDoc.json.deliveries.map((d: any) => d.number)).toEqual([del(2)])

    const one = await w.call('GET', `/invoicing/deliveries/${made.json.delivery._id}`)
    expect([one.status, one.json.invoice.invoiceNumber, one.json.certificate.number]).toEqual([200, (inv as any).invoiceNumber, cert(1)])
  }, 60_000)

  it('"All" (size 0) answers up to 500 rows, and says when it cut there (truncated)', async () => {
    const w = await world()
    const inv = await w.invoice()
    const rows = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({
      orgId: w.orgId, number: del(from + i), pppNumber: ppp(from + i), invoiceId: inv._id, invoiceNumber: (inv as any).invoiceNumber,
      invoiceType: 'invoice', contactId: w.contact._id, date: new Date(), lines: [], status: 'active',
    }))
    // The grid's "All" read as 50 rows with no `truncated`: 60 deliveries showed "All" over 50 of them.
    await Delivery.insertMany(rows(1, 60))
    const sixty = await w.call('GET', '/invoicing/deliveries?page=1&size=0')
    expect([sixty.status, sixty.json.deliveries.length, sixty.json.total, sixty.json.truncated]).toEqual([200, 60, 60, undefined])
    const paged = await w.call('GET', '/invoicing/deliveries?page=2&size=50')
    expect([paged.json.deliveries.length, paged.json.truncated]).toEqual([10, undefined])

    await Delivery.insertMany(rows(61, 441))
    const cut = await w.call('GET', '/invoicing/deliveries?page=3&size=0')
    expect([cut.json.deliveries.length, cut.json.total, cut.json.truncated]).toEqual([500, 501, true])
  }, 60_000)

  it('a body never sets the delivery status or counts of a document', async () => {
    const w = await world()
    const inv = await w.invoice()

    const res = await w.call('PUT', `/invoices/${inv._id}`, { notes: 'edited', deliveryStatus: 'full', deliveryCount: 9, certificateCount: 9 })

    expect(res.status).toBe(200)
    expect(await w.stored(inv._id)).toEqual({ status: null, deliveries: null, certificates: null })
  }, 60_000)
})

describe('storno, never delete (R5)', () => {
  it('a storno frees its quantities, keeps its numbers, and a storno of a certified delivery storno\'s its certificate', async () => {
    const w = await world()
    const inv = await w.invoice()
    const [bolt, nut] = await w.lineIds(inv._id)
    const first = await w.deliver(inv._id, [[bolt!, 10]])
    const second = await w.deliver(inv._id, [[nut!, 4]])
    const both = await w.call('POST', '/invoicing/delivery-certificates', { invoiceId: String(inv._id), deliveryIds: [first.json.delivery._id, second.json.delivery._id] })
    expect([both.status, both.json.certificate.number, both.json.certificate.deliveryIds.length]).toEqual([200, cert(1), 2])

    const missing = await w.call('POST', `/invoicing/deliveries/${first.json.delivery._id}/storno`, { reason: '' })
    expect(missing.status).toBe(422)

    const storno = await w.call('POST', `/invoicing/deliveries/${first.json.delivery._id}/storno`, { reason: 'Wrong truck' })
    expect(storno.status).toBe(200)
    expect([storno.json.delivery.status, storno.json.delivery.stornoReason, storno.json.delivery.number]).toEqual(['storno', 'Wrong truck', del(1)])
    expect([storno.json.certificate.number, storno.json.certificate.status]).toEqual([cert(1), 'storno'])
    expect(await w.stored(inv._id)).toEqual({ status: 'partial', deliveries: 1, certificates: 0 })
    // The other delivery is free for a certificate again.
    expect((await Delivery.findById(second.json.delivery._id).lean().exec() as any).certificateId ?? null).toBeNull()

    const again = await w.call('POST', `/invoicing/deliveries/${first.json.delivery._id}/storno`, { reason: 'Twice' })
    expect([again.status, again.json.code]).toEqual([409, 'already_storno'])

    // Its quantities are deliverable again, under new numbers: a storno's are never reused.
    const redo = await w.deliver(inv._id, [[bolt!, 10]], { withCertificate: true })
    expect([redo.status, redo.json.delivery.number, redo.json.delivery.pppNumber, redo.json.certificate.number]).toEqual([200, del(3), ppp(3), cert(2)])
    expect(await w.stored(inv._id)).toEqual({ status: 'full', deliveries: 2, certificates: 1 })
  }, 60_000)

  it('a certificate covers several deliveries of one document, a delivery is in one active certificate, a storno frees them', async () => {
    const w = await world()
    const inv = await w.invoice()
    const other = await w.invoice()
    const [bolt, nut] = await w.lineIds(inv._id)
    const [otherBolt] = await w.lineIds(other._id)
    const a = (await w.deliver(inv._id, [[bolt!, 5]])).json.delivery._id
    const b = (await w.deliver(inv._id, [[bolt!, 5], [nut!, 2]])).json.delivery._id
    const c = (await w.deliver(other._id, [[otherBolt!, 1]])).json.delivery._id

    const foreign = await w.call('POST', '/invoicing/delivery-certificates', { invoiceId: String(inv._id), deliveryIds: [a, c] })
    expect([foreign.status, foreign.json.code]).toEqual([422, 'delivery_of_another_document'])

    const made = await w.call('POST', '/invoicing/delivery-certificates', { invoiceId: String(inv._id), deliveryIds: [a, b] })
    expect(made.status).toBe(200)
    const twice = await w.call('POST', '/invoicing/delivery-certificates', { invoiceId: String(inv._id), deliveryIds: [b] })
    expect([twice.status, twice.json.code, twice.json.certificateNumber]).toEqual([409, 'delivery_certified', cert(1)])

    // The certificate prints the union of its deliveries' lines: 10 bolts, 2 nuts, under its own number.
    const print = await w.call('GET', `/invoicing/delivery-certificates/${made.json.certificate._id}/print?format=xlsx`)
    expect([print.status, print.number]).toEqual([200, cert(1)])

    const listed = await w.call('GET', `/invoicing/delivery-certificates?invoiceId=${inv._id}`)
    expect(listed.json.certificates.map((x: any) => [x.number, x.deliveries.map((d: any) => d.pppNumber)])).toEqual([[cert(1), [ppp(1), ppp(2)]]])

    const storno = await w.call('POST', `/invoicing/delivery-certificates/${made.json.certificate._id}/storno`, { reason: 'Reissue' })
    expect([storno.status, storno.json.certificate.status]).toEqual([200, 'storno'])
    expect(await w.stored(inv._id)).toEqual({ status: 'partial', deliveries: 2, certificates: 0 })
    const again = await w.call('POST', '/invoicing/delivery-certificates', { invoiceId: String(inv._id), deliveryIds: [a, b] })
    expect([again.status, again.json.certificate.number]).toEqual([200, cert(2)])
  }, 60_000)

  it('voiding the document storno\'s its active deliveries and certificates', async () => {
    const w = await world()
    const inv = await w.invoice()
    const [bolt] = await w.lineIds(inv._id)
    await w.deliver(inv._id, [[bolt!, 2]], { withCertificate: true })
    await w.deliver(inv._id, [[bolt!, 3]])

    const voided = await w.call('POST', `/invoices/${inv._id}/void`)

    expect(voided.status).toBe(200)
    expect(await Delivery.countDocuments({ orgId: w.orgId, status: 'active' })).toBe(0)
    expect(await DeliveryCertificate.countDocuments({ orgId: w.orgId, status: 'active' })).toBe(0)
    expect((await Delivery.find({ orgId: w.orgId }).lean().exec()).map((d: any) => d.stornoReason)).toEqual(['The document was voided', 'The document was voided'])
    expect(await w.stored(inv._id)).toEqual({ status: 'none', deliveries: 0, certificates: 0 })
  }, 60_000)
})

describe('tenancy and the home', () => {
  it('another org\'s document, delivery or certificate is not found; another org\'s session is refused', async () => {
    const a = await world()
    const b = await world()
    const theirs = await b.invoice()
    const [theirLine] = await b.lineIds(theirs._id)
    const theirDelivery = (await b.deliver(theirs._id, [[theirLine!, 1]], { withCertificate: true })).json

    const onTheirs = await a.deliver(theirs._id, [[theirLine!, 1]])
    expect([onTheirs.status, onTheirs.json.code]).toEqual([404, 'not_found'])
    expect((await a.call('GET', `/invoicing/deliveries/${theirDelivery.delivery._id}`)).status).toBe(404)
    expect((await a.call('GET', `/invoicing/deliveries/${theirDelivery.delivery._id}/print?format=xlsx`)).status).toBe(404)
    expect((await a.call('POST', `/invoicing/deliveries/${theirDelivery.delivery._id}/storno`, { reason: 'x' })).status).toBe(404)
    expect((await a.call('POST', `/invoicing/delivery-certificates/${theirDelivery.certificate._id}/storno`, { reason: 'x' })).status).toBe(404)
    expect((await a.call('GET', `/invoices/${theirs._id}/deliveries`)).status).toBe(404)
    const mine = await a.invoice()
    const cross = await a.call('POST', '/invoicing/delivery-certificates', { invoiceId: String(mine._id), deliveryIds: [theirDelivery.delivery._id] })
    expect([cross.status, cross.json.code]).toEqual([422, 'unknown_delivery'])
    expect((await a.call('GET', '/invoicing/deliveries')).json.total).toBe(0)

    // B's session in A's address.
    expect((await a.call('GET', '/invoicing/deliveries', undefined, b.admin.token)).status).toBe(403)
    expect((await b.call('GET', `/invoicing/deliveries/${theirDelivery.delivery._id}`)).json.delivery.status).toBe('active')
  }, 60_000)

  it('a role that only reads sales documents reads deliveries and prints them, and makes none', async () => {
    const w = await world()
    const auditor = await member(w.org, 'nra_auditor')
    const inv = await w.invoice()
    const [bolt] = await w.lineIds(inv._id)
    const made = await w.deliver(inv._id, [[bolt!, 1]])

    expect((await w.deliver(inv._id, [[bolt!, 1]], {}, auditor.token)).status).toBe(403)
    expect((await w.call('POST', `/invoicing/deliveries/${made.json.delivery._id}/storno`, { reason: 'x' }, auditor.token)).status).toBe(403)
    expect((await w.call('GET', `/invoices/${inv._id}/deliveries`, undefined, auditor.token)).status).toBe(200)
    expect((await w.call('GET', `/invoicing/deliveries/${made.json.delivery._id}/print?format=xlsx`, undefined, auditor.token)).status).toBe(200)
  }, 60_000)

  it('off the org\'s home a delivery is refused, and nothing is written', async () => {
    const w = await world()
    const inv = await w.invoice()
    const [bolt] = await w.lineIds(inv._id)
    const printed = await w.invoice({ ppProtocolNumber: 'PPP-OLD-1' })
    await OrgHome.create({ orgId: w.org._id, home: 'node-shop-1', epoch: 1 })
    await Org.updateOne({ _id: w.org._id }, { $set: { homeEpochHighWater: 1 } }).exec()
    forgetAllHomes()

    const res = await w.deliver(inv._id, [[bolt!, 1]])

    expect([res.status, res.json?.code]).toEqual([409, 'org_home_elsewhere'])
    expect(await Delivery.countDocuments({ orgId: w.orgId })).toBe(0)
    // Below the routes too: the service's own write is refused by the write guard.
    const err = await captureRejection(adoptLegacyCompanions(w.orgId, String(printed._id)))
    expect(err).toBeTruthy()
    expect(await Delivery.countDocuments({ orgId: w.orgId })).toBe(0)
  }, 60_000)
})

describe('R6: deliveries required by payment method', () => {
  it('a bank transfer is required by default; the org setting names others; the list finds the ones not delivered', async () => {
    const w = await world()
    const bank = await w.invoice()
    const cash = await w.invoice({ paymentMethod: 'cash' })
    const [bankLine] = await w.lineIds(bank._id)

    expect((await w.call('GET', `/invoices/${cash._id}/deliveries`)).json.required).toBe(false)
    const open = async () => ((await w.call('GET', '/invoices?deliveryRequired=open&direction=outgoing')).json.invoices as any[]).map(r => String(r._id ?? r.id))
    expect(await open()).toEqual([String(bank._id)])

    const saved = await w.call('PUT', '', { settings: { invoicing: { deliveryRequiredPaymentMethods: ['cash'] } } })
    expect(saved.status).toBe(200)
    expect((await w.call('GET', `/invoices/${cash._id}/deliveries`)).json.required).toBe(true)
    expect(await open()).toEqual([String(cash._id)])
    expect((await w.call('PUT', '', { settings: { invoicing: { deliveryRequiredPaymentMethods: ['by_pigeon'] } } })).status).toBe(422)

    await w.deliver(bank._id, [[bankLine!, 1]])
    const partial = (await w.call('GET', '/invoices?deliveryStatus=partial&direction=outgoing')).json.invoices as any[]
    expect(partial.map(r => String(r._id ?? r.id))).toEqual([String(bank._id)])
    expect((await w.call('GET', '/invoices?deliveryStatus=none&direction=outgoing')).json.invoices.map((r: any) => String(r._id ?? r.id))).toEqual([String(cash._id)])
  }, 60_000)
})

describe('the old companion print of a delivered document', () => {
  it('reprints the number a sales invoice already has, and issues it none', async () => {
    const w = await world()
    const old = await w.invoice({ ppProtocolNumber: 'PPP-2026-00042' })
    const fresh = await w.invoice()

    const reprint = await w.call('GET', `/invoicing/export/${old._id}?format=xlsx&doc=ppprotocol`)
    const refused = await w.call('GET', `/invoicing/export/${fresh._id}?format=xlsx&doc=ppprotocol`)

    expect([reprint.status, reprint.number]).toEqual([200, 'PPP-2026-00042'])
    expect([refused.status, refused.json?.code]).toEqual([409, 'companion_by_delivery'])
    expect(await w.drawn('PP_PROTOCOL')).toBe(0)
  }, 60_000)
})

describe('R7: the migration', () => {
  const run = () => deliveriesFromCompanionNumbers.up({ db: mongoose.connection.db!, log: () => {}, orgFilter: {} })

  it('turns each printed sales document into one full delivery keeping its PPP and a certificate keeping its CERT; run again, nothing changes', async () => {
    const w = await world()
    const both = await w.invoice({ ppProtocolNumber: 'PPP-2026-00007', certificateNumber: 'CERT-2026-00003' })
    const certOnly = await w.invoice({ certificateNumber: 'CERT-2026-00004' })
    const pppOnly = await w.invoice({ ppProtocolNumber: 'PPP-2026-00008' })
    const voided = await w.invoice({ status: 'voided', ppProtocolNumber: 'PPP-2026-00009' })
    const proforma = await w.invoice({ type: 'proforma', invoiceNumber: `PRF-${Date.now()}`, ppProtocolNumber: 'PPP-2026-00010' })
    const plain = await w.invoice()

    await run()
    const snapshot = async () => ({
      deliveries: (await Delivery.find({ orgId: w.orgId }).sort({ number: 1 }).lean().exec()).map((d: any) => [String(d.invoiceId), d.number, d.pppNumber, d.status, d.lines.map((l: any) => l.quantity), !!d.certificateId, d.migrated]),
      certificates: (await DeliveryCertificate.find({ orgId: w.orgId }).sort({ number: 1 }).lean().exec()).map((c: any) => [String(c.invoiceId), c.number, c.status, c.deliveryIds.length]),
      sequences: [await w.drawn('DELIVERY'), await w.drawn('PP_PROTOCOL')],
    })
    const first = await snapshot()

    const byDoc = (id: unknown) => first.deliveries.find(d => d[0] === String(id))
    expect(byDoc(both._id)!.slice(2)).toEqual(['PPP-2026-00007', 'active', [10, 4], true, true])
    expect(byDoc(certOnly._id)!.slice(2)).toEqual([ppp(1), 'active', [10, 4], true, true])
    expect(byDoc(pppOnly._id)!.slice(2)).toEqual(['PPP-2026-00008', 'active', [10, 4], false, true])
    expect(byDoc(voided._id)!.slice(2)).toEqual(['PPP-2026-00009', 'storno', [10, 4], false, true])
    expect(byDoc(proforma._id)).toBeUndefined()
    expect(byDoc(plain._id)).toBeUndefined()
    expect(first.certificates.map(c => c.slice(1))).toEqual([['CERT-2026-00003', 'active', 1], ['CERT-2026-00004', 'active', 1]])
    expect(first.sequences).toEqual([4, 1])
    expect(await w.stored(both._id)).toEqual({ status: 'full', deliveries: 1, certificates: 1 })
    expect(await w.stored(pppOnly._id)).toEqual({ status: 'full', deliveries: 1, certificates: 0 })
    expect(await w.stored(voided._id)).toEqual({ status: 'none', deliveries: 0, certificates: 0 })
    // The document's own fields stay readable (expand, then contract).
    expect((await Invoice.findById(both._id).lean().exec() as any).ppProtocolNumber).toBe('PPP-2026-00007')

    await run()
    expect(await snapshot()).toEqual(first)

    // A migrated document is fully delivered: nothing more is.
    const [bolt] = await w.lineIds(both._id)
    expect((await w.deliver(both._id, [[bolt!, 1]])).json.code).toBe('over_delivered')
  }, 60_000)

  it('a document printed before the migration ran is taken over by its first delivery write, never delivered twice', async () => {
    const w = await world()
    const printed = await w.invoice({ ppProtocolNumber: 'PPP-2026-00021' })
    const [bolt] = await w.lineIds(printed._id)

    const res = await w.deliver(printed._id, [[bolt!, 1]])

    expect([res.status, res.json.code]).toEqual([422, 'over_delivered'])
    const made = await Delivery.find({ orgId: w.orgId }).lean().exec()
    expect(made.map((d: any) => [d.pppNumber, d.migrated])).toEqual([['PPP-2026-00021', true]])
    await run()
    expect(await Delivery.countDocuments({ orgId: w.orgId })).toBe(1)
  }, 60_000)
})

describe('an edit of an issued sales document keeps what its deliveries handed over', () => {
  const put = (w: any, id: unknown, lines: any[]) => w.call('PUT', `/invoices/${id}`, { lines })
  const progress = async (w: any, id: unknown) => {
    const r = await w.call('GET', `/invoices/${id}/deliveries`)
    return { status: r.json?.deliveryStatus, lines: (r.json?.lines || []).map((l: any) => [l.name, l.quantity, l.delivered, l.remaining]) }
  }

  it('an edit of a delivered line\'s price keeps every line id, and what was delivered stays delivered', async () => {
    const w = await world()
    const inv = await w.invoice()
    const before = await w.lineIds(inv._id)
    await w.deliver(inv._id, [[before[0]!, 10]])

    const edit = await put(w, inv._id, [{ ...line('Bolt M8', 10), unitPrice: 11 }, line('Nut M8', 4)])

    expect(edit.status).toBe(200)
    expect(await w.lineIds(inv._id)).toEqual(before)
    expect(await progress(w, inv._id)).toEqual({ status: 'partial', lines: [['Bolt M8', 10, 10, 0], ['Nut M8', 4, 0, 4]] })
    expect((await w.deliver(inv._id, [[before[0]!, 1]])).json.code).toBe('over_delivered')
  }, 60_000)

  it('a line inserted above leaves the delivered lines their ids: nothing is delivered twice', async () => {
    const w = await world()
    const inv = await w.invoice()
    const [bolt, nut] = await w.lineIds(inv._id)
    await w.deliver(inv._id, [[bolt!, 10]])

    const edit = await put(w, inv._id, [line('Washer', 1), line('Bolt M8', 10), line('Nut M8', 4)])

    expect(edit.status).toBe(200)
    const after = await w.lineIds(inv._id)
    expect(after.slice(1)).toEqual([bolt!, nut!])
    expect([bolt, nut]).not.toContain(after[0])
    expect(await progress(w, inv._id)).toEqual({ status: 'partial', lines: [['Washer', 1, 0, 1], ['Bolt M8', 10, 10, 0], ['Nut M8', 4, 0, 4]] })
    expect((await w.deliver(inv._id, [[bolt!, 10]])).json.code).toBe('over_delivered')
  }, 60_000)

  it('an issued document not delivered yet keeps its line ids on an edit too, and its state is measured', async () => {
    const w = await world()
    const inv = await w.invoice()
    const before = await w.lineIds(inv._id)

    expect((await put(w, inv._id, [{ ...line('Bolt M8', 10), unitPrice: 12 }, line('Nut M8', 4)])).status).toBe(200)

    expect(await w.lineIds(inv._id)).toEqual(before)
    expect(await w.stored(inv._id)).toEqual({ status: 'none', deliveries: 0, certificates: 0 })
  }, 60_000)

  it('an edit may not remove a delivered line nor bring it below what was delivered, until the delivery is reversed', async () => {
    const w = await world()
    const inv = await w.invoice()
    const [bolt, nut] = await w.lineIds(inv._id)
    const made = await w.deliver(inv._id, [[bolt!, 6]])

    const removed = await put(w, inv._id, [line('Nut M8', 4)])
    expect([removed.status, removed.json?.code, removed.json?.lineId, removed.json?.delivered]).toEqual([422, 'delivered_line_removed', bolt, 6])
    expect(removed.json.message).toContain('Bolt M8')
    const below = await put(w, inv._id, [line('Bolt M8', 5), line('Nut M8', 4)])
    expect([below.status, below.json?.code, below.json?.lineId, below.json?.delivered, below.json?.quantity]).toEqual([422, 'below_delivered', bolt, 6, 5])
    expect(await w.lineIds(inv._id)).toEqual([bolt!, nut!])

    const down = await put(w, inv._id, [line('Bolt M8', 6), line('Nut M8', 4)])
    expect(down.status).toBe(200)
    expect(await progress(w, inv._id)).toEqual({ status: 'partial', lines: [['Bolt M8', 6, 6, 0], ['Nut M8', 4, 0, 4]] })

    expect((await w.call('POST', `/invoicing/deliveries/${made.json.delivery._id}/storno`, { reason: 'Wrong line' })).status).toBe(200)
    expect((await put(w, inv._id, [line('Nut M8', 4)])).status).toBe(200)
    expect(await w.stored(inv._id)).toEqual({ status: 'none', deliveries: 0, certificates: 0 })
  }, 60_000)

  it('of two lines of one article, the delivered one is not removed by keeping the other', async () => {
    const w = await world()
    const inv = await w.invoice({ lines: [line('Bolt M8', 10), line('Bolt M8', 2)] })
    const [first, second] = await w.lineIds(inv._id)
    await w.deliver(inv._id, [[first!, 10]])

    const edit = await put(w, inv._id, [line('Bolt M8', 2)])

    expect([edit.status, edit.json?.lineId, edit.json?.delivered]).toEqual([422, first, 10])
    expect(await w.lineIds(inv._id)).toEqual([first!, second!])
    // Removing the line that was not delivered is an edit like any other.
    expect((await put(w, inv._id, [line('Bolt M8', 10)])).status).toBe(200)
    expect(await progress(w, inv._id)).toEqual({ status: 'full', lines: [['Bolt M8', 10, 10, 0]] })
  }, 60_000)

  it('a line keeps a stored id only when that stored line is the same article', () => {
    const stored = [{ _id: 'idA', productId: 'A' }, { _id: 'idB', productId: 'B' }, { _id: 'idA2', productId: 'A' }]
    // An id sent for another article's line is dropped; each line finds its own article's.
    expect(keepDeliveredLineIds([{ productId: 'B', _id: 'idA' }, { productId: 'A' }], stored as any).map(l => l._id)).toEqual(['idB', 'idA'])
    // An id sent for a line of the same article is honoured, over the place.
    expect(keepDeliveredLineIds([{ productId: 'A', _id: 'idA2' }, { productId: 'A', _id: 'idA' }], stored as any).map(l => l._id)).toEqual(['idA2', 'idA'])
    // An article the document had not gets none; a stored id goes to one line at most.
    expect(keepDeliveredLineIds([{ productId: 'C' }, { productId: 'B' }, { productId: 'B' }], stored as any).map(l => l._id)).toEqual([undefined, 'idB', undefined])
  })
})

describe('what the review of FR-35 found', () => {
  it('GET /invoices/:id/deliveries of a supplier bill or a proforma is not found, by any role', async () => {
    const w = await world()
    const bill = await w.invoice({ direction: 'incoming', type: 'invoice', invoiceNumber: 'BILL-SECRET-1', lines: [line('Secret supply', 7)] })
    const proforma = await w.invoice({ type: 'proforma', invoiceNumber: `PRF-${Date.now()}` })
    const sale = await w.invoice()
    const reader = await member(w.org, 'member')
    const role: any = await Role.create({ orgId: w.org._id, name: 'Sales reader', caps: ['sales-docs.view'], isBuiltin: false, edited: true, version: 1, legacy: { role: 'member', permissions: [] } } as any)
    await User.updateOne({ _id: reader.user._id }, { $set: { roleId: role._id } }).exec()
    forgetMember(reader.user._id)
    forgetRole(role._id)

    expect((await w.call('GET', `/invoices/${bill._id}`, undefined, reader.token)).status).toBe(404)
    const viaBill = await w.call('GET', `/invoices/${bill._id}/deliveries`, undefined, reader.token)
    expect([viaBill.status, JSON.stringify(viaBill.json ?? {}).includes('BILL-SECRET-1')]).toEqual([404, false])
    expect((await w.call('GET', `/invoices/${proforma._id}/deliveries`, undefined, reader.token)).status).toBe(404)
    expect((await w.call('GET', `/invoices/${bill._id}/deliveries`)).status).toBe(404)
    expect((await w.call('GET', `/invoices/${proforma._id}/deliveries`)).status).toBe(404)
    expect((await w.call('GET', `/invoices/${sale._id}/deliveries`, undefined, reader.token)).status).toBe(200)
  }, 60_000)

  it('a draft that carries old companion numbers is not taken over, by the service or the migration', async () => {
    const w = await world()
    const draft = await w.invoice({ status: 'draft', ppProtocolNumber: 'PPP-2026-00099' })

    expect(await adoptLegacyCompanions(w.orgId, String(draft._id))).toBe('not_issued')
    await deliveriesFromCompanionNumbers.up({ db: mongoose.connection.db!, log: () => {}, orgFilter: {} })
    expect(await Delivery.countDocuments({ orgId: w.orgId })).toBe(0)
    expect(await w.stored(draft._id)).toEqual({ status: null, deliveries: null, certificates: null })
  }, 60_000)

  it('a delivery or certificate date is a real day, not after the org\'s today, not before 1 January of last year', async () => {
    const w = await world()
    const inv = await w.invoice()
    const [bolt] = await w.lineIds(inv._id)
    const ahead = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10)

    for (const date of [`${YEAR}-02-30`, ahead, `${YEAR - 2}-12-31`]) {
      const r = await w.deliver(inv._id, [[bolt!, 1]], { date })
      expect([date, r.status, r.json?.code]).toEqual([date, 422, 'invalid_date'])
    }
    const old = await w.deliver(inv._id, [[bolt!, 1]], { date: `${YEAR - 1}-01-01` })
    expect(old.status).toBe(200)
    const cert = await w.call('POST', '/invoicing/delivery-certificates', { invoiceId: String(inv._id), deliveryIds: [old.json.delivery._id], date: ahead })
    expect([cert.status, cert.json?.code]).toEqual([422, 'invalid_date'])
    expect(await w.drawn('CERTIFICATE')).toBe(0)
  }, 60_000)

  it('a void whose storno of the deliveries did not complete is finished by voiding the document again', async () => {
    const w = await world()
    const inv = await w.invoice()
    const [bolt] = await w.lineIds(inv._id)
    await w.deliver(inv._id, [[bolt!, 2]], { withCertificate: true })
    // What a void leaves when its storno of the deliveries fails: the document voided, its deliveries standing.
    await Invoice.updateOne({ _id: inv._id }, { $set: { status: 'voided', voidedAt: new Date() } }).exec()

    const again = await w.call('POST', `/invoices/${inv._id}/void`)

    expect([again.status, again.json?.invoice?.status]).toEqual([200, 'voided'])
    expect(await Delivery.countDocuments({ orgId: w.orgId, status: 'active' })).toBe(0)
    expect(await DeliveryCertificate.countDocuments({ orgId: w.orgId, status: 'active' })).toBe(0)
    expect(await w.stored(inv._id)).toEqual({ status: 'none', deliveries: 0, certificates: 0 })
    // With nothing left to reverse, a voided document is not voided twice.
    expect((await w.call('POST', `/invoices/${inv._id}/void`)).status).toBe(400)
  }, 60_000)

  it('a void left unfinished is told from the row the list reads, finished by whoever may void it, and by nobody twice (#1620)', async () => {
    const w = await world()
    const inv = await w.invoice()
    const whole = await w.invoice()
    const [bolt, nut] = await w.lineIds(inv._id)
    const early = await w.deliver(inv._id, [[bolt!, 1]])
    expect((await w.call('POST', `/invoicing/deliveries/${early.json.delivery._id}/storno`, { reason: 'Wrong truck' })).status).toBe(200)
    await w.deliver(inv._id, [[bolt!, 2], [nut!, 1]], { withCertificate: true })
    const unfinished = async () => {
      const { json } = await w.call('GET', '/invoices?direction=outgoing&types=invoice&fields=list')
      return json.invoices.filter((r: any) => voidUnfinished({ ...r, direction: 'outgoing' })).map((r: any) => String(r._id))
    }
    // Neither a document that stands with its deliveries nor one voided without any is unfinished.
    expect((await w.call('POST', `/invoices/${whole._id}/void`)).status).toBe(200)
    expect(await unfinished()).toEqual([])

    await Invoice.updateOne({ _id: inv._id }, { $set: { status: 'voided', voidedAt: new Date() } }).exec()
    expect(await unfinished()).toEqual([String(inv._id)])
    expect(voidUnfinished((await w.call('GET', `/invoices/${inv._id}`)).json.invoice)).toBe(true)

    const auditor = await member(w.org, 'nra_auditor')
    expect((await w.call('POST', `/invoices/${inv._id}/void`, undefined, auditor.token)).status).toBe(403)
    expect(await unfinished()).toEqual([String(inv._id)])

    // Two presses at once: what stood is reversed once, and the delivery reversed before keeps its own reason.
    const presses = await Promise.all([1, 2].map(() => w.call('POST', `/invoices/${inv._id}/void`)))
    expect(presses.map(p => p.status)).toContain(200)
    expect(await unfinished()).toEqual([])
    const all: any[] = await Delivery.find({ orgId: w.orgId }).sort({ number: 1 }).lean().exec()
    expect(all.map(d => [d.status, d.stornoReason])).toEqual([['storno', 'Wrong truck'], ['storno', 'The document was voided']])
    expect((await w.call('POST', `/invoices/${inv._id}/void`)).status).toBe(400)
    expect(await Delivery.find({ orgId: w.orgId }).sort({ number: 1 }).lean().exec()).toEqual(all)
  }, 60_000)

  it('the old print of a migrated PPP prints its delivery\'s lines, not the document\'s as they are now', async () => {
    const w = await world()
    const old = await w.invoice({ ppProtocolNumber: 'PPP-2026-00042', certificateNumber: 'CERT-2026-00017' })
    await deliveriesFromCompanionNumbers.up({ db: mongoose.connection.db!, log: () => {}, orgFilter: {} })
    // The document's bolts go up after the handover: 37, of which the protocol handed over 10.
    expect((await w.call('PUT', `/invoices/${old._id}`, { lines: [line('Bolt M8', 37), line('Nut M8', 4)] })).status).toBe(200)

    const cells = async (doc: string) => {
      const res = await app.handle(new Request(`http://localhost/api/org/${w.orgId}/invoicing/export/${old._id}?format=xlsx&doc=${doc}`, {
        headers: { authorization: `Bearer ${w.admin.token}` },
      }))
      const { default: ExcelJS } = await import('exceljs')
      const wb = new ExcelJS.Workbook()
      await wb.xlsx.load(await res.arrayBuffer() as any)
      const out: string[] = []
      wb.eachSheet(s => s.eachRow(r => r.eachCell(c => { out.push(String(c.value)) })))
      return { status: res.status, number: decodeURIComponent(res.headers.get('x-document-number') || ''), out }
    }
    for (const [doc, number] of [['ppprotocol', 'PPP-2026-00042'], ['certificate', 'CERT-2026-00017']] as const) {
      const printed = await cells(doc)
      expect([doc, printed.status, printed.number]).toEqual([doc, 200, number])
      expect([doc, printed.out.includes('10'), printed.out.includes('37')]).toEqual([doc, true, false])
    }
    expect(await w.drawn('PP_PROTOCOL')).toBe(0)
  }, 60_000)
})
