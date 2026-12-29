import { afterAll, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Vue, memoryStorage, mountRoutes, settle } from '../helpers/vue-harness'
import en from '../../../ui-shared/src/locales/en.json'

// The form's modules read the stored theme as they load (`plugins/vuetify.ts`): storage first, then the form.
const storage = memoryStorage()
localStorage.setItem('lgr_locale', 'en')
const { httpClient } = await import('ui-shared/composables/useHttpClient')
const { useAppStore } = await import('ui-shared/stores/app.store')
const { usePendingChangesStore } = await import('ui-shared/stores/pending-changes.store')
const { useDocumentForm } = await import('../../../web/src/modules/invoicing/composables/document-form/useDocumentForm')
const { DOCUMENT_CONFIGS } = await import('../../../web/src/modules/invoicing/composables/document-form/configs')
const { keptDocumentType, newDocumentType } = await import('../../../web/src/modules/invoicing/composables/document-form/kept-type')
const vueI18n: any = await import(Bun.resolveSync('vue-i18n', Bun.resolveSync('ui-shared/package.json', import.meta.dir)))

/**
 * #1793: a new document kept under Pending Changes comes back as what it was. A credit note opened again was an invoice,
 * and where the address kept its type, the invoice behind it was copied over the lines the person had left.
 *
 * `useDocumentForm` runs whole, on a router and a fake API.
 */
const line = (productId: string, quantity: number, unitPrice: number) => ({ productId, description: productId, quantity, unit: 'pcs', unitPrice, discount: 0, taxRate: 20 })
const invoice = (id: string, over: object = {}) => ({
  _id: id, type: 'invoice', invoiceNumber: `N-${id}`, status: 'sent', contactId: { _id: `c-${id}`, companyName: `Party of ${id}` }, currency: 'EUR', exchangeRate: 1,
  paymentMethod: 'bank_transfer', lines: [line('a', 10, 6), line('b', 2, 5)], subtotal: 70, taxTotal: 14, total: 84, ...over,
})
const db: Record<string, any> = { inv1: invoice('inv1'), inv2: invoice('inv2', { lines: [line('z', 7, 3)] }) }
const hadAdapter = httpClient.defaults.adapter
httpClient.defaults.adapter = (async (config: any) => {
  const url = String(config.url).replace(/^.*\/org\/[^/]+/, '')
  const ok = (data: unknown) => ({ data: JSON.parse(JSON.stringify(data)), status: 200, statusText: 'OK', headers: {}, config })
  const doc = /^\/invoices\/(\w+)$/.exec(url), contact = /^\/invoicing\/contact\/([\w-]+)$/.exec(url)
  if (doc && db[doc[1]!]) return ok({ invoice: db[doc[1]!] })
  if (contact) return ok({ contact: { _id: contact[1], companyName: 'By id' } })
  return ok({ contacts: [], invoices: [], warehouses: [], products: [], categories: [], next: 'N-1' })
}) as any
afterAll(() => { httpClient.defaults.adapter = hadAdapter; storage.restore() })

type Kept = { entityType: string; formData: Record<string, unknown> }
/** The form of `docType` for a new document at `/new?<query>` (`/doc/<id>` for a stored one), with `kept` in the panel as entry `e1`. */
async function open(docType: string, query: string, kept?: Kept) {
  let doc: any
  const config = (DOCUMENT_CONFIGS as any)[docType]
  const Page = Vue.defineComponent({ setup() { doc = useDocumentForm(config); return () => null } })
  const empty = { render: () => null }
  const i18n = vueI18n.createI18n({ legacy: false, locale: 'en', messages: { en }, missingWarn: false, fallbackWarn: false })
  const m = await mountRoutes([{ path: '/new', component: Page }, { path: '/doc/:id', component: Page }, { path: '/:rest(.*)*', component: empty }], query.startsWith('/') ? query : `/new${query}`, undefined, [i18n], (pinia) => {
    useAppStore(pinia).currentOrg = { id: 'org1', name: 'Fixture', slug: 'fixture' } as any
    const store = usePendingChangesStore(pinia)
    store.load('org1', 'u1')
    store.entries = kept ? [{ id: 'e1', orgId: 'org1', userId: 'u1', appId: 'invoicing', mode: 'create', previewFields: [], capturedAt: '', ...kept } as any] : []
  })
  for (let i = 0; i < 25; i++) await settle()
  return { doc, form: doc.form, router: m.router, unmount: m.unmount, lines: () => doc.form.lines.filter((l: any) => l.productId).map((l: any) => [l.productId, l.quantity, l.unitPrice]) }
}
/** A note for one piece of `inv1`, with the prices and the amounts its person left. */
const note = (over: object = {}) => ({
  contactId: 'c-inv1', relatedInvoiceId: 'inv1', issueDate: '2026-12-29', currency: 'USD', exchangeRate: 1.1, paymentMethod: 'cash', reason: 'one came broken',
  lines: [line('a', 3, 4.5)], sourceRoundsLines: true, documentDiscount: 0.5, invoiceDiscount: null, ...over,
})
const NOTES = [['credit_note', 'creditNote'], ['debit_note', 'debitNote'], ['purchase_credit_note', 'purchaseCreditNote'], ['purchase_debit_note', 'purchaseDebitNote']] as const

describe('#1793: a kept note keeps its lines and its amounts', () => {
  for (const [docType, entityType] of NOTES) {
    it(`${docType}: the invoice behind it is not copied over them`, async () => {
      const f = await open(docType, '?relatedInvoiceId=inv1&restore=e1', { entityType, formData: note() })
      expect(f.lines()).toEqual([['a', 3, 4.5]])
      const { relatedInvoiceId, contactId, currency, exchangeRate, paymentMethod, documentDiscount, sourceRoundsLines, reason } = f.form
      expect({ relatedInvoiceId, contactId, currency, exchangeRate, paymentMethod, documentDiscount, sourceRoundsLines, reason }).toEqual({
        relatedInvoiceId: 'inv1', contactId: 'c-inv1', currency: 'USD', exchangeRate: 1.1, paymentMethod: 'cash', documentDiscount: 0.5, sourceRoundsLines: true, reason: 'one came broken',
      })
      expect(f.router.currentRoute.value.fullPath).toBe('/new?relatedInvoiceId=inv1')
      f.unmount()
    })
  }

  it('its share of the invoice\'s discount follows its lines on, as it did before it was kept', async () => {
    const invoiceDiscount = { whole: 7, worth: 70, articles: ['a', 'b'], currency: 'EUR', exchangeRate: 1, own: false, noted: [] }
    const f = await open('credit_note', '?restore=e1', { entityType: 'creditNote', formData: note({ currency: 'EUR', exchangeRate: 1, lines: [line('a', 3, 6)], documentDiscount: 1.8, invoiceDiscount }) })
    expect(f.form.documentDiscount).toBe(1.8)
    f.form.lines[0].quantity = 1
    await settle()
    expect(f.form.documentDiscount).toBe(0.6)
    f.unmount()
  })

  it('another invoice picked on it afterwards is copied, and so is the first one picked again', async () => {
    const f = await open('credit_note', '?restore=e1', { entityType: 'creditNote', formData: note() })
    f.form.relatedInvoiceId = 'inv2'
    for (let i = 0; i < 10; i++) await settle()
    expect(f.lines()).toEqual([['z', 7, 3]])
    f.form.relatedInvoiceId = 'inv1'
    for (let i = 0; i < 10; i++) await settle()
    expect(f.lines()).toEqual([['a', 10, 6], ['b', 2, 5]])
    f.unmount()
  })

  it('a note kept before its invoice was picked takes the invoice picked on it', async () => {
    const f = await open('credit_note', '?restore=e1', { entityType: 'creditNote', formData: note({ relatedInvoiceId: '', contactId: '' }) })
    expect(f.lines()).toEqual([['a', 3, 4.5]])
    f.form.relatedInvoiceId = 'inv2'
    for (let i = 0; i < 10; i++) await settle()
    expect(f.lines()).toEqual([['z', 7, 3]])
    f.unmount()
  })
})

describe('#1793: what the form shows of a kept document', () => {
  it('its party and its invoice by their names, though neither is among the first the pickers read', async () => {
    const f = await open('credit_note', '?restore=e1', { entityType: 'creditNote', formData: note() })
    expect(f.doc.selectedContact.value?._id).toBe('c-inv1')
    expect(f.doc.invoices.value.map((i: any) => i.invoiceNumber)).toEqual(['N-inv1'])
    f.unmount()
  })

  it('the next number of its series, as a new document\'s', async () => {
    const f = await open('credit_note', '?restore=e1', { entityType: 'creditNote', formData: note() })
    expect(f.doc.documentNumber.value).toBe('N-1')
    f.unmount()
  })

  it('a new note opened from its invoice still starts as that invoice', async () => {
    const f = await open('credit_note', '?relatedInvoiceId=inv1')
    expect(f.lines()).toEqual([['a', 10, 6], ['b', 2, 5]])
    expect(f.doc.keptFromNote.value).toBe(false)
    f.unmount()
  })
})

describe('#1793: kept before the deploy', () => {
  const kept = (entityType: string) => [{ id: 'e1', entityType }] as any
  it('the entry says which document it is, whatever its address says', () => {
    const typeOf = (entityType: string, direction: 'incoming' | 'outgoing') => keptDocumentType(kept(entityType)[0], direction)
    expect(['salesInvoice', 'creditNote', 'debitNote'].map(t => typeOf(t, 'outgoing'))).toEqual(['invoice', 'credit_note', 'debit_note'])
    expect(['purchaseInvoice', 'purchaseCreditNote', 'purchaseDebitNote'].map(t => typeOf(t, 'incoming'))).toEqual(['invoice', 'credit_note', 'debit_note'])
  })

  it('a new document is what its entry says, before its address; without an entry, what the address says', async () => {
    const f = await open('credit_note', '', { entityType: 'creditNote', formData: note() })
    const asks = (query: object) => newDocumentType(query, 'outgoing')
    expect([{ restore: 'e1' }, { restore: 'e1', type: 'invoice' }, { type: 'debit_note' }, { restore: 'gone', type: 'debit_note' }, {}].map(asks)).toEqual(['credit_note', 'credit_note', 'debit_note', 'debit_note', ''])
    f.unmount()
    for (const [view, direction] of [['InvoiceFormView', 'outgoing'], ['PurchaseInvoiceFormView', 'incoming']]) {
      expect(readFileSync(join(import.meta.dir, `../../../web/src/modules/invoicing/views/${view}.vue`), 'utf8')).toContain(`const q = newDocumentType(route.query, '${direction}')`)
    }
  })

  it('an entry of the other side, of another form or of none says nothing', () => {
    expect(keptDocumentType(kept('purchaseCreditNote')[0], 'outgoing')).toBe('')
    expect(keptDocumentType(kept('product')[0], 'outgoing')).toBe('')
    expect(keptDocumentType(undefined, 'outgoing')).toBe('')
  })

  // The panel had already brought the note back as an invoice, and it was changed and kept again: nothing of it says
  // whether it was a credit or a debit note.
  it('a note that came back as an invoice and was kept as one: the person is told', async () => {
    for (const [docType, entityType] of [['invoice', 'salesInvoice'], ['purchase_invoice', 'purchaseInvoice']] as const) {
      const f = await open(docType, '?restore=e1', { entityType, formData: note() })
      expect(f.doc.keptFromNote.value).toBe(true)
      expect(f.lines()).toEqual([['a', 3, 4.5]])
      f.unmount()
    }
  })

  it('an invoice, a note, and an invoice that is stored are not', async () => {
    for (const [docType, entityType, over, at] of [['invoice', 'salesInvoice', { relatedInvoiceId: '' }, ''], ['credit_note', 'creditNote', {}, ''], ['invoice', 'salesInvoice', {}, '/doc/inv2']] as const) {
      const f = await open(docType, `${at}?restore=e1`, { entityType, formData: note(over) })
      expect(f.doc.keptFromNote.value).toBe(false)
      f.unmount()
    }
  })
})
