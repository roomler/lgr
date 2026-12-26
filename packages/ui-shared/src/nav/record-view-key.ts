import { computed, type ComputedRef } from 'vue'
import { useRoute } from 'vue-router'

/**
 * #1274: the shell's `<router-view>` mounts its view afresh when the view moves from one stored record onto ANOTHER
 * under the same route (`/inventory/products/A/edit` → `/inventory/products/B/edit`).
 *
 * Vue Router keeps the mounted view when only a route's params or query change, and an edit view reads its record once,
 * on mount. Moved in place (a restore from the Pending Changes panel, a link to a record of the kind already open), a
 * form went on showing A under B's address, and its Save wrote A's values into B. With the key, B's view mounts as if
 * it were opened afresh: every edit view gets that, with no code of its own. The form's guard asks about A's unsaved
 * edits first, or keeps them under Pending Changes, as a leave to another page does (`usePendingChanges`).
 *
 * The key changes for that move ONLY. The view stays mounted
 *  - from a new record (`new`, or no `:id`) onto an id: a create's save moving onto its own edit route (FR-22.16), which
 *    `useDocumentRouteKey#adopt`, `MovementFormView#showSaved` and a document's issue after its create rely on;
 *  - on a change of tab (`products/:id/:tab`) or of query (`?restore=`, `?line=`): the same record;
 *  - onto another route record: Vue mounts the other view itself when it is another component.
 * A move from a stored record onto a new one is the view's own (`useDocumentRouteKey`), or `openPage`'s (`viewKey`).
 */

/** An id a record is stored under: a non-empty string that is not `new`. No id, and a new record's, are not. */
export function isStoredId(id: unknown): id is string {
  return typeof id === 'string' && id !== '' && id !== 'new'
}

/** Whether a route's `:id` moving from `was` to `id` takes a view from one stored record onto another. */
export function movesToAnotherRecord(was: unknown, id: unknown): boolean {
  return isStoredId(was) && isStoredId(id) && id !== was
}

/** What the key reads of a route: the records it matched, and its params. */
export interface RouteLike {
  matched: ReadonlyArray<{ aliasOf?: unknown }>
  params: Readonly<Record<string, unknown>>
}

/** The record a view is shown for, and the key it is shown under. */
export interface RecordView {
  /** The route record of the view: the deepest one matched, an alias counted as its original. */
  record: unknown
  /** The route's `:id`, if it has one. */
  id: unknown
  /** What the `<router-view>` is keyed by. */
  key: number
}

/** The record view after a move to `to`, from `was` (none on the first route): the key moves only as said above. */
export function nextRecordView(was: RecordView | undefined, to: RouteLike): RecordView {
  const leaf = to.matched[to.matched.length - 1]
  const record = leaf?.aliasOf ?? leaf
  const id = to.params.id
  if (!was) return { record, id, key: 0 }
  if (record === was.record && id === was.id) return was
  const moved = record === was.record && movesToAnotherRecord(was.id, id)
  return { record, id, key: moved ? was.key + 1 : was.key }
}

/** The key of a shell's `<router-view>` for the route it shows (`ModuleLayout`, the portal's `DefaultLayout`). */
export function useRecordViewKey(): ComputedRef<number> {
  const route = useRoute()
  const view = computed<RecordView>((was) => nextRecordView(was, route))
  return computed(() => view.value.key)
}
