import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { orgTodayNow, orgDayAfter, allowSalesWithoutPrinter, createTestOrg, createTestUser, createTestContact } from '../helpers/factories'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { resolveDocPrefix } from 'services/biz/invoice-numbering.service'
import { getCurrentNumber, setDisplayPrefix } from 'services/biz/sequence.service'
import { Invoice, Org } from 'db/models'
import { localDayOf } from 'services/biz/local-day'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
// The form's own payload builder, reached by path (`web/src/modules/invoicing` is not a workspace package): the
// proforma below is the body the proforma form sends.
import { buildPayload } from '../../../web/src/modules/invoicing/composables/document-form/document-payload'
import { DOCUMENT_CONFIGS } from '../../../web/src/modules/invoicing/composables/document-form/configs'

/**
 * FR-22.3 (B-5): converting a proforma burned an invoice number. The converted DRAFT took a number
 * from the ISSUED sales series, issuing it took another, and the first was left on no document —
 * a gap in the series. The draft now takes a draft number, so convert + issue continues the
 * series with no gap.
 *
 * FR-22.9 (B-11): a proforma's validity is stored — as its dueDate, the field the model has.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(invoiceController)
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

afterEach(async () => {
  await clearCollections()
}, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
async function tokenFor(u: { id: string; orgId: string }) {
  return (signer as any).decorator.jwt.sign({
    id: u.id, orgId: u.orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'Admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
}

const suffix = (number: string) => Number(number.match(/(\d+)$/)![1])

/**
 * Today in the org's own zone, read by the test from the zone the org stores (`YYYY-MM-DD`): never through the
 * product's `orgTimeZone` / `orgYear`, which are what is under test (#1402). The factory's org keeps Berlin time, and
 * from 00:00 to 01:00 Sofia time Sofia's day is already the next one.
 */
async function orgDayNow(orgId: string): Promise<string> {
  const org: any = await Org.findById(orgId, { 'settings.timezone': 1 }).lean().exec()
  return localDayOf(new Date(), org.settings.timezone)
}

async function world() {
  const org = await createTestOrg()
  await allowSalesWithoutPrinter(org._id)
  const orgId = String(org._id)
  const user = await createTestUser(org._id)
  const contact = await createTestContact(org._id)
  const contactId = String(contact._id)
  const token = await tokenFor({ id: String(user._id), orgId })

  async function call(method: string, path: string, body?: any) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}/invoices${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }

  // Free-text lines move no stock, so issuing needs no warehouse set-up.
  const lines = [{ description: 'Монтаж', quantity: 2, unit: 'pcs', unitPrice: 50, discount: 0, taxRate: 20 }]

  /** A sales invoice issued the ordinary way — the number the series is at. */
  async function issuedInvoice(): Promise<string> {
    const created = await call('POST', '', buildPayload({
      // Today, as the conversion dates its invoice: one yearly series for both, at the turn of a year too (#1442).
      contactId, issueDate: orgTodayNow(), dueDate: orgDayAfter(30), currency: 'EUR', exchangeRate: 1, tags: [], lines,
    }, DOCUMENT_CONFIGS.invoice))
    expect(created.status).toBe(200)
    const sent = await call('POST', `/${created.json.invoice.id}/send`, {})
    expect(sent.status).toBe(200)
    return sent.json.invoice.invoiceNumber
  }

  /** The same, its id. */
  async function issuedInvoiceId(): Promise<string> {
    const created = await call('POST', '', buildPayload({
      contactId, issueDate: '2026-12-15', dueDate: '2027-01-14', currency: 'EUR', exchangeRate: 1, tags: [], lines,
    }, DOCUMENT_CONFIGS.invoice))
    expect(created.status).toBe(200)
    expect((await call('POST', `/${created.json.invoice.id}/send`, {})).status).toBe(200)
    return String(created.json.invoice.id)
  }

  async function proforma(validUntil = '2026-11-30'): Promise<string> {
    const res = await call('POST', '', buildPayload({
      contactId, issueDate: '2026-10-20', validUntil, paymentMethod: 'card', currency: 'EUR', exchangeRate: 1,
      notes: '', terms: '', tags: [], lines,
    }, DOCUMENT_CONFIGS.proforma))
    expect(res.status).toBe(200)
    return String(res.json.invoice.id)
  }

  const load = async (id: string) => (await Invoice.findById(id).lean().exec()) as any
  return { orgId, call, issuedInvoice, issuedInvoiceId, proforma, load }
}

describe('converting a proforma burns no invoice number (FR-22.3)', () => {
  it('the converted invoice is a draft with a DRAFT number; the issued series does not move', async () => {
    const w = await world()
    await w.issuedInvoice()
    // The year of the org's day, which the converted draft is dated (#1402): never the year of this process's clock.
    const YEAR = Number((await orgDayNow(w.orgId)).slice(0, 4))
    const counterBefore = await getCurrentNumber(w.orgId, 'SALES_DOC', YEAR)

    const conv = await w.call('POST', `/${await w.proforma()}/convert`, {})

    expect(conv.status).toBe(200)
    const draft = conv.json.invoice
    expect(draft.status).toBe('draft')
    // Its number is of its issue date's year.
    expect(new Date((await w.load(draft.id)).issueDate).getUTCFullYear()).toBe(YEAR)
    const draftPrefix = await resolveDocPrefix(w.orgId, 'invoice', 'outgoing', 'draft')
    expect(draft.invoiceNumber).toStartWith(`${draftPrefix}-${YEAR}-`)
    expect(await getCurrentNumber(w.orgId, 'SALES_DOC', YEAR)).toBe(counterBefore)
    expect((await w.load(draft.id)).numberHistory).toEqual([
      expect.objectContaining({ number: draft.invoiceNumber, status: 'draft' }),
    ])
  })

  it('convert + issue continues the sales series with no gap', async () => {
    const w = await world()
    const previous = await w.issuedInvoice()
    const conv = await w.call('POST', `/${await w.proforma()}/convert`, {})
    const draftNumber = conv.json.invoice.invoiceNumber

    const sent = await w.call('POST', `/${conv.json.invoice.id}/send`, {})

    expect(sent.status).toBe(200)
    const issued = sent.json.invoice
    expect(suffix(issued.invoiceNumber)).toBe(suffix(previous) + 1)
    expect(issued.draftNumber).toBe(draftNumber)
    expect((await w.load(issued.id)).numberHistory.map((h: any) => [h.number, h.status])).toEqual([
      [draftNumber, 'draft'],
      [issued.invoiceNumber, 'sent'],
    ])
    // And the next invoice issued the ordinary way follows on from it.
    expect(suffix(await w.issuedInvoice())).toBe(suffix(previous) + 2)
  })

  it("the draft number takes the org's own prefix for drafts, from the sequences configuration", async () => {
    const w = await world()
    await setDisplayPrefix(w.orgId, 'DRAFT_INV', 'ЧЕРН')
    const YEAR = Number((await orgDayNow(w.orgId)).slice(0, 4))

    const conv = await w.call('POST', `/${await w.proforma()}/convert`, {})

    expect(conv.status).toBe(200)
    expect(conv.json.invoice.invoiceNumber).toStartWith(`ЧЕРН-${YEAR}-`)
  })

  it('the proforma is marked converted and points at the draft', async () => {
    const w = await world()
    const id = await w.proforma()
    const conv = await w.call('POST', `/${id}/convert`, {})
    const prf = await w.load(id)
    expect(prf.status).toBe('converted')
    expect(String(prf.convertedInvoiceId)).toBe(conv.json.invoice.id)
    expect(String((await w.load(conv.json.invoice.id)).proformaId)).toBe(id)
  })
})

describe("a proforma's validity is stored (FR-22.9)", () => {
  it('the date on the form is the date stored — it used to be the issue date', async () => {
    const w = await world()
    const id = await w.proforma('2026-11-30')
    const stored = await w.load(id)
    expect(new Date(stored.dueDate).toISOString().slice(0, 10)).toBe('2026-11-30')
    // …and the list, which reads `dueDate` for its „Валидна до" column, shows it.
    const listed = await w.call('GET', '?type=proforma')
    expect(listed.json.invoices.find((i: any) => String(i._id ?? i.id) === id).dueDate.slice(0, 10)).toBe('2026-11-30')
  })

  it('converting carries it over as the invoice due date', async () => {
    const w = await world()
    const conv = await w.call('POST', `/${await w.proforma('2026-11-30')}/convert`, {})
    expect(new Date((await w.load(conv.json.invoice.id)).dueDate).toISOString().slice(0, 10)).toBe('2026-11-30')
  })
})

describe('a converted document is listed on its issue day (#1355)', () => {
  it("its issueDate is the org's day, and a list filtered from and to that day shows it", async () => {
    const w = await world()
    const conv = await w.call('POST', `/${await w.proforma()}/convert`, {})
    expect(conv.status).toBe(200)
    const id = conv.json.invoice.id
    const sent = await w.call('POST', `/${id}/send`, {})
    expect(sent.status).toBe(200)

    // Today in the org's own zone, kept as a day: 00:00 UTC. It was the moment (13:47 UTC), past the day's end bound.
    // The org's zone, not Sofia's: the factory's org keeps Berlin time, and from 00:00 to 01:00 Sofia time (22:00 to
    // 23:00 UTC in winter) Sofia's day is the next one (#1402: the test read Sofia's, at 22:05 UTC, and failed).
    const today = await orgDayNow(w.orgId)
    expect(new Date((await w.load(id)).issueDate).toISOString()).toBe(`${today}T00:00:00.000Z`)

    const listed = await w.call('GET', `?type=invoice&direction=outgoing&startDate=${today}&endDate=${today}`)
    expect(listed.status).toBe(200)
    expect(listed.json.invoices.map((i: any) => String(i._id ?? i.id))).toContain(id)
  })

  it('a document stamped with a time of its day is in the list filtered to that day: `to` runs to 23:59:59.999', async () => {
    const w = await world()
    const id = await w.issuedInvoiceId()
    // As INV-2000130766 was stored before the fix.
    await Invoice.updateOne({ _id: id }, { $set: { issueDate: new Date('2026-12-15T13:47:03.945Z') } }).exec()

    const ids = async (from: string, to: string) =>
      (await w.call('GET', `?type=invoice&direction=outgoing&startDate=${from}&endDate=${to}`)).json.invoices.map((i: any) => String(i._id ?? i.id))
    expect(await ids('2026-12-15', '2026-12-15')).toContain(id)
    expect(await ids('2026-12-14', '2026-12-14')).not.toContain(id)
    expect(await ids('2026-12-16', '2026-12-16')).not.toContain(id)
  })
})
