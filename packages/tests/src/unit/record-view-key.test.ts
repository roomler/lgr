import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Vue, VueRouter, mountRoutes, memoryStorage, settle } from '../helpers/vue-harness'
import { isStoredId, movesToAnotherRecord, nextRecordView, useRecordViewKey, type RecordView } from 'ui-shared/nav/record-view-key'

// #1274: the key a shell's <router-view> mounts its view under. It moves ONLY when the view goes from one stored record
// onto another under the same route record: then an edit view shows the other record, as if opened afresh, instead of
// the first under the other's address.

const Form = Vue.defineComponent({ name: 'Form', render: () => null })
const Stock = Vue.defineComponent({ name: 'Stock', render: () => null })
const List = Vue.defineComponent({ name: 'List', render: () => null })

/** The product routes as the inventory module declares them, and a record that takes `new` as its id. */
const routes: import('vue-router').RouteRecordRaw[] = [
  { path: '/products', name: 'products', component: List },
  { path: '/products/new/:tab(edit|pricing|settings)', name: 'products.new', component: Form },
  { path: '/products/:id/:tab(edit|pricing|settings)', name: 'products.edit', component: Form },
  { path: '/products/:id/:tab(stock|ledger)', name: 'products.stock', component: Stock },
  { path: '/items/:id?', name: 'items', component: Form, alias: '/things/:id?' },
]

/** The keys a walk through `paths` is shown under, as the shell sees each route. */
function keysOf(...paths: string[]): number[] {
  const router = VueRouter.createRouter({ history: VueRouter.createMemoryHistory(), routes })
  let view: RecordView | undefined
  return paths.map((path) => (view = nextRecordView(view, router.resolve(path))).key)
}

describe('the key moves when the view goes from one stored record onto another (#1274)', () => {
  it('the first route is shown under key 0', () => {
    expect(keysOf('/products/A/edit')).toEqual([0])
  })

  it('article A to article B under the same route: the key moves, and back to A it moves again', () => {
    expect(keysOf('/products/A/edit', '/products/B/edit', '/products/A/edit')).toEqual([0, 1, 2])
  })

  it('a restore from the panel onto another article (its id, its tab, `?restore=`) moves it once', () => {
    expect(keysOf('/products/A/edit', '/products/B/pricing?restore=e1', '/products/B/pricing')).toEqual([0, 1, 1])
  })

  // #1793: a form reads `?restore=` once, on mount. On the form that was already open, the panel's entry did nothing.
  it('a restore onto the record that is open, or onto a new one of its kind, moves it once', () => {
    expect(keysOf('/products/A/edit', '/products/A/edit?restore=e1', '/products/A/edit', '/products/A/edit?line=3')).toEqual([0, 1, 1, 1])
    expect(keysOf('/products/new/edit', '/products/new/edit?restore=e1', '/products/new/edit', '/products/new/edit?restore=e2')).toEqual([0, 1, 1, 2])
    expect(keysOf('/products/A/edit', '/products/new/edit?restore=e1', '/products/new/edit')).toEqual([0, 1, 1])
  })

  it('a change of the address that keeps the restore does not', () => {
    expect(keysOf('/products/new/edit?restore=e1', '/products/new/edit?type=x&restore=e1')).toEqual([0, 0])
  })

  it('an alias is its original record', () => {
    expect(keysOf('/items/w1', '/things/w2')).toEqual([0, 1])
  })
})

describe('it stays on every other move', () => {
  it('a create moving onto its own edit route: from `new`, under another record', () => {
    expect(keysOf('/products/new/edit', '/products/A/edit', '/products/A/pricing')).toEqual([0, 0, 0])
  })

  it('from `new`, or from no id, onto an id under the same record', () => {
    expect(keysOf('/items/new', '/items/w1')).toEqual([0, 0])
    expect(keysOf('/items', '/items/w1')).toEqual([0, 0])
  })

  it('from a stored record onto a new one, or onto no id: that is the view\'s own (`useDocumentRouteKey`, `openPage`)', () => {
    expect(keysOf('/items/w1', '/items/new', '/items')).toEqual([0, 0, 0])
  })

  it('a change of tab', () => {
    expect(keysOf('/products/A/edit', '/products/A/pricing', '/products/A/settings')).toEqual([0, 0, 0])
  })

  it('a change of query: a deep link to a line', () => {
    expect(keysOf('/products/A/edit', '/products/A/edit?line=3', '/products/A/edit')).toEqual([0, 0, 0])
  })

  it('a move onto another route record, another article\'s too: Vue mounts that view itself', () => {
    expect(keysOf('/products/A/edit', '/products/B/stock', '/products', '/products/C/edit')).toEqual([0, 0, 0, 0])
  })

  it('the same route again keeps the state it had', () => {
    const router = VueRouter.createRouter({ history: VueRouter.createMemoryHistory(), routes })
    const was = nextRecordView(undefined, router.resolve('/products/A/edit'))
    expect(nextRecordView(was, router.resolve('/products/A/edit'))).toBe(was)
  })
})

describe('a stored id', () => {
  it('is a non-empty string that is not `new`', () => {
    expect([isStoredId('6afa6a44fbb0fb0e7a61ac3a'), isStoredId('new'), isStoredId(''), isStoredId(undefined), isStoredId(['a'])]).toEqual([true, false, false, false, false])
  })

  it('a move between two of them, and only between two different ones, is a move onto another record', () => {
    expect([movesToAnotherRecord('A', 'B'), movesToAnotherRecord('A', 'A'), movesToAnotherRecord('new', 'B'), movesToAnotherRecord('A', 'new'), movesToAnotherRecord(undefined, 'B')])
      .toEqual([true, false, false, false, false])
  })
})

describe('a <router-view> keyed as the shells key it', () => {
  let storage: { restore: () => void }
  beforeAll(() => { storage = memoryStorage() })
  afterAll(() => storage.restore())

  /** Each mount of the form: the id it was set up for. */
  const mounts: string[] = []
  const Page = Vue.defineComponent({
    setup() {
      const route = VueRouter.useRoute()
      mounts.push(String(route.params.id ?? ''))
      return () => null
    },
  })
  const Shell = Vue.defineComponent({
    setup() {
      const key = useRecordViewKey()
      return () => Vue.h(VueRouter.RouterView, { key: key.value })
    },
  })
  const pageRoutes: import('vue-router').RouteRecordRaw[] = [
    { path: '/products', component: List },
    { path: '/products/new/:tab(edit|pricing)', component: Page },
    { path: '/products/:id/:tab(edit|pricing)', component: Page },
    { path: '/movements/new', component: Page },
    { path: '/movements/:id', component: Page },
  ]

  it('mounts the form afresh for another article, and keeps it for a tab, a query, and a create onto its own route', async () => {
    mounts.length = 0
    const h = await mountRoutes(pageRoutes, '/products/new/edit', Shell)
    await h.router.push('/products/A/edit') // the create's own edit route: the same form
    await h.router.push('/products/A/pricing') // a tab
    await h.router.push('/products/A/pricing?line=3') // a query
    await settle()
    expect(mounts).toEqual([''])
    await h.router.push('/products/A/pricing?restore=e1') // a kept entry of the article that is open (#1793)
    await h.router.replace('/products/A/pricing') // which the form then drops from the address
    await settle()
    expect(mounts.splice(1)).toEqual(['A'])
    await h.router.push('/products/B/edit') // another article, in place
    await settle()
    expect(mounts).toEqual(['', 'B'])
    await h.router.push('/products') // the list, and another article from it: Vue mounts that view itself
    await h.router.push('/products/C/edit')
    await settle()
    expect(mounts).toEqual(['', 'B', 'C'])
    h.unmount()
  })

  it('a new movement whose confirm was refused moves onto its own address in the same form (`MovementFormView#showSaved`)', async () => {
    mounts.length = 0
    const h = await mountRoutes(pageRoutes, '/movements/new', Shell)
    await h.router.replace('/movements/m1')
    await settle()
    expect(mounts).toEqual([''])
    await h.router.push('/movements/m2') // a link on to the next movement: that one's form
    await settle()
    expect(mounts).toEqual(['', 'm2'])
    h.unmount()
  })
})
