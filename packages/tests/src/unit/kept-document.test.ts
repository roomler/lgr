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
const { useSnackbar } = await import('ui-shared/composables/useSnackbar')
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
/** An invoice whose reading waits, by its id. */
const held: Record<string, Promise<void> | undefined> = {}
/** The invoices the server does not give. */
const broken = new Set<string>()
const hadAdapter = httpClient.defaults.adapter
httpClient.defaults.adapter = (async (config: any) => {
  const url = String(config.url).replace(/^.*\/org\/[^/]+/, '')
  const ok = (data: unknown) => ({ data: JSON.parse(JSON.stringify(data)), status: 200, statusText: 'OK', headers: {}, config })
  const doc = /^\/invoices\/(\w+)$/.exec(url), contact = /^\/invoicing\/contact\/([\w-]+)$/.exec(url)
  if (doc) await held[doc[1]!]
  if (doc && broken.has(doc[1]!)) throw Object.assign(new Error('500'), { isAxiosError: true, response: { status: 500, data: {} } })
  if (doc && db[doc[1]!]) return ok({ invoice: db[doc[1]!] })
  const article = /^\/warehouse\/product\/(\w+)$/.exec(url)
  if (article) {
    await held[article[1]!]
    if (broken.has(article[1]!)) throw Object.assign(new Error('500'), { isAxiosError: true, response: { status: 500, data: {} } })
    return ok({ product: { _id: article[1], name: article[1], unit: 'pcs', sellingPrice: 10, taxRate: 20 } })
  }
  if (contact) return ok({ contact: { _id: contact[1], companyName: 'By id' } })
  return ok({ contacts: [], invoices: [], warehouses: [], products: [], categories: [], next: 'N-1' })
}) as any
afterAll(() => {
  httpClient.defaults.adapter = hadAdapter
  storage.restore()
  // What was said here is on the one message line of the run: a later file asks that nothing is said.
  useSnackbar().snackbar.queue.length = 0
  useSnackbar().hideSnackbar()
})

type Kept = { entityType: string; formData: Record<string, unknown>; record?: Record<string, unknown> }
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
  return { doc, form: doc.form, router: m.router, unmount: m.unmount, said: () => useSnackbar().snackbar.message, lines: () => doc.form.lines.filter((l: any) => l.productId).map((l: any) => [l.productId, l.quantity, l.unitPrice]) }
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
    const f = await open('credit_note', '?restore=e1', { entityType: 'creditNote', formData: note({ lines: [{ ...line('a', 3, 4.5), chargedPrice: 4.5 }] }) })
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

describe('#1898: the lines of what a form is filled from are on it once', () => {
  const some = async () => { for (let i = 0; i < 12; i++) await settle() }
  const rows = (id: string) => db[id].lines.map((l: any) => [l.productId, l.quantity, l.unitPrice])
  db.twins = invoice('twins', { lines: [line('a', 1, 5), line('a', 1, 5), line('b', 2, 5)] })
  db.hundred = invoice('hundred', { lines: Array.from({ length: 100 }, (_, i) => line(`p${i % 60}`, 1 + (i % 3), 5)) })
  db.source = invoice('source', { notes: 'of the source', terms: 'its terms' })
  const pick = async (f: Awaited<ReturnType<typeof open>>, ...ids: string[]) => { for (const id of ids) { f.form.relatedInvoiceId = id; await some() } }
  /** What the form would keep of itself now, left before the invoice `unread` was read. */
  const left = (f: Awaited<ReturnType<typeof open>>, unread: string) => ({
    entityType: 'creditNote', formData: { ...JSON.parse(JSON.stringify(f.form)), relatedInvoiceId: unread }, record: { sourceUnread: true },
  })

  for (const id of ['inv1', 'twins', 'hundred']) {
    it(`${id}: picked, another, picked again, and picked again once more after the field was emptied`, async () => {
      const f = await open('credit_note', '')
      await pick(f, id, 'inv2', id)
      expect(f.lines()).toEqual(rows(id))
      await pick(f, '', id)
      expect(f.lines()).toEqual(rows(id))
      f.unmount()
    })

    it(`${id}: two lines changed, the field emptied and the same invoice picked again: both changes stay, each in its place`, async () => {
      const f = await open('credit_note', '')
      await pick(f, id)
      f.form.lines[0].quantity = 31
      f.form.lines[1].quantity = 32
      await pick(f, '', id)
      const [one, two, ...rest] = rows(id)
      expect(f.lines()).toEqual([[one[0], 31, one[2]], [two[0], 32, two[2]], ...rest])
      f.unmount()
    })

    it(`${id}: read, another by mistake, picked again and left before it was read: opened, each line is there once`, async () => {
      const f = await open('credit_note', '')
      await pick(f, id)
      const kept = left(f, id), other = left(f, 'inv2')
      f.unmount()
      const again = await open('credit_note', '?restore=e1', kept)
      expect(again.lines()).toEqual(rows(id))
      again.unmount()
      const another = await open('credit_note', '?restore=e1', other)
      expect(another.lines()).toEqual(rows('inv2'))
      another.unmount()
    })
  }

  it('the invoice replaced by another: what the person typed stays under it, and it is said; a changed line goes with its invoice', async () => {
    const f = await open('credit_note', '')
    await pick(f, 'inv1')
    f.form.lines[1].quantity = 1
    f.form.lines.push({ ...line('own', 4, 9) })
    const { snackbar, hideSnackbar } = useSnackbar()
    snackbar.queue.length = 0 // an error another file left there
    hideSnackbar()
    await pick(f, 'inv2')
    expect(f.lines()).toEqual([['z', 7, 3], ['own', 4, 9]])
    expect(f.said()).toBe('Lines you entered or changed stay on the document: 1. Check them.')
    await pick(f, 'inv1')
    expect(f.lines()).toEqual([['a', 10, 6], ['b', 2, 5], ['own', 4, 9]])
    f.unmount()
  })

  it('kept before the other invoice was read: the same', async () => {
    const f = await open('credit_note', '')
    await pick(f, 'inv1')
    f.form.lines[1].quantity = 1
    f.form.lines.push({ ...line('own', 4, 9) })
    const kept = [left(f, 'inv2'), left(f, 'inv1')]
    f.unmount()
    for (const [k, first] of [[kept[0]!, [['z', 7, 3]]], [kept[1]!, [['a', 10, 6], ['b', 1, 5]]]] as const) {
      const again = await open('credit_note', '?restore=e1', k)
      expect(again.lines()).toEqual([...first, ['own', 4, 9]] as any)
      again.unmount()
    }
  })

  it('a copy left before its source was read: the typed line right after the source\'s, no empty row between, and the typed notes', async () => {
    const formData = { lines: [line('own', 4, 9), { description: '', quantity: 1, unitPrice: 0 }], notes: 'mine', terms: '' }
    const f = await open('invoice', '?copyOf=source&restore=e1', { entityType: 'invoice', formData, record: { sourceUnread: true } })
    expect(f.form.lines.map((l: any) => l.productId ?? '-')).toEqual(['a', 'b', 'own', '-'])
    expect([f.form.notes, f.form.terms]).toEqual(['mine', 'its terms'])
    f.unmount()
  })

  describe('#1915: an invoice that was not read is not named', () => {
    const own = { ...line('own', 4, 9) }
    const state = (f: Awaited<ReturnType<typeof open>>) => [f.form.relatedInvoiceId, f.doc.relatedInvoiceText.value, f.lines()]
    const words = 'could not be read, so this document does not name it'

    for (const first of ['inv1', '']) {
      it(`${first || 'none'} before it: the field is empty, its number is said, a typed line stays; picked again it is read`, async () => {
        const f = await open('credit_note', '')
        if (first) await pick(f, first)
        f.doc.invoices.value = [{ _id: 'inv2', invoiceNumber: 'N-inv2' }]
        f.form.lines = [...f.form.lines, own]
        const before = f.lines()
        broken.add('inv2')
        f.doc.relatedInvoiceText.value = 'N-inv2'
        await pick(f, 'inv2')
        expect(state(f)).toEqual(['', '', before])
        expect(f.doc.refusal.value).toContain(`Invoice N-inv2 ${words}`)
        broken.clear()
        await pick(f, 'inv2')
        expect(state(f)).toEqual(['inv2', '', [...rows('inv2'), ['own', 4, 9]]])
        expect(f.doc.refusal.value).toBe('')
        f.unmount()
      })
    }

    it('the first one fails after another was picked: the picked one stays, and nothing is said', async () => {
      const f = await open('credit_note', '')
      let go = () => {}
      held.inv2 = new Promise((r) => { go = r })
      broken.add('inv2')
      await pick(f, 'inv2', 'inv1')
      go()
      await some()
      held.inv2 = undefined
      broken.clear()
      expect(state(f)).toEqual(['inv1', '', rows('inv1')])
      expect(f.doc.refusal.value).toBe('')
      f.unmount()
    })

    it('a kept one fails after another was picked: the picked one stays, and nothing is said', async () => {
      let go = () => {}
      held.inv1 = new Promise((r) => { go = r })
      broken.add('inv1')
      const f = await open('credit_note', '?restore=e1', { entityType: 'creditNote', formData: note({ lines: [] }), record: { sourceUnread: true, unreadInvoice: 'N-9' } })
      await pick(f, 'inv2')
      go()
      await some()
      held.inv1 = undefined
      broken.clear()
      expect(state(f)).toEqual(['inv2', '', rows('inv2')])
      expect(f.doc.refusal.value).toBe('')
      f.unmount()
    })

    it('no answer at all: the save that goes on after its wait names it no more, and a late answer writes nothing', async () => {
      const f = await open('credit_note', '')
      await pick(f, 'inv1')
      let go = () => {}
      held.inv2 = new Promise((r) => { go = r })
      await pick(f, 'inv2')
      await f.doc.onSave()
      expect(f.doc.refusal.value).toContain(words)
      go()
      await some()
      held.inv2 = undefined
      expect(state(f)).toEqual(['', '', rows('inv1')])
      f.unmount()
    })

    it('a note opened from it, and a kept one: said, by the number that was kept with it', async () => {
      broken.add('inv1')
      const kept = { entityType: 'creditNote', formData: note(), record: { sourceUnread: true, unreadInvoice: 'N-9' } }
      for (const [query, entry, said, lines] of [['?relatedInvoiceId=inv1', undefined, `The invoice ${words}`, []], ['?restore=e1', kept, `Invoice N-9 ${words}`, [['a', 3, 4.5]]]] as const) {
        const f = await open('credit_note', query, entry)
        expect(state(f)).toEqual(['', '', lines as any])
        expect(f.doc.refusal.value).toContain(said)
        f.unmount()
      }
      broken.clear()
    })
  })

  describe('#1914: a document opened from an article takes no line the person has taken meanwhile', () => {
    const names = (f: Awaited<ReturnType<typeof open>>) => f.form.lines.map((l: any) => l.productId ?? l.description)
    const article = (id: string) => ({ _id: id, name: id, unit: 'pcs', sellingPrice: 3, taxRate: 20 })
    async function opened(meanwhile: (f: Awaited<ReturnType<typeof open>>) => unknown) {
      let go = () => {}
      held.art = new Promise((r) => { go = r })
      const f = await open('invoice', '?productId=art')
      await meanwhile(f)
      go()
      await some()
      held.art = undefined
      const now = names(f)
      f.unmount()
      return now
    }

    it('one scanned stands under it; one picked, a text, and a line whose Details are open keep the first line', async () => {
      expect(await opened(() => {})).toEqual(['art', ''])
      expect(await opened((f) => f.doc.onProductScanned(article('two'), f.form.lines[0], true))).toEqual(['art', 'two', ''])
      expect(await opened(async (f) => { f.form.lines[0].productId = 'two'; await f.doc.onProductSelected(0, article('two')) })).toEqual(['two', 'art', ''])
      expect(await opened((f) => { f.form.lines[0].description = 'a text' })).toEqual(['a text', 'art', ''])
      expect(await opened((f) => f.doc.openProductPicker(0))).toEqual(['', 'art', ''])
      expect(await opened((f) => { f.form.lines.length = 0 })).toEqual(['art', ''])
    })

    it('not read: what the person put on the first line stays, and so does a line whose Details are open', async () => {
      broken.add('art')
      expect(await opened(async (f) => { f.form.lines[0].productId = 'two'; await f.doc.onProductSelected(0, article('two')) })).toEqual(['two', ''])
      expect(await opened(async (f) => { await f.doc.onProductScanned(article('two'), f.form.lines[0], true); f.doc.openProductPicker(0) })).toEqual(['', 'two', ''])
      broken.clear()
    })

    it('not read: no empty line is left over the one scanned meanwhile', async () => {
      broken.add('art')
      expect(await opened((f) => f.doc.onProductScanned(article('two'), f.form.lines[0], true))).toEqual(['two', ''])
      expect(await opened(() => {})).toEqual([''])
      broken.clear()
    })
  })

  db.noted = { ...invoice('noted', { lines: [line('a', 1, 6)] }), type: 'credit_note', relatedInvoiceId: 'inv1' }
  for (const [what, query, waits, kept] of [
    ['a kept note is read again', '?restore=e1', 'inv1', { entityType: 'creditNote', formData: note({ lines: [] }), record: { sourceUnread: true } }],
    ['a note opened from its invoice reads it', '?relatedInvoiceId=inv1', 'inv1', undefined],
    ['a note is copied', '?copyOf=noted', 'noted', undefined],
  ] as const) {
    it(`another invoice picked while ${what}: the picked one stays`, async () => {
      let go = () => {}
      held[waits] = new Promise((r) => { go = r })
      const f = await open('credit_note', query, kept)
      await pick(f, 'inv2')
      go()
      await some()
      held[waits] = undefined
      expect([f.form.relatedInvoiceId, f.form.contactId, f.lines()]).toEqual(['inv2', 'c-inv2', rows('inv2')])
      f.unmount()
    })
  }

  it('a price for the whole document is no change of a line: the lines of the invoice replaced go', async () => {
    const f = await open('credit_note', '')
    await pick(f, 'inv1')
    f.doc.docPriceKey.value = 'tier'
    for (const l of f.form.lines) l.unitPrice = 4
    await pick(f, 'inv2')
    expect(f.lines()).toEqual(rows('inv2'))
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

describe('#1801: unsaved work of a document is not lost in silence', () => {
  /** The panel after the form is left, the question answered with OK. */
  async function leave(f: Awaited<ReturnType<typeof open>>, to = '/elsewhere') {
    const store = usePendingChangesStore()
    const moving = f.router.push(to)
    await settle()
    const asked = store.leaveDialogOpen
    if (asked) store.resolveLeaveDecision('ok')
    await moving
    return { asked, kept: store.entries as any[] }
  }

  it('the two print notes count as typed, are kept, and come back', async () => {
    const f = await open('invoice', '')
    f.doc.printNote.value = 'Deliver to the back door'
    f.doc.companionNote.value = 'Batch 7'
    const { asked, kept } = await leave(f)
    f.unmount()
    expect(asked).toBe(true)
    expect([kept[0].formData.printNote, kept[0].formData.companionNote]).toEqual(['Deliver to the back door', 'Batch 7'])
    const g = await open('invoice', '?restore=e1', { entityType: 'salesInvoice', formData: kept[0].formData })
    expect([g.doc.printNote.value, g.doc.companionNote.value]).toEqual(['Deliver to the back door', 'Batch 7'])
    // They are the document's own refs, never fields of the form, which go out with a save as they are.
    expect(Object.keys(g.form).filter((k) => /printNote|companionNote/.test(k))).toEqual([])
    g.unmount()
  })

  it('a stored document\'s entry from before keeps the notes the document has; one with notes of its own shows them', async () => {
    db.inv3 = invoice('inv3', { issueDate: '2026-12-29', printNote: 'stored', companionNote: 'stored too' })
    const formData = note({ relatedInvoiceId: '' })
    for (const [over, shown] of [[{}, ['stored', 'stored too']], [{ printNote: 'typed', companionNote: '' }, ['typed', '']]] as const) {
      const f = await open('invoice', '/doc/inv3?restore=e1', { entityType: 'salesInvoice', formData: { ...formData, ...over } })
      for (let i = 0; i < 10; i++) await settle() // the document is read first, and the entry goes over it (#1808)
      expect([f.doc.printNote.value, f.doc.companionNote.value]).toEqual([...shown])
      f.unmount()
    }
  })

  // Issue, Print and Send save a form that differs from what is stored first: opened again, it said it did not, and the
  // stored figures were issued under the ones on the screen.
  it('a stored document opened again from the panel says it is not stored; one just read does not', async () => {
    db.inv4 = invoice('inv4', { issueDate: '2026-12-20', dueDate: '2026-12-30' })
    const formData = note({ relatedInvoiceId: '' })
    for (const [at, kept, dirty] of [['/doc/inv4?restore=e1', true, true], ['/doc/inv4', false, false]] as const) {
      const f = await open('invoice', at, kept ? { entityType: 'salesInvoice', formData } : undefined)
      expect([at, f.doc.isDirtyNow.value]).toEqual([at, dirty])
      f.unmount()
    }
  })

  it('it is known by its party and its first article', async () => {
    const f = await open('credit_note', '?restore=e1', { entityType: 'creditNote', formData: note({ lines: [line('a', 3, 4.5), line('b', 1, 1)] }) })
    f.form.lines[0].quantity = 2
    const { kept } = await leave(f)
    expect(kept[0].previewFields.map((p: any) => p.value).filter(Boolean)).toEqual(['By id', 'a +1'])
    expect(kept[0].entityType).toBe('creditNote')
    f.unmount()
  })

  it('another type, or a new one made from something else, asks about what was typed; the default type said aloud does not', async () => {
    for (const [to, asks] of [['/new?type=credit_note', true], ['/new?copyOf=inv1', true], ['/new?productId=a', true], ['/new?type=invoice', false], ['/new?tab=files', false]] as const) {
      const f = await open('invoice', '')
      f.form.reason = 'typed'
      expect([to, (await leave(f, to)).asked]).toEqual([to, asks])
      f.unmount()
    }
  })

  it('nobody typed: what an invoice, a copy or an article filled in is no edit', async () => {
    for (const [docType, query] of [['invoice', ''], ['invoice', '?copyOf=inv1'], ['credit_note', '?relatedInvoiceId=inv1'], ['purchase_credit_note', '?relatedInvoiceId=inv1'], ['proforma', '?copyOf=inv1']] as const) {
      const f = await open(docType, query)
      expect([docType, query, (await leave(f, '/new?type=other')).asked]).toEqual([docType, query, false])
      f.unmount()
    }
  })
})
