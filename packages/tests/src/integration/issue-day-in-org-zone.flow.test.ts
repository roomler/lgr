import { describe, it, expect, beforeAll, afterAll, afterEach, setSystemTime } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { allowSalesWithoutPrinter, createTestOrg, createTestUser, createTestContact, createTestJournalEntry, createTestAccount } from '../helpers/factories'
import { invoiceController, getNextCompanionNumber } from 'api/src/invoicing/controllers/invoice.controller'
import { orderController } from 'api/src/invoicing/controllers/order.controller'
import { internalOrderController } from 'api/src/invoicing/controllers/internal-order.controller'
import { cashOrderController } from 'api/src/invoicing/controllers/cash-order.controller'
import { paymentOrderController } from 'api/src/invoicing/controllers/payment-order.controller'
import { sequenceConfigController } from 'api/src/invoicing/controllers/sequence-config.controller'
import { journalController } from 'api/src/accounting/controllers/journal.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { getNextDraftInvoiceNumber, getNextInvoiceNumber, peekNextInvoiceNumber } from 'services/biz/invoice-numbering.service'
import { getCurrentNumber, getNextNumber, setContinuousSeries } from 'services/biz/sequence.service'
import { getNextOrderNumber, getNextInternalOrderNumber } from 'services/biz/order-numbering'
import { getNextReservationNumber } from 'services/biz/reservation-ops.service'
import { nextRegistryNumber } from 'services/biz/sequence-registry'
import { nextMovementNumber, createNumberedMovement } from 'services/biz/movement-number'
import { nextCountNumber } from 'services/biz/count-number'
import { nextJournalEntryNumber } from 'services/biz/journal-number'
import { numberYear, orgTimeZone, orgYear } from 'services/biz/org-day'
import { convertDraftInvoice } from 'services/biz/doc-import/persist'
import { legalSeriesOf } from 'services/biz/move/promote.service'
import { continueSeries } from 'services/biz/move/fenced-import.service'
import { numberPending, numberUnprinted, printSaleStep } from 'services/biz/cash-register/register.service'
import { numberedAt } from 'services/biz/cash-register/dated-as-it-prints'
import { DATE_LEAVES_NUMBER_YEAR, yearOfNumber } from 'services/biz/number-year-lock'
import { PENDING_NUMBER } from 'services/biz/cash-register/pending-number'
import { getRepos } from 'services/context'
import { Invoice, JournalEntry, Org, Sequence } from 'db/models'
import { mongoose } from 'db/connection'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
// The form's own payload builder and its default dates, reached by path (`web/src/modules/invoicing` is not a
// workspace package).
import { buildPayload } from '../../../web/src/modules/invoicing/composables/document-form/document-payload'
import { DOCUMENT_CONFIGS } from '../../../web/src/modules/invoicing/composables/document-form/configs'
import { orgDay, orgDayPlusMonths } from 'ui-shared/format/org-day'

const { Types } = mongoose

/**
 * #1402: a document issued around midnight in Sofia, on a fake clock (`setSystemTime`) and in the server's own zone
 * (UTC, as the container runs).
 *
 * From 00:00 to 02:00 (03:00 in summer) Sofia time the UTC day and year are still the day before. The issue date of a
 * document the server makes was already the org's day (`orgToday`, #1355). The year of a yearly number series was
 * not: it was `new Date().getFullYear()`, so at 00:30 on 1 January a document dated the 1st took the next number of
 * LAST year's series. And the forms' default date was the UTC day (`toISOString()`), so a document issued then was
 * dated the day before.
 *
 * Now a number's year is the year of its document's issue date in the org's zone (`org-day.ts#numberYear`), and the
 * clock's only where no date exists when it is drawn, read in the org's zone (`orgYear`). A form opened at 23:50 on
 * 31 December and issued at 00:10 with its date left at the 31st takes a 2026 number, and a back-dated document takes
 * its own date's year. Afterwards the two stay in one year: a till receipt is dated in its number's year, and an edit
 * that moves a numbered document's date (a cash or payment order's too) into another year is refused.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

/** 00:30 in Sofia (UTC+2 in winter) on 1 February 2027 and on 1 January 2027. */
const FEB_1_0030_SOFIA = new Date('2027-01-31T22:30:00.000Z')
const JAN_1_0030_SOFIA = new Date('2026-12-31T22:30:00.000Z')
/** 23:30 and 23:50 in Sofia on 31 December 2026; 00:10 on 1 January 2027. */
const DEC_31_2330_SOFIA = new Date('2026-12-31T21:30:00.000Z')
const DEC_31_2350_SOFIA = new Date('2026-12-31T21:50:00.000Z')
const JAN_1_0010_SOFIA = new Date('2026-12-31T22:10:00.000Z')
/** Noon in Sofia on 5 January 2027. */
const JAN_5_NOON_SOFIA = new Date('2027-01-05T10:00:00.000Z')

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
  app = new Elysia().onError(spaErrorHandler({}) as any)
    .use(invoiceController).use(orderController).use(internalOrderController)
    .use(cashOrderController).use(paymentOrderController).use(sequenceConfigController).use(journalController) as any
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
  const userId = String(user._id)
  const contactId = String((await createTestContact(org._id))._id)
  const token = await tokenFor({ id: userId, orgId })

  /** A route of the org, `/org/:orgId` + `path`. */
  async function route(method: string, path: string, body?: any) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }
  const call = (method: string, path: string, body?: any) => route(method, `/invoices${path}`, body)

  const lines = [{ description: 'Монтаж', quantity: 2, unit: 'pcs', unitPrice: 50, discount: 0, taxRate: 20 }]

  /** A document of `type` saved on the form as a draft, dated `issueDate` (by default the form's own: the org's day). */
  async function draftOnTheForm(type: 'invoice' | 'proforma', issueDate = orgDay(timezone)): Promise<string> {
    const created = await call('POST', '', buildPayload({
      contactId, issueDate, dueDate: orgDayPlusMonths(timezone, 1), validUntil: orgDay(timezone, 30),
      paymentMethod: 'card', currency: 'EUR', exchangeRate: 1, notes: '', terms: '', tags: [], lines,
    }, DOCUMENT_CONFIGS[type]))
    expect([created.status, created.json?.code, created.json?.message]).toEqual([200, undefined, undefined])
    return created.json.invoice.id
  }

  /** Issue a saved draft at the clock's moment. */
  async function issue(id: string): Promise<any> {
    const sent = await call('POST', `/${id}/send`, {})
    expect([sent.status, sent.json?.message]).toEqual([200, undefined])
    return Invoice.findById(id).lean().exec()
  }

  /** The document's edit, as the form sends it, with `issueDate`. */
  async function edit(id: string, issueDate: string) {
    return call('PUT', `/${id}`, buildPayload({
      contactId, issueDate, dueDate: issueDate, validUntil: issueDate,
      paymentMethod: 'card', currency: 'EUR', exchangeRate: 1, notes: '', terms: '', tags: [], lines,
    }, DOCUMENT_CONFIGS.invoice))
  }

  /** A document of `type` made on the form at the clock's moment, with the form's own default dates, and issued. */
  async function issuedOnTheForm(type: 'invoice' | 'proforma', issueDate?: string): Promise<any> {
    return issue(await draftOnTheForm(type, issueDate))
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

  return { org, orgId, userId, contactId, route, call, draftOnTheForm, issue, issuedOnTheForm, convertedAndIssued, edit }
}

const day = (d: Date) => new Date(d).toISOString()
const yearOf = (number: string) => Number(/-(\d{4})-\d+$/.exec(number)?.[1])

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

describe("a number's year is its document's issue date's, in the org's zone (#1402)", () => {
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

  it('a form opened at 23:50 on 31 December and issued at 00:10 with its date left at the 31st takes a 2026 number', async () => {
    const w = await world()
    at(DEC_31_2330_SOFIA)
    expect((await w.issuedOnTheForm('invoice')).invoiceNumber).toMatch(/-2026-00001$/)

    at(DEC_31_2350_SOFIA)
    const opened = await w.draftOnTheForm('invoice')
    expect((await Invoice.findById(opened).lean().exec() as any).invoiceNumber).toMatch(/-2026-\d+$/)
    at(JAN_1_0010_SOFIA)
    const issued = await w.issue(opened)
    expect(day(issued.issueDate)).toBe('2026-12-31T00:00:00.000Z')
    expect(issued.invoiceNumber).toMatch(/-2026-00002$/)

    // A document dated the 1st, at the same moment, opens 2027's series.
    const next = await w.issuedOnTheForm('invoice')
    expect(day(next.issueDate)).toBe('2027-01-01T00:00:00.000Z')
    expect(next.invoiceNumber).toMatch(/-2027-00001$/)
  })

  it("a back-dated document takes its own date's year's series", async () => {
    const w = await world()
    at(DEC_31_2330_SOFIA)
    await w.issuedOnTheForm('invoice')
    at(JAN_5_NOON_SOFIA)
    const today = await w.issuedOnTheForm('invoice')
    expect(today.invoiceNumber).toMatch(/-2027-00001$/)
    const backDated = await w.issuedOnTheForm('invoice', '2026-12-30')
    expect(day(backDated.issueDate)).toBe('2026-12-30T00:00:00.000Z')
    expect(backDated.invoiceNumber).toMatch(/-2026-00002$/)
  })

  it('a continuous series is unaffected: one series across the years; its mirror row is the issue date\'s year', async () => {
    const w = await world()
    await setContinuousSeries(w.orgId, 'SALES_DOC', true)
    at(DEC_31_2350_SOFIA)
    const opened = await w.draftOnTheForm('invoice')
    at(JAN_1_0010_SOFIA)
    const old = await w.issue(opened)
    const fresh = await w.issuedOnTheForm('invoice')
    // No year in either number, and the second follows the first.
    expect(old.invoiceNumber).toMatch(/^INV-\d{10}$/)
    const n = Number(old.invoiceNumber.slice(4))
    expect(fresh.invoiceNumber).toBe(`INV-${String(n + 1).padStart(10, '0')}`)
    // Each number is written to its issue date's year's row too (the mirror the legal mark reads).
    expect(await getCurrentNumber(w.orgId, 'SALES_DOC', 2026)).toBe(n)
    expect(await getCurrentNumber(w.orgId, 'SALES_DOC', 2027)).toBe(n + 1)
    expect(await getCurrentNumber(w.orgId, 'SALES_DOC', 0)).toBe(n + 1)
  })

  it('an imported draft of 31 December issued on 1 January takes 2026, and its own number goes to 2026\'s row', async () => {
    const w = await world()
    at(DEC_31_2350_SOFIA)
    const plain = await w.draftOnTheForm('invoice')
    const numbered = await w.draftOnTheForm('invoice')
    await Invoice.updateOne({ _id: numbered }, { $set: { reference: '4242' } }).exec()
    at(JAN_1_0010_SOFIA)
    const a = await convertDraftInvoice(w.orgId, plain, w.userId, { adjustStock: false })
    expect([a.ok, a.error]).toEqual([true, undefined])
    expect(a.invoiceNumber).toMatch(/-2026-\d+$/)
    const b = await convertDraftInvoice(w.orgId, numbered, w.userId, { adjustStock: false })
    expect(b.invoiceNumber).toBe('INV-4242')
    expect(await getCurrentNumber(w.orgId, 'SALES_DOC', 2026)).toBeGreaterThanOrEqual(4242)
    expect(await getCurrentNumber(w.orgId, 'SALES_DOC', 2027)).toBe(0)
  })

  it("a move's continuous number of 31 December goes to 2026's row (`continueSeries`)", async () => {
    const w = await world()
    await setContinuousSeries(w.orgId, 'SALES_DOC', true)
    at(JAN_5_NOON_SOFIA)
    await continueSeries(w.orgId, { invoiceNumber: 'INV-3000000042', type: 'invoice', direction: 'outgoing', status: 'sent', issueDate: new Date('2026-12-31T00:00:00.000Z') } as any)
    expect(await getCurrentNumber(w.orgId, 'SALES_DOC', 2026)).toBe(3000000042)
    expect(await getCurrentNumber(w.orgId, 'SALES_DOC', 2027)).toBe(0)
  })

  it('a calendar date is its own year in every zone; a moment is its day\'s in the org\'s zone; none: now in the org\'s', async () => {
    const ny = await world('America/New_York')
    at(JAN_1_0030_SOFIA)
    // 00:00 UTC of 1 January is still 31 December in New York: a date-only day is read as the day it names.
    expect(await numberYear(ny.orgId, new Date('2027-01-01T00:00:00.000Z'))).toBe(2027)
    expect(await numberYear(ny.orgId, '2027-01-01')).toBe(2027)
    // 22:30 UTC on 31 December is 17:30 there, 00:30 in Sofia.
    expect(await numberYear(ny.orgId, JAN_1_0030_SOFIA)).toBe(2026)
    expect(await numberYear(ny.orgId)).toBe(2026)
    const sofia = await world()
    expect(await numberYear(sofia.orgId, JAN_1_0030_SOFIA)).toBe(2027)
    expect(await numberYear(sofia.orgId)).toBe(2027)
  })

  it('an id that names no org reads Bulgarian time, never a CastError', async () => {
    at(JAN_1_0030_SOFIA)
    expect(await orgTimeZone('not-an-id')).toBe('Europe/Sofia')
    expect(await orgYear('not-an-id')).toBe(2027)
    expect(await numberYear('not-an-id', JAN_1_0030_SOFIA)).toBe(2027)
  })
})

describe("every numbering path takes the org's year (#1402)", () => {
  it('at 00:30 Sofia time on 1 January a Sofia org draws 2027 and a Berlin org 2026, in every series', async () => {
    at(JAN_1_0030_SOFIA)
    for (const [zone, year] of [['Europe/Sofia', 2027], ['Europe/Berlin', 2026]] as const) {
      const w = await world(zone)
      // The legal series a person records the last numbers of after a promotion: this year's always, before any is drawn.
      expect([zone, (await legalSeriesOf(w.orgId)).filter(s => s.prefix === 'SALES_DOC').map(s => s.year)]).toEqual([zone, [year]])
      const drawn: Record<string, string> = {}
      for (const type of ['invoice', 'credit_note', 'debit_note', 'cash_sale', 'proforma', 'offer']) {
        drawn[`issued ${type}`] = await getNextInvoiceNumber(w.orgId, 'outgoing', type)
      }
      drawn.bill = await getNextInvoiceNumber(w.orgId, 'incoming', 'invoice')
      drawn['draft credit note'] = (await getNextDraftInvoiceNumber(w.orgId, 'outgoing', 'credit_note'))!
      drawn.preview = (await peekNextInvoiceNumber(w.orgId, 'outgoing', 'invoice')).next
      drawn.order = await getNextOrderNumber(w.orgId, false)
      drawn['internal order'] = await getNextInternalOrderNumber(w.orgId, true)
      drawn.reservation = await getNextReservationNumber(w.orgId)
      drawn['till session (registry)'] = await nextRegistryNumber(w.orgId, 'pos_session')
      drawn.companion = await getNextCompanionNumber(w.orgId, 'certificate')
      drawn['stock movement'] = await nextMovementNumber(w.orgId)
      drawn.count = await nextCountNumber(w.orgId)
      drawn['journal entry'] = await nextJournalEntryNumber(w.orgId)
      drawn['no year named'] = await getNextNumber(w.orgId, 'TEST', 5)
      drawn['invoice preview route'] = (await w.call('GET', '/peek-next?type=invoice&direction=outgoing')).json.next
      drawn['draft preview route'] = (await w.call('GET', '/peek-next?type=invoice&direction=outgoing&status=draft')).json.next
      drawn['order preview route'] = (await w.route('GET', '/invoicing/orders/peek-next')).json.next
      drawn['internal order preview route'] = (await w.route('GET', '/invoicing/internal-orders/peek-next')).json.next
      drawn['cash order'] = (await w.route('POST', '/invoicing/cash-order', { type: 'receipt', amount: 1, currency: 'EUR', description: 'x' })).json.cashOrder.orderNumber
      drawn['payment order'] = (await w.route('POST', '/invoicing/payment-order', { type: 'payment', amount: 1, currency: 'EUR', contactId: w.contactId })).json.paymentOrder.orderNumber
      const wrong = Object.entries(drawn).filter(([, n]) => yearOf(n) !== year)
      expect([zone, wrong]).toEqual([zone, []])

      // The sequences page shows that year's counters.
      expect((await w.route('GET', '/invoicing/sequences')).json.year).toBe(year)
    }
  })

  it("a dated document's number in each series is its date's year: 31 December is 2026 at 00:30 on 1 January", async () => {
    const w = await world()
    at(JAN_1_0030_SOFIA)
    const dec31 = '2026-12-31'
    const drawn: Record<string, string> = {
      'issued invoice': await getNextInvoiceNumber(w.orgId, 'outgoing', 'invoice', { day: dec31 }),
      'draft invoice': (await getNextDraftInvoiceNumber(w.orgId, 'outgoing', 'invoice', dec31))!,
      preview: (await peekNextInvoiceNumber(w.orgId, 'outgoing', 'invoice', dec31)).next,
      order: await getNextOrderNumber(w.orgId, true, dec31),
      'internal order': await getNextInternalOrderNumber(w.orgId, false, dec31),
      companion: await getNextCompanionNumber(w.orgId, 'ppprotocol', new Date(`${dec31}T00:00:00.000Z`)),
      'stock movement': await nextMovementNumber(w.orgId, undefined, dec31),
      count: await nextCountNumber(w.orgId, dec31),
      'journal entry': await nextJournalEntryNumber(w.orgId, dec31),
      'invoice preview route': (await w.call('GET', `/peek-next?type=invoice&direction=outgoing&issueDate=${dec31}`)).json.next,
      'order preview route': (await w.route('GET', `/invoicing/orders/peek-next?issueDate=${dec31}`)).json.next,
      'internal order preview route': (await w.route('GET', `/invoicing/internal-orders/peek-next?issueDate=${dec31}`)).json.next,
      'cash order': (await w.route('POST', '/invoicing/cash-order', { type: 'receipt', amount: 1, currency: 'EUR', description: 'x', date: dec31 })).json.cashOrder.orderNumber,
      'payment order': (await w.route('POST', '/invoicing/payment-order', { type: 'payment', amount: 1, currency: 'EUR', contactId: w.contactId, date: dec31 })).json.paymentOrder.orderNumber,
    }
    const movement = await createNumberedMovement(getRepos(), w.orgId, {
      type: 'receipt', status: 'draft', date: new Date(`${dec31}T00:00:00.000Z`), lines: [], createdBy: w.userId,
    })
    drawn['numbered movement'] = movement.movementNumber
    expect(Object.entries(drawn).filter(([, n]) => yearOf(n) !== 2026)).toEqual([])
  })

  it("a journal entry made by hand is numbered from the counter the postings draw from, and the two never collide", async () => {
    const w = await world()
    const account = String((await createTestAccount(w.org._id))._id)
    const other = String((await createTestAccount(w.org._id))._id)
    const period = new Types.ObjectId()
    const user = new Types.ObjectId(w.userId)
    at(JAN_1_0030_SOFIA)
    // Two entries numbered by hand before this release: the latest of the year + 1, which no counter saw.
    for (const n of ['JE-2027-00001', 'JE-2027-00002']) await createTestJournalEntry(w.org._id, period, user, { entryNumber: n })
    const byHand = async (date: string) => {
      const res = await w.route('POST', '/accounting/journal', {
        date, description: 'by hand', lines: [{ accountId: account, debit: 5, credit: 0 }, { accountId: other, debit: 0, credit: 5 }],
      })
      expect([res.status, res.json?.message]).toEqual([200, undefined])
      return res.json.journalEntry.entryNumber as string
    }
    const posting = async () => {
      const entryNumber = await nextJournalEntryNumber(w.orgId, new Date('2027-01-01T00:00:00.000Z'))
      await createTestJournalEntry(w.org._id, period, user, { entryNumber })
      return entryNumber
    }
    // A posting, by hand, a posting: each the next, none refused by the unique index.
    expect([await posting(), await byHand('2027-01-01'), await posting()]).toEqual(['JE-2027-00003', 'JE-2027-00004', 'JE-2027-00005'])
    // By hand, dated the 31st: the old year's series.
    expect(await byHand('2026-12-31')).toBe('JE-2026-00001')
    expect(await JournalEntry.countDocuments({ orgId: w.org._id })).toBe(6)
  })
})

describe('the till: one moment gives the number its year and the document its date (#1402)', () => {
  /** A cash-register document waiting for its number (`PENDING_NUMBER`), as `insertRegisterDocument` writes it. */
  async function pending(orgId: string, createdBy: string, type: 'cash_sale' | 'payment_receipt', issueDate: Date) {
    return (await Invoice.create({
      orgId, createdBy, billingAddress: { street: 'ул. Витоша 1', city: 'София', postalCode: '1000', country: 'BG' }, type, direction: 'outgoing', status: 'paid', invoiceNumber: `${PENDING_NUMBER}${new Types.ObjectId()}`,
      issueDate, dueDate: issueDate, currency: 'EUR', exchangeRate: 1, lines: [], subtotal: 10, taxTotal: 0, total: 10,
      payments: [{ date: issueDate, amount: 10, method: 'cash' }],
      register: { fiscal: { state: 'pending', mode: 'text' } },
    })).toObject()
  }

  it('a sale rung at 23:59:58 on 31 December and numbered after its stock at 00:00:02 takes 2026', async () => {
    const w = await world()
    const rung = new Date('2026-12-31T21:59:58.000Z')
    const doc = await pending(w.orgId, w.userId, 'cash_sale', rung)
    at(new Date('2026-12-31T22:00:02.000Z'))
    const numbered = await numberPending(w.orgId, doc)
    expect(numbered.invoiceNumber).toMatch(/-2026-\d+$/)
    expect(day(numbered.issueDate)).toBe(day(rung))
  })

  it("a payment's receipt numbered at 23:59:59 and printed at 00:00:03 is dated the moment of its number: both 2026", async () => {
    const w = await world()
    const written = new Date('2026-12-31T21:40:00.000Z')
    const doc = await pending(w.orgId, w.userId, 'payment_receipt', written)
    const drawnAt = new Date('2026-12-31T21:59:59.000Z')
    at(drawnAt)
    const numbered = await numberPending(w.orgId, doc, drawnAt)
    expect(numbered.invoiceNumber).toMatch(/-2026-\d+$/)
    expect((await numberedAt(numbered)).toISOString()).toBe(drawnAt.toISOString())

    // The device prints it a few seconds later, past midnight: its own time is the device's, untouched.
    at(new Date('2026-12-31T22:00:03.000Z'))
    const printer = {
      printsText: true, deviceNumber: 'DT000001',
      printText: async () => {}, reached: async () => {}, abandonText: async () => {}, failed: async () => {},
    }
    await printSaleStep({ orgId: w.orgId, user: { id: w.userId }, printer: printer as any }, numbered)
    const printed: any = await Invoice.findById(doc._id).lean().exec()
    expect(printed.register.fiscal.state).toBe('printed')
    expect(printed.register.fiscal.printedAt.toISOString()).toBe('2026-12-31T22:00:03.000Z')
    expect([day(printed.issueDate), day(printed.paidAt), day(printed.payments[0].date)]).toEqual([day(drawnAt), day(drawnAt), day(drawnAt)])
    expect(yearOf(printed.invoiceNumber)).toBe(await numberYear(w.orgId, printed.issueDate))
  })

  /** A text printer that prints whatever it is given. */
  const textPrinter = () => ({
    printsText: true, deviceNumber: 'DT000001',
    printText: async () => {}, reached: async () => {}, abandonText: async () => {}, failed: async () => {},
  })

  /** A payment's receipt written at `written`, numbered at `drawnAt`, and printed (retried with its key) at `printedAt`. */
  async function receiptPrinted(written: Date, drawnAt: Date, printedAt: Date) {
    const w = await world()
    const doc = await pending(w.orgId, w.userId, 'payment_receipt', written)
    at(drawnAt)
    const numbered = await numberPending(w.orgId, doc, drawnAt)
    at(printedAt)
    await printSaleStep({ orgId: w.orgId, user: { id: w.userId }, printer: textPrinter() as any }, numbered)
    const printed: any = await Invoice.findById(doc._id).lean().exec()
    expect(printed.register.fiscal.state).toBe('printed')
    return { w, printed }
  }

  it('a receipt keyed last night and retried this morning, in the same year, is dated this morning: the print\'s moment', async () => {
    const drawnAt = new Date('2026-12-10T21:30:00.000Z') // 23:30 on 10 December in Sofia
    const morning = new Date('2026-12-11T07:00:00.000Z') // 09:00 on the 11th
    const { printed } = await receiptPrinted(new Date('2026-12-10T21:29:00.000Z'), drawnAt, morning)
    expect(printed.invoiceNumber).toMatch(/-2026-\d+$/)
    expect([day(printed.issueDate), day(printed.paidAt), day(printed.payments[0].date)]).toEqual([day(morning), day(morning), day(morning)])
  })

  it('a receipt numbered on 31 December and retried on 1 January keeps 31 December, as its 2026 number does', async () => {
    const drawnAt = new Date('2026-12-31T20:00:00.000Z') // 22:00 on 31 December in Sofia
    const { w, printed } = await receiptPrinted(new Date('2026-12-31T19:59:00.000Z'), drawnAt, new Date('2027-01-01T07:00:00.000Z'))
    expect(printed.invoiceNumber).toMatch(/-2026-\d+$/)
    expect([day(printed.issueDate), day(printed.paidAt), day(printed.payments[0].date)]).toEqual([day(drawnAt), day(drawnAt), day(drawnAt)])
    expect(yearOf(printed.invoiceNumber)).toBe(await numberYear(w.orgId, printed.issueDate))
  })

  it('a receipt whose turn never came is numbered for the moment it was written, which it keeps: 31 December, 2026', async () => {
    const w = await world()
    const written = new Date('2026-12-31T21:40:00.000Z') // 23:40 on 31 December in Sofia
    const doc = await pending(w.orgId, w.userId, 'payment_receipt', written)
    at(JAN_1_0030_SOFIA)
    const numbered = await numberUnprinted(w.orgId, doc)
    expect(numbered.invoiceNumber).toMatch(/-2026-\d+$/)
    expect(day(numbered.issueDate)).toBe(day(written))
    // Both places a turn that never came is numbered call it, never the clock's year (`numberPending`'s for one to print).
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const dir = join(import.meta.dir, '..', '..', '..', 'services', 'src', 'biz', 'cash-register')
    const receipt = readFileSync(join(dir, 'payment-receipt.service.ts'), 'utf8')
    const storno = readFileSync(join(dir, 'register.service.ts'), 'utf8')
    expect(receipt).toMatch(/A turn that never came[^\n]*\n\s*if \(isPendingNumber\(doc\.invoiceNumber\)\) doc = \(await numberUnprinted\(c\.orgId, doc\)\) \?\? doc/)
    expect(storno).toMatch(/doc = \(await numberUnprinted\(c\.orgId, doc\)\) \?\? doc \/\/ a turn that never came/)
  })
})

describe("an edit keeps a numbered document's date in its number's year (#1402)", () => {
  it('an issued invoice of 31 December: 2 January is refused with a sentence and a code; 15 December is taken', async () => {
    const w = await world()
    at(JAN_1_0030_SOFIA)
    const issued = await w.issuedOnTheForm('invoice', '2026-12-31')
    expect(issued.invoiceNumber).toMatch(/-2026-\d+$/)
    const refused = await w.edit(String(issued._id), '2027-01-02')
    expect([refused.status, refused.json?.code]).toEqual([422, DATE_LEAVES_NUMBER_YEAR])
    expect(refused.json.message).toBe("This document's number belongs to 2026: its date must stay in 2026. Issue a new document for 2027.")
    expect(day((await Invoice.findById(issued._id).lean().exec() as any).issueDate)).toBe('2026-12-31T00:00:00.000Z')
    const within = await w.edit(String(issued._id), '2026-12-15')
    expect([within.status, within.json?.code]).toEqual([200, undefined])
    expect(day((await Invoice.findById(issued._id).lean().exec() as any).issueDate)).toBe('2026-12-15T00:00:00.000Z')
  })

  it('a draft, which holds no number of its series yet, moves to any year', async () => {
    const w = await world()
    at(JAN_1_0030_SOFIA)
    const id = await w.draftOnTheForm('invoice', '2026-12-31')
    const moved = await w.edit(id, '2027-01-02')
    expect([moved.status, moved.json?.code]).toEqual([200, undefined])
  })

  it('a save that does not move the date passes, also when date and number disagree from before the rule (#1405 RV3 F1)', async () => {
    const w = await world()
    at(JAN_1_0030_SOFIA)
    const issued = await w.issuedOnTheForm('invoice', '2026-12-31')
    // As a document numbered by the clock's year before #1402: INV-2026-… dated 30 December 2025.
    await Invoice.updateOne({ _id: issued._id }, { $set: { issueDate: new Date('2025-12-30T00:00:00.000Z') } }).exec()
    const untouched = await w.edit(String(issued._id), '2025-12-30')
    expect([untouched.status, untouched.json?.code]).toEqual([200, undefined])
    const within = await w.edit(String(issued._id), '2025-12-20')
    expect([within.status, within.json?.code]).toEqual([200, undefined])
    const back = await w.edit(String(issued._id), '2026-01-10')
    expect([back.status, back.json?.code]).toEqual([200, undefined])
    // Once in its number's year, out of it again is refused.
    const out = await w.edit(String(issued._id), '2027-01-02')
    expect([out.status, out.json?.code]).toEqual([422, DATE_LEAVES_NUMBER_YEAR])
  })

  it('a continuous number names no year, and a proforma is no tax document: both move to another year (#1405 RV3 F2, F3)', async () => {
    const w = await world()
    at(JAN_1_0030_SOFIA)
    const continuous = await w.issuedOnTheForm('invoice', '2026-12-31')
    await Invoice.updateOne({ _id: continuous._id }, { $set: { invoiceNumber: '2000000001' } }).exec()
    const moved = await w.edit(String(continuous._id), '2027-01-02')
    expect([moved.status, moved.json?.code]).toEqual([200, undefined])
    const proforma = await w.issuedOnTheForm('proforma', '2026-12-31')
    expect(proforma.invoiceNumber).toMatch(/-2026-\d+$/)
    const renewed = await w.edit(String(proforma._id), '2027-01-02')
    expect([renewed.status, renewed.json?.code]).toEqual([200, undefined])
  })

  it('the year a number names: a yearly series names it, a continuous one never, behind any prefix (#1405 RV3 F4)', () => {
    expect(['INV-2026-00012', 'CO-2025-00001', 'INV-2000130766', 'X-2024-0000000012', '2000130766', '', null].map(yearOfNumber))
      .toEqual([2026, 2025, null, null, null, null, null])
  })

  it('a cash order and a payment order: another year refused, the same year taken', async () => {
    const w = await world()
    at(JAN_1_0030_SOFIA)
    const co = (await w.route('POST', '/invoicing/cash-order', { type: 'receipt', amount: 1, currency: 'EUR', description: 'x', date: '2026-12-31' })).json.cashOrder
    const po = (await w.route('POST', '/invoicing/payment-order', { type: 'payment', amount: 1, currency: 'EUR', contactId: w.contactId, date: '2026-12-31' })).json.paymentOrder
    expect([co.orderNumber, po.orderNumber].map(yearOf)).toEqual([2026, 2026])
    for (const path of [`/invoicing/cash-order/${co._id ?? co.id}`, `/invoicing/payment-order/${po._id ?? po.id}`]) {
      const refused = await w.route('PUT', path, { date: '2027-01-02' })
      expect([path, refused.status, refused.json?.code]).toEqual([path, 422, DATE_LEAVES_NUMBER_YEAR])
      expect(refused.json.message).toContain('must stay in 2026')
      const within = await w.route('PUT', path, { date: '2026-12-20' })
      expect([path, within.status, within.json?.code]).toEqual([path, 200, undefined])
    }
  })
})

describe('the default zone of an org is Bulgarian time (#1402)', () => {
  it('a new org stores Europe/Sofia, and one that stores none reads it', async () => {
    const { defaultOrgSettings } = await import('services/biz/auth.service')
    expect(defaultOrgSettings().timezone).toBe('Europe/Sofia')
    const org = await Org.create({ name: 'Plain', slug: `plain-${Date.now()}` })
    expect(org.settings.timezone).toBe('Europe/Sofia')
    await Org.updateOne({ _id: org._id }, { $unset: { 'settings.timezone': 1 } }).exec()
    expect(await orgTimeZone(org._id)).toBe('Europe/Sofia')
    void Sequence
  })
})
