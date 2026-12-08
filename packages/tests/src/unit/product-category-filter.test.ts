import { describe, it, expect, afterAll } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'fs'
import { join, relative, resolve } from 'path'
import { Vue } from '../helpers/vue-harness'
import { useProductFilter } from 'ui-shared/composables/useProductFilter'
import { CATEGORY_NAMES_FRESH_MS, productCategoryNames } from 'ui-shared/composables/product-category-names'
import { httpClient } from 'ui-shared/composables/useHttpClient'

/**
 * Owner, 2026-12-08: "category should be matched only via the category DDL". The typed product search of a document
 * list matches no category (#1152), so every list that finds its documents by the articles on their lines, and the
 * contact ledger, offers the category as a choice beside it (`ProductCategoryFilterField`). The server side is
 * `integration/document-product-category.flow.test.ts`.
 */

describe('useProductFilter: the category beside the product search', () => {
  function filter() {
    const scope = Vue.effectScope()
    const f = scope.run(() => useProductFilter())!
    return { f, stop: () => scope.stop() }
  }

  it('sends a chosen category alone as `productCategory`, keeps it as `pcategory`, and with nothing chosen sends nothing', () => {
    const { f, stop } = filter()
    const params = { size: 25 }
    expect(f.withProductSearch(params)).toBe(params)
    expect(f.productFilterActive.value).toBe(false)

    f.productCategory.value = 'Анкери и дюбели'
    expect(f.withProductSearch({ size: 25 })).toEqual({ size: 25, productCategory: 'Анкери и дюбели' })
    expect(f.productFilterActive.value).toBe(true)
    expect(f.productCategoryQueryParam.key).toBe('pcategory')
    expect(f.productCategoryQueryParam.ref).toBe(f.productCategory)
    expect(f.productQueryParam.key).toBe('product')
    stop()
  })

  it('sends both with the typed search, and the search alone once the category is cleared', () => {
    const { f, stop } = filter()
    f.debouncedProductSearch.value = ' М8 '
    f.productCategory.value = 'Болтове'
    expect(f.withProductSearch({ page: 0 })).toEqual({ page: 0, productSearch: 'М8', productCategory: 'Болтове' })
    f.productCategory.value = null
    expect(f.withProductSearch({ page: 0 })).toEqual({ page: 0, productSearch: 'М8' })
    expect(f.productFilterActive.value).toBe(true)
    stop()
  })
})

describe("productCategoryNames: the dropdown's choices, asked for once", () => {
  const realGet = httpClient.get
  afterAll(() => { httpClient.get = realGet })

  /** The server: every request recorded, each answered by `answer`. */
  function server(answer: () => Promise<unknown>) {
    const calls: { url: string; params: unknown }[] = []
    httpClient.get = ((url: string, cfg?: { params?: unknown }) => {
      calls.push({ url, params: cfg?.params })
      return answer()
    }) as typeof httpClient.get
    return calls
  }

  it("asks for the org's active categories, every one, once for all the lists of the tab while it is fresh", async () => {
    const calls = server(async () => ({
      data: { productCategories: [{ name: 'Болтове' }, { name: '' }, { name: 'Шайби' }, null, { id: 'no-name' }] },
    }))
    let t = 1_000
    const now = () => t
    const [a, b] = await Promise.all([productCategoryNames('/org/n1', now), productCategoryNames('/org/n1', now)])
    expect(a).toEqual(['Болтове', 'Шайби'])
    expect(b).toEqual(['Болтове', 'Шайби'])
    t += CATEGORY_NAMES_FRESH_MS - 1
    expect(await productCategoryNames('/org/n1', now)).toEqual(['Болтове', 'Шайби'])
    expect(calls).toEqual([{ url: '/org/n1/warehouse/product-category', params: { isActive: 'true', size: 0 } }])

    // Another org's lists ask for its own.
    await productCategoryNames('/org/n2', now)
    expect(calls.map(c => c.url)).toEqual(['/org/n1/warehouse/product-category', '/org/n2/warehouse/product-category'])

    // Once the answer is stale the next use asks again, so a category added since is offered.
    t += 1
    await productCategoryNames('/org/n1', now)
    expect(calls).toHaveLength(3)
  })

  it('a failure offers nothing and is not kept: the next use asks again', async () => {
    let down = true
    const calls = server(async () => {
      if (down) throw new Error('down')
      return { data: { productCategories: [{ name: 'Анкери' }] } }
    })
    expect(await productCategoryNames('/org/f1')).toEqual([])
    down = false
    expect(await productCategoryNames('/org/f1')).toEqual(['Анкери'])
    expect(calls).toHaveLength(2)
  })
})

describe('every place that finds documents by their articles offers the category beside the search', () => {
  const PACKAGES = resolve(import.meta.dir, '../../..')
  const read = (rel: string) => readFileSync(join(PACKAGES, rel), 'utf8')
  function sfcs(dir: string): string[] {
    const out: string[] = []
    for (const name of readdirSync(join(PACKAGES, dir))) {
      const rel = `${dir}/${name}`
      if (statSync(join(PACKAGES, rel)).isDirectory()) out.push(...sfcs(rel))
      else if (name.endsWith('.vue')) out.push(relative(PACKAGES, join(PACKAGES, rel)).replace(/\\/g, '/'))
    }
    return out
  }

  /** The lists with `ProductFilterField`: a list that gains the search must gain the category, and be named here. */
  const LISTS = [
    'ui-shared/src/components/cash-register/CashRegisterJournal.vue',
    'web/src/modules/invoicing/views/InternalOrdersView.vue',
    'web/src/modules/invoicing/views/OffersView.vue',
    'web/src/modules/invoicing/views/OrdersView.vue',
    'web/src/modules/invoicing/views/ProformaInvoicesView.vue',
    'web/src/modules/invoicing/views/PurchaseInvoicesView.vue',
    'web/src/modules/invoicing/views/SalesInvoicesView.vue',
  ]
  const LEDGERS = [
    'ui-shared/src/components/ContactLedgerDialog.vue',
    'web/src/modules/invoicing/views/ContactLedgerView.vue',
  ]
  const FIELD = '<ProductCategoryFilterField v-model="productCategory"'

  it('the document lists: the field, kept in the address beside the search', () => {
    const all = [...sfcs('web/src'), ...sfcs('ui-shared/src')]
    expect(all.filter(rel => read(rel).includes('<ProductFilterField')).sort()).toEqual(LISTS)
    for (const rel of LISTS) {
      const sfc = read(rel)
      const state = sfc.slice(sfc.indexOf('useListQueryState(['))
      expect({ rel, field: sfc.includes(FIELD), kept: /^\s*productCategoryQueryParam,/m.test(state.slice(0, state.indexOf('])'))) })
        .toEqual({ rel, field: true, kept: true })
    }
  })

  it("the contact ledger's page and dialog: the field, and the ledger reloads when it changes", () => {
    for (const rel of LEDGERS) {
      const sfc = read(rel)
      expect({ rel, field: sfc.includes(FIELD), reloads: /watch\(\[[^\]]*\bproductCategory\b[^\]]*\]/.test(sfc) })
        .toEqual({ rel, field: true, reloads: true })
    }
  })
})
