import { describe, it, expect, beforeEach, afterAll } from 'bun:test'
import { Vue, Pinia, settle, memoryStorage } from '../helpers/vue-harness'

// The API modules read the org from the app store, which reads the browser's storage as it loads.
const storage = memoryStorage()
localStorage.setItem('lgr_locale', 'en') // the app store reads it as it is made; there is no browser to ask
const { httpClient } = await import('ui-shared/composables/useHttpClient')
Pinia.setActivePinia(Pinia.createPinia())
const { useAppStore } = await import('ui-shared/stores/app.store')
useAppStore().currentOrg = { id: 'o1', name: 'Fixture Org', slug: 'fixture' } as any
const { useFormPricing } = await import('../../../web/src/modules/invoicing/composables/document-form/parts/pricing')
const { useFormProducts } = await import('../../../web/src/modules/invoicing/composables/document-form/parts/products')
const { seedPicked, articleReader } = await import('ui-shared/composables/gr-product-update')
const { pricesSettled } = await import('ui-shared/composables/price-lookups')
const { fetchPriceOptions } = await import('ui-shared/composables/usePriceOptions')

/**
 * #1892: a price a person typed stays, whichever answer about the line comes after it: the price of its article, of its
 * quantity or its customer, the document-wide price, the customer's last one. Each answer here waits until the test
 * gives it. What replaces a typed price as a rule (the customer changed after it, a price chosen for the whole document
 * after it) still does.
 */
interface Ask { what: 'resolve' | 'options' | 'last-prices' | 'for-lines'; params: Record<string, string>; answer: (data: unknown) => Promise<void>; refuse: (status: number) => void }
let asks: Ask[] = []
const adapter = httpClient.defaults.adapter
httpClient.defaults.adapter = (config: any) => new Promise((resolve, reject) => {
  asks.push({
    refuse: (status) => reject(Object.assign(new Error('refused'), { response: { status, data: {} }, config })),
    what: String(config.url).split('/').pop() as Ask['what'],
    params: config.params,
    answer: async (data) => { resolve({ data, status: 200, statusText: 'OK', headers: {}, config } as any); await settle() },
  })
})
afterAll(() => { httpClient.defaults.adapter = adapter; storage.restore() })
beforeEach(() => { asks = []; localStorage.clear() })

const price = (finalPrice: number) => ({ finalPrice, steps: [{ type: 'base', label: 'Selling price', price: finalPrice }] })
const named = (key: string, at: number) => ({ options: [{ key: 'base', name: 'Selling price', price: 10, type: 'base' }, { key, name: key, price: at, type: 'tier' }], resolvedKey: 'base' })
const last = (id: string, at: number) => ({ prices: { [id]: { price: at, invoiceId: 'i', invoiceNumber: 'INV-1', issueDate: '', currency: 'EUR' } } })
/** The first question of that kind that waits, once it is on its way. */
async function next(what: Ask['what']): Promise<Ask> {
  await settle()
  const i = asks.findIndex((a) => a.what === what)
  if (i < 0) throw new Error(`no ${what} was asked for`)
  return asks.splice(i, 1)[0]
}
const give = async (what: Ask['what'], data: unknown) => (await next(what)).answer(data)

function setup(config: Record<string, unknown> = {}) {
  const emptyLine = () => ({ description: '', quantity: 1, unitPrice: 0, discount: 0, taxRate: 20, taxAmount: 0, lineTotal: 0, unit: 'pcs' }) as any
  const form = Vue.reactive({ contactId: 'c1', currency: 'EUR', lines: [emptyLine()] as any[] })
  const said: string[] = []
  const s = {
    config: { docType: 'invoice', direction: 'outgoing', priceField: 'sellingPrice', priceEditor: 'combobox', ...config },
    t: (k: string) => k, locale: Vue.ref('en'), route: { params: {} }, form, emptyLine, orgUrl: () => '/org/o1',
    showSuccess: (m: string) => said.push(m), showError: (m: string) => said.push(m), showSnackbar: (m: string) => said.push(m),
    isEdit: Vue.ref(false), grColumnsVisible: Vue.ref(false), productPickerOpen: Vue.ref(false), productPickerRowIdx: Vue.ref(-1), productPickerText: Vue.ref(''), rememberCodes: () => {},
  } as any
  const gr = { applyGRPriceCascade: () => {}, seedLineProductUpdate: async () => {}, seedUnseededLines: async () => {} } as any
  const pricing = useFormPricing(s, gr)
  const products = useFormProducts(s, pricing, gr)
  /** As the form does when an article is put on a line. */
  const pick = (idx: number, id: string, sellingPrice = 10) => {
    form.lines[idx].productId = id
    form.lines[idx].description = id
    return products.onProductSelected(idx, { _id: id, sellingPrice, taxRate: 20 })
  }
  /** As the price's list says a typed price. */
  const type = (line: any, value: number) => { pricing.onLinePriceGiven(line); pricing.onLinePriceChange(form.lines.indexOf(line), value) }
  return { form, pricing, products, pick, type, said }
}
const prices = (form: { lines: any[] }) => form.lines.filter((l) => l.productId).map((l) => [l.productId, l.unitPrice])

/** Articles as the server names them: the lines of one pick ask in one request (#1833), and each keeps its own rules. First in this
 * file: a question the tests below leave without an answer would hold a save here. */
describe('several articles picked at once, priced in one request', () => {
  const ids = ['a', 'b', 'c'].map((x) => x.repeat(24))
  const pickAll = (w: ReturnType<typeof setup>) => {
    w.products.openProductPicker(0)
    return w.products.onProductsPicked(ids.map((_id) => ({ _id, name: _id[0], sellingPrice: 10, taxRate: 20 })))
  }
  const shown = (w: ReturnType<typeof setup>) => w.form.lines.filter((l) => l.productId).map((l) => [l.description, l.unitPrice])

  it('a price typed on one meanwhile stays, a line taken off is not put back, and the last prices go in one request too', async () => {
    const w = setup()
    w.pricing.useLastPrice.value = true
    const done = pickAll(w)
    expect(shown(w)).toEqual([['a', 10], ['b', 10], ['c', 10]])
    w.type(w.form.lines[1], 9.5)
    const ask = await next('for-lines')
    expect(ask.params.lines).toBe(ids.map((id) => `${id}:1`).join())
    w.form.lines.splice(0, 1)
    await ask.answer({ lines: [price(1), price(2), price(3)] })
    const last = await next('last-prices')
    expect(last.params.productIds).toBe(ids.join())
    expect(asks).toEqual([])
    await last.answer({ prices: { [ids[2]]: { price: 6, invoiceNumber: 'INV-1', issueDate: '' } } })
    await done
    expect(shown(w)).toEqual([['b', 9.5], ['c', 6]])
    expect(w.form.lines.length).toBe(3)
  })

  it('a save waits for every one of them; an article that is gone among them has no price, and the save says so (#1895)', async () => {
    const w = setup()
    const done = pickAll(w)
    const waits = pricesSettled()
    expect(waits).not.toBeNull()
    await (await next('for-lines')).answer({ lines: [price(1), null, price(3)] })
    await done
    expect(shown(w)).toEqual([['a', 1], ['b', 10], ['c', 3]])
    expect(await waits).toBe('linePrice.notRun')
    // Told once.
    expect(pricesSettled()).toBeNull()
  })

  it('the list of prices: an article that is gone has none, among many lines as alone; a refused request is every line\'s failure (#1898)', async () => {
    const all = Promise.all(ids.slice(0, 2).map((id) => fetchPriceOptions('/org/o1', id, 'c1', 1)))
    await (await next('for-lines')).answer({ lines: [named('T', 7), null] })
    expect((await all).map((a) => [a.options.length, !!a.failed])).toEqual([[2, false], [0, false]])
    const refused = Promise.all(ids.slice(0, 2).map((id) => fetchPriceOptions('/org/o1', id, 'c1', 1)))
    ;(await next('for-lines')).refuse(500)
    expect((await refused).map((a) => !!a.failed)).toEqual([true, true])
  })
})

describe('a price typed while an answer is on its way (#1892)', () => {
  for (const priceEditor of ['combobox', 'plain']) {
    it(`stays over the article's own price (${priceEditor})`, async () => {
      const w = setup({ priceEditor })
      const picked = w.pick(0, 'a')
      w.type(w.form.lines[0], 9.5)
      await give('resolve', price(8))
      await picked
      expect(prices(w.form)).toEqual([['a', 9.5]])
      expect(w.form.lines.length).toBe(2)
    })
  }

  it('not typed: the answer is the price, as before', async () => {
    const w = setup()
    void w.pick(0, 'a')
    await give('resolve', price(8))
    expect(prices(w.form)).toEqual([['a', 8]])
  })

  it('stays over the document-wide price, and over the customer\'s last one, asked for after it by the pick before it', async () => {
    const w = setup()
    void w.pricing.applyDocPrice('T')
    w.pricing.useLastPrice.value = true
    void w.pick(0, 'a')
    w.type(w.form.lines[0], 9.5)
    await give('resolve', price(8))
    await give('options', named('T', 7))
    await give('last-prices', last('a', 6))
    expect(prices(w.form)).toEqual([['a', 9.5]])
  })

  it('a change of the customer prices a line typed before it again, and leaves one typed after it', async () => {
    const w = setup()
    for (const [i, id] of ['a', 'b'].entries()) { void w.pick(i, id); await give('resolve', price(10)) }
    w.type(w.form.lines[0], 9.5)
    w.pricing.useLastPrice.value = true
    w.form.contactId = 'c2'
    void w.pricing.reResolveLinePrices()
    w.type(w.form.lines[1], 4.5)
    await give('resolve', price(8))
    await give('resolve', price(8))
    expect(prices(w.form)).toEqual([['a', 8], ['b', 4.5]])
    await give('last-prices', { prices: { ...last('a', 6).prices, ...last('b', 6).prices } })
    expect(prices(w.form)).toEqual([['a', 6], ['b', 4.5]])
  })

  it('a price chosen for the whole document leaves a line typed after the choice', async () => {
    const w = setup()
    for (const [i, id] of ['a', 'b'].entries()) { void w.pick(i, id); await give('resolve', price(10)) }
    w.type(w.form.lines[0], 9.5)
    void w.pricing.applyDocPrice('T')
    w.type(w.form.lines[1], 4.5)
    await give('options', named('T', 7))
    await give('options', named('T', 7))
    expect(prices(w.form)).toEqual([['a', 7], ['b', 4.5]])
  })

  it('a price picked on the line stays too', async () => {
    const w = setup()
    void w.pick(0, 'a')
    w.pricing.onLinePriceSelected(0, { type: 'tier', name: 'T', price: 7 })
    await give('resolve', price(8))
    expect(prices(w.form)).toEqual([['a', 7]])
    // Over the customer's last price too, asked for before the pick.
    void w.pricing.onUseLastPriceChange(true)
    w.pricing.onLinePriceSelected(0, { type: 'tier', name: 'U', price: 3 })
    await give('last-prices', last('a', 6))
    expect(prices(w.form)).toEqual([['a', 3]])
  })
})

describe('an answer that comes too late for its line (#1892)', () => {
  it('for another article by now: dropped, whichever comes first', async () => {
    const w = setup()
    void w.pick(0, 'a')
    void w.pick(0, 'b', 20)
    const [forA, forB] = [await next('resolve'), await next('resolve')]
    await forB.answer(price(18))
    await forA.answer(price(8))
    expect(prices(w.form)).toEqual([['b', 18]])
  })

  it('for a line that is gone: nothing goes on the one that took its place, and no line is added', async () => {
    const w = setup()
    void w.pick(0, 'a')
    void w.pick(0, 'a')
    w.form.lines.push({ productId: 'z', description: 'z', quantity: 1, unitPrice: 3 })
    w.form.lines.splice(0, 1)
    await settle()
    for (const ask of asks.splice(0)) await ask.answer(price(8))
    expect(prices(w.form)).toEqual([['z', 3]])
    expect(w.form.lines.length).toBe(1)
  })

  it('for a customer already replaced, or asked for before a price was chosen for the whole document', async () => {
    const w = setup()
    void w.pick(0, 'a')
    await give('resolve', price(10))
    const change = (id: string) => { w.form.contactId = id; void w.pricing.reResolveLinePrices(); return next('resolve') }
    const second = await change('c2')
    const third = await change('c3')
    await third.answer(price(6))
    await second.answer(price(8))
    expect(prices(w.form)).toEqual([['a', 6]])
    // Another line's answer is still awaited: the document's price stands meanwhile, not only once every answer is in.
    void w.pick(1, 'b')
    await give('resolve', price(10))
    const fourth = await change('c4')
    void w.pricing.applyDocPrice('T')
    await give('options', named('T', 7))
    await fourth.answer(price(5))
    expect(prices(w.form)[0]).toEqual(['a', 7])
  })

  it('for a quantity already replaced: the list of prices asks for the new one, so the old is dropped', async () => {
    const w = setup()
    void w.pick(0, 'a')
    w.form.lines[0].quantity = 6
    await give('resolve', price(10.5))
    expect(prices(w.form)).toEqual([['a', 10]])
    // A credit note has no such list: its line keeps the price of the quantity it was picked with, as always.
    const note = setup({ docType: 'credit_note', priceEditor: 'plain' })
    void note.pick(0, 'a')
    note.form.lines[0].quantity = 6
    await give('resolve', price(10.5))
    expect(prices(note.form)).toEqual([['a', 10.5]])
  })

  it('several articles picked at once, one of their lines taken off while they are priced: each other one is there', async () => {
    const w = setup()
    w.products.openProductPicker(0)
    const done = w.products.onProductsPicked(['a', 'b', 'c'].map((_id) => ({ _id, name: _id, sellingPrice: 10, taxRate: 20 })))
    await give('resolve', price(1))
    w.form.lines.splice(1, 1)
    await give('resolve', price(2))
    await give('resolve', price(3))
    await done
    expect(prices(w.form)).toEqual([['a', 1], ['c', 3]])
  })
})

describe('the article\'s prices typed on a bill or a receipt while the article loads (#1892)', () => {
  const article = { _id: 'a', purchasePrice: 10, sellingPrice: 20, code: 'K1', priceTiers: [{ name: 'Цена 1', percent: 50, finalPrice: 15 }, { name: 'Цена 2', percent: 20, finalPrice: 12 }] }
  it('the ones typed stay; the others are the article\'s, and follow a price typed on the line', () => {
    const line: any = { productId: 'a', productUpdate: { sellingPrice: 25 }, priceTiers: [{ name: 'Цена 1', finalPrice: 17, manualOverride: true }] }
    seedPicked(line, article, 'a', 11)
    expect(line.productUpdate).toMatchObject({ purchasePrice: 11, sellingPrice: 25, code: 'K1' })
    expect(line.priceTiers.map((t: any) => [t.name, t.finalPrice])).toEqual([['Цена 1', 17], ['Цена 2', 13.2]])
  })
  it('the articles of one pick are read in one request; one that is not in the answer was not read, and a save says so', async () => {
    const read: string[][] = []
    const reader = articleReader<any>(async (id) => { read.push(['alone', id]); return { _id: id } }, async (ids) => { read.push(ids); return ids.filter((id) => id !== 'gone').map((_id) => ({ _id })) })
    const said = await Promise.allSettled(['a', 'gone', 'a', 'b'].map(reader))
    expect(said.map((x) => (x.status === 'fulfilled' ? x.value._id : x.status))).toEqual(['a', 'rejected', 'a', 'b'])
    await reader('a')
    expect(read).toEqual([['a', 'gone', 'b'], ['alone', 'a']])
  })
  it('nothing typed: the article\'s own', () => {
    const line: any = { productId: 'a', productUpdate: {}, priceTiers: [] }
    seedPicked(line, article, 'a')
    expect(line.productUpdate).toEqual(line.productBase.fields)
    expect(line.priceTiers).toEqual(line.productBase.tiers)
  })
})
