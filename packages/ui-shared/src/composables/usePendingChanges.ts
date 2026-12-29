import { inject, provide, readonly, ref, watch, nextTick, onMounted, onUnmounted, onActivated, onDeactivated } from 'vue'
import { useRoute, useRouter, matchedRouteKey, type NavigationGuard, type RouteRecordNormalized } from 'vue-router'
import { usePendingChangesStore } from '../stores/pending-changes.store'
import { registerUnsavedCheck } from '../session/switch-guards'
import { jwtUserId, orgIdFromStorage } from './useStorageIdentity'
import { RECORD_LOAD_PENDING } from './record-load'
import { movesToAnotherRecord, restoreArrives } from '../nav/record-view-key'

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
  // The pending-changes entry id this form was restored from (if any). Kept around so
  // we can remove it on successful save instead of on tryRestore — letting users
  // navigate in/out of a restored form without losing the entry until they save or
  // explicitly remove it from the right panel.
  let restoredEntryId: string | null = null

  function isDirty(): boolean {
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
    cleanOf = config.entityId?.()
    try {
      initialSnapshot = JSON.stringify(config.getFormData())
    } catch {
      initialSnapshot = null
    }
  }

  function captureIfDirty(beside?: string) {
    if (!isDirty()) return
    store.capture({
      appId: config.appId,
      entityType: config.entityType,
      mode: config.isEdit() ? 'edit' : 'create',
      entityId: config.entityId?.(),
      routeName: route.name as string,
      routeParams: { ...route.params } as Record<string, string>,
      routePath: route.fullPath,
      formData: config.getFormData(),
      previewFields: config.getPreviewFields(),
      icon: config.icon,
    }, { from: restoredEntryId, beside })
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
    snapshot()
    recordLoaded()
  }

  /** What the form shows now is what is stored (it was just read again); an edit from here is unsaved. */
  function markClean() {
    snapshot()
    recordLoaded()
  }

  /** What the form shows now is its clean state: a form that takes it at the end of its own load (the orders). */
  function snapshotLoaded() {
    snapshot()
    recordLoaded()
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
    if (apply) await apply()
    // The watchers the loaded values set off run first: what they settle is part of the load.
    await nextTick()
    const edits = before && clean ? editsSince(before, clean) : null
    snapshot()
    if (edits) config.setFormData({ ...config.getFormData(), ...edits })
    recordLoaded()
  }

  // Restore from pending changes if ?restore= query param
  function tryRestore() {
    const entry = keptEntry(route.query.restore)
    if (!entry) return false
    config.setFormData(entry.formData)
    // The form holds the person's kept edits, and the views read no record over them: this is its record's load.
    recordLoaded()
    // Remember the source entry — it will be removed on successful save (markSaved).
    // Until then, navigating away without saving must keep the entry visible.
    restoredEntryId = entry.id
    // Remove the restore query param silently
    const { restore: _, ...rest } = route.query
    void router.replace({ ...route, query: rest }) // a failed navigation only leaves the query in the address
    // Re-snapshot after restore so navigating away without further changes won't re-capture
    setTimeout(() => snapshot(), 0)
    return true
  }

  // Route navigation guard. On the user's first dirty-leave we show a one-time
  // explanatory dialog ("your work is saved under Pending Changes"). After they
  // acknowledge with the "don't show again" checkbox, future leaves go straight
  // to capture. The capture itself always runs — we never silently drop changes.
  // An entry the move itself opens (`?restore=`) stays beside what is captured, though both are of one kind (#1793).
  async function askOrKeep(to: { query: { restore?: unknown } }): Promise<false | undefined> {
    if (!isDirty()) return
    const opens = String(to.query.restore || '')
    if (store.isDialogAcknowledged()) {
      captureIfDirty(opens)
      return
    }
    const decision = await store.requestLeaveDecision()
    if (decision === 'cancel') return false
    if (decision === 'ack') store.acknowledgeDialog()
    captureIfDirty(opens)
  }
  const leaveGuard: NavigationGuard = to => askOrKeep(to)
  /**
   * The same question on a move that stays on the route record and takes its `:id` from one stored record onto another
   * (#1274). vue-router runs a record's leave guards only when the move leaves that record, and the shell then mounts
   * the other record's view afresh (`nav/record-view-key`): the edits went with the form, and nothing was said. So does
   * a restore from the panel onto the form that is open (#1793). A change of tab or of another query, and a create moving
   * onto its own edit route, keep the form and are no leave.
   */
  const moveGuard: NavigationGuard = (to, from) =>
    (movesToAnotherRecord(from.params.id, to.params.id) || restoreArrives(from.query.restore, to.query.restore) ? askOrKeep(to) : undefined)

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

  // Browser close / tab close
  function handleBeforeUnload() {
    captureIfDirty()
  }

  // The org menu asks before a switch while this form has unsaved edits.
  let unregisterUnsaved: (() => void) | null = null

  onMounted(() => {
    unregisterUnsaved = registerUnsavedCheck(isDirty)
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
    if (typeof window !== 'undefined') window.removeEventListener('beforeunload', handleBeforeUnload)
  })

  return { markSaved, markClean, markLoaded, tryRestore, isDirty, snapshot: snapshotLoaded, recordLoadPending: readonly(recordLoadPending) }
}
