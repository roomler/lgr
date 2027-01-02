import { describe, it, expect, afterAll } from 'bun:test'
import { Vue, Pinia, memoryStorage } from '../helpers/vue-harness'

// The form's modules read the stored theme as they load (`plugins/vuetify.ts`): storage first, then the parts.
const storage = memoryStorage()
const { httpClient } = await import('ui-shared/composables/useHttpClient')
const { useFormPricing } = await import('../../../web/src/modules/invoicing/composables/document-form/parts/pricing')
const { useFormParty } = await import('../../../web/src/modules/invoicing/composables/document-form/parts/party')
const { linesFromRelatedInvoice } = await import('../../../web/src/modules/invoicing/composables/document-form/document-payload')

/**
 * #1339 (owner, 2026-12-17): a credit or debit note credits or charges exactly the price the invoice or bill it corrects
 * charged. Picked by hand on a new note, the invoice copied its lines but not its customer; picking the customer then
 * (`onContactChange` → `reResolveLinePrices`) re-priced every copied line at today's selling price (reproduced on the
 * demo org: sold at 1.00, the note said 20.00). „Automatic" in „Price for all lines" did the same.
 *
 * `parts/pricing.ts` and `parts/party.ts` run for real, on a form state of their own; the API is a fake adapter.
 */
const { ref, computed, reactive, nextTick } = Vue

localStorage.setItem('lgr_locale', 'en') // the store reads the language as it starts
Pinia.setActivePinia(Pinia.createPinia())
const { useAppStore } = await import('ui-shared/stores/app.store')
useAppStore().currentOrg = { id: 'org1', name: 'Fixture Org', slug: 'fixture' } as any

/** Today's price of every article: what the pricing chain would put on a line. */
const TODAY = 20
const INVOICE = {
  _id: 'inv1',
  invoiceNumber: 'INV-1',
  contactId: { _id: 'c9', companyName: 'Fixture Customer' },
  currency: 'EUR',
  exchangeRate: 1,
  paymentMethod: 'bank_transfer',
  lines: [{ productId: 'p1', description: 'Fixture article', quantity: 2, unit: 'pcs', unitPrice: 1, discount: 0, taxRate: 20 }],
}
const asked: string[] = []
const adapter = async (config: any) => {
  const url = String(config.url)
  asked.push(url)
  const ok = (data: unknown) => ({ data, status: 200, statusText: 'OK', headers: {}, config })
  if (url.includes('/pricing/resolve')) return ok({ finalPrice: TODAY, steps: [{ type: 'base', label: 'Selling price', price: TODAY }] })
  if (url.endsWith('/invoices/inv1')) return ok({ invoice: INVOICE })
  if (url.endsWith('/invoices/inv2')) return ok({ invoice: { ...INVOICE, _id: 'inv2', roundsLines: true } })
  if (url.includes('/invoices')) return ok({ invoices: [], total: 0, page: 1, size: 20, totalPages: 0 })
  if (url.includes('/contacts/c9') || url.includes('/contact/c9')) return ok({ contact: INVOICE.contactId })
  if (url.includes('/contact')) return ok({ contacts: [], total: 0, page: 1, size: 20, totalPages: 0 })
  throw new Error(`unexpected request ${url}`)
}
const hadAdapter = httpClient.defaults.adapter
httpClient.defaults.adapter = adapter as any
afterAll(() => {
  httpClient.defaults.adapter = hadAdapter
  storage.restore()
})

const settle = async () => {
  for (let i = 0; i < 10; i++) {
    await nextTick()
    await new Promise((r) => setTimeout(r, 0))
  }
}

function noteForm(lines: any[]) {
  const form = reactive<any>({ contactId: '', relatedInvoiceId: '', currency: 'EUR', exchangeRate: 1, paymentMethod: '', lines })
  const state: any = {
    config: { docType: 'credit_note', direction: 'outgoing', priceField: 'sellingPrice', reResolveOnChange: true, showRelatedInvoice: true, relatedInvoiceAutofill: true, captureBillingAddress: false },
    t: (k: string) => k,
    locale: ref('en'),
    route: { params: {}, query: {} },
    showSuccess: () => {},
    showError: () => {},
    showSnackbar: () => {},
    isEdit: computed(() => false),
    invoiceStatus: ref('draft'),
    form,
    orgUrl: () => '/org/org1',
    contacts: ref<any[]>([]),
    warehouses: ref([]),
    invoices: ref<any[]>([]),
    loadingContacts: ref(false), sourceUnread: ref(false), reader: {}, unreadInvoice: ref(null), awaitsArticle: ref(false),
    selectedContact: computed(() => null),
    baseCurrency: ref('EUR'),
    emptyLine: () => ({ description: '', quantity: 1, unitPrice: 0 }),
  }
  const gr: any = { applyGRPriceCascade: () => {}, seedUnseededLines: async () => {} }
  const pricing = useFormPricing(state, gr)
  const party = useFormParty(state, { syncDocLevelFromLines: () => {} } as any, pricing, gr, { onProductSelected: async () => {} } as any)
  return { form, pricing, party }
}

describe('a note keeps the price the document it corrects charged (#1339)', () => {
  it('the invoice picked first, then its customer: the copied line keeps 1.00, a line added on the note is priced as before', async () => {
    const { form, party } = noteForm([])
    form.relatedInvoiceId = 'inv1'
    await settle()
    // The pick fills the note as „Кредитно известие" on the invoice does: its customer, currency, method and lines.
    expect(form.contactId).toBe('c9')
    expect(form.paymentMethod).toBe('bank_transfer')
    expect(form.lines.map((l: any) => [l.productId, l.unitPrice, l.chargedPrice])).toEqual([['p1', 1, 1]])

    form.lines.push({ productId: 'p2', description: 'Added on the note', quantity: 1, unitPrice: 5 })
    asked.length = 0
    party.onContactChange('c9')
    await settle()
    expect(form.lines.map((l: any) => l.unitPrice)).toEqual([1, TODAY])
    // Only the added line asked the pricing chain.
    expect(asked.filter((u) => u.includes('/pricing/resolve')).length).toBe(1)
  })

  it('„Automatic" for all lines puts a copied line back on the charged price, never today\'s', async () => {
    const { form, pricing } = noteForm(linesFromRelatedInvoice(INVOICE.lines) as any[])
    // A named price chosen for the line (the per-line picker or the document-wide choice) …
    form.lines[0].unitPrice = 7
    form.lines[0].pricePinned = true
    form.lines[0].priceExplanation = [{ type: 'tier', label: 'Цена 3', price: 7 }]
    // … and back to automatic.
    await pricing.applyDocPrice(null)
    await settle()
    expect([form.lines[0].unitPrice, form.lines[0].pricePinned, form.lines[0].priceExplanation]).toEqual([1, false, undefined])
  })

  it('a note rounds its lines as the invoice it corrects does, and as the org does with no invoice (#1537)', async () => {
    const { form } = noteForm([])
    form.sourceRoundsLines = null
    for (const [id, rule] of [['inv2', true], ['inv1', false], ['inv2', true], ['', null]] as const) {
      form.relatedInvoiceId = id
      await settle()
      expect([id, form.sourceRoundsLines]).toEqual([id, rule])
    }
  })

  it('a line copied from the invoice says what it charged, and the payload still carries only the line\'s own fields', async () => {
    const [line] = linesFromRelatedInvoice([{ productId: 'p1', quantity: 3, unitPrice: 4.5678, discount: 10, taxRate: 20, unit: 'kg' }])
    expect([line.unitPrice, line.chargedPrice, line.loaded, line.discount, line.unit]).toEqual([4.5678, 4.5678, true, 10, 'kg'])
    const { buildPayloadLines } = await import('../../../web/src/modules/invoicing/composables/document-form/document-payload')
    const { DOCUMENT_CONFIGS } = await import('../../../web/src/modules/invoicing/composables/document-form/configs')
    const [sent] = buildPayloadLines([line], DOCUMENT_CONFIGS.credit_note)
    expect(sent).not.toHaveProperty('chargedPrice')
  })
})
