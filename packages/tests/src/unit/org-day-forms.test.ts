import { describe, it, expect, beforeAll, afterAll, afterEach, setSystemTime } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Vue, memoryStorage, withSetup } from '../helpers/vue-harness'
import { FALLBACK_ZONE } from 'ui-shared/format/org-day'
import { BULGARIAN_TIME_ZONE, documentDay } from 'services/biz/local-day'
import { orgBrief } from 'api/src/auth/session-answer'

// The browser's storage before anything of the UI loads: its plugins read it as they are imported.
const storage = memoryStorage()
// The page's language, as a person chose it: the store asks `navigator` otherwise, which Bun has no language on.
localStorage.setItem('lgr_locale', 'en')
const { useAppStore } = await import('ui-shared/stores/app.store')
const { useOrgDay, orgZoneKnown } = await import('ui-shared/composables/useOrgDay')
const { httpClient } = await import('ui-shared/composables/useHttpClient')
// The document form's state, reached by path (`web/src/modules/invoicing` is not a workspace package).
const { useFormState } = await import('../../../web/src/modules/invoicing/composables/document-form/parts/state')
const { DOCUMENT_CONFIGS } = await import('../../../web/src/modules/invoicing/composables/document-form/configs')

/**
 * #1402: a form's default dates are the org's day, in the zone the server counts it in, run for real at 00:30 Sofia
 * time on 1 January 2027 (22:30 UTC on 31 December): the document form's state (`useFormState`), `useOrgDay` on the
 * org a sign-in answers (`orgBrief`), and a tab whose stored org names no zone (`orgZoneKnown`).
 *
 * At that moment Sofia's day is 1 January 2027, Berlin's still 31 December 2026, and the UTC day 31 December too.
 */

const JAN_1_0030_SOFIA = new Date('2026-12-31T22:30:00.000Z')
const web = (...p: string[]) => join(import.meta.dir, '..', '..', '..', 'web', 'src', 'modules', ...p)

let tzBefore: string | undefined
beforeAll(() => {
  // The browser in UTC: a person's own clock in Sofia would hide which zone a default counts in.
  tzBefore = process.env.TZ
  process.env.TZ = 'UTC'
})
afterAll(() => {
  storage.restore()
  if (tzBefore === undefined) delete process.env.TZ
  else process.env.TZ = tzBefore
})
afterEach(() => setSystemTime())

/** The org as a sign-in answers it (the server's own `orgBrief`), stored on Pinia as the page would find it. */
const brief = (timezone: string | undefined) => orgBrief({ _id: 'o1', name: 'Org', slug: 'org', settings: { timezone } })

/** An i18n the document form's `useI18n` can find, with no messages: a default date has no words. */
async function i18n(): Promise<import('vue').Plugin> {
  const vueI18n: typeof import('vue-i18n') = await import(Bun.resolveSync('vue-i18n', Bun.resolveSync('ui-shared/package.json', import.meta.dir)))
  return vueI18n.createI18n({ legacy: false, locale: 'en', messages: { en: {} } }) as any
}

/** Run `setup` in a page whose store holds `org` as the tab's org. */
async function inOrg<T>(org: Record<string, unknown> | null, setup: () => T, plugins: import('vue').Plugin[] = []) {
  return withSetup(setup, '/', plugins, (pinia) => {
    const store = useAppStore(pinia)
    store.currentOrg = org as any
    store.token = 't'
  })
}

describe("the sign-in's org names the zone the server counts in (#1402)", () => {
  it('a stored zone, as it is; none, or one the runtime does not know: Bulgarian time, as `orgTimeZone` falls back', () => {
    expect(brief('Europe/Berlin').settings).toEqual({ timezone: 'Europe/Berlin' })
    expect(brief(undefined).settings).toEqual({ timezone: 'Europe/Sofia' })
    expect(brief('Not/AZone').settings).toEqual({ timezone: 'Europe/Sofia' })
    // The browser falls back to the same zone as the server, never another.
    expect(FALLBACK_ZONE).toBe(BULGARIAN_TIME_ZONE)
  })
})

describe('at 00:30 Sofia time on 1 January, a form defaults to its org\'s day (#1402)', () => {
  it('useOrgDay on the sign-in\'s org: a Sofia org is on 1 January 2027, a Berlin org still on 31 December 2026', async () => {
    setSystemTime(JAN_1_0030_SOFIA)
    const sofia = await inOrg(brief('Europe/Sofia'), () => useOrgDay())
    expect([sofia.result.today(), sofia.result.plusMonths(1), sofia.result.plusDays(30)]).toEqual(['2027-01-01', '2027-02-01', '2027-01-31'])
    sofia.unmount()
    const berlin = await inOrg(brief('Europe/Berlin'), () => useOrgDay())
    expect([berlin.result.today(), berlin.result.plusMonths(1), berlin.result.plusDays(30)]).toEqual(['2026-12-31', '2027-01-31', '2027-01-30'])
    berlin.unmount()
  })

  it("the document form's own defaults (useFormState): issue date, due date and a proforma's validity", async () => {
    setSystemTime(JAN_1_0030_SOFIA)
    const plugins = [await i18n()]
    const cases: Array<[string, string, string, string]> = [
      // zone, the invoice's issue date, its due date, the proforma's validity
      ['Europe/Sofia', '2027-01-01', '2027-02-01', '2027-01-31'],
      ['Europe/Berlin', '2026-12-31', '2027-01-31', '2027-01-30'],
    ]
    for (const [zone, issueDate, dueDate, validUntil] of cases) {
      const invoice = await inOrg(brief(zone), () => useFormState(DOCUMENT_CONFIGS.invoice), plugins)
      expect([zone, invoice.result.form.issueDate, invoice.result.form.dueDate]).toEqual([zone, issueDate, dueDate])
      invoice.unmount()
      const proforma = await inOrg(brief(zone), () => useFormState(DOCUMENT_CONFIGS.proforma), plugins)
      expect([zone, proforma.result.form.issueDate, proforma.result.form.validUntil]).toEqual([zone, issueDate, validUntil])
      proforma.unmount()
    }
  })

  it('an org that names no zone counts in Bulgarian time, as the server does', async () => {
    setSystemTime(JAN_1_0030_SOFIA)
    const none = await inOrg({ id: 'o1', name: 'Org', slug: 'org' }, () => useOrgDay())
    expect(none.result.today()).toBe('2027-01-01')
    none.unmount()
  })
})

describe('a stored date is loaded as the day the org counts it on (#1910)', () => {
  const MOMENTS = ['2026-12-30T22:30:00.000Z', '2026-07-14T21:30:00.000Z', '2026-12-31T03:30:00.000Z', '2026-06-01T12:00:00.000Z']
  const DAYS = ['2026-12-31', '2026-12-31T00:00:00.000Z', '2026-12-31T00:00:00Z']

  it('a moment is its day in the org\'s zone, a calendar date its own day, whatever zone the browser is in, as the server reads both', async () => {
    try {
      for (const browser of ['UTC', 'America/New_York', 'Asia/Tokyo']) {
        process.env.TZ = browser
        for (const zone of ['Europe/Sofia', 'America/New_York']) {
          const page = await inOrg(brief(zone), () => useOrgDay())
          expect([browser, zone, ...MOMENTS.map(page.result.dayOf)]).toEqual([browser, zone,
            ...(zone === 'Europe/Sofia' ? ['2026-12-31', '2026-07-15', '2026-12-31', '2026-06-01'] : ['2026-12-30', '2026-07-14', '2026-12-30', '2026-06-01'])])
          expect(DAYS.map(page.result.dayOf)).toEqual(['2026-12-31', '2026-12-31', '2026-12-31'])
          for (const value of [...MOMENTS, ...DAYS]) expect(page.result.dayOf(value)).toBe(documentDay(value, zone))
          expect([undefined, null, ''].map(page.result.dayOf)).toEqual(['', '', ''])
          page.unmount()
        }
      }
    } finally { process.env.TZ = 'UTC' }
  })

  it('no page cuts a stored date at its `T`, but for the dates that are always a day', () => {
    // Orders, exchange rates and a statement's lines keep a calendar date. A sale, a movement, a count and a journal entry may
    // keep a moment: they load through `useOrgDay().dayOf`.
    const root = web()
    const cut: Record<string, number> = {}
    for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!/\.(vue|ts)$/.test(file)) continue
      const n = readFileSync(join(root, file), 'utf8').split(".split('T')[0]").length - 1
      if (n) cut[file.replaceAll('\\', '/')] = n
    }
    expect(cut).toEqual({
      'accounting/views/accounting/ExchangeRateFormView.vue': 1,
      'accounting/views/accounting/ReconciliationView.vue': 1,
      'orders/views/InternalOrderFormView.vue': 2,
      'orders/views/OrderFormView.vue': 2,
    })
    // The late-invoice warning counts from the sale's day in the shop.
    expect(readFileSync(web('invoicing', 'components', 'CashSaleInvoiceDialog.vue'), 'utf8')).toContain('dayOf(state.value?.cashSale.issueDate)')
  })

  it("a list's ZIP is named by the org's day, and its export as the server names it", async () => {
    setSystemTime(JAN_1_0030_SOFIA)
    const { useInvoicingExport } = await import('ui-shared/composables/useInvoicingExport')
    const { useListZipExport } = await import('../../../web/src/modules/invoicing/composables/list-export-zip')
    const g = globalThis as any
    const real = { document: g.document, post: httpClient.post, make: URL.createObjectURL, drop: URL.revokeObjectURL }
    const links: any[] = []
    g.document = { createElement: () => { const a = { click() {}, remove() {} }; links.push(a); return a }, body: { appendChild() {}, removeChild() {} } }
    URL.createObjectURL = () => 'blob:x'
    URL.revokeObjectURL = () => {}
    httpClient.post = (async (url: string) => url.endsWith('/documents') ? { data: { documents: [] } }
      : { data: new Blob(['x']), headers: { 'content-disposition': 'attachment; filename="invoice-compact-2027-01-01.xlsx"' } }) as any
    try {
      const page = await inOrg(brief('Europe/Sofia'), () => useListZipExport())
      await page.result.exportZip('invoice', 'pdf', {}, { mode: 'compact', columns: [] })
      page.unmount()
      const list = await inOrg(brief('Europe/Sofia'), () => useInvoicingExport(() => '/org/o1'))
      await list.result.exportList('invoice', 'xlsx', 'compact')
      expect(links.map(a => a.download)).toEqual(['invoice-2027-01-01.zip', 'invoice-compact-2027-01-01.xlsx'])
      list.unmount()
    } finally {
      g.document = real.document
      httpClient.post = real.post
      URL.createObjectURL = real.make
      URL.revokeObjectURL = real.drop
    }
  })
})

describe('a tab whose stored org names no zone asks /auth/me before the page starts (#1402)', () => {
  const realGet = httpClient.get
  const g = globalThis as any
  const real = { window: g.window, document: g.document }
  // A document form's page in a domain app: where the store asks `/auth/me` from (`onPortal`).
  beforeAll(() => {
    const listens = { addEventListener() {}, removeEventListener() {} }
    g.window = { ...listens, location: { pathname: '/invoicing/invoices/new' }, sessionStorage: g.sessionStorage, localStorage: g.localStorage }
    g.document = { ...listens, visibilityState: 'visible' }
  })
  afterAll(() => {
    g.window = real.window
    g.document = real.document
  })
  afterEach(() => { httpClient.get = realGet })

  it("then a Berlin org's form counts in Berlin; an org that names its zone, or no session, asks nothing", async () => {
    setSystemTime(JAN_1_0030_SOFIA)
    const asked: string[] = []
    httpClient.get = (async (url: string) => {
      asked.push(url)
      return { data: { user: { id: 'u1' }, org: { id: 'o1', name: 'Org', slug: 'org', settings: { timezone: 'Europe/Berlin' } }, access: null } }
    }) as any

    // Stored by an older version: no zone. Before `orgZoneKnown`, Bulgarian time.
    const stale = await inOrg({ id: 'o1', name: 'Org', slug: 'org' }, () => ({ day: useOrgDay(), store: useAppStore() }))
    expect(stale.result.day.today()).toBe('2027-01-01')
    await orgZoneKnown()
    expect(asked).toEqual(['/auth/me'])
    expect(stale.result.store.currentOrg?.settings?.timezone).toBe('Europe/Berlin')
    expect(stale.result.day.today()).toBe('2026-12-31')
    stale.unmount()

    // A sign-in or a switch of this release stores the zone: nothing is asked.
    const named = await inOrg(brief('Europe/Berlin'), () => useAppStore())
    await orgZoneKnown()
    named.unmount()
    const signedOut = await withSetup(() => useAppStore(), '/', [], (pinia) => { useAppStore(pinia).currentOrg = null })
    await orgZoneKnown()
    signedOut.unmount()
    expect(asked).toEqual(['/auth/me'])
  })

  it('waits for an /auth/me that does not answer only so long', async () => {
    let answered = false
    httpClient.get = (() => new Promise(() => {})) as any
    const stale = await inOrg({ id: 'o1', name: 'Org', slug: 'org' }, () => useAppStore())
    const started = Date.now()
    await orgZoneKnown(50).then(() => { answered = true })
    expect(answered).toBe(true)
    expect(Date.now() - started).toBeLessThan(2000)
    stale.unmount()
  })

  it('the one SPA starts only once its stored org names its zone, or the wait is over', () => {
    const main = readFileSync(join(import.meta.dir, '..', '..', '..', 'web', 'src', 'main.ts'), 'utf8')
    expect(main).toMatch(/Promise\.all\(\[whenI18nReady\(\), orgZoneKnown\(\)\]\)\.then\(\(\) => \{\s*app\.mount\('#app'\)/)
  })
})

describe("a new document's number preview asks for the form's issue date (#1402)", () => {
  const realGet = httpClient.get
  afterEach(() => { httpClient.get = realGet })

  it('the three preview calls send `issueDate`, and none when the form holds none', async () => {
    const asked: Array<[string, unknown]> = []
    httpClient.get = (async (url: string, opts?: { params?: unknown }) => {
      asked.push([url.replace(/^.*\/invoicing\//, ''), opts?.params])
      return { data: { next: 'X', counter: 0, prefix: 'X' } }
    }) as any
    const { peekNextDocumentNumber } = await import('../../../web/src/modules/invoicing/api/documents')
    const { peekNextOrderNumber } = await import('../../../web/src/modules/invoicing/api/orders')
    const { peekNextInternalOrderNumber } = await import('../../../web/src/modules/invoicing/api/internal-orders')
    await peekNextDocumentNumber({ ...DOCUMENT_CONFIGS.invoice.peekParams, issueDate: '2026-12-31' })
    await peekNextOrderNumber('2026-12-31')
    await peekNextInternalOrderNumber('2026-12-31')
    await peekNextOrderNumber()
    expect(asked.map(([url, params]) => [url.split('/').pop(), params])).toEqual([
      ['peek-next', { type: 'invoice', direction: 'outgoing', status: 'draft', issueDate: '2026-12-31' }],
      ['peek-next', { issueDate: '2026-12-31' }],
      ['peek-next', { issueDate: '2026-12-31' }],
      ['peek-next', {}],
    ])
  })

  it("the forms hand it the date they hold, and ask again when it moves to another year", () => {
    const load = readFileSync(web('invoicing', 'composables', 'document-form', 'parts', 'load.ts'), 'utf8')
    expect(load).toMatch(/peekNextDocumentNumber\(\{ \.\.\.config\.peekParams, \.\.\.\(form\.issueDate \? \{ issueDate: form\.issueDate \} : \{\}\) \}\)/)
    expect(load).toMatch(/watch\(\(\) => \(isEdit\.value \? '' : String\(form\.issueDate \|\| ''\)\.slice\(0, 4\)\)/)
    const base = readFileSync(web('invoicing', 'composables', 'order-form', 'useOrderFormBase.ts'), 'utf8')
    expect(base).toMatch(/async function fetchPeekedNumber\(issueDate\?: string\) \{\s*try \{\s*peekedNumber\.value = \(await spec\.routes\.peekNext\(issueDate\)\)\.next/)
    for (const view of ['OrderFormView.vue', 'InternalOrderFormView.vue']) {
      const src = readFileSync(web('orders', 'views', view), 'utf8')
      expect([view, /\} else fetchPeekedNumber\(form\.issueDate\)/.test(src)]).toEqual([view, true])
      expect([view, /watch\(\(\) => form\.issueDate\?\.slice\(0, 4\), \(year, before\) => \{ if \(!isEdit\.value && year && before && year !== before\) void fetchPeekedNumber\(form\.issueDate\) \}\)/.test(src)]).toEqual([view, true])
    }
  })
})

describe('no form makes its default date from the UTC day or the browser\'s (#1402)', () => {
  // Each takes today from `useOrgDay`: the documents, orders and payments, and the accounting and inventory forms.
  const FORMS = [
    ['invoicing', 'composables', 'document-form', 'parts', 'state.ts'],
    ['invoicing', 'components', 'CashSaleInvoiceDialog.vue'],
    ['invoicing', 'components', 'RecordPaymentDialog.vue'],
    ['orders', 'views', 'OrderFormView.vue'],
    ['orders', 'views', 'InternalOrderFormView.vue'],
    ['accounting', 'views', 'accounting', 'ExchangeRateFormView.vue'],
    ['accounting', 'views', 'accounting', 'FinancialStatementsView.vue'],
    ['accounting', 'views', 'accounting', 'GroupCostsView.vue'],
    ['accounting', 'views', 'accounting', 'JournalEntriesView.vue'],
    ['accounting', 'views', 'accounting', 'JournalEntryFormView.vue'],
    ['accounting', 'views', 'accounting', 'ReconciliationView.vue'],
    ['inventory', 'views', 'InventoryCountFormView.vue'],
    ['inventory', 'views', 'MovementFormView.vue'],
  ]
  for (const path of FORMS) {
    it(path.at(-1)!, () => {
      const src = readFileSync(web(...path), 'utf8')
      expect(src).toContain("from 'ui-shared/composables/useOrgDay'")
      expect(src).toMatch(/useOrgDay\(\)/)
      // The UTC day, and the browser's own day built by hand.
      expect(src).not.toMatch(/new Date\(\)\.toISOString\(\)\.(split\('T'\)\[0\]|slice\(0, ?10\))/)
      expect(src).not.toMatch(/getFullYear\(\)\}-\$\{String\(d\.getMonth\(\) \+ 1\)/)
    })
  }

  it('the zone is read when a default is made, not once: a page that learns it from /auth/me counts in it', () => {
    void Vue
    const src = readFileSync(join(import.meta.dir, '..', '..', '..', 'ui-shared', 'src', 'composables', 'useOrgDay.ts'), 'utf8')
    expect(src).toMatch(/const zone = \(\) => appStore\.currentOrg\?\.settings\?\.timezone/)
  })
})
