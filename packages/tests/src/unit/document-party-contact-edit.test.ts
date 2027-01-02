import { describe, it, expect, afterAll } from 'bun:test'
import { Vue, memoryStorage } from '../helpers/vue-harness'

// The form's modules read the stored theme as they load (`plugins/vuetify.ts`): storage first, then the part.
const storage = memoryStorage()
afterAll(() => storage.restore())
const { useFormParty } = await import('../../../web/src/modules/invoicing/composables/document-form/parts/party')

/**
 * Owner, 2026-12-13: the party of every financial document is edited from the document, in the picker's own dialog
 * (`ContactDialog`, opened by „Edit contact" beside „Create New Contact"). After the save the picker shows the new
 * data and the document keeps the contact. A new document or a draft re-takes what it copies from its party (the sales
 * invoice's billing address, `captureBillingAddress`); an issued one keeps the party data it was issued with. Nothing
 * is repriced: a fixed name must not change a line's price, as a change of the party does (`onContactChange`).
 *
 * `parts/party.ts#onContactUpdated`, run for real on a form state of its own.
 */
const { ref, computed, reactive } = Vue

const OLD = { _id: 'c1', companyName: 'Fixture Old Name', addresses: [{ type: 'billing', street: 'Old street 1', city: 'Oldtown', isDefault: true }] }
const EDITED = { _id: 'c1', companyName: 'Fixture New Name', addresses: [{ type: 'billing', street: 'New street 2', city: 'Newtown', isDefault: true }] }

function formOf(opts: { isEdit: boolean; status: string; captureBillingAddress: boolean }) {
  const repriced = { count: 0 }
  const form = reactive({
    contactId: 'c1',
    relatedInvoiceId: '',
    lines: [{ productId: 'p1', unitPrice: 12.5 }],
    billingAddress: { street: 'Old street 1', city: 'Oldtown', state: '', postalCode: '', country: '' },
  })
  const state: any = {
    config: { captureBillingAddress: opts.captureBillingAddress, reResolveOnChange: true, showRelatedInvoice: false, relatedInvoiceAutofill: false },
    isEdit: computed(() => opts.isEdit),
    invoiceStatus: ref(opts.status),
    form,
    contacts: ref<any[]>([{ _id: 'c0', companyName: 'Fixture First' }, { ...OLD }, { _id: 'c2', companyName: 'Fixture Other' }]),
    warehouses: ref([]),
    invoices: ref([]),
    loadingContacts: ref(false), sourceUnread: ref(false), reader: {}, unreadInvoice: ref(null), awaitsArticle: ref(false),
    selectedContact: computed(() => null),
    emptyLine: () => ({}),
  }
  const lines: any = { syncDocLevelFromLines: () => {} }
  const pricing: any = {
    priceOptionsCache: new Map(),
    docPriceKey: ref(''),
    useLastPrice: ref(false),
    reResolveLinePrices: async () => { repriced.count++ },
  }
  const party = useFormParty(state, lines, pricing, { seedUnseededLines: async () => {} } as any, { onProductSelected: async () => {} } as any)
  return { party, form, contacts: state.contacts, repriced }
}

describe('the party edited from the document (parts/party.ts#onContactUpdated)', () => {
  it('a new document: the list shows the new data in its place, the document keeps the contact and takes its new billing address, and no line is repriced', () => {
    const { party, form, contacts, repriced } = formOf({ isEdit: false, status: 'draft', captureBillingAddress: true })
    party.onContactUpdated(EDITED)
    expect(contacts.value.map((c: any) => c.companyName)).toEqual(['Fixture First', 'Fixture New Name', 'Fixture Other'])
    expect(form.contactId).toBe('c1')
    expect([form.billingAddress.street, form.billingAddress.city]).toEqual(['New street 2', 'Newtown'])
    expect(form.lines).toEqual([{ productId: 'p1', unitPrice: 12.5 }])
    expect(repriced.count).toBe(0)
  })

  it('a saved draft takes the new billing address too', () => {
    const { party, form } = formOf({ isEdit: true, status: 'draft', captureBillingAddress: true })
    party.onContactUpdated(EDITED)
    expect(form.billingAddress.street).toBe('New street 2')
  })

  it('an issued document keeps the billing address it was issued with; the list still shows the new name', () => {
    for (const status of ['sent', 'paid', 'partially_paid', 'overdue']) {
      const { party, form, contacts, repriced } = formOf({ isEdit: true, status, captureBillingAddress: true })
      party.onContactUpdated(EDITED)
      expect({ status, street: form.billingAddress.street, city: form.billingAddress.city }).toEqual({ status, street: 'Old street 1', city: 'Oldtown' })
      expect(contacts.value[1].companyName).toBe('Fixture New Name')
      expect(repriced.count).toBe(0)
    }
  })

  it('a form that copies no billing address (a bill, an offer) only refreshes the list', () => {
    const { party, form, contacts } = formOf({ isEdit: false, status: 'draft', captureBillingAddress: false })
    party.onContactUpdated(EDITED)
    expect(form.billingAddress.street).toBe('Old street 1')
    expect(contacts.value[1].companyName).toBe('Fixture New Name')
  })

  it('another contact than the party: listed anew, and the document takes nothing from it', () => {
    const { party, form, contacts } = formOf({ isEdit: false, status: 'draft', captureBillingAddress: true })
    party.onContactUpdated({ ...EDITED, _id: 'c9' })
    expect(contacts.value[0]._id).toBe('c9')
    expect(form.contactId).toBe('c1')
    expect(form.billingAddress.street).toBe('Old street 1')
  })

  it('whereas choosing a party does reprice: the spy sees it', () => {
    const { party, repriced } = formOf({ isEdit: false, status: 'draft', captureBillingAddress: true })
    party.onContactChange('c1')
    expect(repriced.count).toBe(1)
  })
})
