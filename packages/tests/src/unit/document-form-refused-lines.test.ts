import { describe, it, expect, afterAll, beforeEach } from 'bun:test'
import { Vue, memoryStorage, mountRoutes, settle } from '../helpers/vue-harness'
import en from '../../../ui-shared/src/locales/en.json'

// The form's modules read the stored theme as they load (`plugins/vuetify.ts`): storage first, then the form.
const storage = memoryStorage()
localStorage.setItem('lgr_locale', 'en')
const { httpClient } = await import('ui-shared/composables/useHttpClient')
const { useAppStore } = await import('ui-shared/stores/app.store')
const { useDocumentForm } = await import('../../../web/src/modules/invoicing/composables/document-form/useDocumentForm')
const { DOCUMENT_CONFIGS } = await import('../../../web/src/modules/invoicing/composables/document-form/configs')

/**
 * #1485: the whole `useDocumentForm` on a stored draft invoice, the API a fake adapter. A stored quantity of 0 is shown
 * as 0, and a refusal of the lines by `/send` is marked on its row and said in the reader's words whichever way the
 * issue went: straight, or through the transfer dialog or the stock-note question.
 */
const line = (o: Record<string, unknown>) => ({ description: 'Bolt', productId: 'p1', quantity: 2, unit: 'pcs', unitPrice: 10, discount: 0, taxRate: 20, warehouseId: 'w1', ...o })
const SERVER_WORDS = 'Line 2: no article chosen. This organization takes only articles of its catalogue on a sales document: choose the article, or delete the line.'
const LINES_REFUSED = { code: 'line_without_article', lines: [{ line: 2, problem: 'no_article' }], message: SERVER_WORDS }

/** What the fake server holds and answers, set by each test. */
let stored: any[]
let short: boolean
let overlap: boolean
let refusal: Record<string, unknown>
let sent: any[]
beforeEach(() => {
  stored = [line({}), line({ productId: undefined, description: 'Delivery', unitPrice: 5 })]
  short = false
  overlap = false
  refusal = LINES_REFUSED
  sent = []
})

const adapter = async (config: any) => {
  const url = String(config.url)
  const ok = (data: unknown) => ({ data, status: 200, statusText: 'OK', headers: {}, config })
  if (url.endsWith('/invoices/inv1/send')) {
    sent.push(JSON.parse(config.data))
    throw Object.assign(new Error('refused'), { response: { status: 422, data: refusal } })
  }
  if (url.endsWith('/invoices/inv1')) {
    return ok({ invoice: { _id: 'inv1', type: 'invoice', direction: 'outgoing', status: 'draft', invoiceNumber: 'DRAFT-1', contactId: { _id: 'c1', companyName: 'Client' }, issueDate: '2026-06-15T00:00:00.000Z', currency: 'EUR', paymentMethod: 'bank_transfer', lines: stored } })
  }
  if (url.endsWith('/dispatch-overlap')) return ok({ overlap: overlap ? { notes: [{ id: 'n1', number: 'SHP-1' }] } : null })
  if (url.endsWith('/stock-availability/check')) return ok(short ? { sufficient: false, shortfalls: [], proposals: [{ productId: 'p1', sources: [{ available: 5 }] }], allResolvable: true, negativeAllowed: true } : { sufficient: true })
  if (url.endsWith('/stock-availability/create-transfers')) return ok({ transferIds: ['t1'] })
  // The pickers' lists and what else the form reads: empty.
  return ok({ contacts: [], warehouses: [], invoices: [], products: [], options: [], total: 0 })
}
const hadAdapter = httpClient.defaults.adapter
httpClient.defaults.adapter = adapter as any
afterAll(() => {
  httpClient.defaults.adapter = hadAdapter
  storage.restore()
})

const vueI18n: typeof import('vue-i18n') = await import(Bun.resolveSync('vue-i18n', Bun.resolveSync('ui-shared/package.json', import.meta.dir)))
const wait = async () => { for (let i = 0; i < 20; i++) await settle() }

async function openForm() {
  let doc!: ReturnType<typeof useDocumentForm>
  const Page = Vue.defineComponent({ setup() { doc = useDocumentForm(DOCUMENT_CONFIGS.invoice); return () => null } })
  const i18n = vueI18n.createI18n({ legacy: false, locale: 'en', messages: { en: en as any }, missingWarn: false, fallbackWarn: false }) as any
  const mounted = await mountRoutes([{ path: '/sales/:id', component: Page }], '/sales/inv1', undefined, [i18n], (pinia) => {
    const store = useAppStore(pinia)
    store.currentOrg = { id: 'o1', name: 'Org', slug: 'org', settings: {} } as any
    store.token = 't'
  })
  await wait()
  return { doc, unmount: mounted.unmount }
}

/** Press Issue and answer Yes to the payment method. */
async function issue(doc: ReturnType<typeof useDocumentForm>) {
  const pressed = doc.issueFromForm(null)
  await wait()
  if (doc.paymentConfirm.value) doc.answerPayment(true)
  await pressed
  await wait()
}

/** What the form says of the refusal: each row's mark, the top message, and the server's own words beside it. */
const said = (doc: ReturnType<typeof useDocumentForm>) => ({
  rows: doc.form.lines.slice(0, 2).map((l: any) => doc.lineRefusalOf(l)), top: doc.refusal.value, issueError: doc.issueError.value,
})
const MARKED = {
  rows: ['', (en as any).invoicing.lineRefusal.noArticle],
  top: String((en as any).invoicing.lineRefusal.blocked).replace('{lines}', '2'),
  issueError: '',
}

describe('a stored line at quantity 0 (#1485)', () => {
  it('is shown as 0, never as 1, and is marked when the document is issued', async () => {
    stored = [line({}), line({ quantity: 0 }), line({ quantity: undefined })]
    const { doc, unmount } = await openForm()
    expect(doc.form.lines.map((l: any) => l.quantity)).toEqual([2, 0, 1])
    await issue(doc)
    expect(doc.lineRefusalOf(doc.form.lines[1])).toBe((en as any).invoicing.lineRefusal.zeroQuantity)
    expect(sent).toEqual([])
    unmount()
  }, 60_000)
})

describe('a refusal of the lines by the issue is marked on its row (#1485)', () => {
  it('issued straight', async () => {
    const { doc, unmount } = await openForm()
    await issue(doc)
    expect(sent).toHaveLength(1)
    expect(said(doc)).toEqual(MARKED)
    unmount()
  }, 60_000)

  it('issued with the transfers, or without them: the dialog closes', async () => {
    short = true
    for (const answer of ['confirmTransfers', 'issueWithoutTransfers'] as const) {
      sent = []
      const { doc, unmount } = await openForm()
      await issue(doc)
      expect({ answer, open: doc.transfer.open.value, sent: sent.length }).toEqual({ answer, open: true, sent: 0 })
      await doc[answer]([{ productId: 'p1' }])
      await wait()
      expect(sent).toEqual([answer === 'confirmTransfers' ? { pendingTransferIds: ['t1'] } : {}])
      expect({ answer, open: doc.transfer.open.value, ...said(doc) }).toEqual({ answer, open: false, ...MARKED })
      unmount()
    }
  }, 60_000)

  it('issued despite the stock notes the question named, and once it was linked to one', async () => {
    for (const answer of ['issueDespiteOverlap', 'overlapLinked'] as const) {
      overlap = true
      sent = []
      const { doc, unmount } = await openForm()
      await issue(doc)
      expect({ answer, asked: !!doc.dispatchOverlap.value, sent: sent.length }).toEqual({ answer, asked: true, sent: 0 })
      overlap = false
      const answered = answer === 'overlapLinked' ? doc.overlapLinked(false) : doc.issueDespiteOverlap()
      await wait()
      if (doc.paymentConfirm.value) doc.answerPayment(true)
      await answered
      await wait()
      expect(sent).toHaveLength(1)
      expect({ answer, ...said(doc) }).toEqual({ answer, ...MARKED })
      unmount()
    }
  }, 60_000)

  it('another refusal keeps the transfer dialog open and the server\'s words', async () => {
    short = true
    refusal = { code: 'contact_required', message: 'Choose the customer first' }
    const { doc, unmount } = await openForm()
    await issue(doc)
    await doc.confirmTransfers([{ productId: 'p1' }])
    await wait()
    expect({ open: doc.transfer.open.value, ...said(doc) }).toEqual({ open: true, rows: ['', ''], top: '', issueError: 'Choose the customer first' })
    unmount()
  }, 60_000)
})
