import { ref, shallowRef } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useAccess } from 'ui-shared/access/useAccess'
import type { PendingChangeEntry } from 'ui-shared/stores/pending-changes.types'
import { openAfresh } from 'ui-shared/nav/open-page'
import { getMovement, type StockMovementDetail } from '../api/movements'
import { keptStanding } from './kept-movement'
import { EDIT_BOOKED_QUERY, editsBooked } from './movement-actions'

/**
 * Owner, 2026-12-08: a completed movement no document holds (a transfer, a correction), edited in place and booked
 * again under its own number (`movement-edit.service`), by the Administrator and a role ticked for it on the role page
 * (`movements.edit-booked`). The page loads it read-only; Edit opens it, Save books it again, Cancel loads it as it is.
 * Whether Edit is offered is `movement-actions#editsBooked`, the rule the movements list's rows offer it by too.
 *
 * Owner, 2026-12-09: the list's Edit opens the page with `?edit=booked` (`EDIT_BOOKED_QUERY`). The page's first load
 * takes it, editing at once when the movement may still be edited, and drops it from the address: a reload, or the
 * page after a save, opens read-only again.
 *
 * #1801: an edit kept under Pending Changes comes back in editing, at the revision it was made at (`keptBack`). It used to
 * come back read-only, shown as if it were stored, and its save named the revision just read, so it wrote over what a
 * colleague had saved meanwhile and nobody was told.
 */
export function useBookedEdit() {
  const route = useRoute()
  const router = useRouter()
  const editing = ref(false)
  /** The revision the page loaded, sent with the save: a movement changed since is refused (`movement_changed`). */
  const revision = ref(0)
  const editable = ref(false)
  /** The movement as last read. */
  const stored = shallowRef<StockMovementDetail | null>(null)
  /** What the page says of the unsaved edit it shows (`MovementKeptAlert`); null: nothing. */
  const kept = ref<'changed' | 'unsaved' | null>(null)
  let asked = route.query.edit === EDIT_BOOKED_QUERY.edit

  /** A load: the movement as it is now, and the page out of editing (in it, the first time the list asked). */
  function loaded(detail: StockMovementDetail) {
    stored.value = detail
    kept.value = null
    revision.value = detail.revision ?? 0
    editable.value = editsBooked(detail, cap => useAccess().can(cap))
    editing.value = asked && editable.value
    if (!asked) return
    asked = false
    const { edit: _edit, ...rest } = route.query
    router.replace({ query: rest }).catch(() => { /* a failed navigation only leaves the query in the address */ })
  }

  /** The page took a kept edit back over the movement just read: how it stands to it. */
  function keptBack(entry: PendingChangeEntry) {
    if (!stored.value) return
    const standing = keptStanding(entry, stored.value, editable.value)
    revision.value = standing.revision
    editing.value = standing.editing
    kept.value = standing.changed ? 'changed' : stored.value.status !== 'draft' && !standing.editing ? 'unsaved' : null
  }

  /** A save refused because the movement was changed since: it is read again, and shown beside the edit. */
  async function changedSince(e: unknown) {
    if ((e as { response?: { data?: { code?: string } } })?.response?.data?.code !== 'movement_changed') return
    try {
      stored.value = (await getMovement(String(route.params.id))).stockMovement
      kept.value = 'changed'
    } catch { /* The refusal is said all the same. */ }
  }

  /** The person has seen both and goes on with their own: the next save is made over what is stored now. */
  function goOnWithMine() {
    revision.value = stored.value?.revision ?? 0
    kept.value = null
  }

  /** The movement as it is stored, on the page opened afresh: an edit not kept yet is asked about, and kept, first. */
  const showStored = () => openAfresh(route.fullPath, router)

  return { editing, editable, revision, loaded, stored, kept, keptBack, changedSince, goOnWithMine, showStored }
}
