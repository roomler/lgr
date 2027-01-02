import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { shareLeftOf, wholeDiscountOf } from 'config/document-discount'
import { Vue, Pinia, memoryStorage } from '../helpers/vue-harness'

// The form's modules read the stored theme as they load (`plugins/vuetify.ts`): storage first, then the parts.
const storage = memoryStorage()
const { httpClient } = await import('ui-shared/composables/useHttpClient')
const { useFormParty } = await import('../../../web/src/modules/invoicing/composables/document-form/parts/party')
const { DOCUMENT_CONFIGS } = await import('../../../web/src/modules/invoicing/composables/document-form/configs')
const { buildPayload, computeTotals, noteFromInvoice } = await import('../../../web/src/modules/invoicing/composables/document-form/document-payload')
const { invoiceDiscountOf, noteShareOf } = await import('../../../web/src/modules/invoicing/composables/document-form/note-discount')

/**
 * #1789: a note for a part of a document with a discount of the whole takes the share its lines bear. One piece back of a
 * bill of 120.00 with 4.00 off started at 1.68 (all 4.00 off it) instead of 6.23.
 *
 * `parts/party.ts` runs for real on a form state of its own; the API is a fake adapter.
 */
const { ref, computed, reactive, nextTick } = Vue
localStorage.setItem('lgr_locale', 'en')
Pinia.setActivePinia(Pinia.createPinia())
const { useAppStore } = await import('ui-shared/stores/app.store')
useAppStore().currentOrg = { id: 'org1', name: 'Fixture Org', slug: 'fixture' } as any

const row = (productId: string, quantity: number, unitPrice: number, discount = 0, taxRate = 20) => ({ productId, description: productId, quantity, unit: 'pcs', unitPrice, discount, taxRate })
const wire = (p: unknown) => JSON.parse(JSON.stringify(p))
const TYPES = [
  ['purchase_credit_note', 'purchase_invoice'], ['purchase_debit_note', 'purchase_invoice'], ['credit_note', 'invoice'], ['debit_note', 'invoice'],
] as const

/** A document as it is stored: what its form sends. */
function stored(docType: string, _id: string, lines: any[], documentDiscount: number, over: Record<string, unknown> = {}, rounds = false): any {
  const p = wire(buildPayload({ lines, documentDiscount, currency: 'EUR', exchangeRate: 1, ...over } as any, (DOCUMENT_CONFIGS as any)[docType], rounds))
  return { _id, status: 'received', contactId: { _id: 'c9', companyName: 'Fixture' }, ...p, discountTotal: p.discountTotal ?? 0, taxTotal: p.taxTotal ?? 0, ...(rounds ? { roundsLines: true } : {}), ...over }
}
/** 54.00 + 50.00, 4.00 off: 100.00, VAT 20.00, 120.00. */
const bill = (docType: string = 'purchase_invoice', over: Record<string, unknown> = {}) => stored(docType, 'inv1', [row('a', 10, 6, 10), row('b', 10, 5)], 4, over)

let db: Record<string, any> = {}
let asked: string[] = []
const hadAdapter = httpClient.defaults.adapter
httpClient.defaults.adapter = (async (config: any) => {
  const url = String(config.url), q = config.params ?? {}
  const ok = (data: unknown) => ({ data, status: 200, statusText: 'OK', headers: {}, config })
  asked.push(q.relatedInvoiceId ? `${q.type}/${q.direction} of ${q.relatedInvoiceId}` : url)
  const one = /\/invoices\/(\w+)$/.exec(url)
  if (one) return ok({ invoice: wire(db[one[1]!]) })
  if (url.endsWith('/invoices')) return ok({ invoices: wire(Object.values(db).filter(d => q.relatedInvoiceId && d.relatedInvoiceId === q.relatedInvoiceId && d.type === q.type)) })
  if (url.includes('/contact')) return ok({ contacts: [], contact: { _id: 'c9' } })
  throw new Error(`unexpected request ${url}`)
}) as any
afterAll(() => { httpClient.defaults.adapter = hadAdapter; storage.restore() })
beforeEach(() => { db = {}; asked = [] })

const settle = async () => { for (let i = 0; i < 10; i++) { await nextTick(); await new Promise(r => setTimeout(r, 0)) } }

/** The form of a note, new or (`edits`) of a stored one as `load.ts` fills it. */
async function noteForm(docType: string, edits?: any) {
  const config: any = (DOCUMENT_CONFIGS as any)[docType]
  const form = reactive<any>({
    contactId: '', relatedInvoiceId: '', currency: 'EUR', exchangeRate: 1, paymentMethod: '', lines: [], sourceRoundsLines: null, documentDiscount: 0, invoiceDiscount: null,
  })
  const state: any = {
    config, form, isEdit: computed(() => !!edits), invoiceData: ref(edits ?? null), invoiceStatus: ref('draft'), roundsLines: computed(() => edits ? !!edits.roundsLines : !!form.sourceRoundsLines),
    contacts: ref<any[]>([]), warehouses: ref([]), invoices: ref<any[]>([]), loadingContacts: ref(false), sourceUnread: ref(false), reader: {}, unreadInvoice: ref(null), awaitsArticle: ref(false), selectedContact: computed(() => null), baseCurrency: ref('EUR'),
    emptyLine: () => ({ description: '', quantity: 1, unitPrice: 0 }),
  }
  const party = useFormParty(state, { syncDocLevelFromLines: () => {} } as any, { priceOptionsCache: new Map(), docPriceKey: ref(null), useLastPrice: ref(false), reResolveLinePrices: async () => {} } as any,
    { seedUnseededLines: async () => {} } as any, { onProductSelected: async () => {} } as any)
  if (edits) {
    Object.assign(form, { relatedInvoiceId: edits.relatedInvoiceId, documentDiscount: wholeDiscountOf(edits), currency: edits.currency, exchangeRate: edits.exchangeRate ?? 1, lines: wire(edits.lines) })
    await party.followInvoiceDiscount(edits)
  }
  await settle()
  return { form, party, total: () => +computeTotals(form.lines, config, state.roundsLines.value, { whole: form.documentDiscount }).total.toFixed(2) }
}
const opened = async (docType: string) => { const f = await noteForm(docType); await f.party.prefillFromInvoice('inv1'); await settle(); return f }

describe('#1789: a note for a part of a discounted document', () => {
  for (const [docType, of] of TYPES) {
    it(`${docType}: starts as the whole, and follows as lines are removed and lowered`, async () => {
      db.inv1 = bill(of)
      const { form, total } = await opened(docType)
      expect([form.documentDiscount, total()]).toEqual([4, 120])
      form.lines.splice(1, 1)
      await settle()
      expect(form.documentDiscount).toBe(2.08) // 4.00 × 54 / 104
      form.lines[0].quantity = 1
      await settle()
      expect([form.documentDiscount, total()]).toEqual([0.21, 6.23])
      form.lines[0].quantity = 10
      form.lines.push(row('b', 10, 5))
      await settle()
      expect([form.documentDiscount, total()]).toEqual([4, 120])
    })
  }

  it('the invoice picked by hand on the note starts the same way, and another one after it is its own', async () => {
    db.inv1 = bill()
    db.inv2 = stored('purchase_invoice', 'inv2', [row('a', 2, 10)], 0)
    const { form } = await noteForm('purchase_credit_note')
    form.relatedInvoiceId = 'inv1'
    await settle()
    form.lines.splice(0, 1)
    await settle()
    expect(form.documentDiscount).toBe(1.92)
    form.relatedInvoiceId = 'inv2'
    await settle()
    expect([form.documentDiscount, form.invoiceDiscount, form.lines.length]).toEqual([0, null, 1])
  })

  // The lines and the discount came before the currency and the rate: in between the share was another number, and the
  // amount was taken for the person's own (1.20 for 6.88, the review of #1791).
  it('an invoice in another currency picked by hand, before its customer: the note takes its share there too', async () => {
    for (const [docType, of] of TYPES) for (const [currency, exchangeRate] of [['USD', 0.9], ['BGN', 0.511292]] as const) {
      db = { inv1: stored(of, 'inv1', [row('a', 10, 6), row('b', 10, 5)], 5, { currency, exchangeRate }) }
      const { form, total } = await noteForm(docType)
      form.relatedInvoiceId = 'inv1'
      await settle()
      expect([docType, form.currency, form.exchangeRate, form.documentDiscount, form.invoiceDiscount.own]).toEqual([docType, currency, exchangeRate, 5, false])
      form.lines = [{ ...form.lines[0], quantity: 1 }]
      await settle()
      expect([docType, form.documentDiscount, total()]).toEqual([docType, 0.27, 6.88])
    }
  })

  it('a line of text whose words the person changes keeps its share; one they add, and one they empty, has none', async () => {
    const text = (description: string, quantity: number, unitPrice: number) => ({ ...row('', quantity, unitPrice), productId: undefined, description })
    db.inv1 = stored('purchase_invoice', 'inv1', [text('Монтаж', 10, 10), row('b', 10, 10)], 20)
    const { form, total } = await opened('purchase_credit_note')
    form.lines.splice(1, 1)
    await settle()
    expect([form.documentDiscount, total()]).toEqual([10, 108])
    form.lines[0].description = 'Монтаж, върнат'
    await settle()
    expect([form.documentDiscount, total()]).toEqual([10, 108])
    form.lines.push(text('Друго', 1, 50))
    await settle()
    expect(form.documentDiscount).toBe(10)
    form.lines[0].description = ''
    await settle()
    expect(form.documentDiscount).toBe(0)
    // What the note stores names only its own words.
    form.lines[0].description = 'Монтаж, върнат'
    expect(Object.keys(buildPayload({ lines: form.lines, documentDiscount: 0 } as any, (DOCUMENT_CONFIGS as any).purchase_credit_note, false).lines[0]!)).not.toContain('invoiceText')
  })

  it('an amount the person typed stays, 0 too, whatever they do to the lines after', async () => {
    db.inv1 = bill()
    for (const typed of [3, 0]) {
      const { form } = await opened('purchase_credit_note')
      form.lines.splice(1, 1)
      await settle()
      form.documentDiscount = typed
      await settle()
      form.lines[0].quantity = 1
      await settle()
      expect(form.documentDiscount).toBe(typed)
      // Typed as it was offered: still theirs, once they typed another.
      form.documentDiscount = 0.21
      form.lines[0].quantity = 5
      await settle()
      expect(form.documentDiscount).toBe(0.21)
    }
  })

  it('a line the invoice does not have bears none, and an advance bears none', async () => {
    db.inv1 = stored('purchase_invoice', 'inv1', [row('a', 10, 10), row('adv', 1, -60), row('b', 10, 10)], 8)
    const { form } = await opened('purchase_credit_note')
    expect(form.documentDiscount).toBe(8)
    form.lines.splice(1, 2, row('new', 5, 100))
    await settle()
    expect(form.documentDiscount).toBe(4)
    form.lines = [row('adv', 1, -60)]
    await settle()
    expect(form.documentDiscount).toBe(0)
    // Never more than the note's own lines come to: 100.00 beside the advance's -60.00, and all of a wide discount.
    db.inv1 = stored('purchase_invoice', 'inv1', [row('a', 10, 10), row('adv', 1, -60), row('b', 1, 10)], 50)
    const other = await opened('purchase_credit_note')
    other.form.lines.splice(2, 1)
    await settle()
    expect(other.form.documentDiscount).toBe(40)
  })

  it('an invoice without a discount of the whole: nothing more is read, nothing is kept', async () => {
    db.inv1 = stored('invoice', 'inv1', [row('a', 10, 6, 10)], 0)
    const { form } = await opened('credit_note')
    form.lines[0].quantity = 1
    await settle()
    expect([form.documentDiscount, form.invoiceDiscount, asked.filter(a => a.includes(' of '))]).toEqual([0, null, []])
  })
})

describe('#1789: several notes for one document', () => {
  const part = (id: string, qa: number, qb: number, whole: number, over: Record<string, unknown> = {}) =>
    stored('purchase_credit_note', id, [row('a', qa, 6, 10), row('b', qb, 5)].filter(l => l.quantity), whole, { relatedInvoiceId: 'inv1', ...over })
  const start = async (qa: number, qb: number, docType = 'purchase_credit_note') => {
    const { form } = await opened(docType)
    form.lines = [row('a', qa, 6, 10), row('b', qb, 5)].filter(l => l.quantity)
    await settle()
    return form.documentDiscount
  }

  it('the one that completes it takes the rest to the cent; one that a person gave less leaves more', async () => {
    db.inv1 = bill()
    db.n1 = part('n1', 3, 0, 0.62)
    expect(await start(3, 0)).toBe(0.62)
    db.n2 = part('n2', 3, 0, 0.62)
    expect(await start(4, 10)).toBe(2.76) // its own share is 2.75
    db.n1 = part('n1', 3, 0, 0)
    expect(await start(4, 10)).toBe(3.38)
    db.n1 = part('n1', 3, 0, 3.5)
    expect(await start(3, 0)).toBe(0)
  })

  it('credited whole, debited whole, and credited whole again: the discount is given back each time', async () => {
    for (const [docType, other] of [['purchase_credit_note', 'purchase_debit_note'], ['purchase_debit_note', 'purchase_credit_note']] as const) {
      const of = (id: string, type: string, qa: number, qb: number, whole: number, over = {}) => stored(type, id, [row('a', qa, 6, 10), row('b', qb, 5)].filter(l => l.quantity), whole, { relatedInvoiceId: 'inv1', ...over })
      db = { inv1: bill(), n1: of('n1', docType, 10, 10, 4) }
      expect(await start(10, 10, docType)).toBe(0)
      db.n2 = of('n2', other, 10, 10, 4)
      expect(await start(10, 10, docType)).toBe(4)
      expect(await start(1, 0, docType)).toBe(0.21)
      db.n3 = of('n3', docType, 3, 0, 0.62)
      expect(await start(7, 10, docType)).toBe(3.38)
      // Not by one that charges nothing yet, nor by a void one.
      delete db.n3
      for (const status of ['draft', 'voided']) {
        db.n2 = of('n2', other, 10, 10, 4, { status })
        expect([status, await start(10, 10, docType)]).toEqual([status, 0])
      }
      // Never more than the invoice's own, where a person gave none back.
      db = { inv1: bill(), n1: of('n1', docType, 10, 10, 0), n2: of('n2', other, 10, 10, 4) }
      expect(await start(10, 10, docType)).toBe(4)
      // Beside notes that fit into the invoice it changes nothing: the last still takes the rest to the cent.
      db = { inv1: bill(), n1: of('n1', docType, 6, 0, 1.26), n2: of('n2', other, 1, 0, 0.21) }
      expect(await start(4, 10, docType)).toBe(2.74)
    }
  })

  it('a void note took nothing, and a debit note takes nothing from a credit note', async () => {
    db.inv1 = bill()
    db.n1 = part('n1', 10, 10, 4, { status: 'voided' })
    expect(await start(10, 10)).toBe(4)
    db.n1 = part('n1', 10, 10, 4)
    expect([await start(10, 10), await start(10, 10, 'purchase_debit_note')]).toEqual([0, 4])
  })

  it('a draft counts while both fit into the invoice, and never takes from a note over the whole', async () => {
    db.inv1 = bill()
    db.n1 = part('n1', 1, 0, 0.2, { status: 'draft' })
    expect([await start(10, 10), await start(9, 10)]).toEqual([4, 3.8])
  })

  it('a stored note follows its lines on where its amount is their share, and keeps one a person gave', async () => {
    db.inv1 = bill()
    db.n1 = part('n1', 10, 10, 4)
    const follows = await noteForm('purchase_credit_note', db.n1)
    expect(follows.form.documentDiscount).toBe(4) // its own discount is not another note's
    follows.form.lines = [row('a', 1, 6, 10)]
    await settle()
    expect(follows.form.documentDiscount).toBe(0.21)
    db.n1 = part('n1', 10, 10, 3, { status: 'draft' })
    const own = await noteForm('purchase_credit_note', db.n1)
    own.form.lines = [row('a', 1, 6, 10)]
    await settle()
    expect(own.form.documentDiscount).toBe(3)
  })

  it('a copy of a note is one more note', async () => {
    db.inv1 = bill()
    db.n1 = part('n1', 1, 0, 0.5)
    const { form, party } = await noteForm('purchase_credit_note')
    await party.prefillFromCopy('n1')
    await settle()
    expect(form.documentDiscount).toBe(0.21)
    form.lines[0].quantity = 2
    await settle()
    expect(form.documentDiscount).toBe(0.42)
  })

  it('in the invoice\'s currency, and in another one', async () => {
    db.inv1 = bill('purchase_invoice', { currency: 'USD', exchangeRate: 0.9 })
    db.n1 = part('n1', 1, 0, 0.5, { currency: 'USD', exchangeRate: 0.8 }) // the dollar of another day is still a dollar
    const { form } = await opened('purchase_credit_note')
    form.lines = [row('a', 9, 6, 10), row('b', 10, 5)]
    await settle()
    expect([form.currency, form.exchangeRate, form.documentDiscount]).toEqual(['USD', 0.9, 3.5])
    // A bill in leva from before the euro, its notes in euro: 19.5583 leva are 10.00.
    const lev = 1.95583
    db.inv1 = stored('purchase_invoice', 'inv1', [row('a', 10, 6 * lev), row('b', 10, 5 * lev)], 11, { currency: 'BGN', exchangeRate: 1 / lev })
    db.n1 = stored('purchase_credit_note', 'n1', [row('a', 5, 6)], 1.53, { relatedInvoiceId: 'inv1' })
    const second = await opened('purchase_credit_note')
    Object.assign(second.form, { currency: 'EUR', exchangeRate: 1, lines: [row('a', 5, 6), row('b', 10, 5)] })
    await settle()
    expect(second.form.documentDiscount).toBe(4.09) // 11.00 leva are 5.62
    // Its prices in euro are to the cent, so its lines come to a little less than the bill: still the whole of it.
    db = { inv1: stored('purchase_invoice', 'inv1', [row('a', 10, 11.74), row('b', 10, 9.78)], 100, { currency: 'BGN', exchangeRate: 1 / lev }) }
    const third = await opened('purchase_credit_note')
    Object.assign(third.form, { currency: 'EUR', exchangeRate: 1, lines: [row('a', 10, 6), row('b', 10, 5)] })
    await settle()
    expect(third.form.documentDiscount).toBe(51.13)
  })

  it('any split of any document: never more than its discount, and the last note takes the rest', () => {
    let seed = 11
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647
    for (let i = 0; i < 4000; i++) {
      const rounds = i % 2 === 0, [docType, of] = TYPES[i % 4]!, config = (DOCUMENT_CONFIGS as any)[docType]
      const lines = Array.from({ length: 1 + Math.floor(rnd() * 6) }, (_, n) => row(`p${n}`, 1 + Math.floor(rnd() * 20), +(0.5 + rnd() * 90).toFixed(4), i % 3 ? 0 : Math.floor(rnd() * 30), n % 2 ? 9 : 20))
      const net = lines.reduce((s, l) => s + l.quantity * l.unitPrice * (1 - l.discount / 100), 0)
      const doc = stored(of, 'inv1', lines, +(0.05 + rnd() * net * 0.6).toFixed(2), {}, rounds)
      const whole = wholeDiscountOf(doc)
      const over = noteFromInvoice(doc, 'EUR')
      expect([over.documentDiscount, buildPayload({ lines: over.lines, documentDiscount: over.documentDiscount } as any, config, rounds).total]).toEqual([whole, doc.total])
      const left = lines.map(l => l.quantity), notes: any[] = []
      for (let k = 0; left.some(q => q > 0); k++) {
        const take = left.map(q => (k === 3 ? q : Math.floor(rnd() * (q + 1))))
        if (!take.some(q => q > 0)) continue
        take.forEach((q, n) => { left[n]! -= q })
        const own = lines.map((l, n) => ({ ...l, quantity: take[n]! })).filter(l => l.quantity > 0)
        const share = noteShareOf(invoiceDiscountOf(doc, { same: notes, other: [] }, 'EUR')!, own, rounds, doc, 'EUR')
        notes.push(stored(docType, `n${k}`, own, share, { relatedInvoiceId: 'inv1' }, rounds))
        const took = notes.reduce((s, n) => s + wholeDiscountOf(n), 0)
        expect(took).toBeLessThanOrEqual(whole + 1e-9)
      }
      // ⚠ Beside a line's own discount a last rest of a few cents cannot be told from its rounding (`readDiscounts`), and none
      // would be written; no split here ends on one.
      expect(+notes.reduce((s, n) => s + wholeDiscountOf(n), 0).toFixed(2)).toBe(whole)
    }
  }, 60_000)
})

describe("#1789: a document's lines after its discount", () => {
  it('what is left of each adds up to its net', () => {
    expect(shareLeftOf(bill())).toBeCloseTo(100 / 104, 12)
    expect([shareLeftOf({ lines: [row('a', 1, 5)], discountTotal: 0, total: 6, taxTotal: 1 }), shareLeftOf(stored('purchase_invoice', 'x', [row('a', 10, 6)], 60))]).toEqual([1, 0])
  })
})
