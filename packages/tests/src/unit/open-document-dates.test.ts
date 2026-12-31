import { afterAll, describe, expect, it } from 'bun:test'
import { Vue, memoryStorage, mountRoutes, settle } from '../helpers/vue-harness'
import en from '../../../ui-shared/src/locales/en.json'

// The form's modules read the stored theme as they load (`plugins/vuetify.ts`): storage first, then the form.
const storage = memoryStorage()
localStorage.setItem('lgr_locale', 'en')
const { httpClient } = await import('ui-shared/composables/useHttpClient')
const { useAppStore } = await import('ui-shared/stores/app.store')
const { useDocumentForm } = await import('../../../web/src/modules/invoicing/composables/document-form/useDocumentForm')
const { DOCUMENT_CONFIGS } = await import('../../../web/src/modules/invoicing/composables/document-form/configs')
const vueI18n: any = await import(Bun.resolveSync('vue-i18n', Bun.resolveSync('ui-shared/package.json', import.meta.dir)))

/**
 * #1919: a stored document opens with its OWN due date. Every test gave a document one date or none beside the issue
 * date, so a form that loaded the due date from the issue date passed them all, and its next save moved the due date.
 *
 * `useDocumentForm` runs whole on the stored document's page, on a router and a fake API, in a process in UTC.
 */
const document = (id: string, over: object) => ({
  _id: id, type: 'invoice', direction: 'outgoing', invoiceNumber: `N-${id}`, status: 'draft', contactId: { _id: 'c1', companyName: 'Party' }, currency: 'EUR', exchangeRate: 1,
  paymentMethod: 'bank_transfer', lines: [{ productId: 'a', description: 'a', quantity: 1, unit: 'pcs', unitPrice: 10, discount: 0, taxRate: 20 }], subtotal: 10, taxTotal: 2, total: 12, ...over,
})
const db: Record<string, any> = {
  inv: document('inv', { issueDate: '2026-12-01T00:00:00.000Z', dueDate: '2027-01-15T00:00:00.000Z' }),
  bill: document('bill', { direction: 'incoming', issueDate: '2026-12-01T00:00:00.000Z', dueDate: '2026-12-31T00:00:00.000Z' }),
  offer: document('offer', { type: 'proforma', issueDate: '2026-12-01T00:00:00.000Z', dueDate: '2026-12-20T00:00:00.000Z' }),
  // Two moments of the small hours in Sofia: 00:30 on the 31st, and 00:30 on the 2nd.
  late: document('late', { issueDate: '2026-12-30T22:30:00.000Z', dueDate: '2027-01-01T22:30:00.000Z' }),
}
const hadAdapter = httpClient.defaults.adapter
const hadZone = process.env.TZ
process.env.TZ = 'UTC'
httpClient.defaults.adapter = (async (config: any) => {
  const url = String(config.url).replace(/^.*\/org\/[^/]+/, '')
  const ok = (data: unknown) => ({ data: JSON.parse(JSON.stringify(data)), status: 200, statusText: 'OK', headers: {}, config })
  const doc = /^\/invoices\/(\w+)$/.exec(url)
  if (doc && db[doc[1]!]) return ok({ invoice: db[doc[1]!] })
  return ok({ contacts: [], invoices: [], warehouses: [], products: [], categories: [], next: 'N-1' })
}) as any
afterAll(() => {
  httpClient.defaults.adapter = hadAdapter
  if (hadZone === undefined) delete process.env.TZ
  else process.env.TZ = hadZone
  storage.restore()
})

/** The dates the form of `docType` holds once the stored document `id` is open. */
async function open(docType: string, id: string) {
  let doc: any
  const Page = Vue.defineComponent({ setup() { doc = useDocumentForm((DOCUMENT_CONFIGS as any)[docType]); return () => null } })
  const i18n = vueI18n.createI18n({ legacy: false, locale: 'en', messages: { en }, missingWarn: false, fallbackWarn: false })
  const m = await mountRoutes([{ path: '/doc/:id', component: Page }, { path: '/:rest(.*)*', component: { render: () => null } }], `/doc/${id}`, undefined, [i18n], (pinia) => {
    useAppStore(pinia).currentOrg = { id: 'org1', name: 'Fixture', slug: 'fixture', settings: { timezone: 'Europe/Sofia' } } as any
  })
  for (let i = 0; i < 25; i++) await settle()
  const { issueDate, dueDate, validUntil } = doc.form
  m.unmount()
  return { issueDate, dueDate, validUntil }
}

describe('a stored document opens with its own dates (#1919)', () => {
  it("an invoice's and a bill's due date, never the issue date again", async () => {
    expect(await open('invoice', 'inv')).toEqual({ issueDate: '2026-12-01', dueDate: '2027-01-15', validUntil: '' })
    expect(await open('purchase_invoice', 'bill')).toEqual({ issueDate: '2026-12-01', dueDate: '2026-12-31', validUntil: '' })
  })

  it("a proforma's validity is its due date", async () => {
    expect(await open('proforma', 'offer')).toMatchObject({ issueDate: '2026-12-01', validUntil: '2026-12-20' })
  })

  it("a due date that keeps a moment is the shop's day", async () => {
    expect(await open('invoice', 'late')).toEqual({ issueDate: '2026-12-31', dueDate: '2027-01-02', validUntil: '' })
  })
})
