import type { CapabilityId } from 'config/access'
import type { FormAction } from 'ui-shared/components/EntityFormShell.vue'
import type { RowAction } from 'ui-shared/components/RowActionsMenu.vue'
import type { MovementDocumentRef, StockMovementDetail } from '../api/movements'

/**
 * Owner, 2026-12-09: what a stock movement offers, decided once for the two places that offer it: the movement's own
 * page (`MovementFormView`'s buttons) and its row in the movements list (the row's menu, `MovementsView`). The two
 * lists cannot drift. Pure (no Vue, no window, no request), so `unit/movement-actions.test.ts` holds the rules.
 *
 * - A new movement, or a draft this session writes: its form's „Запази и потвърди", Save and Import (FR-22.29). A list
 *   row offers such a draft's Confirm and Delete, by the same rule (`writesDraft`).
 * - A completed receipt no bill holds: „Входяща фактура" (FR-22.31); a completed dispatch no document holds: „Фактура"
 *   (FR-22.61). The server decides both for the session that asks (`billable`, `invoiceable`).
 * - A completed movement no document holds and no import made: Edit (owner, 2026-12-08, `editsBooked`). While it is
 *   edited, its page offers that edit's Save and Cancel only.
 * - A completed movement that is no reversal, was not reverted and is no record: Revert (owner, 2026-12-07).
 * - A completed movement no document holds, whose partner was changed on its page: „Запази контрагента" (#1391).
 * - Any saved one: „Print Stock Movement" on its page. A list row prints from its own printer button, the ONE print of a
 *   movement (owner, 2026-12-10), so its menu does not repeat it.
 * A transfer-only session (FR-26.7) makes no bill and no invoice. Edit and Revert go by their own capabilities.
 */

/** Everything a movement may offer: its page's buttons. A list row offers those it takes without the form (`ROW_KEYS`). */
export type MovementActionKey =
  | 'save-and-confirm' | 'save' | 'import'
  | 'incoming-invoice' | 'sales-invoice'
  | 'edit-booked' | 'booked-save' | 'booked-cancel'
  | 'revert' | 'print' | 'party-save'

/** Who asks: a transfer-only session (`isTransferOnly`), and what its role may do (`useAccess().can`). */
export interface MovementViewer {
  transferOnly: boolean
  can: (cap: CapabilityId) => boolean
}

/** The two ends of a revert, as the page links them, and whether the movement may be reverted at all. */
export interface RevertEnds {
  reversedBy?: MovementDocumentRef
  reversalOf?: MovementDocumentRef
  /** A reversal, one already reverted, or a record of goods another movement moved. */
  blocked: boolean
}

export function revertEndsOf(m: Pick<StockMovementDetail, 'reversedBy' | 'reversedByNumber' | 'reversalOf' | 'reversalOfNumber' | 'recordOnly'>): RevertEnds {
  return {
    ...(m.reversedBy ? { reversedBy: { id: m.reversedBy, number: m.reversedByNumber || '' } } : {}),
    ...(m.reversalOf ? { reversalOf: { id: m.reversalOf, number: m.reversalOfNumber || '' } } : {}),
    blocked: !!(m.reversedBy || m.reversalOf || m.recordOnly),
  }
}

/** The marker an import writes into `notes`: such a movement is corrected at its source (`movement-edit.service`). */
const IMPORT_MARKER = /\b(?:stokrazp|sklrazp|sklisk|corr|storeOperations):\S/

/**
 * Owner, 2026-12-08: a completed movement no document holds (a transfer, a correction) is edited in place and booked
 * again under its own number (`movement-edit.service`), by a role ticked for it (`movements.edit-booked`). This is the
 * best reading of what the server allows: a reversal, a reverted movement, a record of goods another movement moved,
 * one a bill or a sales invoice holds, and an import's are not offered. The server has the last word.
 */
export function editsBooked(
  m: Pick<StockMovementDetail, 'status' | 'invoiceId' | 'sale' | 'bill' | 'notes' | 'reversedBy' | 'reversalOf' | 'recordOnly'>,
  can: MovementViewer['can'],
): boolean {
  return m.status === 'completed' && !revertEndsOf(m).blocked && !m.invoiceId && !m.sale && !m.bill
    && !IMPORT_MARKER.test(m.notes ?? '') && can('movements.edit-booked')
}

/**
 * #1391 (owner, 2026-12-19): a completed movement made by hand (no document holds it) changes its partner alone, without
 * Edit: the field stays open, and its save sends `{ contactId }` and nothing else (`PUT /warehouse/movement/:id`). A
 * movement a document holds follows its document's party (`partyFollowsDocument`): it changes there. The server has
 * the last word, and opens it to the same three capabilities: a party alone is no booked edit, so a body of the
 * `contactId` alone is taken with `movements.edit-booked`, `movements.create` or `movements.edit`
 * (`movement.controller.ts#PARTY_WORK`; any of them else 403 `edit_booked_forbidden`).
 */
const PARTY_WORK = ['movements.edit-booked', 'movements.create', 'movements.edit'] as const
export function movesParty(m: Pick<StockMovementDetail, 'status' | 'invoiceId' | 'type'>, who: MovementViewer): boolean {
  return m.status === 'completed' && !m.invoiceId && (!who.transferOnly || m.type === 'transfer')
    && PARTY_WORK.some(c => who.can(c))
}

/** #1391: a completed movement a document holds names that document's party, and changes with it. */
export function partyFollowsDocument(m: Pick<StockMovementDetail, 'status' | 'invoiceId'>): boolean {
  return m.status === 'completed' && !!m.invoiceId
}

/**
 * FR-26.7: a saved movement whose form is open to changes, and which may be confirmed or deleted: a draft, of a type
 * this session writes. A transfer-only session writes transfers only, as the server allows (`transferRefusal`).
 */
export function writesDraft(m: { status: string; type: string }, transferOnly: boolean): boolean {
  return m.status === 'draft' && (!transferOnly || m.type === 'transfer')
}

/** What the rules read of a movement: its page has it from its read and its form, a list row from the same read. */
export interface MovementFacts {
  /** It has an id: a new movement has nothing to print, revert or edit yet. */
  saved: boolean
  status: string
  type: string
  billable?: boolean
  invoiceable?: boolean
  /** Its revert's ends: unknown until the movement is read. */
  revert?: RevertEnds
  /** It may be edited and booked again (`editsBooked`). */
  editsBooked: boolean
  /** It is being edited, on its page. */
  bookedEditing?: boolean
  /** #1391: its partner was changed on its page, and may be saved alone (`movesParty`). */
  partyChanged?: boolean
}

/** What a movement offers, in the order its page shows the buttons. */
export function movementActionKeys(m: MovementFacts, who: MovementViewer): MovementActionKey[] {
  if (m.bookedEditing) return ['booked-save', 'booked-cancel']
  // #1391: a partner changed on a completed movement's page is saved first, and alone.
  const keys: MovementActionKey[] = m.saved && m.partyChanged ? ['party-save'] : []
  // A new movement's form offers the types the session writes: a transfer-only session's, transfers.
  if (m.saved ? writesDraft(m, who.transferOnly) : !who.transferOnly || m.type === 'transfer') {
    keys.push('save-and-confirm', 'save')
    // A confirmed movement's stock is applied: nothing to import onto. The import writes with `inventory.write` (FR-26).
    if (!who.transferOnly) keys.push('import')
  } else if (m.billable && !who.transferOnly) {
    keys.push('incoming-invoice')
  } else if (m.invoiceable && !who.transferOnly) {
    keys.push('sales-invoice')
  }
  if (m.saved && m.editsBooked) keys.push('edit-booked')
  if (m.saved && m.status === 'completed' && m.revert && !m.revert.blocked && who.can('movements.revert')) keys.push('revert')
  // „Печат": any saved movement, a draft too (the sheet says it is one). A new one has nothing saved to print.
  if (m.saved) keys.push('print')
  return keys
}

/** A saved movement's facts, from its read (`GET /warehouse/movement/:id`), the one its page makes. */
export function factsOf(d: StockMovementDetail, who: MovementViewer): MovementFacts {
  return {
    saved: true, status: d.status, type: d.type, billable: !!d.billable, invoiceable: !!d.invoiceable,
    revert: revertEndsOf(d), editsBooked: editsBooked(d, who.can),
  }
}

/** What a saved movement's page offers, from its read. */
export function detailActionKeys(d: StockMovementDetail, who: MovementViewer): MovementActionKey[] {
  return movementActionKeys(factsOf(d, who), who)
}

/**
 * What a list row's menu offers: its page's actions that need no open form. A draft's own are the row's buttons, and so
 * is the print (owner, 2026-12-10: the row's printer is the movement's one print, the menu does not repeat it).
 */
const ROW_KEYS: readonly MovementActionKey[] = ['incoming-invoice', 'sales-invoice', 'edit-booked', 'revert']

export function rowActionKeys(d: StockMovementDetail, who: MovementViewer): MovementActionKey[] {
  return detailActionKeys(d, who).filter(k => ROW_KEYS.includes(k))
}

/**
 * Whether a list row offers its menu, read from the row before the movement is (its menu reads the movement when it
 * opens). Only a completed movement's page offers any of the menu's actions, and only to a session that may make its
 * bill or invoice (a receipt, a dispatch: never a transfer-only session) or that holds a capability to change it. The
 * read may still find none (a reverted movement): the menu then says so (`RowActionsMenu` `lazy`).
 */
export function rowMenuOffered(m: { status: string; type: string }, who: MovementViewer): boolean {
  if (m.status !== 'completed') return false
  const makesDocument = !who.transferOnly && (m.type === 'receipt' || m.type === 'dispatch')
  return makesDocument || who.can('movements.edit-booked') || who.can('movements.revert')
}

/** The list's Edit opens the movement's page with this query: the page takes it on its first load, then drops it. */
export const EDIT_BOOKED_QUERY = { edit: 'booked' } as const

/** How each shows: the page's button, and the same words, icon and colour in a row's menu. */
interface ActionLook {
  labelKey: string
  icon: string
  /** A theme colour. `''`: none, the plain outlined button of a side action (Print). */
  color: string
  variant?: 'outlined'
  /** The page's names for its button, which do not change with the language (`data-action`, `data-testid`). */
  key?: string
  testId?: string
  titleKey?: string
  /** Ctrl+Enter runs it (FR-22.52). */
  primary?: boolean
  /** Ctrl+S runs it (FR-22.52): an action that saves under another word than „Запази" („Запази контрагента"). */
  save?: boolean
}

export const MOVEMENT_ACTION_LOOKS: Record<MovementActionKey, ActionLook> = {
  'save-and-confirm': { labelKey: 'warehouse.saveAndConfirm', icon: 'mdi-check-all', color: 'primary', primary: true },
  'save': { labelKey: 'common.save', icon: 'mdi-content-save', color: 'primary', variant: 'outlined' },
  'import': { labelKey: 'docImport.importFile', icon: 'mdi-file-upload-outline', color: 'secondary', variant: 'outlined' },
  'incoming-invoice': { labelKey: 'warehouse.incomingInvoice', icon: 'mdi-receipt-text-plus-outline', color: 'primary' },
  'sales-invoice': { labelKey: 'warehouse.salesInvoice', icon: 'mdi-receipt-text-plus-outline', color: 'primary' },
  'edit-booked': {
    labelKey: 'warehouse.bookedEdit.action', icon: 'mdi-pencil', color: 'primary', variant: 'outlined',
    key: 'edit-booked', testId: 'movement-edit-booked', titleKey: 'warehouse.bookedEdit.hint',
  },
  'booked-save': { labelKey: 'warehouse.bookedEdit.save', icon: 'mdi-content-save', color: 'primary', key: 'booked-save', testId: 'movement-booked-save', primary: true },
  'booked-cancel': { labelKey: 'common.cancel', icon: 'mdi-close', color: '', variant: 'outlined', key: 'booked-cancel', testId: 'movement-booked-cancel' },
  'revert': { labelKey: 'warehouse.revert.action', icon: 'mdi-undo-variant', color: 'error', variant: 'outlined', key: 'revert', testId: 'movement-revert' },
  'print': { labelKey: 'warehouse.printMovement', icon: 'mdi-printer', color: '', variant: 'outlined', key: 'print', testId: 'movement-print' },
  'party-save': { labelKey: 'warehouse.partyEdit.save', icon: 'mdi-content-save', color: 'primary', key: 'party-save', testId: 'movement-party-save', primary: true, save: true },
}

type Translate = (key: string) => string

/** The page's button for `key`: what it runs, and whether it is busy, are the page's own. */
export function movementButton(key: MovementActionKey, t: Translate): Omit<FormAction, 'handler'> {
  const { labelKey, titleKey, ...look } = MOVEMENT_ACTION_LOOKS[key]
  return { label: t(labelKey), ...look, ...(titleKey ? { title: t(titleKey) } : {}) }
}

/** The same action as an item of a row's menu (`RowActionsMenu`, `row-action-<key>`): its words, icon and colour. */
export function movementRowAction(key: MovementActionKey, t: Translate): RowAction {
  const { labelKey, icon, color } = MOVEMENT_ACTION_LOOKS[key]
  return { key, label: t(labelKey), icon, ...(color ? { color } : {}) }
}
