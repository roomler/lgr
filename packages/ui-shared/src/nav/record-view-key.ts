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
 * And when a restore from the panel arrives (`?restore=`, #1793): a form reads it once, on mount, so on the form that was
 * already open (the new note, opened again) the entry did nothing.
 *
 * The key changes for those two ONLY. The view stays mounted
 *  - from a new record (`new`, or no `:id`) onto an id: a create's save moving onto its own edit route (FR-22.16), which
 *    `useDocumentRouteKey#adopt`, `MovementFormView#showSaved` and a document's issue after its create rely on;
 *  - on a change of tab (`products/:id/:tab`) or of any other query (`?line=`), and as the form drops its `?restore=`;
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

/** What the key reads of a route: the records it matched, its params and its query. */
export interface RouteLike {
  matched: ReadonlyArray<{ aliasOf?: unknown }>
  params: Readonly<Record<string, unknown>>
  query: Readonly<Record<string, unknown>>
}

/** Whether a route's `?restore=` moving from `was` to `restore` asks for an entry of the Pending Changes panel. */
export function restoreArrives(was: unknown, restore: unknown): boolean {
  return !!restore && restore !== was
}

/** The record a view is shown for, and the key it is shown under. */
export interface RecordView {
  /** The route record of the view: the deepest one matched, an alias counted as its original. */
  record: unknown
  /** The route's `:id`, if it has one. */
  id: unknown
  /** Its `?restore=`, if it has one. */
  restore: unknown
  /** What the `<router-view>` is keyed by. */
  key: number
}

/** The record view after a move to `to`, from `was` (none on the first route): the key moves only as said above. */
export function nextRecordView(was: RecordView | undefined, to: RouteLike): RecordView {
  const leaf = to.matched[to.matched.length - 1]
  const record = leaf?.aliasOf ?? leaf
  const id = to.params.id
  const restore = to.query.restore
  if (!was) return { record, id, restore, key: 0 }
  if (record === was.record && id === was.id && restore === was.restore) return was
  const moved = (record === was.record && movesToAnotherRecord(was.id, id)) || restoreArrives(was.restore, restore)
  return { record, id, restore, key: moved ? was.key + 1 : was.key }
}

/** The key of a shell's `<router-view>` for the route it shows (`ModuleLayout`, the portal's `DefaultLayout`). */
export function useRecordViewKey(): ComputedRef<number> {
  const route = useRoute()
  const view = computed<RecordView>((was) => nextRecordView(was, route))
  return computed(() => view.value.key)
}

let opening: string | null = null

/**
 * #1801: `move` goes to `address`, and the view there is mounted afresh after it, though it is the one on screen
 * (`open-page#openAfresh`). To the router such a move only changes the query, or nothing: the form's guard could not tell
 * that the form goes, and what was typed in it was dropped without a question.
 */
export async function openingAfresh<T>(address: string, move: () => Promise<T>): Promise<T> {
  opening = address
  try {
    return await move()
  } finally {
    if (opening === address) opening = null
  }
}

/** Whether a move is one after which its view is mounted afresh. */
export function opensAfresh(to: { fullPath: string }): boolean {
  return to.fullPath === opening
}
