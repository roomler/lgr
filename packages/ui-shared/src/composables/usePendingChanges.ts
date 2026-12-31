import { computed, inject, provide, readonly, ref, watch, nextTick, onMounted, onUnmounted, onActivated, onDeactivated } from 'vue'
import { useRoute, useRouter, matchedRouteKey, type NavigationGuard, type RouteLocation, type RouteLocationNormalized, type RouteRecordNormalized } from 'vue-router'
import { usePendingChangesStore } from '../stores/pending-changes.store'
import type { PendingChangeEntry } from '../stores/pending-changes.types'
import { registerOpenForm, registerUnsavedCheck } from '../session/switch-guards'
import { askedToLeave, leaveAnswered, leftFirst, pressWaits } from './leave-first'
import { jwtUserId, orgIdFromStorage } from './useStorageIdentity'
import { RECORD_LOAD_PENDING } from './record-load'
import { KEPT_RECORD, changedSince, recordDifferences, shapeOf, stampOf, type HeldAs, type HowKept, type MadeOn, type RecordDifference, type Shape } from './kept-record'
import { movesToAnotherRecord, opensAfresh, restoreArrives } from '../nav/record-view-key'

export { RECORD_LOAD_PENDING }

export interface PendingChangesConfig {
  appId: string
  entityType: string
  icon?: string
  getFormData: () => Record<string, any>
  getPreviewFields: () => { label: string; value: string }[]
  setFormData: (data: Record<string, any>) => void
  isEdit: () => boolean
  entityId?: () => string | undefined
  /** #1801: what the form knows of its record beside its fields, kept with them (a movement: its status, its revision). */
  getRecord?: () => Record<string, unknown>
  /**
   * #1801: this move within the form's own route opens another new record in its place (a new document of another type,
   * or made from something else): the view then mounts another form, so it is a leave, and asked about.
   */
  opensAnother?: (to: RouteLocationNormalized, from: RouteLocationNormalized) => boolean
  /**
   * The view loads another record itself when its route moves onto that record's id, and only then does the form wait
   * again for its record (`recordLoadPending`, #1260). Since #1274 the shell mounts a view afresh when it moves from
   * one stored record onto another under the same route (`nav/record-view-key`), so this wait only comes where the same
   * view stays across such a move (a view no shell's `<router-view>` keys). A view that does not load the new id would
   * never end it: its form would stay locked for good. Set by JournalEntryFormView and MovementFormView, which follow a
   * link from one entry or movement to the next; a document form is also mounted afresh for each document
   * (`useDocumentRouteKey`).
   */
  reloadsOnIdChange?: boolean
  /**
   * #1808: how the form reads its stored record. `load` fills the form, handing what it read to `noteRead`; `read` only
   * reads, to see whether somebody changed the record before a kept edit is written over it.
   */
  record?: {
    load: () => Promise<unknown>
    read: () => Promise<unknown>
    /** The form tells by itself how a kept edit stands to this record (a booked movement: its revision). */
    ownRule?: () => boolean
    /** #1815: what the form names differently than the record. */
    heldAs?: HeldAs
    /** #1815: the status as an edit is compared by it: a payment moves an invoice's by itself, and is no edit. */
    statusOf?: (status: string) => string
    /** #1815: what the form does once a kept edit is back in it, when it comes back without the form's own mount: a Retry. */
    keptBack?: (entry: PendingChangeEntry) => void
  }
  /** #1808: the record takes no such edit any more (a completed count), so a kept one can only be looked at. */
  locked?: () => boolean
}

/** Calls back when the person types in a form's fields; what a load puts there raises no such event. Returns its end. */
function onTyped(heard: () => void): () => void {
  if (typeof document === 'undefined') return () => {}
  const hear = (e: Event) => { if (e.isTrusted && (e.target as Element | null)?.closest?.('.form-record-load, form')) heard() }
  document.addEventListener('input', hear, true)
  return () => document.removeEventListener('input', hear, true)
}

/** A copy of what a form holds, as it would be stored, or null when it cannot be written down. */
function copyOf(data: Record<string, any>): Record<string, any> | null {
  try {
    return JSON.parse(JSON.stringify(data))
  } catch {
    return null
  }
}

/**
 * The fields of `before` that differ from `clean`: what the person changed before a load put the stored values in
 * (FR-31.2). Compared field by field, as the snapshot is written; null when nothing differs.
 */
export function editsSince(before: Record<string, any>, clean: Record<string, any>): Record<string, any> | null {
  const edits: Record<string, any> = {}
  let any = false
  for (const key of Object.keys(before)) {
    if (JSON.stringify(before[key]) !== JSON.stringify(clean[key])) {
      edits[key] = before[key]
      any = true
    }
  }
  return any ? edits : null
}

/** The kept entry a `?restore=` names. */
export function keptEntry(restore: unknown) {
  if (typeof restore !== 'string' || !restore) return undefined
  const store = usePendingChangesStore()
  // On a page load a form mounts before the shell that loads the store: the entry would not be
  // there yet, and the restore was lost with nothing said.
  if (!store.currentOrgId) store.load(orgIdFromStorage(), jwtUserId())
  return store.getById(restore)
}

/**
 * The guard over a form's unsaved edits (FR-31.1 to .3): it asks on leaving the page, keeps them on closing the tab,
 * and tells the org switch, while the form differs from its clean state.
 *
 * The clean state is taken
 *  - when the form mounts (a new record: what it starts with);
 *  - when its load resolves: `markLoaded()`, the first load and a reload after a save. No timer decides what an edit is;
 *  - when it is saved: `markSaved()`. The guard stays on, so an edit after a save that stays open is asked about.
 *
 * An edit form's fields take no typing until it holds its record (`recordLoadPending`, #1260).
 */
export function usePendingChanges(config: PendingChangesConfig) {
  const store = usePendingChangesStore()
  const route = useRoute()
  const router = useRouter()

  /**
   * The form does not hold its record yet (#1260). Until it does, `EntityFormShell` takes no typing in the form and
   * runs none of its actions (Ctrl+S included), and shows a progress line. A figure typed while the record loaded used
   * to end as another: the loaded value replaced the text under the cursor, the edit was written back padded
   * („0.12" → „2.5000" → „0.1200"), and the keys still to come were appended to that (`0.12345678` → `0.12003457`).
   *
   * It is set from setup on an edit form. On a view that loads another record in place (`reloadsOnIdChange`: the
   * journal entries and the movements, which follow a link from one to the next) it is set again when the view moves
   * from one stored record onto another: until that one has loaded, the form still shows the one before, and a Save
   * would write it into the other. A new record never waits, nor does one a create has just saved as it moves onto its
   * own edit route, nor a reload after a save: the person has the real figures in front of them, and an edit made then
   * is kept.
   *
   * It ends when the form holds the record or the person's kept edits: `markLoaded()`, `markClean()`, `snapshot()`
   * (the orders take their clean state themselves), `markSaved()`, or a restore. A load that fails says so in the form
   * instead (`loadError`, FR-31.6), and its Retry ends it.
   */
  const recordLoadPending = ref(config.isEdit())
  provide(RECORD_LOAD_PENDING, readonly(recordLoadPending))
  function recordLoaded() {
    recordLoadPending.value = false
  }

  // null until the form has taken its clean state: there is nothing to compare with yet.
  let initialSnapshot: string | null = null
  // #1808: the record as it is stored, as the form holds it. A kept edit shown over it is clean to the leave question (it is
  // in the panel) and still not stored: `unsaved` counts from here, never from `initialSnapshot`.
  let storedSnapshot: string | null = null
  const tick = ref(0)
  // The entry of the panel that is this form's own: the one it was restored from, or the one it was last kept as (a tab
  // that closes keeps the form, and the page may stay). It goes on a successful save, not on tryRestore, so a person
  // moves in and out of a restored form without losing it; kept again, the form takes this entry's place, and no other's.
  let restoredEntryId: string | null = null

  // While a load writes its values, whether something was typed before it began; null: no load is writing. A prefill that
  // had written its lines and still waited for their stock was asked about, though nobody had typed (#1801).
  let writing: boolean | null = null
  // #1808: something was typed while a load wrote its values (a copy, a note from its invoice, an article's receipt: it takes
  // typing all the while). The load's end cannot tell it from its own, so the form is unsaved until its next clean state.
  let typedMeanwhile = false

  function isDirty(): boolean {
    if (typedMeanwhile) return true
    if (writing !== null) return writing
    if (initialSnapshot === null) return false
    try {
      return JSON.stringify(config.getFormData()) !== initialSnapshot
    } catch {
      return false
    }
  }

  // The record the clean state was taken for: edits are carried over a load of the same record only.
  let cleanOf: string | undefined

  function snapshot() {
    typedMeanwhile = false
    cleanOf = config.entityId?.()
    try {
      initialSnapshot = JSON.stringify(config.getFormData())
    } catch {
      initialSnapshot = null
    }
    storedSnapshot = initialSnapshot
    tick.value++
  }

  // ── #1808: what a button acts on is what is on the screen ──
  /**
   * The stored record's form shows something that is not stored: typed since, or brought back from Pending Changes. Every
   * action on the record asks this one rule (`saveFirst`), and none asks `isDirty`, which a kept edit does not answer.
   */
  const unsaved = computed(() => {
    void tick.value
    if (!config.isEdit() || storedSnapshot === null) return false
    return typedMeanwhile || JSON.stringify(config.getFormData()) !== storedSnapshot
  })
  /**
   * The record is stored as the form shows it, saved now when it was not: an action that follows may run. Pressed twice, it
   * runs once: the second press finds the first one's save under way.
   */
  let savingFirst = false
  async function saveFirst(save: () => Promise<unknown>): Promise<boolean> {
    if (savingFirst) return false
    if (!unsaved.value) return true
    savingFirst = true
    try {
      return !!(await save())
    } finally {
      savingFirst = false
    }
  }

  // ── #1808: a kept edit over a record somebody changed since ──
  /** The record as last read: its stamp, its time, its status. */
  let lastRead: MadeOn | undefined
  let raw: unknown
  let shape: Shape = null
  /** What the edit on the screen was made on: the last read's, or the kept entry's own. */
  let madeOn: MadeOn | undefined
  const changed = ref<null | HowKept>(null)
  const showsKept = ref(false)
  const asked = ref(0)

  const factsOf = (read: unknown): MadeOn => {
    const { updatedAt, status } = (read ?? {}) as MadeOn
    const compared = status && config.record?.statusOf ? { ...(read as object), status: config.record.statusOf(status) } : read
    return { stamp: stampOf(compared, shape, config.record?.heldAs), updatedAt, status }
  }
  /** The record as the form's load just read it, or as the answer of its own save gave it (then before `markSaved()`). */
  function noteRead(read: unknown) {
    raw = read
  }
  /** The load has filled the form from `raw`: the keys it filled are what a later read is compared by. */
  function readTaken() {
    if (raw === undefined) return
    shape = shapeOf(config.getFormData())
    lastRead = madeOn = factsOf(raw)
    raw = undefined
    changed.value = null
    showsKept.value = false
  }
  const howChanged = (on: MadeOn | undefined, now: MadeOn): HowKept => (!on?.stamp ? 'unknown' : on?.status === 'draft' && now.status !== 'draft' ? 'issued' : 'changed')

  /**
   * May the form be written over its record? A kept edit asks the record first, each time: changed since the edit was
   * made, nothing is written until the person has seen both and chosen (`goOnWithMine`). Any other form may. Every save of
   * a form that names its `record` asks here, inside its own `try`: a record that cannot be read is refused in its words.
   */
  async function mayWrite(): Promise<boolean> {
    if (!config.isEdit() || !config.record || !showsKept.value || config.record.ownRule?.()) return true
    if (state.value === null) {
      const now = factsOf(await config.record.read())
      if (madeOn?.stamp && madeOn.stamp === now.stamp) return true
      await showBeside(howChanged(madeOn, now))
    }
    asked.value++
    return false
  }
  /** Reads the record as it is now under the person's edit, which stays on the screen and is still the kept entry's. */
  async function showBeside(how: HowKept) {
    const mine = copyOf(config.getFormData())
    const keptAs = { initialSnapshot, restoredEntryId, madeOn }
    const entry = restoredEntryId ? store.getById(restoredEntryId) : undefined
    await config.record!.load()
    if (mine) config.setFormData(mine)
    ;({ initialSnapshot, restoredEntryId, madeOn } = keptAs)
    showsKept.value = true
    // #1815: a draft movement booked meanwhile goes by its own rule from here (`ownRule`), which has its own notice.
    if (!config.record!.ownRule?.()) changed.value = how
    else if (entry) config.record!.keptBack?.(entry)
    tick.value++
  }
  function goOnWithMine() {
    madeOn = lastRead
    changed.value = null
  }
  const state = computed(() => (showsKept.value && config.locked?.() && unsaved.value ? 'unsaved' as const : changed.value))
  const differences = computed<RecordDifference[]>(() => {
    void tick.value
    if (!changed.value || storedSnapshot === null) return []
    return recordDifferences(copyOf(config.getFormData()) ?? {}, JSON.parse(storedSnapshot))
  })
  provide(KEPT_RECORD, { state, differences, asked: readonly(asked), goOnWithMine })

  /** Keeps what the form holds under Pending Changes; false when there was no room for it. */
  function keep(room: { beside?: string; giveUp?: string[]; over?: boolean }): boolean {
    const id = store.capture({
      appId: config.appId,
      entityType: config.entityType,
      mode: config.isEdit() ? 'edit' : 'create',
      entityId: config.entityId?.(),
      routeName: route.name as string,
      routeParams: { ...route.params } as Record<string, string>,
      routePath: route.fullPath,
      formData: config.getFormData(),
      record: { ...madeOn, ...config.getRecord?.() },
      previewFields: config.getPreviewFields(),
      icon: config.icon,
    }, { from: restoredEntryId, ...room })
    if (!id) return false
    restoredEntryId = id
    return true
  }

  /**
   * What the form shows now is saved (FR-31.1, D-1). The clean state is taken again and the guard stays on: a form
   * that leaves right after its save is clean and is not asked, and one that stays open is guarded for the next edit.
   * Until 2026-11 this raised a flag that switched the guard off for good, and on the eight forms that stay open
   * after a save an edit made afterwards was dropped on leaving without a word.
   */
  function markSaved() {
    if (restoredEntryId) {
      store.remove(restoredEntryId)
      restoredEntryId = null
    }
    // Saved by this form: what it was read as is no longer what is stored. A form that stays open hands over the save's
    // answer (`noteRead`), else the next edit it keeps knows nothing of the record it was made on (#1815).
    madeOn = undefined
    changed.value = null
    showsKept.value = false
    snapshot()
    readTaken()
    recordLoaded()
    // #1898: stored while the person was asked about leaving it: there is nothing left to ask.
    if (asking) store.resolveLeaveDecision('ok')
  }

  /** What the form shows now is what is stored (it was just read again); an edit from here is unsaved. */
  function markClean() {
    restoredEntryId = null // the entry it came from stays in the panel: this is no longer it
    snapshot()
    recordLoaded()
  }

  /** What was typed is given up (a Cancel): the load that follows puts the stored values in, and carries no edit over. */
  function discard() {
    initialSnapshot = null
  }

  /** What the form shows now is its clean state: a form that takes it at the end of its own load (the orders). */
  function snapshotLoaded() {
    restoredEntryId = null // as a load's end: a kept edit it wrote over stays in the panel, and a save from here is not its save
    snapshot()
    readTaken()
    recordLoaded()
    restoreLate()
  }

  /**
   * The form's load has resolved (FR-31.2): what `apply` puts in the form is the clean state.
   *
   * Call it once the answer has arrived, with the assignment of the stored values as `apply`. An edit the person made
   * while the load was running is kept, over the loaded value of that field, and counts as an edit: the loaded
   * values never overwrite it silently. What `apply` itself awaits belongs to the load. Without `apply` the form's
   * values as they stand now are the clean state. Such an edit is made during a reload after a save: a form that does
   * not hold its record yet takes no typing (`recordLoadPending`), and it holds it once this resolves.
   *
   * A load of ANOTHER record (a link from one entry to the next on the same view) carries nothing over: the edits
   * were made to the record the form showed before.
   */
  async function markLoaded(apply?: () => void | Promise<void>): Promise<void> {
    const sameRecord = cleanOf === config.entityId?.()
    const clean = initialSnapshot === null || !sameRecord ? null : JSON.parse(initialSnapshot)
    const before = apply && clean ? copyOf(config.getFormData()) : null
    // The record as it is stored takes the place of a kept entry (a cancelled edit, a reload): the entry stays in the panel,
    // and a save from here is not its save (#1801).
    if (apply) restoredEntryId = null
    const edits = before && clean ? editsSince(before, clean) : null
    if (apply) writing = edits !== null
    const heardEnough = apply ? onTyped(() => { typedMeanwhile = true }) : undefined
    try {
      if (apply) await apply()
      // The watchers the loaded values set off run first: what they settle is part of the load.
      await nextTick()
    } finally {
      writing = null
      heardEnough?.()
    }
    const typed = typedMeanwhile
    snapshot()
    typedMeanwhile = typed
    readTaken()
    if (edits && clean && initialSnapshot !== null) {
      // A field the load did not write still holds what was typed: its clean value is the one before (#1801). Taken as
      // loaded, a text typed while a new document filled itself in was dropped on leaving without a word.
      const loaded = JSON.parse(initialSnapshot)
      for (const key of Object.keys(edits)) {
        if (JSON.stringify(loaded[key]) === JSON.stringify(edits[key])) loaded[key] = clean[key]
      }
      initialSnapshot = JSON.stringify(loaded)
      config.setFormData({ ...config.getFormData(), ...edits })
    }
    recordLoaded()
    restoreLate()
  }

  // #1815: the record did not load when the kept edit was to go over it. Once it has (Retry), the edit does.
  let restoreWaits = false
  function restoreLate() {
    if (!restoreWaits) return
    restoreWaits = false
    // After what the form's load still does once this has resolved.
    setTimeout(() => {
      const entry = keptEntry(route.query.restore)
      if (entry && !isDirty() && tryRestore()) config.record?.keptBack?.(entry)
    }, 0)
  }

  // Restore from pending changes if ?restore= query param
  function tryRestore() {
    const entry = keptEntry(route.query.restore)
    if (!entry) return false
    // #1808: a stored record is read first, and the edit goes over it: its status, its figures and what may be done with it
    // are the record's own. Not read, the form says why, and the entry stays in the panel.
    if (config.isEdit() && config.record && recordLoadPending.value) {
      restoreWaits = true
      return false
    }
    // A copy (#1801): the form's edits are its own until it is kept again, not the entry's.
    config.setFormData(copyOf(entry.formData) ?? entry.formData)
    // The form holds the person's kept edits, and the views read no record over them: this is its record's load.
    recordLoaded()
    restoredEntryId = entry.id
    if (config.isEdit() && config.record && lastRead) {
      showsKept.value = true
      madeOn = entry.record as MadeOn | undefined
      if (changedSince(madeOn, lastRead) === false) madeOn = lastRead
      else if (!config.record.ownRule?.()) changed.value = howChanged(madeOn, lastRead)
    }
    // Remove the restore query param silently
    const { restore: _, ...rest } = route.query
    void router.replace({ ...route, query: rest }) // a failed navigation only leaves the query in the address
    // Re-snapshot after restore so navigating away without further changes won't re-capture
    setTimeout(() => {
      const stored = storedSnapshot
      snapshot()
      if (config.isEdit()) storedSnapshot = stored
      tick.value++
    }, 0)
    return true
  }

  // Route navigation guard. On the user's first dirty-leave we show a one-time
  // explanatory dialog ("your work is saved under Pending Changes"). After they
  // acknowledge with the "don't show again" checkbox, future leaves go straight
  // to capture. The capture itself always runs — we never silently drop changes.
  // An entry the move itself opens (`?restore=`) stays beside what is captured (#1793).
  // #1801: when the panel is full, or the browser stores no more, it is always asked, and the entries that go are named.
  // #1898: a new record whose Save waits is asked about and kept too, though nobody typed in it (one opened from an article).
  let asking = 0
  /**
   * The move the form was let go for (its first address: a guard may send it on), until it ends with the form still here.
   * ⚠ Only that move's end counts, and each has one: `afterEach`, or `onError` when its page did not load or a guard broke.
   * Any later move takes its place. Left true, every Save was refused for good.
   */
  let left: RouteLocation | null = null
  let shown = true
  onUnmounted(() => { shown = false })
  const firstOf = (to: RouteLocationNormalized): RouteLocation => to.redirectedFrom ?? to
  function letGo(to: RouteLocationNormalized) {
    const mine = left = firstOf(to)
    const over = (of: RouteLocationNormalized, stays: () => boolean) => {
      if (firstOf(of) !== mine) return
      ended()
      broke()
      if (left === mine && stays()) left = null
    }
    const ended = router.afterEach((of, _from, failure) => {
      if (failure) over(of, () => true)
      else void nextTick(() => over(of, () => shown && active)) // sent back to the form itself
    })
    const broke = router.onError((_e, of) => over(of, () => true))
  }
  const unstored = () => isDirty() || (!config.isEdit() && pressWaits())
  async function askOrKeep(to: RouteLocationNormalized): Promise<false | undefined> {
    left = null
    if (!unstored()) return
    const beside = String(to.query.restore || '')
    const own = restoredEntryId === beside ? null : restoredEntryId
    const going: PendingChangeEntry[] = []
    const giveUp = () => going.map(e => e.id)
    const makeRoom = (): boolean => {
      const next = store.oldestBut([restoredEntryId, beside, ...giveUp()])
      if (next) going.push(next)
      return !!next
    }
    let lost = false
    while (!lost && store.isFull([own, ...giveUp()])) lost = !makeRoom()
    for (;;) {
      if (going.length || lost || !store.isDialogAcknowledged()) {
        asking++
        const decision = await askedToLeave(store.requestLeaveDecision({ going: [...going], lost }), () => store.leaveDialogOpen).finally(() => { asking-- })
        if (decision === 'replaced') return // the router drops this move for the one that asks now
        if (decision === 'cancel') return false
        if (decision === 'ack') store.acknowledgeDialog()
        if (!unstored()) return // stored meanwhile: kept as well, it could be stored a second time
      }
      if (lost || keep({ beside, giveUp: giveUp() })) {
        letGo(to)
        leftFirst(!lost)
        return
      }
      lost = !makeRoom()
    }
  }
  /** Asked right before a form is sent (#1898): was it left, and kept, meanwhile? An open question is waited for. */
  async function wasLeft(): Promise<boolean> {
    await leaveAnswered()
    return !!left
  }
  const leaveGuard: NavigationGuard = to => askOrKeep(to)
  /**
   * The same question on a move that stays on the route record and takes its `:id` from one stored record onto another
   * (#1274). vue-router runs a record's leave guards only when the move leaves that record, and the shell then mounts
   * the other record's view afresh (`nav/record-view-key`): the edits went with the form, and nothing was said. So does
   * a restore from the panel onto the form that is open (#1793), and a new record opened in place of this one, by „+ New"
   * or by the form's own type buttons (#1801). A change of tab or of another query, and a create moving onto its own edit
   * route, keep the form and are no leave.
   */
  const moveGuard: NavigationGuard = (to, from) => {
    left = null
    const restores = restoreArrives(from.query.restore, to.query.restore)
    // The panel asks for the entry this form already is: it stays, with what was typed since (#1801). Opened again over
    // itself, the one document stood in the panel twice, and could be saved twice.
    if (restores && to.query.restore === restoredEntryId) return false
    const leaves = restores || movesToAnotherRecord(from.params.id, to.params.id) || opensAfresh(to) || config.opensAnother?.(to, from)
    return leaves ? askOrKeep(to) : undefined
  }

  /**
   * `onBeforeRouteLeave` and `onBeforeRouteUpdate`, except that the guards follow the route record the form is shown
   * under. vue-router binds them to the record of the moment they are registered, and a new document's form stays
   * mounted as it moves onto its own edit route once saved (FR-22.16): left on the `new` record, the guard would never
   * run again, and every later edit would be dropped on leaving.
   */
  const shownUnder = inject(matchedRouteKey, null)
  let guarded: RouteRecordNormalized | undefined
  function guardRecord(record: RouteRecordNormalized | undefined) {
    if (record === guarded) return
    guarded?.leaveGuards.delete(leaveGuard)
    guarded?.updateGuards.delete(moveGuard)
    guarded = record
    guarded?.leaveGuards.add(leaveGuard)
    guarded?.updateGuards.add(moveGuard)
  }
  // As vue-router's own guard does under <keep-alive>: a cached, hidden form guards nothing, and
  // must not follow the record of the page shown in its place.
  let active = true
  watch(() => shownUnder?.value, (record) => { if (active) guardRecord(record) }, { immediate: true })
  onDeactivated(() => { active = false; guardRecord(undefined) })
  onActivated(() => { active = true; guardRecord(shownUnder?.value) })
  onUnmounted(() => guardRecord(undefined))

  // A view that loads another record in place moved from one stored record onto another (`recordLoadPending`): the
  // form shows the one before until the other has loaded. Only such a view (`reloadsOnIdChange`): any other never
  // loads the other where it stays mounted, so its form would wait for good (under a shell the view is mounted afresh
  // for the other record instead, #1274). Never from no record, or a new one's, to an id: that is a create's own save
  // moving onto its edit route (FR-22.16), and the form holds what it saved.
  if (config.reloadsOnIdChange && config.entityId) {
    watch(config.entityId, (id, was) => {
      if (active && movesToAnotherRecord(was, id)) recordLoadPending.value = true
    })
  }

  // Browser close / tab close: nobody can be asked in our words, so the panel holds one more than it does; where the
  // browser stores nothing more, its own question is asked (#1801).
  function handleBeforeUnload(e: BeforeUnloadEvent) {
    if (isDirty() && !keep({ over: true })) e.preventDefault()
  }

  // The org menu asks before a switch while this form has unsaved edits.
  let unregisterUnsaved: (() => void) | null = null
  let unregisterForm: (() => void) | null = null

  onMounted(() => {
    unregisterUnsaved = registerUnsavedCheck(isDirty)
    unregisterForm = registerOpenForm(() => active && (isDirty() || restoredEntryId !== null))
    if (typeof window !== 'undefined') window.addEventListener('beforeunload', handleBeforeUnload)
    // What the form starts with, once its mount has run (a new record's defaults, a restored entry): the clean state
    // until a load or a save takes another. Never a timer: one fired before a slow load and counted the load as an
    // edit, and took an edit made in the first half second as loaded.
    void nextTick(() => {
      if (initialSnapshot === null) snapshot()
    })
  })

  onUnmounted(() => {
    unregisterUnsaved?.()
    unregisterForm?.()
    if (typeof window !== 'undefined') window.removeEventListener('beforeunload', handleBeforeUnload)
  })

  return { wasLeft, markSaved, markClean, markLoaded, discard, tryRestore, isDirty, unsaved, saveFirst, mayWrite, noteRead, snapshot: snapshotLoaded, recordLoadPending: readonly(recordLoadPending) }
}
