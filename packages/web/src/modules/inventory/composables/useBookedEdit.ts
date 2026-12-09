import { ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useAccess } from 'ui-shared/access/useAccess'
import type { StockMovementDetail } from '../api/movements'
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
 */
export function useBookedEdit() {
  const route = useRoute()
  const router = useRouter()
  const editing = ref(false)
  /** The revision the page loaded, sent with the save: a movement changed since is refused (`movement_changed`). */
  const revision = ref(0)
  const editable = ref(false)
  let asked = route.query.edit === EDIT_BOOKED_QUERY.edit

  /** A load: the movement as it is now, and the page out of editing (in it, the first time the list asked). */
  function loaded(detail: StockMovementDetail) {
    revision.value = detail.revision ?? 0
    editable.value = editsBooked(detail, cap => useAccess().can(cap))
    editing.value = asked && editable.value
    if (!asked) return
    asked = false
    const { edit: _edit, ...rest } = route.query
    router.replace({ query: rest }).catch(() => { /* a failed navigation only leaves the query in the address */ })
  }

  return { editing, editable, revision, loaded }
}
