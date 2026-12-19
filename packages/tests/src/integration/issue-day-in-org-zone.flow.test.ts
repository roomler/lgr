import { describe, it, expect, beforeAll, afterAll, afterEach, setSystemTime } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { allowSalesWithoutPrinter, createTestOrg, createTestUser, createTestContact } from '../helpers/factories'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { getNextDraftInvoiceNumber, getNextInvoiceNumber, peekNextInvoiceNumber } from 'services/biz/invoice-numbering.service'
import { getNextNumber } from 'services/biz/sequence.service'
import { getNextOrderNumber } from 'services/biz/order-numbering'
import { getNextReservationNumber } from 'services/biz/reservation-ops.service'
import { Invoice, Org } from 'db/models'
import { mongoose } from 'db/connection'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
// The form's own payload builder and its default dates, reached by path (`web/src/modules/invoicing` is not a
// workspace package).
import { buildPayload } from '../../../web/src/modules/invoicing/composables/document-form/document-payload'
import { DOCUMENT_CONFIGS } from '../../../web/src/modules/invoicing/composables/document-form/configs'
import { orgDay, orgDayPlusMonths } from '../../../web/src/modules/invoicing/composables/org-day'

/**
 * #1402: a document issued just after midnight in Sofia, on a fake clock (`setSystemTime`) and in the server's own
 * zone (UTC, as the container runs).
 *
 * From 00:00 to 02:00 (03:00 in summer) Sofia time the UTC day and year are still the day before. The issue date of a
 * document the server makes was already the org's day (`orgToday`, #1355). The year of a yearly number series was
 * not: it was `new Date().getFullYear()`, so at 00:30 on 1 January a document dated the 1st took the next number of
 * LAST year's series. And the forms' default date was the UTC day (`toISOString()`), so a document issued then was
 * dated the day before. Both now take the org's day (`services/biz/org-day.ts`, `web/…/composables/org-day.ts`).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

/** 00:30 in Sofia (UTC+2 in winter) on 1 February 2027 and on 1 January 2027. */
const FEB_1_0030_SOFIA = new Date('2027-01-31T22:30:00.000Z')
const JAN_1_0030_SOFIA = new Date('2026-12-31T22:30:00.000Z')
/** 23:30 in Sofia on 31 December 2026: the last hour of the old year. */
const DEC_31_2330_SOFIA = new Date('2026-12-31T21:30:00.000Z')

let app: Elysia
let tzBefore: string | undefined

/**
 * The clock at `moment`. Mongoose counts a connection whose last heartbeat is two heartbeats old as down, by this
 * clock: moved on weeks, every read refused (the person had "no role"), until the driver's next beat. So the beat is
 * moved with it, as `till-sells.flow.test.ts` does.
 */
function at(moment: Date) {
  setSystemTime(moment)
  ;(mongoose.connection as any)._lastHeartbeatAt = moment.getTime()
}

beforeAll(async () => {
  // The server's clock is UTC (the container's). A developer's machine in Sofia would hide the bug.
  tzBefore = process.env.TZ
  process.env.TZ = 'UTC'
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(invoiceController)
}, 60_000)

afterAll(async () => {
  setSystemTime()
  if (tzBefore === undefined) delete process.env.TZ
  else process.env.TZ = tzBefore
  await teardownTestDB()
}, 60_000)

afterEach(async () => {
  setSystemTime()
  ;(mongoose.connection as any)._lastHeartbeatAt = Date.now()
  await clearCollections()
}, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
async function tokenFor(u: { id: string; orgId: string }) {
  return (signer as any).decorator.jwt.sign({
    id: u.id, orgId: u.orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'Admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
}

async function world(timezone = 'Europe/Sofia') {
  const org = await createTestOrg()
  await Org.updateOne({ _id: org._id }, { $set: { 'settings.timezone': timezone } }).exec()
  await allowSalesWithoutPrinter(org._id)
  const orgId = String(org._id)
  const user = await createTestUser(org._id)
  const contactId = String((await createTestContact(org._id))._id)
  const token = await tokenFor({ id: String(user._id), orgId })

  async function call(method: string, path: string, body?: any) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}/invoices${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }

  const lines = [{ description: 'Монтаж', quantity: 2, unit: 'pcs', unitPrice: 50, discount: 0, taxRate: 20 }]

  /** A document of `type` made on the form at the clock's moment, with the form's own default dates, and issued. */
  async function issuedOnTheForm(type: 'invoice' | 'proforma'): Promise<any> {
    const cfg = DOCUMENT_CONFIGS[type]
    const created = await call('POST', '', buildPayload({
      contactId, issueDate: orgDay(timezone), dueDate: orgDayPlusMonths(timezone, 1), validUntil: orgDay(timezone, 30),
      paymentMethod: 'card', currency: 'EUR', exchangeRate: 1, notes: '', terms: '', tags: [], lines,
    }, cfg))
    expect([created.status, created.json?.code, created.json?.message]).toEqual([200, undefined, undefined])
    const sent = await call('POST', `/${created.json.invoice.id}/send`, {})
    expect(sent.status).toBe(200)
    return Invoice.findById(created.json.invoice.id).lean().exec()
  }

  /** A proforma converted to an invoice (a draft), then issued: the convert stamps its issue date. */
  async function convertedAndIssued(): Promise<{ draftNumber: string; doc: any }> {
    const prf = await call('POST', '', buildPayload({
      contactId, issueDate: '2026-12-20', validUntil: '2027-01-20', paymentMethod: 'card', currency: 'EUR', exchangeRate: 1,
      notes: '', terms: '', tags: [], lines,
    }, DOCUMENT_CONFIGS.proforma))
    expect(prf.status).toBe(200)
    const conv = await call('POST', `/${prf.json.invoice.id}/convert`, {})
    expect(conv.status).toBe(200)
    const draftNumber = conv.json.invoice.invoiceNumber
    const sent = await call('POST', `/${conv.json.invoice.id}/send`, {})
    expect(sent.status).toBe(200)
    return { draftNumber, doc: await Invoice.findById(conv.json.invoice.id).lean().exec() }
  }

  return { orgId, issuedOnTheForm, convertedAndIssued }
}

const day = (d: Date) => new Date(d).toISOString()

describe('at 00:30 Sofia time on the 1st of a month, a document is dated the 1st (#1402)', () => {
  it('a proforma converted and issued then is dated the 1st, not the last day of the month before', async () => {
    const w = await world()
    at(FEB_1_0030_SOFIA)
    const { doc } = await w.convertedAndIssued()
    expect(day(doc.issueDate)).toBe('2027-02-01T00:00:00.000Z')
  })

  it("the form's default dates are the org's day: issue date the 1st, due date a month on, validity 30 days on", () => {
    at(FEB_1_0030_SOFIA)
    expect(orgDay('Europe/Sofia')).toBe('2027-02-01')
    expect(orgDayPlusMonths('Europe/Sofia', 1)).toBe('2027-03-01')
    expect(orgDay('Europe/Sofia', 30)).toBe('2027-03-03')
    // A zone the browser does not know counts in Bulgarian time, as the server does (`orgTimeZone`).
    expect(orgDay('Not/AZone')).toBe('2027-02-01')
    expect(orgDay(undefined)).toBe('2027-02-01')
    // Berlin's day turns an hour later: at 23:30 there it is still the 31st.
    expect(orgDay('Europe/Berlin')).toBe('2027-01-31')
  })

  it('an invoice made on the form and issued then is dated the 1st', async () => {
    const w = await world()
    at(FEB_1_0030_SOFIA)
    const doc = await w.issuedOnTheForm('invoice')
    expect(day(doc.issueDate)).toBe('2027-02-01T00:00:00.000Z')
    expect(day(doc.dueDate)).toBe('2027-03-01T00:00:00.000Z')
  })
})

describe('at 00:30 Sofia time on 1 January, a document takes the new year of its series (#1402)', () => {
  it('the invoice issued at 23:30 on 31 December closes 2026; the ones of 00:30 on the 1st open 2027', async () => {
    const w = await world()
    at(DEC_31_2330_SOFIA)
    const last = await w.issuedOnTheForm('invoice')
    expect(day(last.issueDate)).toBe('2026-12-31T00:00:00.000Z')
    expect(last.invoiceNumber).toMatch(/-2026-\d+$/)

    at(JAN_1_0030_SOFIA)
    const first = await w.issuedOnTheForm('invoice')
    expect(day(first.issueDate)).toBe('2027-01-01T00:00:00.000Z')
    expect(first.invoiceNumber).toMatch(/-2027-00001$/)

    const { draftNumber, doc } = await w.convertedAndIssued()
    expect(draftNumber).toMatch(/-2027-\d+$/)
    expect(day(doc.issueDate)).toBe('2027-01-01T00:00:00.000Z')
    expect(doc.invoiceNumber).toMatch(/-2027-00002$/)
  })

  it('every invoicing series draws from 2027: each document type, its draft and its preview, orders, reservations, entries', async () => {
    const w = await world()
    at(JAN_1_0030_SOFIA)
    for (const type of ['invoice', 'credit_note', 'debit_note', 'cash_sale', 'proforma', 'offer']) {
      expect(await getNextInvoiceNumber(w.orgId, 'outgoing', type)).toMatch(/-2027-\d+$/)
    }
    expect(await getNextInvoiceNumber(w.orgId, 'incoming', 'invoice')).toMatch(/-2027-\d+$/)
    expect(await getNextDraftInvoiceNumber(w.orgId, 'outgoing', 'credit_note')).toMatch(/-2027-\d+$/)
    expect((await peekNextInvoiceNumber(w.orgId, 'outgoing', 'invoice')).next).toMatch(/-2027-\d+$/)
    expect(await getNextOrderNumber(w.orgId, false)).toMatch(/-2027-\d+$/)
    expect(await getNextReservationNumber(w.orgId)).toMatch(/-2027-\d+$/)
    // A series drawn with no year named (the journal's entries) takes the org's year too.
    expect(await getNextNumber(w.orgId, 'JE', 5)).toBe('JE-2027-00001')
  })

  it("the year is the org's own: an org on Berlin time is still in 2026 at 23:30 there", async () => {
    const w = await world('Europe/Berlin')
    at(JAN_1_0030_SOFIA)
    expect(await getNextInvoiceNumber(w.orgId, 'outgoing', 'invoice')).toMatch(/-2026-\d+$/)
  })
})
