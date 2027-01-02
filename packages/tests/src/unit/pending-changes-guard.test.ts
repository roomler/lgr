import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Vue, VueRouter, mountRoutes, memoryStorage, settle, type Mounted } from '../helpers/vue-harness'
import { usePendingChanges, editsSince, RECORD_LOAD_PENDING, type PendingChangesConfig } from 'ui-shared/composables/usePendingChanges'
import { MAX_ENTRIES, usePendingChangesStore } from 'ui-shared/stores/pending-changes.store'
import { openPage, viewKey } from 'ui-shared/nav/open-page'
import type { PageDef } from 'ui-shared/nav/page-registry'
import { hasUnsavedWork } from 'ui-shared/session/switch-guards'
import { captureRejection } from '../helpers/capture-rejection'
import { leaveAnswered, waitsToBeSent } from 'ui-shared/composables/leave-first'

/** The list as the browser holds it: a tab reads it again before it writes (#1808). */
function persistKept(store: { currentOrgId: string; currentUserId: string; entries: unknown[] }) {
  localStorage.setItem(`lgr_pending_changes_${store.currentOrgId}_${store.currentUserId}`, JSON.stringify(store.entries))
}

// FR-31.1 to .3 (#796): the guard over a form's unsaved edits, run for real (a component under a router view, its
// leave guard, the org switch's check), with no DOM.

let storage: { restore: () => void }
beforeAll(() => { storage = memoryStorage() })
afterAll(() => storage.restore())

interface Harness extends Mounted {
  form: { name: string; code: string; lines: string[] }
  guard: ReturnType<typeof usePendingChanges>
  store: ReturnType<typeof usePendingChangesStore>
  /** Leave the page; how the person answers the question, if one is asked. */
  leave: (answer?: 'cancel' | 'ok') => Promise<{ asked: boolean; left: boolean }>
  /** Whether the form waits for its record (#1260): as the guard says it, and as the shell inside the page reads it. */
  waiting: () => { guard: boolean; shell: boolean | null }
}

/**
 * A form page at /items/:id (or /items/new), a list at /items. `load` is the form's load: called on mount for a
 * record, with the stored values; resolving it is the answer arriving. The page renders a child that reads what the
 * guard provides, as `EntityFormShell` does. `reloadsOnIdChange` is the guard's own option, passed through.
 */
async function openForm(
  path: string,
  opts: { load?: (id: string) => Promise<Record<string, any>>; reloadsOnIdChange?: boolean; opensAnother?: PendingChangesConfig['opensAnother'] } = {},
): Promise<Harness> {
  let form!: Harness['form']
  let guard!: Harness['guard']
  let shellSees: { readonly value: boolean } | null = null
  const Shell = Vue.defineComponent({
    setup() {
      shellSees = Vue.inject(RECORD_LOAD_PENDING, null)
      return () => null
    },
  })
  const Page = Vue.defineComponent({
    setup() {
      const route = VueRouter.useRoute()
      form = Vue.reactive({ name: '', code: '', lines: [] as string[] })
      guard = usePendingChanges({
        appId: 'inventory',
        entityType: 'warehouse',
        getFormData: () => ({ ...form, lines: [...form.lines] }),
        getPreviewFields: () => [{ label: 'name', value: form.name }],
        setFormData: (data) => { Object.assign(form, data) },
        isEdit: () => !!route.params.id,
        entityId: () => route.params.id as string | undefined,
        reloadsOnIdChange: opts.reloadsOnIdChange,
        opensAnother: opts.opensAnother,
        getRecord: () => ({ revision: 4 }),
      })
      Vue.onMounted(async () => {
        if (guard.tryRestore()) return
        const id = route.params.id as string | undefined
        if (id && opts.load) {
          const stored = await opts.load(id)
          await guard.markLoaded(() => { Object.assign(form, stored) })
        }
      })
      return () => Vue.h(Shell)
    },
  })
  const List = Vue.defineComponent({ render: () => null })
  const mounted = await mountRoutes([
    { path: '/items', name: 'items', component: List },
    { path: '/items/new', name: 'items.new', component: Page },
    { path: '/items/:id', name: 'items.edit', component: Page },
  ], path)
  const store = usePendingChangesStore(mounted.pinia)
  async function leave(answer: 'cancel' | 'ok' = 'ok') {
    const before = mounted.router.currentRoute.value.fullPath
    const moving = mounted.router.push('/items')
    await settle()
    const asked = store.leaveDialogOpen
    if (asked) store.resolveLeaveDecision(answer)
    await moving
    return { asked, left: mounted.router.currentRoute.value.fullPath !== before }
  }
  const waiting = () => ({ guard: guard.recordLoadPending.value, shell: shellSees?.value ?? null })
  // The form on the page now: a leave and a way back mount another one.
  return { ...mounted, get form() { return form }, get guard() { return guard }, store, leave, waiting }
}

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

describe('saving does not switch the guard off (FR-31.1)', () => {
  it('a new form left untouched is left without a question', async () => {
    const h = await openForm('/items/new')
    expect(h.guard.isDirty()).toBe(false)
    expect(await h.leave()).toEqual({ asked: false, left: true })
    expect(h.store.entries).toHaveLength(0)
    h.unmount()
  })

  it('an edit, then leaving: the question, and the edit is kept under Pending Changes', async () => {
    const h = await openForm('/items/new')
    h.form.name = 'Main'
    expect(hasUnsavedWork()).toBe(true)
    expect(await h.leave('cancel')).toEqual({ asked: true, left: false })
    expect(await h.leave('ok')).toEqual({ asked: true, left: true })
    expect(h.store.entries.map((e) => e.formData.name)).toEqual(['Main'])
    h.unmount()
  })

  it('leaving right after a save, with no edit in between, never asks', async () => {
    const h = await openForm('/items/new')
    h.form.name = 'Main'
    h.guard.markSaved()
    expect(hasUnsavedWork()).toBe(false)
    expect(await h.leave()).toEqual({ asked: false, left: true })
    expect(h.store.entries).toHaveLength(0)
    h.unmount()
  })

  it('edit, save, edit, leave: the second edit is asked about and kept (the form stays open on its record)', async () => {
    const h = await openForm('/items/new')
    h.form.name = 'Main'
    h.guard.markSaved()
    // A new record moves onto its own route and the same form stays mounted (FR-22.16).
    await h.router.replace('/items/w1')
    h.form.name = 'Main store'
    expect(h.guard.isDirty()).toBe(true)
    expect(hasUnsavedWork()).toBe(true)
    expect(await h.leave('ok')).toEqual({ asked: true, left: true })
    expect(h.store.entries.map((e) => [e.mode, e.entityId, e.formData.name])).toEqual([['edit', 'w1', 'Main store']])
    h.unmount()
  })

  it('an edit undone by hand is no edit', async () => {
    const h = await openForm('/items/new')
    h.form.name = 'Main'
    h.guard.markSaved()
    h.form.name = 'Other'
    h.form.name = 'Main'
    expect(await h.leave()).toEqual({ asked: false, left: true })
    h.unmount()
  })
})

describe('the clean state is taken when the load resolves (FR-31.2)', () => {
  it('a load slower than any timer, left untouched, is left without a question', async () => {
    const answer = deferred<Record<string, any>>()
    const h = await openForm('/items/w1', { load: () => answer.promise })
    // The old guard took its clean state 500 ms after mount: a load that took longer counted as an edit.
    await settle(600)
    answer.resolve({ name: 'Stored', code: 'W1', lines: ['a'] })
    await settle()
    expect(h.form.name).toBe('Stored')
    expect(h.guard.isDirty()).toBe(false)
    expect(await h.leave()).toEqual({ asked: false, left: true })
    h.unmount()
  })

  it('an edit made while the load runs is kept over the loaded value, and counts as an edit', async () => {
    const answer = deferred<Record<string, any>>()
    const h = await openForm('/items/w1', { load: () => answer.promise })
    h.form.code = 'TYPED'
    answer.resolve({ name: 'Stored', code: 'W1', lines: ['a'] })
    await settle()
    // The fields the person did not touch are the stored ones; the one they typed in is theirs.
    expect({ ...h.form }).toEqual({ name: 'Stored', code: 'TYPED', lines: ['a'] })
    expect(h.guard.isDirty()).toBe(true)
    expect(await h.leave('ok')).toEqual({ asked: true, left: true })
    expect(h.store.entries[0].formData).toEqual({ name: 'Stored', code: 'TYPED', lines: ['a'] })
    h.unmount()
  })

  it('an edit made in the first moment after mount is an edit (the timer took it as loaded)', async () => {
    const h = await openForm('/items/new')
    h.form.name = 'quick'
    await settle(600)
    expect(h.guard.isDirty()).toBe(true)
    h.unmount()
  })

  it('a reload after a save takes the clean state again; an edit after it is asked about', async () => {
    const h = await openForm('/items/w1', { load: async () => ({ name: 'Stored', code: 'W1', lines: [] }) })
    await settle()
    h.form.name = 'Renamed'
    h.guard.markSaved()
    await h.guard.markLoaded(() => { Object.assign(h.form, { name: 'Renamed', code: 'W1', lines: [] }) })
    expect(h.guard.isDirty()).toBe(false)
    h.form.lines.push('b')
    expect(h.guard.isDirty()).toBe(true)
    h.unmount()
  })

  it('what the watchers set off by the loaded values settle is part of the load', async () => {
    const answer = deferred<Record<string, any>>()
    const h = await openForm('/items/w1', { load: () => answer.promise })
    // A watcher that derives one field from another, as the forms' do.
    const stop = Vue.watch(() => h.form.name, (n) => { if (n && !h.form.code) h.form.code = n.slice(0, 2).toUpperCase() })
    answer.resolve({ name: 'Stored', code: '', lines: [] })
    await settle()
    expect(h.form.code).toBe('ST')
    expect(h.guard.isDirty()).toBe(false)
    stop()
    h.unmount()
  })

  it('a load of another record on the same view carries no edit over', async () => {
    const h = await openForm('/items/w1', { load: async () => ({ name: 'One', code: 'W1', lines: [] }) })
    await settle()
    h.form.code = 'EDITED'
    // The move asks first, and keeps the edit under Pending Changes as w1's (#1274).
    const moving = h.router.replace('/items/w2')
    await settle()
    h.store.resolveLeaveDecision('ok')
    await moving
    expect(h.store.entries.map((e) => [e.entityId, e.formData.code])).toEqual([['w1', 'EDITED']])
    await h.guard.markLoaded(() => { Object.assign(h.form, { name: 'Two', code: 'W2', lines: [] }) })
    expect({ ...h.form }).toEqual({ name: 'Two', code: 'W2', lines: [] })
    expect(h.guard.isDirty()).toBe(false)
    h.unmount()
  })

  it('editsSince names the fields that differ, as the snapshot writes them', () => {
    expect(editsSince({ a: 1, b: [1, 2], c: { x: 1 } }, { a: 1, b: [1, 2], c: { x: 1 } })).toBeNull()
    expect(editsSince({ a: 2, b: [1], c: { x: 1 } }, { a: 1, b: [1, 2], c: { x: 1 } })).toEqual({ a: 2, b: [1] })
    expect(editsSince({ a: '' }, {})).toEqual({ a: '' })
  })
})

describe('a restored entry (FR-31.3)', () => {
  it('fills the form, is not itself an edit, and goes once the form is saved', async () => {
    const stored = async () => ({ name: 'Stored', code: 'W1', lines: [] as string[] })
    const first = await openForm('/items/w1', { load: stored })
    await settle()
    // The shell loads the store for the tab's org and person; with no session that is `no-org` / `anon`.
    first.store.load('no-org', 'anon')
    first.form.name = 'Kept for later'
    await first.leave('ok')
    const [entry] = first.store.entries
    expect(entry.formData.name).toBe('Kept for later')
    first.unmount()

    // The page opened from Pending Changes: a fresh store, loaded from the browser by the form itself.
    const h = await openForm(`/items/w1?restore=${entry.id}`, { load: stored })
    await settle()
    expect(h.form.name).toBe('Kept for later')
    expect(h.router.currentRoute.value.query.restore).toBeUndefined()
    expect(h.guard.isDirty()).toBe(false)
    expect(h.store.getById(entry.id)).toBeTruthy()
    h.guard.markSaved()
    expect(h.store.getById(entry.id)).toBeUndefined()
    h.unmount()
  })
})

describe('a form takes no typing until it holds its record (#1260)', () => {
  // A figure typed while the record loaded ended as another („0.12345678" stored as 0.12003457): the loaded value
  // replaced the text under the cursor. `EntityFormShell` takes no input while the guard says the form waits.

  it('an edit form waits from setup until its load resolves, and the shell inside it is told so', async () => {
    const answer = deferred<Record<string, any>>()
    const h = await openForm('/items/w1', { load: () => answer.promise })
    expect(h.waiting()).toEqual({ guard: true, shell: true })
    answer.resolve({ name: 'Stored', code: 'W1', lines: [] })
    await settle()
    expect(h.form.name).toBe('Stored')
    expect(h.waiting()).toEqual({ guard: false, shell: false })
    h.unmount()
  })

  it('a new record never waits', async () => {
    const h = await openForm('/items/new')
    expect(h.waiting()).toEqual({ guard: false, shell: false })
    h.unmount()
  })

  it('a reload after a save does not wait again: an edit made before it resolves is kept, and is an edit', async () => {
    const h = await openForm('/items/w1', { load: async () => ({ name: 'Stored', code: 'W1', lines: [] }) })
    await settle()
    h.form.name = 'Renamed'
    h.guard.markSaved()
    h.form.code = 'TYPED'
    const reload = h.guard.markLoaded(() => { Object.assign(h.form, { name: 'Renamed', code: 'W1', lines: [] }) })
    expect(h.waiting()).toEqual({ guard: false, shell: false })
    await reload
    expect({ ...h.form }).toEqual({ name: 'Renamed', code: 'TYPED', lines: [] })
    expect(h.guard.isDirty()).toBe(true)
    expect(h.waiting()).toEqual({ guard: false, shell: false })
    h.unmount()
  })

  it('a restored entry is what the form holds: it waits for no load', async () => {
    const stored = async () => ({ name: 'Stored', code: 'W1', lines: [] as string[] })
    const first = await openForm('/items/w1', { load: stored })
    await settle()
    first.store.load('no-org', 'anon')
    first.form.name = 'Kept for later'
    await first.leave('ok')
    const [entry] = first.store.entries
    first.unmount()

    const never = deferred<Record<string, any>>()
    const h = await openForm(`/items/w1?restore=${entry.id}`, { load: () => never.promise })
    await settle()
    expect(h.form.name).toBe('Kept for later')
    expect(h.waiting()).toEqual({ guard: false, shell: false })
    h.unmount()
  })

  it('a form that takes its clean state itself (the orders) ends the wait with snapshot(), and markClean() does too', async () => {
    for (const end of ['snapshot', 'markClean'] as const) {
      const h = await openForm('/items/w1')
      expect(h.waiting()).toEqual({ guard: true, shell: true })
      h.guard[end]()
      await settle()
      expect(h.waiting()).toEqual({ guard: false, shell: false })
      h.unmount()
    }
  })

  it('a load whose apply fails leaves the form waiting: the view says the load failed instead', async () => {
    const h = await openForm('/items/w1')
    const err = await captureRejection(h.guard.markLoaded(() => { throw new Error('refused') }))
    expect(err?.message).toBe('refused')
    await settle()
    expect(h.waiting()).toEqual({ guard: true, shell: true })
    h.unmount()
  })

  it('on a view that loads another record in place, that record waits again until it has loaded: the form still shows the one before', async () => {
    const h = await openForm('/items/w1', { load: async () => ({ name: 'One', code: 'W1', lines: [] }), reloadsOnIdChange: true })
    await settle()
    expect(h.waiting()).toEqual({ guard: false, shell: false })
    await h.router.replace('/items/w2')
    await settle()
    // A Save now would write w1's values into w2.
    expect(h.waiting()).toEqual({ guard: true, shell: true })
    await h.guard.markLoaded(() => { Object.assign(h.form, { name: 'Two', code: 'W2', lines: [] }) })
    expect(h.waiting()).toEqual({ guard: false, shell: false })
    h.unmount()
  })

  it('on any other view, a move onto another record never waits: nothing would load it, and the form would stay locked', async () => {
    // As a restore from the Pending Changes panel moves an article's form from one article onto another.
    const h = await openForm('/items/w1', { load: async () => ({ name: 'One', code: 'W1', lines: [] }) })
    await settle()
    expect(h.waiting()).toEqual({ guard: false, shell: false })
    await h.router.replace('/items/w2')
    await settle()
    expect(h.waiting()).toEqual({ guard: false, shell: false })
    h.unmount()
  })

  it('a create moving onto its own edit route does not wait, on a view that loads another record in place too', async () => {
    // The form holds what it saved.
    const h = await openForm('/items/new', { reloadsOnIdChange: true })
    h.form.name = 'Main'
    h.guard.markSaved()
    await h.router.replace('/items/w1')
    await settle()
    expect(h.waiting()).toEqual({ guard: false, shell: false })
    h.form.name = 'Main store'
    expect(h.guard.isDirty()).toBe(true)
    h.unmount()
  })
})

describe('a move onto another record under the same route is a leave (#1274)', () => {
  // vue-router runs a record's leave guards only when a move leaves the record. From one article to another under the
  // same route it leaves none, and the shell mounts the other article's form afresh: the edits went with the first.

  /** Move the form in place onto `path`; how the person answers the question, if one is asked. */
  async function moveTo(h: Harness, path: string, answer: 'cancel' | 'ok' = 'ok') {
    const before = h.router.currentRoute.value.fullPath
    const moving = h.router.push(path)
    await settle()
    const asked = h.store.leaveDialogOpen
    if (asked) h.store.resolveLeaveDecision(answer)
    await moving
    return { asked, moved: h.router.currentRoute.value.fullPath !== before }
  }
  const one = async () => ({ name: 'One', code: 'W1', lines: [] as string[] })

  it('an edit, then a move onto another record: the question; Cancel stays with the edit, OK keeps it under Pending Changes', async () => {
    const h = await openForm('/items/w1', { load: one })
    await settle()
    h.form.name = 'One edited'
    expect(await moveTo(h, '/items/w2', 'cancel')).toEqual({ asked: true, moved: false })
    expect(h.form.name).toBe('One edited')
    expect(h.store.entries).toHaveLength(0)
    expect(await moveTo(h, '/items/w2', 'ok')).toEqual({ asked: true, moved: true })
    // Kept as the first record's: its restore reopens that one.
    expect(h.store.entries.map((e) => [e.entityId, e.routePath, e.formData.name])).toEqual([['w1', '/items/w1', 'One edited']])
    h.unmount()
  })

  it('a form left untouched moves onto another record without a question', async () => {
    const h = await openForm('/items/w1', { load: one })
    await settle()
    expect(await moveTo(h, '/items/w2')).toEqual({ asked: false, moved: true })
    expect(h.store.entries).toHaveLength(0)
    h.unmount()
  })

  it('a change of query on the same record (a deep link to a line) asks nothing, and the edit stays', async () => {
    const h = await openForm('/items/w1', { load: one })
    await settle()
    h.form.name = 'One edited'
    expect(await moveTo(h, '/items/w1?line=2')).toEqual({ asked: false, moved: true })
    expect(h.guard.isDirty()).toBe(true)
    expect(h.store.entries).toHaveLength(0)
    h.unmount()
  })

  it('a create that has saved moves onto its own edit route without a question, and an edit after it is still guarded', async () => {
    const h = await openForm('/items/new')
    h.form.name = 'Main'
    h.guard.markSaved()
    expect(await moveTo(h, '/items/w1')).toEqual({ asked: false, moved: true })
    h.form.name = 'Main store'
    expect(await moveTo(h, '/items/w2', 'ok')).toEqual({ asked: true, moved: true })
    expect(h.store.entries.map((e) => [e.entityId, e.formData.name])).toEqual([['w1', 'Main store']])
    h.unmount()
  })

  describe('a restore from the panel onto the form that is open (#1793)', () => {
    // The shell mounts the form afresh for it (`nav/record-view-key`), so the edits in it go: it is a leave.
    const kept = (id: string, name: string, over: object = {}) => ({
      id, orgId: 'no-org', userId: 'anon', appId: 'inventory', entityType: 'warehouse', mode: 'create' as const, routeName: 'items.new', routePath: '/items/new',
      formData: { name, code: '', lines: [] }, previewFields: [], capturedAt: '', ...over,
    })
    const names = (h: Harness) => h.store.entries.map(e => [e.id === 'e1' || e.id === 'e2' ? e.id : 'new', e.formData.name])

    it('the edits are asked about, and kept beside the entry that is asked for, never in its place', async () => {
      const h = await openForm('/items/new')
      h.store.load('no-org', 'anon')
      h.store.entries = [kept('e1', 'Kept')]
      persistKept(h.store)
      h.form.name = 'Typed since'
      expect(await moveTo(h, '/items/new?restore=e1', 'cancel')).toEqual({ asked: true, moved: false })
      expect(names(h)).toEqual([['e1', 'Kept']])
      expect(await moveTo(h, '/items/new?restore=e1', 'ok')).toEqual({ asked: true, moved: true })
      expect(names(h)).toEqual([['new', 'Typed since'], ['e1', 'Kept']])
      h.unmount()
    })

    // #1801: opened again over its own edits, the one document stood in the panel twice, and could be saved twice.
    it('the entry the form already is: it stays on the page with what was typed since, and leaving replaces that entry', async () => {
      localStorage.setItem('lgr_pending_changes_no-org_anon', JSON.stringify([kept('e1', 'Kept')]))
      const h = await openForm('/items/new?restore=e1')
      await settle()
      h.form.name = 'Kept, changed'
      expect(await moveTo(h, '/items/new?restore=e1')).toEqual({ asked: false, moved: false })
      expect(h.form.name).toBe('Kept, changed')
      expect(names(h)).toEqual([['e1', 'Kept']])
      expect(await h.leave('ok')).toEqual({ asked: true, left: true })
      expect(names(h)).toEqual([['new', 'Kept, changed']])
      h.unmount()
      localStorage.clear()
    })

    it('with the question answered for good, what was typed is kept beside it without one', async () => {
      const h = await openForm('/items/new')
      h.store.load('no-org', 'anon')
      h.store.entries = [kept('e1', 'Kept')]
      persistKept(h.store)
      h.store.acknowledgeDialog()
      h.form.name = 'Typed since'
      expect(await moveTo(h, '/items/new?restore=e1')).toEqual({ asked: false, moved: true })
      expect(names(h)).toEqual([['new', 'Typed since'], ['e1', 'Kept']])
      h.unmount()
      localStorage.clear()
    })

    it('its lines are its own: an edit of the restored form does not change the entry', async () => {
      localStorage.setItem('lgr_pending_changes_no-org_anon', JSON.stringify([kept('e1', 'Kept', { formData: { name: 'Kept', code: '', lines: ['three'] } })]))
      const h = await openForm('/items/new?restore=e1')
      await settle()
      h.form.lines[0] = 'seven'
      expect(h.store.entries[0].formData.lines).toEqual(['three'])
      h.unmount()
      localStorage.clear()
    })

    it('from another page of the module too: a leave does not drop the entry that is asked for', async () => {
      const h = await openForm('/items/new')
      h.store.load('no-org', 'anon')
      h.store.entries = [kept('e1', 'Kept')]
      persistKept(h.store)
      h.form.name = 'Typed since'
      expect(await moveTo(h, '/items?restore=e1', 'ok')).toEqual({ asked: true, moved: true })
      expect(names(h)).toEqual([['new', 'Typed since'], ['e1', 'Kept']])
      h.unmount()
    })

    it('a form left untouched is not asked, and dropping the restore from the address asks nothing', async () => {
      const h = await openForm('/items/new')
      expect(await moveTo(h, '/items/new?restore=e1')).toEqual({ asked: false, moved: true })
      h.form.name = 'Typed'
      expect(await moveTo(h, '/items/new')).toEqual({ asked: false, moved: true })
      expect(await moveTo(h, '/items/new?type=x')).toEqual({ asked: false, moved: true })
      h.unmount()
    })

    it('a restored entry changed and left again takes its own place, not another of its kind', async () => {
      const first = await openForm('/items/new')
      first.store.load('no-org', 'anon')
      first.store.entries = [kept('e1', 'One'), kept('e2', 'Two')]
      persistKept(first.store)
      localStorage.setItem('lgr_pending_changes_no-org_anon', JSON.stringify(first.store.entries))
      first.unmount()
      const h = await openForm('/items/new?restore=e2')
      await settle()
      expect(h.form.name).toBe('Two')
      h.form.name = 'Two, changed'
      expect(await h.leave('ok')).toEqual({ asked: true, left: true })
      expect(names(h)).toEqual([['new', 'Two, changed'], ['e1', 'One']])
      h.unmount()
      localStorage.clear()
    })
  })
})

describe('unsaved work is not lost in silence (#1801)', () => {
  const stored = (n: number) => Array.from({ length: n }, (_, i) => ({
    id: `k${n - i}`, orgId: 'no-org', userId: 'anon', appId: 'inventory', entityType: 'warehouse', mode: 'create' as const, formData: { name: `K${n - i}` }, previewFields: [], capturedAt: '',
  }))
  const NEW: PageDef = { id: '/items/new', path: '/items/new', app: 'inventory' } as unknown as PageDef
  /** `openPage`, and how the person answers when asked. */
  async function plusNew(h: Harness, page = NEW, answer: 'cancel' | 'ok' = 'ok') {
    const key = viewKey.value
    const moving = openPage(page, h.router)
    await settle()
    const asked = h.store.leaveDialogOpen
    if (asked) h.store.resolveLeaveDecision(answer)
    await moving
    return { asked, afresh: viewKey.value !== key, at: h.router.currentRoute.value.fullPath }
  }

  it('two new ones left one after the other are both kept, with what each knew of its record', async () => {
    const h = await openForm('/items/new')
    h.form.name = 'First'
    await h.leave()
    await h.router.push('/items/new')
    await settle()
    h.form.name = 'Second'
    await h.leave()
    expect(h.store.entries.map((e) => [e.formData.name, e.record])).toEqual([['Second', { revision: 4 }], ['First', { revision: 4 }]])
    h.unmount()
  })

  it('„+ New" over a new one that was typed into asks: Cancel stays with it, OK keeps it and opens a new one', async () => {
    for (const at of ['/items/new?copyOf=x', '/items/new']) {
      const h = await openForm(at)
      h.form.name = 'Typed'
      expect(await plusNew(h, NEW, 'cancel')).toEqual({ asked: true, afresh: false, at })
      expect([h.form.name, h.store.count]).toEqual(['Typed', 0])
      expect(await plusNew(h)).toEqual({ asked: true, afresh: true, at: '/items/new' })
      expect(h.store.entries.map((e) => [e.formData.name, e.routePath])).toEqual([['Typed', at]])
      h.unmount()
    }
  })

  it('„+ New" over one nobody typed into never asks; on its own address it changes nothing', async () => {
    const h = await openForm('/items/new?copyOf=x')
    expect(await plusNew(h)).toEqual({ asked: false, afresh: true, at: '/items/new' })
    expect(await plusNew(h)).toEqual({ asked: false, afresh: false, at: '/items/new' })
    expect(h.store.count).toBe(0)
    h.unmount()
  })

  it('left while a load is still writing: its values are no edit, and what was typed before it is', async () => {
    for (const typed of [false, true]) {
      const h = await openForm('/items/new')
      const rest = deferred<void>()
      if (typed) h.form.name = 'Typed'
      const loading = h.guard.markLoaded(async () => { h.form.code = 'PREFILLED'; await rest.promise })
      await settle()
      expect([h.guard.isDirty(), hasUnsavedWork()]).toEqual([typed, typed])
      expect(await h.leave('cancel')).toEqual({ asked: typed, left: !typed })
      rest.resolve()
      await loading
      expect(h.guard.isDirty()).toBe(typed)
      h.unmount()
    }
  })

  it('a load that fails half way leaves the guard on', async () => {
    const h = await openForm('/items/new')
    await captureRejection(h.guard.markLoaded(async () => { throw new Error('down') }))
    h.form.name = 'Typed'
    expect(h.guard.isDirty()).toBe(true)
    h.unmount()
  })

  it('„+ New" over a kept one opened again and left as it was opens a new one, unasked, and the entry stays', async () => {
    localStorage.setItem('lgr_pending_changes_no-org_anon', JSON.stringify([{ ...stored(1)[0], formData: { name: 'Kept', code: '', lines: [] } }]))
    const h = await openForm('/items/new?restore=k1')
    await settle(5)
    expect(h.router.currentRoute.value.fullPath).toBe('/items/new')
    expect(await plusNew(h)).toEqual({ asked: false, afresh: true, at: '/items/new' })
    expect(h.store.entries.map((e) => e.id)).toEqual(['k1'])
    h.unmount()
    localStorage.clear()
  })

  it('a move the form calls another new record asks; any other change of its query does not', async () => {
    const h = await openForm('/items/new?type=a', { opensAnother: (to, from) => to.query.type !== from.query.type })
    h.form.name = 'Typed'
    await h.router.push('/items/new?type=a&line=2')
    expect(h.store.leaveDialogOpen).toBe(false)
    const moving = h.router.push('/items/new?type=b')
    await settle()
    expect(h.store.leaveDialogOpen).toBe(true)
    h.store.resolveLeaveDecision('cancel')
    await moving
    expect(h.router.currentRoute.value.query.type).toBe('a')
    h.unmount()
  })

  it('a full panel: the person is asked though they said never again, the entry that goes is named, and Cancel drops nothing', async () => {
    const h = await openForm('/items/new')
    h.store.load('no-org', 'anon')
    h.store.entries = stored(MAX_ENTRIES)
    persistKept(h.store)
    h.store.acknowledgeDialog()
    h.form.name = 'One more'
    expect(await h.leave('cancel')).toEqual({ asked: true, left: false })
    expect(h.store.leaveNotice.going.map((e) => e.id)).toEqual(['k1'])
    expect([h.store.count, h.store.entries.at(-1)!.id]).toEqual([MAX_ENTRIES, 'k1'])
    expect(await h.leave('ok')).toEqual({ asked: true, left: true })
    expect([h.store.count, h.store.entries[0].formData.name, h.store.entries.at(-1)!.id]).toEqual([MAX_ENTRIES, 'One more', 'k2'])
    h.unmount()
    localStorage.clear()
  })

  it('one over the number (a tab that closed): two are named before two go, never the one the move opens', async () => {
    const h = await openForm('/items/new')
    h.store.load('no-org', 'anon')
    h.store.entries = stored(MAX_ENTRIES + 1)
    persistKept(h.store)
    h.form.name = 'One more'
    const moving = h.router.push('/items?restore=k1')
    await settle()
    expect(h.store.leaveNotice.going.map((e) => e.id)).toEqual(['k2', 'k3'])
    h.store.resolveLeaveDecision('ok')
    await moving
    expect([h.store.count, h.store.entries.slice(-2).map((e) => e.id)]).toEqual([MAX_ENTRIES, ['k4', 'k1']])
    h.unmount()
    localStorage.clear()
  })

  it('a browser that stores no more: the oldest are named one by one, and with none left the person hears that leaving loses it', async () => {
    const h = await openForm('/items/new')
    h.store.load('no-org', 'anon')
    h.store.entries = stored(1)
    persistKept(h.store)
    h.form.name = 'Too much'
    const real = localStorage.setItem
    localStorage.setItem = () => { throw new Error('QuotaExceededError') }
    const moving = h.router.push('/items')
    const said: unknown[] = []
    for (const answer of ['ok', 'ok', 'cancel'] as const) {
      await settle()
      said.push([h.store.leaveDialogOpen, h.store.leaveNotice.going.map((e) => e.id), h.store.leaveNotice.lost])
      h.store.resolveLeaveDecision(answer)
    }
    await moving
    localStorage.setItem = real
    expect(said).toEqual([[true, [], false], [true, ['k1'], false], [true, ['k1'], true]])
    expect([h.router.currentRoute.value.path, h.form.name, h.store.count]).toEqual(['/items/new', 'Too much', 1])
    h.unmount()
    localStorage.clear()
  })

  it('what is stored, read again in place of a kept edit: the entry is no longer this form, and a save leaves it', async () => {
    localStorage.setItem('lgr_pending_changes_no-org_anon', JSON.stringify([{ ...stored(1)[0], mode: 'edit', entityId: 'w1', formData: { name: 'Kept', code: '', lines: [] } }]))
    const h = await openForm('/items/w1?restore=k1')
    await settle(5)
    h.form.name = 'Typed since'
    h.guard.discard()
    await h.guard.markLoaded(() => { h.form.name = 'Stored' })
    expect(h.form.name).toBe('Stored')
    h.form.name = 'Edited again'
    h.guard.markSaved()
    expect(h.store.entries.map((e) => e.formData.name)).toEqual(['Kept'])
    h.unmount()
    localStorage.clear()
  })

  it('a tab that closes keeps the form once, however often it is asked, and a save after it takes that entry away', async () => {
    const handlers: ((e: unknown) => void)[] = []
    const g = globalThis as unknown as { window?: unknown }
    const had = g.window
    g.window = { addEventListener: (type: string, f: (e: unknown) => void) => { if (type === 'beforeunload') handlers.push(f) }, removeEventListener: () => {} }
    const h = await openForm('/items/new')
    h.store.load('no-org', 'anon')
    let stopped = 0
    const close = () => handlers.forEach((f) => f({ preventDefault: () => { stopped++ } }))
    close()
    expect(h.store.count).toBe(0)
    h.form.name = 'Typed'
    close()
    h.form.name = 'Typed on'
    close()
    expect(h.store.entries.map((e) => e.formData.name)).toEqual(['Typed on'])
    expect(stopped).toBe(0)
    h.guard.markSaved()
    expect(h.store.count).toBe(0)
    // Nobody can be asked what goes: the panel holds one more, and nothing goes.
    h.store.entries = stored(MAX_ENTRIES)
    persistKept(h.store)
    h.form.name = 'One over'
    close()
    expect([h.store.count, h.store.entries[0].formData.name, h.store.entries.at(-1)!.id, stopped]).toEqual([MAX_ENTRIES + 1, 'One over', 'k1', 0])
    h.guard.markSaved()
    // Nowhere to keep it: the browser's own question.
    h.form.name = 'Too much'
    const real = localStorage.setItem
    localStorage.setItem = () => { throw new Error('QuotaExceededError') }
    close()
    localStorage.setItem = real
    expect(stopped).toBe(1)
    h.unmount()
    g.window = had
    localStorage.clear()
  })
})

// A save asks `wasLeft()` right before it is sent, and is refused when the page was left: the form is under Pending Changes.
describe('a leave that did not come about leaves the form as it was (#1898)', () => {
  /** A new form that was typed into; every question is answered OK at once. */
  async function typed(path = '/items/new') {
    const h = await openForm(path)
    h.router.onError(() => {}) // as the app has one: the router then logs nothing itself
    if (h.form) h.form.name = 'Typed'
    const go = async (to: string, answer: 'ok' | 'cancel' | null = 'ok') => {
      const ends = h.router.push(to).catch(() => 'broke')
      await settle()
      if (answer && h.store.leaveDialogOpen) h.store.resolveLeaveDecision(answer)
      await settle()
      return ends
    }
    /** A page whose file comes, or does not, when the test says so. */
    const page = (at: string) => {
      const file = deferred<unknown>()
      h.router.addRoute({ path: at, component: () => file.promise.then((c) => { if (c instanceof Error) throw c; return c as any }) })
      return (comes: boolean) => { file.resolve(comes ? { render: () => null } : new Error('Failed to fetch dynamically imported module')); return settle() }
    }
    return { h, go, page }
  }

  it('it did: left', async () => {
    const { h, go } = await typed()
    await go('/items')
    expect(await h.guard.wasLeft()).toBe(true)
    h.unmount()
  })

  it('the next page did not load', async () => {
    const { h, go, page } = await typed()
    const file = page('/other')
    const ends = go('/other')
    await settle()
    await file(false)
    expect(await ends).toBe('broke')
    expect(h.router.currentRoute.value.path).toBe('/items/new')
    expect(await h.guard.wasLeft()).toBe(false)
    h.unmount()
  })

  it('a guard refused the move, as a load of the new version does; or it broke', async () => {
    const { h, go } = await typed()
    let how: () => boolean = () => false
    const off = h.router.beforeEach(() => how())
    await go('/items')
    expect(await h.guard.wasLeft()).toBe(false)
    how = () => { throw new Error('a guard broke') }
    await go('/items')
    expect(await h.guard.wasLeft()).toBe(false)
    off()
    await go('/items')
    expect(await h.guard.wasLeft()).toBe(true)
    h.unmount()
  })

  it('a guard sent the move back to the form itself, by a link and by the browser\'s back', async () => {
    const { h, go } = await typed('/items')
    await h.router.push('/items/new')
    await settle()
    h.form.name = 'Typed'
    h.router.beforeEach((to) => (to.path === '/items' ? '/items/new' : undefined))
    await go('/items')
    expect(await h.guard.wasLeft()).toBe(false)
    h.router.back()
    await settle()
    h.store.resolveLeaveDecision('ok')
    await settle(20)
    expect(h.router.currentRoute.value.path).toBe('/items/new')
    expect(await h.guard.wasLeft()).toBe(false)
    h.unmount()
  })

  it('it was replaced by a move that stays on the form: its own address, another query', async () => {
    for (const stays of ['/items/new', '/items/new?tab=2']) {
      const { h, go, page } = await typed()
      const file = page('/slow')
      void go('/slow')
      await settle()
      await settle()
      expect(await h.guard.wasLeft()).toBe(true)
      await go(stays, null)
      await file(true)
      expect(h.router.currentRoute.value.fullPath).toBe(stays)
      expect(await h.guard.wasLeft()).toBe(false)
      h.unmount()
    }
  })

  it('it was replaced by another leave: only that one\'s end counts', async () => {
    const { h, go, page } = await typed()
    const [first, second] = [page('/first'), page('/second')]
    void go('/first')
    await settle()
    await settle()
    void go('/second')
    await settle()
    await settle()
    await first(false)
    expect(await h.guard.wasLeft()).toBe(true)
    await second(true)
    expect(h.router.currentRoute.value.path).toBe('/second')
    expect(await h.guard.wasLeft()).toBe(true)
    h.unmount()
  })

  it('a question replaced by another one ends, and what waits for the answer goes by the one on the screen', async () => {
    for (const answer of ['cancel', 'ok'] as const) {
      const { h, go } = await typed()
      const first = go('/items', null)
      await settle()
      let left: boolean | undefined
      void h.guard.wasLeft().then((v) => { left = v })
      const second = go('/items?again=1', null)
      await settle(20)
      await first
      expect(left).toBeUndefined()
      expect(h.store.leaveDialogOpen).toBe(true)
      h.store.resolveLeaveDecision(answer)
      await second
      await settle(20)
      expect(left).toBe(answer === 'ok')
      expect(h.store.entries).toHaveLength(answer === 'ok' ? 1 : 0)
      h.unmount()
      localStorage.clear()
    }
  })

  it('stored under the second question: it goes too, and nothing is kept', async () => {
    const { h, go } = await typed()
    void go('/items', null)
    await settle()
    void go('/items?again=1', null)
    await settle()
    h.guard.markSaved()
    await settle(20)
    expect([h.store.leaveDialogOpen, h.store.count, h.router.currentRoute.value.fullPath]).toEqual([false, 0, '/items?again=1'])
    h.unmount()
  })

  it('a question that went from the screen without an answer does not hold the wait', async () => {
    const { h, go } = await typed()
    void go('/items', null)
    await settle()
    h.store.leaveDialogOpen = false
    expect(await Promise.race([leaveAnswered().then(() => 'ended'), settle(1500).then(() => 'waits')])).toBe('ended')
    h.unmount()
  })

  it('a new form nobody typed in is asked about and kept while its Save waits, and only then', async () => {
    const h = await openForm('/items/new')
    let told: boolean | undefined
    const over = waitsToBeSent((kept) => { told = kept })
    expect(await h.leave('ok')).toEqual({ asked: true, left: true })
    expect([h.store.count, told]).toEqual([1, true])
    over()
    h.unmount()
    localStorage.clear()
  })
})
