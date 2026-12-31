import { afterAll, describe, expect, it } from 'bun:test'
import { Vue, memoryStorage, mountRoutes, settle } from '../helpers/vue-harness'
import type { StockMovementDetail } from '../../../web/src/modules/inventory/api/movements'
import { storedDay } from 'ui-shared/format/org-day'
import { keptStanding, movementDifferences, storedValues, type MovementValues } from '../../../web/src/modules/inventory/composables/kept-movement'

/**
 * #1801: a booked movement's edit, kept under Pending Changes and opened after a colleague changed the movement. It wrote
 * over the colleague's figures: the page came back read-only, as if the kept figures were stored, and its save named the
 * revision it had just read.
 */
const storage = memoryStorage()
localStorage.setItem('lgr_locale', 'en')
const { httpClient } = await import('ui-shared/composables/useHttpClient')
const { useAppStore } = await import('ui-shared/stores/app.store')
const { viewKey } = await import('ui-shared/nav/open-page')
const { useBookedEdit } = await import('../../../web/src/modules/inventory/composables/useBookedEdit')

const at = '2026-12-29T10:00:00.000Z', earlier = '2026-12-29T09:00:00.000Z', later = '2026-12-29T11:00:00.000Z'
const now = (over: Partial<StockMovementDetail> = {}) => ({ status: 'completed', revision: 2, ...over }) as StockMovementDetail
const entry = (record?: Record<string, unknown>) => ({ id: 'e1', capturedAt: at, record }) as any

describe('how a kept edit stands to the movement as it is now', () => {
  it('nobody changed it: it comes back in editing, at its own revision', () => {
    expect(keptStanding(entry({ status: 'completed', revision: 2, editing: true }), now(), true)).toEqual({ changed: false, revision: 2, editing: true })
    // Never edited: the API sends no revision, and the page kept 0.
    expect(keptStanding(entry({ status: 'completed', revision: 0, editing: true }), now({ revision: undefined }), true)).toEqual({ changed: false, revision: 0, editing: true })
  })

  it('a colleague changed it: the save names the revision the edit was made at, which the server refuses', () => {
    expect(keptStanding(entry({ status: 'completed', revision: 1, editing: true }), now(), true)).toEqual({ changed: true, revision: 1, editing: true })
  })

  it('a draft\'s edit, and a colleague completed it: changed, and no revision it ever had is named', () => {
    const s = keptStanding(entry({ status: 'draft', revision: 0, editing: false }), now({ revision: undefined }), true)
    expect(s).toEqual({ changed: true, revision: -1, editing: true })
  })

  it('a draft still a draft is a draft: nothing is said', () => {
    expect(keptStanding(entry({ status: 'draft', revision: 0, editing: false }), now({ status: 'draft', revision: undefined }), false)).toEqual({ changed: false, revision: 0, editing: false })
  })

  it('kept before the deploy, it says nothing of the movement: one edited since it was booked may have changed (#1815)', () => {
    expect(keptStanding(entry(), now({ editedAt: later }), true)).toEqual({ changed: true, revision: -1, editing: true })
    expect(keptStanding(entry(), now({ editedAt: earlier }), true).changed).toBe(true) // the kept entry's time is this computer's clock
    expect(keptStanding(entry(), now({ revision: undefined }), true)).toEqual({ changed: false, revision: 0, editing: true })
  })

  it('who may not edit it (any more), or changed its partner alone, is not put in editing', () => {
    expect(keptStanding(entry({ status: 'completed', revision: 2, editing: true }), now(), false).editing).toBe(false)
    expect(keptStanding(entry({ status: 'completed', revision: 2, editing: false }), now(), true).editing).toBe(false)
  })
})

describe('where the edit and the stored movement differ', () => {
  const line = (productId: string, quantity: number, unitCost?: number | null) => ({ productId, productName: productId.toUpperCase(), quantity, unitCost })
  const base: MovementValues = { date: '2026-12-20', fromWarehouseId: 'w1', toWarehouseId: 'w2', contactId: '', notes: '', lines: [line('a', 10, 4)] }

  it('nothing, when they say the same in other words', () => {
    expect(movementDifferences(base, { ...base, date: '2026-12-20T00:00:00.000Z', contactId: null, notes: undefined, lines: [{ ...line('a', 10, 4) }] }, { costs: true })).toEqual([])
  })

  it('field by field, and an article\'s lines in their order', () => {
    const mine = { ...base, date: '2026-12-21', toWarehouseId: 'w3', contactId: 'c1', notes: 'mine', lines: [line('a', 7, 4), line('a', 2, 4), line('new', 1), { productId: '', quantity: 1 }] }
    const stored = { ...base, lines: [line('a', 12, 5), line('a', 2, 4), line('gone', 3, 1)] }
    expect(movementDifferences(mine, stored, { costs: true })).toEqual([
      { field: 'date', mine: '2026-12-21', now: '2026-12-20' }, { field: 'to', mine: 'w3', now: 'w2' }, { field: 'partner', mine: 'c1', now: '' }, { field: 'notes', mine: 'mine', now: '' },
      { field: 'quantity', name: 'A', mine: 7, now: 12 }, { field: 'cost', name: 'A', mine: 4, now: 5 },
      { field: 'quantity', name: 'NEW', mine: 1, now: null }, { field: 'quantity', name: 'GONE', mine: null, now: 3 },
    ])
  })

  it('no cost to a role that sees none', () => {
    expect(movementDifferences({ ...base, lines: [line('a', 10, 9)] }, base, { costs: false })).toEqual([])
    expect(movementDifferences({ ...base, lines: [line('a', 10, 9)] }, { ...base, lines: [line('a', 10, null)] }, { costs: true })).toEqual([])
  })

  it('a movement booked at 00:30 in Sofia is of the same day on the form and as stored: no difference is said (#1910)', () => {
    const dayOf = (date: unknown) => storedDay(date, 'Europe/Sofia')
    const booked = { ...now(), date: '2026-12-30T22:30:00.000Z', lines: [] } as any
    const stored = storedValues(booked, dayOf)
    expect(stored.date).toBe('2026-12-31')
    expect(movementDifferences({ ...stored, date: dayOf(booked.date) }, stored, { costs: true })).toEqual([])
  })

  it('an external side by the warehouse it names', () => {
    const v = storedValues({ ...now(), date: at, lines: [], fromExternal: true, externalFromWarehouseId: 'x', toWarehouseId: 'w2' } as any, String)
    expect([v.fromWarehouseId, v.toWarehouseId]).toEqual(['x', 'w2'])
  })
})

describe('the page over a kept edit (`useBookedEdit`)', () => {
  let served: Partial<StockMovementDetail> | null = null
  const had = httpClient.defaults.adapter
  httpClient.defaults.adapter = (async (config: any) => {
    if (!served) throw new Error('down')
    return { data: { stockMovement: served }, status: 200, statusText: 'OK', headers: {}, config }
  }) as any
  afterAll(() => { httpClient.defaults.adapter = had; storage.restore() })

  async function page() {
    let b!: ReturnType<typeof useBookedEdit>
    const Page = Vue.defineComponent({ setup() { b = useBookedEdit(); return () => null } })
    const m = await mountRoutes([{ path: '/m/:id', component: Page }], '/m/m1', undefined, [], (pinia) => {
      useAppStore(pinia).currentOrg = { id: 'org1', name: 'F', slug: 'f' } as any
    })
    return { b, ...m }
  }
  const refusal = (code: string) => ({ response: { status: 409, data: { code } } })

  it('changed since: it says so before any save, and the person\'s word takes the revision stored now', async () => {
    const { b, unmount } = await page()
    b.loaded(now())
    b.keptBack(entry({ status: 'completed', revision: 1, editing: true }))
    expect([b.kept.value, b.revision.value]).toEqual(['changed', 1])
    b.goOnWithMine()
    expect([b.kept.value, b.revision.value]).toEqual([null, 2])
    unmount()
  })

  it('not edited here: the page says the figures are not saved', async () => {
    const { b, unmount } = await page()
    b.loaded(now({ invoiceId: 'i1' } as any)) // a document holds it since
    b.keptBack(entry({ status: 'completed', revision: 2, editing: true }))
    expect([b.editing.value, b.kept.value]).toEqual([false, 'unsaved'])
    unmount()
  })

  it('a save refused for a change made since reads the movement again beside the edit; any other refusal does not', async () => {
    const { b, unmount } = await page()
    b.loaded(now())
    served = now({ revision: 3 })
    await b.changedSince(refusal('edit_short_stock'))
    expect([b.kept.value, b.stored.value?.revision]).toEqual([null, 2])
    await b.changedSince(refusal('movement_changed'))
    // Still its own revision: a second Save without a word is refused again.
    expect([b.kept.value, b.stored.value?.revision, b.revision.value]).toEqual(['changed', 3, 2])
    b.goOnWithMine()
    expect(b.revision.value).toBe(3)
    served = null
    await b.changedSince(refusal('movement_changed'))
    expect(b.kept.value).toBeNull()
    unmount()
  })

  it('„show what is stored" opens the page afresh', async () => {
    const { b, unmount, router } = await page()
    const key = viewKey.value
    await b.showStored()
    await settle()
    expect([viewKey.value, router.currentRoute.value.fullPath]).toEqual([key + 1, '/m/m1'])
    unmount()
  })
})
