import type { StockMovementDetail } from '../api/movements'
import { movesParty, partyFollowsDocument, revertEndsOf, type MovementViewer, type RevertEnds } from './movement-actions'

/** What the movement's page holds of its read, beside the form's own fields (`MovementFormView`). */
export interface MovementState {
  number?: string
  status: string
  inventoryCountId?: string
  /** The From / To warehouse is an external one, as the movement says it (a booked one: as it was booked). */
  fromExternal?: boolean
  toExternal?: boolean
  /** FR-22.31: a supplier bill may be made from it (a completed receipt nobody has billed). */
  billable?: boolean
  /** FR-22.31a: it may, once the user says who the supplier is: the receipt names none. */
  needsSupplier?: boolean
  /** FR-22.31a: why no bill can be made from it. */
  notBillable?: { code: string; number?: string }
  /** FR-22.31: the live bill that holds it. */
  bill?: { id: string; number: string }
  /** FR-22.61: a sales invoice may be made from it (a completed dispatch no document holds). */
  invoiceable?: boolean
  /** FR-22.61a: it may, once the user says who the customer is: the dispatch names none. */
  needsCustomer?: boolean
  /** FR-22.61: why no invoice can be made from it. */
  notInvoiceable?: { code: string; number?: string }
  /** FR-22.61: the live sales invoice that holds it. */
  sale?: { id: string; number: string }
  /** Owner, 2026-12-07: the two ends of a revert, and whether it may be reverted (`MovementReversal`). */
  revert?: RevertEnds
  /** #1391: its partner changes alone on its page (`movesParty`), or follows the document that holds it. */
  movesParty?: boolean
  partyFollows?: boolean
  /** #1391: the partner it is stored with, so the page knows when the field names another. */
  contactId?: string
}

/** The page's state of a movement it read (`GET /warehouse/movement/:id`): the page names it by its SM- number. */
export function movementStateOf(detail: StockMovementDetail, who: MovementViewer): MovementState {
  return {
    number: detail.number,
    status: detail.status || 'draft',
    inventoryCountId: detail.inventoryCountId || undefined,
    billable: !!detail.billable,
    needsSupplier: !!detail.needsSupplier,
    notBillable: detail.notBillable || undefined,
    bill: detail.bill || undefined,
    invoiceable: !!detail.invoiceable,
    needsCustomer: !!detail.needsCustomer,
    notInvoiceable: detail.notInvoiceable || undefined,
    sale: detail.sale || undefined,
    fromExternal: !!detail.fromExternal,
    toExternal: !!detail.toExternal,
    revert: revertEndsOf(detail),
    movesParty: movesParty(detail, who),
    partyFollows: partyFollowsDocument(detail),
    contactId: detail.contactId || '',
  }
}

/** #1391: the partner on the page is not the one the movement is stored with, and may be saved alone. */
export function partyChanged(state: MovementState, contactId: string | null | undefined): boolean {
  return !!state.movesParty && (contactId || '') !== (state.contactId || '')
}

/** FR-22.31a, FR-22.61: why no bill or invoice can be made from the movement, in the words of the page; '' when nothing says so. */
export function notDocumentText(t: (key: string, named: Record<string, string>) => string, kind: 'notBillable' | 'notInvoiceable', state: MovementState): string {
  const why = state[kind]
  if (!why) return ''
  // A voided document names itself; one that is gone has nothing to name.
  if (why.code === (kind === 'notBillable' ? 'receipt_not_billable' : 'dispatch_not_invoiceable') && !why.number) return t(`warehouse.${kind}.orphan`, {})
  return t(`warehouse.${kind}.${why.code}`, { number: why.number || '' })
}
