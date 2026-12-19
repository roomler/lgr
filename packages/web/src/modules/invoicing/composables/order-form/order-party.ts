import { computed, ref, type ComputedRef, type Ref } from 'vue'
import { useAccess } from 'ui-shared/access/useAccess'
import { changeInternalOrderContact } from '../../api/internal-orders'
import { changeOrderGroupSupplier } from '../../api/orders'
import { reservationErrorMessage } from '../reservation-errors'
import type { OrderFormBase } from './useOrderFormBase'
import type { Translate } from './shared'
import type { GroupRow } from './supplier-order'

/**
 * #1391: an order's party, picked and changed. The client of a customer order (ORDI) and the supplier of each saved
 * group of a supplier order (ORDO) change in every status, to whoever may edit orders: past the statuses whose full
 * save is open, „Запази" sends the party alone (`PUT …/contact`, `PUT …/groups/:groupId/supplier`), and the
 * documents that named the old party follow on the server. One it kept is named in the message. Moved out of the two
 * forms (FR-32.23, `unit/order-form-size`).
 */

/** What a party save needs of the form's base (`useOrderFormBase`). */
type PartyBase = Pick<OrderFormBase, 'isEdit' | 'readonly' | 'saving' | 'succeeded' | 'refused' | 'showSuccess' | 'showError'>

export interface PartyDeps {
  base: PartyBase
  t: Translate
  /** The saved order's id (the route's). */
  orderId: () => string
  /** The pending-changes guard's: what was saved is the clean state. */
  markSaved: () => void
}

/** One party save: `work` sends the change and answers the numbers of the documents that kept the old party. */
async function savePartyChange(deps: PartyDeps, work: () => Promise<string[]>): Promise<boolean> {
  const { base, t } = deps
  base.saving.value = true
  try {
    const kept = await work()
    base.succeeded()
    if (kept.length) base.showError(t('invoicing.partyKept', { numbers: kept.join(', ') }))
    else base.showSuccess(t('common.savedSuccessfully'))
    deps.markSaved()
    return true
  } catch (e: any) {
    base.refused(reservationErrorMessage(e, t))
    return false
  } finally {
    base.saving.value = false
  }
}

export interface CustomerOrderParty {
  /** The client as stored, to tell a changed one: the load sets it. */
  storedContactId: Ref<string>
  /** Past `confirmed` the order is closed to edits: the client is all a save may change, and all it sends. */
  partyOnly: ComputedRef<boolean>
  /**
   * The order's own fields (dates, warehouse, lines, notes): open only where its full save is, a draft or a confirmed
   * order, as the server's PUT holds it (#1397). A partly delivered order is still served, so `readonly` (its
   * reservations) stays open there; its client alone is saved through `saveParty`.
   */
  fieldsLocked: ComputedRef<boolean>
  /** The client field: open where the order is, and on a saved order in any status to whoever may edit orders. */
  clientLocked: ComputedRef<boolean>
  /** A closed order whose client was changed: Save shows, and sends only the client. */
  partyMoved: ComputedRef<boolean>
  /** „Запази" on a closed order: the client alone; its reservations and the documents it made follow on the server. */
  saveParty: () => Promise<boolean>
}

/** The customer order's client (ORDI). */
export function useCustomerOrderParty(deps: PartyDeps & {
  base: PartyBase & Pick<OrderFormBase, 'orderStatus'>
  form: { contactId: string }
}): CustomerOrderParty {
  const { isEdit, readonly, orderStatus } = deps.base
  const access = useAccess()
  const storedContactId = ref('')
  const partyOnly = computed(() => isEdit.value && !['draft', 'confirmed'].includes(orderStatus.value))
  const fieldsLocked = computed(() => readonly.value || partyOnly.value)
  const clientLocked = computed(() => readonly.value && !(isEdit.value && access.can(['orders.create', 'orders.edit'])))
  const partyMoved = computed(() => partyOnly.value && !!deps.form.contactId && deps.form.contactId !== storedContactId.value)

  async function saveParty(): Promise<boolean> {
    if (!partyMoved.value) return true
    return savePartyChange(deps, async () => {
      const contactId = deps.form.contactId
      const { changed } = await changeInternalOrderContact(deps.orderId(), contactId)
      storedContactId.value = contactId
      return (changed?.kept ?? []).map((k) => k.number)
    })
  }

  return { storedContactId, partyOnly, fieldsLocked, clientLocked, partyMoved, saveParty }
}

export interface SupplierOrderParty {
  /** A group's supplier field: open where the order is, and on a saved group of a closed order to whoever may edit orders. */
  supplierLocked: (group: GroupRow) => boolean
  /** The saved groups of a closed order whose supplier was changed: Save shows, and sends only those. */
  movedGroups: ComputedRef<GroupRow[]>
  /** Each saved group's supplier as stored, by the group's id, to tell a changed one: the load sets it. */
  rememberSuppliers: (groups: any[] | undefined) => void
  /** „Запази" on a closed order: each changed group's supplier alone; that group's bills follow on the server. */
  saveSuppliers: () => Promise<boolean>
}

/** The supplier order's suppliers, one per group (ORDO). */
export function useSupplierOrderParty(deps: PartyDeps & { groups: () => GroupRow[] }): SupplierOrderParty {
  const { isEdit, readonly } = deps.base
  const access = useAccess()
  const storedSuppliers = ref<Record<string, string>>({})

  function supplierLocked(group: GroupRow): boolean {
    return readonly.value && !(isEdit.value && !!group._id && access.can(['orders.create', 'orders.edit']))
  }
  const movedGroups = computed(() => (readonly.value
    ? deps.groups().filter((g) => g._id && g.supplierId && g.supplierId !== storedSuppliers.value[g._id])
    : []))
  function rememberSuppliers(groups: any[] | undefined) {
    storedSuppliers.value = Object.fromEntries((groups || []).map((g: any) => [String(g._id), String(g.supplierId || '')]))
  }

  async function saveSuppliers(): Promise<boolean> {
    if (!movedGroups.value.length) return true
    return savePartyChange(deps, async () => {
      const kept: string[] = []
      for (const g of movedGroups.value) {
        const { changed } = await changeOrderGroupSupplier(deps.orderId(), g._id as string, g.supplierId)
        storedSuppliers.value[g._id as string] = g.supplierId
        kept.push(...(changed?.kept ?? []).map((k) => k.number))
      }
      return kept
    })
  }

  return { supplierLocked, movedGroups, rememberSuppliers, saveSuppliers }
}

export type SupplierContactTarget = { kind: 'supplier'; gi: number } | { kind: 'client' } | { kind: 'draftClient' }

export interface SupplierContactPicker {
  contactPickerOpen: Ref<boolean>
  contactPickerTarget: Ref<SupplierContactTarget | null>
  openContactPicker: (target: SupplierContactTarget) => void
  /** What the field the picker fills holds now: a deactivated contact stays choosable there, and nowhere else. */
  contactPickerHeld: ComputedRef<string | null>
  onContactPicked: (c: any) => void
}

/**
 * The supplier order's contact picker (the wide server-searched table): a group's supplier, the client of the row
 * being added (`useAddingRow`'s draft), or the client of a reservation changed (`useStagedReservations`' dialog).
 */
export function useSupplierContactPicker(deps: {
  groups: () => GroupRow[]
  draft: { contactId: string }
  reserveDialog: { contactId: string }
  adoptContact: OrderFormBase['adoptContact']
}): SupplierContactPicker {
  const contactPickerOpen = ref(false)
  const contactPickerTarget = ref<SupplierContactTarget | null>(null)
  function openContactPicker(target: SupplierContactTarget) {
    contactPickerTarget.value = target
    contactPickerOpen.value = true
  }
  const contactPickerHeld = computed(() => {
    const at = contactPickerTarget.value
    if (!at) return null
    if (at.kind === 'supplier') return deps.groups()[at.gi]?.supplierId ?? null
    return at.kind === 'draftClient' ? deps.draft.contactId : deps.reserveDialog.contactId
  })
  function onContactPicked(c: any) {
    const at = contactPickerTarget.value
    if (!at) return
    const id = deps.adoptContact(c, at.kind === 'supplier' ? 'supplier' : 'client')
    if (!id) return
    if (at.kind === 'supplier') {
      const group = deps.groups()[at.gi]
      if (group) group.supplierId = id
    } else if (at.kind === 'draftClient') deps.draft.contactId = id
    else deps.reserveDialog.contactId = id
  }
  return { contactPickerOpen, contactPickerTarget, openContactPicker, contactPickerHeld, onContactPicked }
}
