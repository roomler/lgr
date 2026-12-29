import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Vue, VueRouter, memoryStorage, mountRoutes, settle } from '../helpers/vue-harness'
import { usePendingChanges } from 'ui-shared/composables/usePendingChanges'
import { KEPT_RECORD, changedSince, recordDifferences, shapeOf, stampOf, type KeptRecord } from 'ui-shared/composables/kept-record'
import { openKept, viewKey } from 'ui-shared/nav/open-page'
import { usePendingChangesStore } from 'ui-shared/stores/pending-changes.store'

// #1808: a stored record's unsaved edit, opened again: what a button acts on is what is on the screen, and a record that
// somebody changed since says so before anything is written over it. The guard is run for real, with no DOM.

let storage: { restore: () => void }
beforeAll(() => { storage = memoryStorage() })
afterAll(() => storage.restore())

type Stored = { quantity: number; status: string; updatedAt: string; printedAt?: string }
const KEY = 'lgr_pending_changes_o1_u1'

/** A form over one stored record (`db`), as every edit form of the app is built: its load, its read, its save. */
async function open(path: string, db: { rec: Stored; down?: boolean }, { answers = false, statusOf, ownRule, keptBack }: { answers?: boolean; statusOf?: (s: string) => string; ownRule?: (status: string) => boolean; keptBack?: () => void } = {}) {
  let form!: { quantity: number }
  let guard!: ReturnType<typeof usePendingChanges>
  let load!: () => Promise<void>
  let kept!: KeptRecord
  const status = Vue.ref('')
  const puts: number[] = []
  const Shell = Vue.defineComponent({ setup() { kept = Vue.inject(KEPT_RECORD)!; return () => null } })
  const Page = Vue.defineComponent({
    setup() {
      const route = VueRouter.useRoute()
      form = Vue.reactive({ quantity: 0 })
      load = async () => {
        if (db.down) return void await new Promise(r => setTimeout(r, 2)) // refused, as a request is: later
        const read = { ...db.rec }
        guard.noteRead(read)
        await guard.markLoaded(() => { form.quantity = read.quantity; status.value = read.status })
      }
      guard = usePendingChanges({
        appId: 'orders', entityType: 'order', getFormData: () => ({ ...form }), getPreviewFields: () => [],
        setFormData: data => { Object.assign(form, data) }, isEdit: () => !!route.params.id, entityId: () => route.params.id as string,
        record: { load, read: async () => ({ ...db.rec }), statusOf, ownRule: ownRule && (() => ownRule(status.value)), keptBack }, locked: () => status.value === 'cancelled',
      })
      Vue.onMounted(async () => { await load(); guard.tryRestore() })
      return () => Vue.h(Shell)
    },
  })
  const m = await mountRoutes([{ path: '/list', component: Vue.defineComponent({ render: () => null }) }, { path: '/o/:id', name: 'o', component: Page }], path)
  const store = usePendingChangesStore(m.pinia)
  store.load('o1', 'u1')
  store.acknowledgeDialog()
  for (let i = 0; i < 6; i++) await settle()
  if (db.down) await new Promise(r => setTimeout(r, 5))
  const save = async () => {
    if (!(await guard.mayWrite())) return false
    puts.push(form.quantity)
    db.rec = { ...db.rec, quantity: form.quantity, updatedAt: new Date(Date.parse(db.rec.updatedAt) + 1000).toISOString() }
    if (answers) guard.noteRead({ ...db.rec })
    guard.markSaved()
    return true
  }
  const leave = async () => { await m.router.push('/list'); await settle(); return store.entries.at(-1)!.id }
  return { ...m, store, save, leave, puts, load: () => load(), get form() { return form }, get guard() { return guard }, get kept() { return kept } }
}
const fresh = (): { rec: Stored } => ({ rec: { quantity: 5, status: 'draft', updatedAt: '2026-12-29T10:00:00.000Z' } })
/** 3 typed over the stored 5, left: the id of what is kept. */
async function keep(db: { rec: Stored }) {
  const h = await open('/o/1', db)
  h.form.quantity = 3
  const id = await h.leave()
  h.unmount()
  return id
}
const later = (db: { rec: Stored }, change: Partial<Stored>) => { db.rec = { ...db.rec, ...change, updatedAt: '2026-12-30T10:00:00.000Z' } }

describe('#1808: a kept edit opened again', () => {
  it('is not stored, so an action saves it first; the leave question does not count it', async () => {
    localStorage.clear()
    const db = fresh()
    const h = await open(`/o/1?restore=${await keep(db)}`, db)
    expect([h.form.quantity, h.guard.unsaved.value, h.guard.isDirty(), h.kept.state.value]).toEqual([3, true, false, null])
    expect(await h.guard.saveFirst(h.save)).toBe(true)
    expect([h.puts, db.rec.quantity, h.guard.unsaved.value, h.store.entries.length]).toEqual([[3], 3, false, 0])
    // Pressed twice: saved once, and one action follows.
    h.form.quantity = 4
    expect(await Promise.all([h.guard.saveFirst(h.save), h.guard.saveFirst(h.save)])).toEqual([true, false])
    expect(h.puts).toEqual([3, 4])
    // Nothing left to save: the next action runs at once.
    expect(await h.guard.saveFirst(h.save)).toBe(true)
    expect(h.puts).toEqual([3, 4])
    h.unmount()
  })

  it('over a record changed since: said on opening, nothing written until the person goes on with their own', async () => {
    localStorage.clear()
    const db = fresh()
    const id = await keep(db)
    later(db, { quantity: 7 })
    const h = await open(`/o/1?restore=${id}`, db)
    expect(h.kept.state.value).toBe('changed')
    expect(h.kept.differences.value).toEqual([{ field: 'quantity', mine: 3, now: 7 }])
    expect(await h.guard.saveFirst(h.save)).toBe(false)
    expect([h.puts, db.rec.quantity, h.kept.asked.value, h.store.entries.length]).toEqual([[], 7, 1, 1])
    h.kept.goOnWithMine()
    expect(await h.guard.saveFirst(h.save)).toBe(true)
    expect([db.rec.quantity, h.store.entries.length]).toEqual([3, 0])
    h.unmount()
  })

  it('a draft issued since says that', async () => {
    localStorage.clear()
    const db = fresh()
    const id = await keep(db)
    later(db, { status: 'sent' })
    const h = await open(`/o/1?restore=${id}`, db)
    expect(h.kept.state.value).toBe('issued')
    h.unmount()
  })

  it('changed while it is open: the save reads the record again, each time', async () => {
    localStorage.clear()
    const db = fresh()
    const h = await open(`/o/1?restore=${await keep(db)}`, db)
    later(db, { quantity: 7 })
    expect(await h.save()).toBe(false)
    expect([h.form.quantity, h.kept.state.value, h.kept.differences.value[0]!.now]).toEqual([3, 'changed', 7])
    h.kept.goOnWithMine()
    later(db, { quantity: 9 })
    expect(await h.save()).toBe(false)
    expect([h.puts, h.kept.differences.value[0]!.now]).toEqual([[], 9])
    h.unmount()
  })

  it('typed again after its own save, kept and opened: no word of a change, though this computer\'s clock is behind (#1815)', async () => {
    localStorage.clear()
    const db = fresh() // the server's times are a day ahead of what the entry is kept at
    db.rec.updatedAt = '2099-01-01T00:00:00.000Z'
    const first = await open('/o/1', db, { answers: true })
    first.form.quantity = 4
    expect(await first.save()).toBe(true)
    first.form.quantity = 3
    const id = await first.leave()
    first.unmount()
    const h = await open(`/o/1?restore=${id}`, db)
    expect([h.form.quantity, h.kept.state.value]).toEqual([3, null])
    h.unmount()
    later(db, { quantity: 9 })
    const after = await open(`/o/1?restore=${id}`, db)
    expect(after.kept.state.value).toBe('changed')
    after.unmount()
  })

  it('a payment moves the status and is no edit; an issue is (#1815)', async () => {
    const statusOf = (s: string) => (s === 'sent' || s === 'paid' ? 'issued' : s)
    for (const [from, to, state] of [['sent', 'paid', null], ['draft', 'paid', 'issued'], ['sent', 'cancelled', 'changed']] as const) {
      localStorage.clear()
      const db = fresh()
      db.rec.status = from
      const first = await open('/o/1', db, { statusOf })
      first.form.quantity = 3
      const id = await first.leave()
      first.unmount()
      later(db, { status: to })
      const h = await open(`/o/1?restore=${id}`, db, { statusOf })
      expect([from, to, to === 'cancelled' ? h.kept.differences.value.length : h.kept.state.value]).toEqual([from, to, to === 'cancelled' ? 1 : state])
      h.unmount()
    }
  })

  it('whose record does not load goes over it once Retry has read it (#1815)', async () => {
    localStorage.clear()
    const db: { rec: Stored; down?: boolean } = fresh()
    const id = await keep(db)
    db.down = true
    let back = 0
    const h = await open(`/o/1?restore=${id}`, db, { keptBack: () => { back++ } })
    expect([h.form.quantity, h.guard.recordLoadPending.value, h.router.currentRoute.value.query.restore]).toEqual([0, true, id])
    // Pressed in the panel again: the page is opened again, not left as it is.
    const views = viewKey.value
    openKept(h.store.getById(id)!, h.router)
    await settle()
    await settle()
    expect(viewKey.value).toBe(views + 1)
    db.down = false
    await h.load()
    await new Promise(r => setTimeout(r, 5))
    await settle()
    expect([h.form.quantity, h.guard.unsaved.value, h.router.currentRoute.value.query.restore, back]).toEqual([3, true, undefined, 1])
    await h.load()
    await new Promise(r => setTimeout(r, 5))
    expect([h.form.quantity, back]).toEqual([5, 1]) // a later load is a load: the entry stays in the panel
    expect(h.store.entries.length).toBe(1)
    h.unmount()
  })

  it('a draft booked while its edit is open goes by its own rule from there (#1815)', async () => {
    localStorage.clear()
    const db: { rec: Stored; down?: boolean } = fresh()
    const id = await keep(db)
    const handed: string[] = []
    const h = await open(`/o/1?restore=${id}`, db, { ownRule: s => s === 'completed', keptBack: () => handed.push(db.rec.status) })
    later(db, { status: 'completed' })
    expect(await h.save()).toBe(false)
    expect([h.form.quantity, h.kept.state.value, handed, h.puts]).toEqual([3, null, ['completed'], []])
    h.unmount()
  })

  it('a print, or anything else the form does not hold, is no change', async () => {
    localStorage.clear()
    const db = fresh()
    const id = await keep(db)
    later(db, { printedAt: 'now' })
    const h = await open(`/o/1?restore=${id}`, db)
    expect(h.kept.state.value).toBeNull()
    expect(await h.save()).toBe(true)
    h.unmount()
  })

  it('one the record takes no more is only looked at', async () => {
    localStorage.clear()
    const db = fresh()
    const id = await keep(db)
    later(db, { status: 'cancelled' })
    const h = await open(`/o/1?restore=${id}`, db)
    expect(h.kept.state.value).toBe('unsaved')
    h.unmount()
  })

  it('one kept before #1808 knows nothing of its record: both are shown, whatever the computer\'s clock says (#1815)', async () => {
    for (const changed of [false, true]) {
      localStorage.clear()
      const db = fresh()
      const id = await keep(db)
      localStorage.setItem(KEY, JSON.stringify(JSON.parse(localStorage.getItem(KEY)!).map(({ record: _, ...e }: Record<string, unknown>) => e)))
      if (changed) db.rec = { ...db.rec, quantity: 7, updatedAt: new Date(Date.now() + 60_000).toISOString() }
      const h = await open(`/o/1?restore=${id}`, db)
      expect([h.form.quantity, h.kept.state.value, h.kept.differences.value]).toEqual([3, 'unknown', [{ field: 'quantity', mine: 3, now: changed ? 7 : 5 }]])
      expect(await h.save()).toBe(false)
      h.kept.goOnWithMine()
      expect(await h.save()).toBe(true)
      h.unmount()
    }
  })
})

describe('#1808: typed while a form fills itself in', () => {
  it('counts as an edit, then and after the load, until the next clean state; what the load writes does not', async () => {
    localStorage.clear()
    const heard = new Set<(e: unknown) => void>()
    const had = globalThis.document
    Object.assign(globalThis, { document: { addEventListener: (_: string, f: (e: unknown) => void) => heard.add(f), removeEventListener: (_: string, f: (e: unknown) => void) => heard.delete(f) } })
    try {
      const h = await open('/o/1', fresh())
      const input = (isTrusted: boolean) => { for (const f of heard) f({ isTrusted, target: { closest: () => ({}) } }) }
      let done = () => {}
      const fill = () => h.guard.markLoaded(async () => { await new Promise<void>((r) => { done = r }); h.form.quantity = 8 })
      let load = fill()
      input(false) // a script's own event
      done()
      await load
      expect([h.guard.isDirty(), heard.size]).toEqual([false, 0])
      load = fill()
      input(true)
      expect(h.guard.isDirty()).toBe(true)
      done()
      await load
      expect([h.guard.isDirty(), h.guard.unsaved.value]).toEqual([true, true])
      h.guard.markSaved()
      expect(h.guard.isDirty()).toBe(false)
      h.unmount()
    } finally {
      Object.assign(globalThis, { document: had })
    }
  })
})

describe('#1808: two tabs keep at the same moment', () => {
  it('closed at once, neither having seen the other\'s: each writes its own alone, and the next tab holds both', async () => {
    localStorage.clear()
    const entry = (id: string) => ({ appId: 'orders', entityType: 'order', mode: 'edit' as const, entityId: id, routeName: 'o', routeParams: { id }, routePath: `/o/${id}`, formData: {}, previewFields: [] })
    const [a, b] = [await open('/o/1', fresh()), await open('/o/2', fresh())]
    const before = a.store.capture(entry('1'))!
    b.store.load('o1', 'u1')
    const list = localStorage.getItem(KEY)
    // The first one's form was kept already: closed, it takes its own entry's place.
    a.store.capture(entry('1'), { from: before, over: true })
    b.store.capture(entry('2'), { over: true })
    expect(localStorage.getItem(KEY)).toBe(list)
    const c = await open('/o/3', fresh())
    expect(c.store.entries.map(e => e.entityId).sort()).toEqual(['1', '2'])
    expect(c.store.entries.some(e => e.id === before)).toBe(false)
    expect([JSON.parse(localStorage.getItem(KEY)!).length, localStorage.length]).toEqual([2, localStorage.getItem('lgr:pending-changes:dialog-ack:u1') ? 2 : 1])
    for (const h of [a, b, c]) h.unmount()
  })

  it('each reads the stored list before it writes: both entries stay, and a removal takes its own alone', async () => {
    localStorage.clear()
    const [a, b] = [await open('/o/1', fresh()), await open('/o/2', fresh())]
    const entry = (id: string) => ({ appId: 'orders', entityType: 'order', mode: 'edit' as const, entityId: id, routeName: 'o', routeParams: { id }, routePath: `/o/${id}`, formData: {}, previewFields: [] })
    const one = a.store.capture(entry('1'))!
    b.store.capture(entry('2'))
    expect(JSON.parse(localStorage.getItem(KEY)!).map((e: { entityId: string }) => e.entityId).sort()).toEqual(['1', '2'])
    a.store.remove(one)
    expect(JSON.parse(localStorage.getItem(KEY)!).map((e: { entityId: string }) => e.entityId)).toEqual(['2'])
    a.unmount()
    b.unmount()
  })
})

describe('#1808: every form whose guard reads its record', () => {
  const MODULES = resolve(import.meta.dir, '../../../web/src/modules')
  const files = (readdirSync(MODULES, { recursive: true }) as string[]).filter(f => /\.(vue|ts)$/.test(f)).map(f => ({ f: f.replace(/\\/g, '/'), text: readFileSync(join(MODULES, f), 'utf8') }))
  // The document form's save is a part of its own. The fiscal device's page (`PosDeviceDetailView`) is the one form without.
  const forms = files.filter(({ text }) => /^\s*record: \{ load:/m.test(text)).map(({ f, text }) => (f.endsWith('parts/state.ts') ? files.find(x => x.f.endsWith('document-form/parts/saving.ts'))! : { f, text }))

  it('asks before it writes a kept edit over it', () => {
    expect(forms.length).toBe(17)
    expect(forms.filter(({ text }) => !/if \(!\(await mayWrite\(\)\)\) return/.test(text)).map(({ f }) => f)).toEqual([])
  })

  it('and what acts on the stored record saves the screen first', () => {
    const acts: Record<string, string[]> = {
      'invoicing/composables/document-form/useDocumentForm.ts': ["onStored(() => openNote('credit_note'))", "onStored(() => openNote('debit_note'))", 'onStored(() => { paymentDialog', 'onStored(() => { attachDialogOpen', 'onStored(() => { stockReceiptDialog'],
      'invoicing/components/document-form/DocumentForm.vue': ['onStored(() => { showEmailDialog', 'onStored(() => { deliveriesOpen', 'onStored(() => { paymentDialog', 'onStored(printDeliveryReceipt)'],
      'invoicing/composables/order-form/useOrderFormBase.ts': ['if (!(await spec.saveFirst())) return', "if (path === 'cancel') spec.forget()"],
      'orders/views/OrderFormView.vue': ['if (!(await saveFirst(() => save(true)))) return\n  if (await doAction(\'send\'', 'if (await saveFirst(() => save(true))) convertDialog'],
      'orders/views/InternalOrderFormView.vue': ["if (await saveIfNeeded() && await doAction('confirm'", 'onStored(() => shortages?.openCoverDialog())', 'onStored(() => shortages?.openGenerateDialog())', 'async function reserveAvailable() {\n  if (!(await saveIfNeeded())) return'],
      'inventory/views/MovementFormView.vue': ["'incoming-invoice': () => onStored(", "'sales-invoice': () => onStored(", "'revert': () => onStored(", "'print': () => onStored("],
      'inventory/views/InventoryCountFormView.vue': ['if (!(await saveFirst(() => save(true)))) return\n    const { inventoryCount } = await complete'],
      'payroll/views/payroll/PayrollRunFormView.vue': ['async function calculate() {\n  if (!(await saveFirst(handleSubmit))) return', "cap: 'payroll-runs.approve', disabled: unsaved.value"],
    }
    for (const [f, calls] of Object.entries(acts)) {
      const text = files.find(x => x.f === f)!.text.replace(/\r\n/g, '\n')
      expect([f, calls.filter(call => !text.includes(call))]).toEqual([f, []])
    }
  })

  it('and one that stays open after its save hands over the answer (#1815)', () => {
    for (const f of ['inventory/views/CategoryFormView.vue', 'inventory/views/WarehouseFormView.vue', 'inventory/views/InventoryCountFormView.vue', 'inventory/views/ProductFormView.vue', 'payroll/views/payroll/PayrollRunFormView.vue', 'payroll/views/payroll/TimesheetFormView.vue']) {
      const text = files.find(x => x.f === f)!.text
      expect([f, /mayWrite\(\)\)\) return(?:(?!\} else)[\s\S])*?noteRead\(/.test(text)]).toEqual([f, true])
    }
  })

  it('and hands what its load read to the guard, else no change is ever seen', () => {
    expect(files.filter(({ f, text }) => /^\s*record: \{ load:/m.test(text) && !f.endsWith('parts/state.ts') && !/^\s+noteRead\(/m.test(text)).map(({ f }) => f)).toEqual([])
  })
})

describe('#1808: how two states of a record are compared', () => {
  const read = { _id: 'x', contactId: { _id: 'c1', companyName: 'A' }, lines: [{ _id: 'l1', productId: 'p1', quantity: 5, reserved: 2 }], printedAt: null, status: 'draft' }
  const shape = shapeOf({ contactId: 'c1', lines: [{ productId: 'p1', quantity: 5 }] })

  it('by what the form holds of it, with its status', () => {
    const stamp = stampOf(read, shape)
    expect(stampOf({ ...read, printedAt: 'now', contactId: 'c1', lines: [{ ...read.lines[0], reserved: 5 }] }, shape)).toBe(stamp)
    expect(stampOf({ ...read, lines: [{ ...read.lines[0], quantity: 6 }] }, shape)).not.toBe(stamp)
    expect(stampOf({ ...read, status: 'sent' }, shape)).not.toBe(stamp)
  })

  it('the server\'s same time is the same record; else the stamps decide; without one, nothing does', () => {
    const at = '2026-12-29T10:00:00.000Z'
    expect(changedSince({ updatedAt: at, stamp: 'a' }, { updatedAt: at, stamp: 'b' })).toBe(false)
    expect(changedSince({ updatedAt: at, stamp: 'a' }, { updatedAt: '2026-12-30', stamp: 'a' })).toBe(false)
    expect(changedSince({ updatedAt: at, stamp: 'a' }, { updatedAt: '2026-12-30', stamp: 'b' })).toBe(true)
    expect(changedSince(undefined, { updatedAt: at, stamp: 'b' })).toBeNull()
    expect(changedSince({}, { updatedAt: at, stamp: 'b' })).toBeNull()
  })

  it('by the record\'s own name for a field of the form, a group\'s too, and never by its times (#1815)', () => {
    const form = shapeOf({ usefulLifeYears: 5, header: { docNumber: '1', links: [{ amount: 3 }] }, updatedAt: 'x' })
    const heldAs = { usefulLifeYears: 'usefulLifeMonths', header: ['docNumber', 'links'], guessed: null }
    const record = { usefulLifeMonths: 60, docNumber: '1', links: [{ _id: 'l', amount: 3 }], updatedAt: 'a' }
    const stamp = stampOf(record, form, heldAs)
    expect(stampOf({ ...record, updatedAt: 'b', other: 1 }, form, heldAs)).toBe(stamp)
    for (const change of [{ usefulLifeMonths: 120 }, { docNumber: '2' }, { links: [{ _id: 'l', amount: 4 }] }]) expect(stampOf({ ...record, ...change }, form, heldAs)).not.toBe(stamp)
  })

  it('names the lines that differ, a line one side has not, and no amount in words', () => {
    const line = (productId: string, quantity: number) => ({ productId, description: productId, quantity })
    expect(recordDifferences(
      { notes: 'In words : three euro and zero cents\nCall first', lines: [line('p1', 3), line('p2', 1)] },
      { notes: 'In words : five euro and zero cents\nCall first', lines: [line('p1', 5), line('p3', 2)] },
    )).toEqual([
      { field: 'quantity', name: 'p1', mine: 3, now: 5 },
      { field: 'quantity', name: 'p2', mine: 1, now: null },
      { field: 'quantity', name: 'p3', mine: null, now: 2 },
    ])
    expect(recordDifferences({ reason: 'In words : one euro' }, { reason: 'In words : two euro' })).toEqual([])
  })
})
