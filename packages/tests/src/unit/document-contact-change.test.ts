import { describe, it, expect, afterAll } from 'bun:test'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'
import { Vue, memoryStorage } from '../helpers/vue-harness'

// The form's modules read the stored theme as they load (`plugins/vuetify.ts`): storage first, then the part.
const storage = memoryStorage()
afterAll(() => storage.restore())
const { useFormParty } = await import('../../../web/src/modules/invoicing/composables/document-form/parts/party')
const { repricesOnContactChange, cashSalePartyMovable, storedPartyId, recordStateOf } = await import(
  '../../../web/src/modules/invoicing/composables/document-form/contact-change'
)

/**
 * #1391 (owner, 2026-12-19): the party of an issued document changes, and its lines and total stay. A draft or a new
 * document is priced again for the new party, as R6 has it; an issued one (any status but draft, with or without a
 * fiscal receipt) keeps what it charged, so a printed receipt's total never moves (`409 fiscally_paid` refused the
 * change of prod INV-3000102352's customer). A saved cash sale is read-only on its terminal: only its party moves.
 *
 * `contact-change.ts`, and `parts/party.ts#onContactChange` run for real on a form state of its own.
 */
const { ref, computed, reactive } = Vue

const ISSUED = ['sent', 'received', 'partially_paid', 'paid', 'overdue', 'converted', 'accepted']

describe('contact-change#repricesOnContactChange', () => {
  it('a new document is priced for its party, whatever the type', () => {
    for (const docType of ['invoice', 'bill', 'proforma', 'offer', 'cash_sale', 'credit_note', 'debit_note']) {
      expect({ docType, reprices: repricesOnContactChange({ isNew: true, status: 'draft', docType }) }).toEqual({ docType, reprices: true })
    }
  })

  it('a saved draft is priced again', () => {
    expect(repricesOnContactChange({ isNew: false, status: 'draft', docType: 'invoice' })).toBe(true)
    expect(repricesOnContactChange({ isNew: false, status: 'draft', docType: 'bill' })).toBe(true)
  })

  it('an issued document keeps its lines, in every status but draft', () => {
    for (const status of ISSUED) {
      expect({ status, reprices: repricesOnContactChange({ isNew: false, status, docType: 'invoice' }) }).toEqual({ status, reprices: false })
    }
  })

  it('a saved cash sale keeps its lines even when stored as a draft: its terminal is read-only', () => {
    expect(repricesOnContactChange({ isNew: false, status: 'draft', docType: 'cash_sale' })).toBe(false)
    expect(repricesOnContactChange({ isNew: false, status: 'paid', docType: 'cash_sale' })).toBe(false)
  })
})

describe('contact-change: the cash-sale terminal', () => {
  it('a sale moves its party; a storno, a payment receipt or a payment storno moves nothing', () => {
    expect(cashSalePartyMovable({ type: 'cash_sale' })).toBe(true)
    for (const type of ['cash_storno', 'payment_receipt', 'payment_storno', 'invoice']) expect(cashSalePartyMovable({ type })).toBe(false)
    expect(cashSalePartyMovable(null)).toBe(false)
    expect(cashSalePartyMovable(undefined)).toBe(false)
  })

  it('the stored party is read by its id, named or not', () => {
    expect(storedPartyId({ _id: 'c1', companyName: 'Fixture' })).toBe('c1')
    expect(storedPartyId('c2')).toBe('c2')
    expect(storedPartyId(undefined)).toBe('')
    expect(storedPartyId(null)).toBe('')
  })
})

const OLD = { _id: 'c1', companyName: 'Fixture Old', addresses: [{ type: 'billing', street: 'Old street 1', city: 'Oldtown', isDefault: true }] }
const NEW = { _id: 'c2', companyName: 'Fixture New', addresses: [{ type: 'billing', street: 'New street 2', city: 'Newtown', isDefault: true }] }

function formOf(opts: { isEdit: boolean; status: string; docType?: string; docPrice?: string; lastPrice?: boolean }) {
  const repriced = { count: 0 }
  const form = reactive({
    contactId: 'c1',
    relatedInvoiceId: '',
    lines: [{ productId: 'p1', unitPrice: 12.5 }],
    billingAddress: { street: 'Old street 1', city: 'Oldtown', state: '', postalCode: '', country: '' },
  })
  const state: any = {
    config: {
      docType: opts.docType ?? 'invoice', captureBillingAddress: true, reResolveOnChange: true, showRelatedInvoice: false,
      relatedInvoiceAutofill: false,
    },
    isEdit: computed(() => opts.isEdit),
    invoiceStatus: ref(opts.status),
    form,
    contacts: ref<any[]>([{ ...OLD }, { ...NEW }]),
    warehouses: ref([]),
    invoices: ref([]),
    loadingContacts: ref(false),
    selectedContact: computed(() => null),
    emptyLine: () => ({}),
  }
  const pricing: any = {
    priceOptionsCache: new Map([['p1|c1|1', []]]),
    docPriceKey: ref(opts.docPrice ?? ''),
    useLastPrice: ref(!!opts.lastPrice),
    reResolveLinePrices: async () => { repriced.count++ },
  }
  const party = useFormParty(state, { syncDocLevelFromLines: () => {} } as any, pricing, { seedUnseededLines: async () => {} } as any, { onProductSelected: async () => {} } as any)
  return { party, form, pricing, repriced }
}

describe('parts/party.ts#onContactChange', () => {
  it('a new document and a saved draft are priced again for the new party', () => {
    for (const [isEdit, status] of [[false, 'draft'], [true, 'draft']] as const) {
      const { party, form, repriced } = formOf({ isEdit, status })
      form.contactId = 'c2'
      party.onContactChange('c2')
      expect({ isEdit, repriced: repriced.count }).toEqual({ isEdit, repriced: 1 })
    }
  })

  it('an issued document keeps its lines: no re-pricing, the document price and the last price included', () => {
    for (const status of ISSUED) {
      const { party, form, repriced } = formOf({ isEdit: true, status, docPrice: 'tier:2', lastPrice: true })
      form.contactId = 'c2'
      party.onContactChange('c2')
      expect({ status, repriced: repriced.count, lines: form.lines }).toEqual({ status, repriced: 0, lines: [{ productId: 'p1', unitPrice: 12.5 }] })
    }
  })

  it('an issued document still takes the new party\'s billing address, and drops the old party\'s price options', () => {
    const { party, form, pricing } = formOf({ isEdit: true, status: 'paid' })
    form.contactId = 'c2'
    party.onContactChange('c2')
    expect([form.billingAddress.street, form.billingAddress.city]).toEqual(['New street 2', 'Newtown'])
    expect(pricing.priceOptionsCache.size).toBe(0)
  })

  it('a saved cash sale keeps its lines on the terminal, whatever its status', () => {
    for (const status of ['draft', 'paid']) {
      const { party, form, repriced } = formOf({ isEdit: true, status, docType: 'cash_sale' })
      form.contactId = 'c2'
      party.onContactChange('c2')
      expect({ status, repriced: repriced.count }).toEqual({ status, repriced: 0 })
    }
  })

  it('a party picked in the wide picker or made in the dialog goes the same way', () => {
    const issued = formOf({ isEdit: true, status: 'sent' })
    issued.party.onContactPicked({ _id: 'c2' })
    issued.party.onContactCreated({ _id: 'c3' })
    expect(issued.repriced.count).toBe(0)
    const draft = formOf({ isEdit: true, status: 'draft' })
    draft.party.onContactPicked({ _id: 'c2' })
    expect(draft.repriced.count).toBe(1)
  })
})

describe('a stored document restored from Pending Changes reads its state first (#1391)', () => {
  // `?restore=` brings back the person's fields and read no document: the form kept its default 'draft', and a contact
  // change on a restored issued document re-priced its lines (409 fiscally_paid).
  const PACKAGES = resolve(import.meta.dir, '../../..')
  const read = (rel: string) => readFileSync(join(PACKAGES, rel), 'utf8').replace(/\r\n/g, '\n')

  it('the state a read gives is the stored one, and an issued one is not priced again', () => {
    expect(recordStateOf({ status: 'sent', invoiceNumber: 'INV-1' })).toEqual({ status: 'sent', number: 'INV-1' })
    expect(recordStateOf({})).toEqual({ status: 'draft', number: '' })
    const restored = recordStateOf({ status: 'paid', invoiceNumber: 'INV-3000102352' })
    expect(repricesOnContactChange({ isNew: false, status: restored.status, docType: 'invoice' })).toBe(false)
  })

  it('the form reads the state of a stored document before it restores, and the restore keeps its fields', () => {
    const load = read('web/src/modules/invoicing/composables/document-form/parts/load.ts')
    const mount = load.slice(load.indexOf('function mountForm('))
    const reads = mount.indexOf('if (isEdit.value && route.query.restore && !(await readRecordState())) return')
    expect(reads).toBeGreaterThan(-1)
    expect(reads).toBeLessThan(mount.indexOf('tryRestore()'))
    // The read of the state assigns no field of the form.
    const state = load.slice(load.indexOf('async function readRecordState('), load.indexOf('async function loadDocument('))
    expect(state).toContain('takeRecordState(data.invoice)')
    expect(state).not.toMatch(/\bform\.\w/)
  })
})
