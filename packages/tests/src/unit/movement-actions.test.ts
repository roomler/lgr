import { describe, it, expect } from 'bun:test'
import type { CapabilityId } from 'config/access'
import type { StockMovementDetail } from '../../../web/src/modules/inventory/api/movements'
// The one rule the movement's page and the movements list offer their actions by (`web/src/modules/inventory` is not
// a workspace package).
import {
  EDIT_BOOKED_QUERY, MOVEMENT_ACTION_LOOKS, detailActionKeys, editsBooked, factsOf, movementActionKeys, movementButton,
  movementRowAction, revertEndsOf, rowActionKeys, rowMenuOffered, writesDraft, type MovementActionKey, type MovementViewer,
} from '../../../web/src/modules/inventory/composables/movement-actions'

/**
 * Owner, 2026-12-09: each row of the movements list offers what the movement's page offers. Both ask one builder
 * (`movement-actions.ts`), the page with what it read and what its form holds, a row with the same read
 * (`GET /warehouse/movement/:id`), made when its menu opens. These cases are the page's buttons as they were before
 * the builder was taken out of it, shape by shape, and the row's menu as the page's buttons less its form's own and
 * its print (owner, 2026-12-10: a row prints from its own printer button, the movement's one print).
 */

const can = (...caps: CapabilityId[]) => (cap: CapabilityId) => caps.includes(cap)
/** A session holding both capabilities a booked movement is changed with, and none of the transfer-only limits. */
const ALL: MovementViewer = { transferOnly: false, can: can('movements.edit-booked', 'movements.revert') }
/** FR-26.7: a Seller, who writes transfers only. */
const SELLER: MovementViewer = { ...ALL, transferOnly: true }

/** A movement as `GET /warehouse/movement/:id` answers it, with what the test says on top. */
function detail(over: Partial<StockMovementDetail> = {}): StockMovementDetail {
  return {
    _id: 'm1', id: 'm1', movementNumber: 'SM-2026-00001', number: 'SM-2026-00001', type: 'transfer', status: 'completed',
    date: '2026-12-01', lines: [], fromExternal: false, toExternal: false, ...over,
  }
}

const billableReceipt = () => detail({ type: 'receipt', contactId: 'c1', billable: true })
const invoiceableDispatch = () => detail({ type: 'dispatch', contactId: 'c2', invoiceable: true })

describe('movement-actions: what a movement offers, on its page', () => {
  it('a completed transfer: Edit, Revert and Print', () => {
    expect(detailActionKeys(detail(), ALL)).toEqual(['edit-booked', 'revert', 'print'])
  })

  it('Edit and Revert each go by their own capability; Print by none', () => {
    expect(detailActionKeys(detail(), { ...ALL, can: can('movements.revert') })).toEqual(['revert', 'print'])
    expect(detailActionKeys(detail(), { ...ALL, can: can('movements.edit-booked') })).toEqual(['edit-booked', 'print'])
    expect(detailActionKeys(detail(), { ...ALL, can: can() })).toEqual(['print'])
  })

  it('a draft: its form\'s Save and confirm, Save and Import, and Print', () => {
    expect(detailActionKeys(detail({ type: 'receipt', status: 'draft' }), ALL)).toEqual(['save-and-confirm', 'save', 'import', 'print'])
  })

  it('a Seller: a draft transfer without Import, a draft of any other type read only (FR-26.7)', () => {
    expect(detailActionKeys(detail({ status: 'draft' }), SELLER)).toEqual(['save-and-confirm', 'save', 'print'])
    expect(detailActionKeys(detail({ type: 'receipt', status: 'draft' }), SELLER)).toEqual(['print'])
  })

  it('a new movement: its form\'s own, and nothing saved to print', () => {
    const fresh = { saved: false, status: 'draft', editsBooked: false }
    expect(movementActionKeys({ ...fresh, type: 'receipt' }, ALL)).toEqual(['save-and-confirm', 'save', 'import'])
    expect(movementActionKeys({ ...fresh, type: 'transfer' }, SELLER)).toEqual(['save-and-confirm', 'save'])
  })

  it('a completed receipt no bill holds: „Входяща фактура" first, the Seller none', () => {
    expect(detailActionKeys(billableReceipt(), ALL)).toEqual(['incoming-invoice', 'edit-booked', 'revert', 'print'])
    expect(detailActionKeys(detail({ type: 'receipt', billable: true, needsSupplier: true }), ALL)[0]).toBe('incoming-invoice')
    expect(detailActionKeys(billableReceipt(), SELLER)).toEqual(['edit-booked', 'revert', 'print'])
  })

  it('a completed dispatch no document holds: „Фактура" first, the Seller none', () => {
    expect(detailActionKeys(invoiceableDispatch(), ALL)).toEqual(['sales-invoice', 'edit-booked', 'revert', 'print'])
    expect(detailActionKeys(invoiceableDispatch(), SELLER)).toEqual(['edit-booked', 'revert', 'print'])
  })

  it('one a document holds is not edited: a billed receipt, an invoiced dispatch', () => {
    const billed = detail({ type: 'receipt', contactId: 'c1', invoiceId: 'b1', bill: { id: 'b1', number: 'BILL-1' } })
    const invoiced = detail({ type: 'dispatch', contactId: 'c2', invoiceId: 'i1', sale: { id: 'i1', number: 'INV-1' } })
    expect(detailActionKeys(billed, ALL)).toEqual(['revert', 'print'])
    expect(detailActionKeys(invoiced, ALL)).toEqual(['revert', 'print'])
    // A sales invoice that booked the dispatch names it by `invoiceId` alone, for a session that reads no sales documents.
    expect(detailActionKeys(detail({ type: 'dispatch', invoiceId: 'i1' }), ALL)).toEqual(['revert', 'print'])
  })

  it('a reverted movement, a reversal and a record: Print only', () => {
    expect(detailActionKeys(detail({ reversedBy: 'm2', reversedByNumber: 'SM-2026-00002' }), ALL)).toEqual(['print'])
    expect(detailActionKeys(detail({ reversalOf: 'm0', reversalOfNumber: 'SM-2026-00000' }), ALL)).toEqual(['print'])
    expect(detailActionKeys(detail({ recordOnly: true }), ALL)).toEqual(['print'])
  })

  it('an import\'s movement is corrected at its source: Revert, never Edit', () => {
    for (const notes of ['stokrazp:0000012698', 'sklrazp:12', 'sklisk:7', 'corr:2026-12-01', 'storeOperations:2026-12-01', 'day 1 stokrazp:42']) {
      expect(detailActionKeys(detail({ notes }), ALL), notes).toEqual(['revert', 'print'])
    }
    // The word alone, or a person's note, is no import's marker.
    expect(detailActionKeys(detail({ notes: 'see stokrazp: later' }), ALL)).toEqual(['edit-booked', 'revert', 'print'])
  })

  it('a booked movement being edited: its Save and Cancel only', () => {
    expect(movementActionKeys({ ...factsOf(detail(), ALL), bookedEditing: true }, ALL)).toEqual(['booked-save', 'booked-cancel'])
  })

  it('a confirmed or cancelled movement: Print only', () => {
    expect(detailActionKeys(detail({ status: 'confirmed' }), ALL)).toEqual(['print'])
    expect(detailActionKeys(detail({ status: 'cancelled', type: 'receipt' }), ALL)).toEqual(['print'])
  })
})

describe('movement-actions: what its row in the list offers', () => {
  it('the page\'s actions that need no open form; never Print, which is the row\'s own printer (owner, 2026-12-10)', () => {
    expect(rowActionKeys(billableReceipt(), ALL)).toEqual(['incoming-invoice', 'edit-booked', 'revert'])
    expect(rowActionKeys(invoiceableDispatch(), ALL)).toEqual(['sales-invoice', 'edit-booked', 'revert'])
    expect(rowActionKeys(detail({ reversedBy: 'm2' }), ALL)).toEqual([])
    // A draft's are the row's own buttons, Confirm and Delete (`writesDraft`).
    expect(rowActionKeys(detail({ type: 'receipt', status: 'draft' }), ALL)).toEqual([])
  })

  it('a row offers its menu wherever the read could find one of them, before it is read', () => {
    // The server's rule for the bill and the invoice a movement is made into: a completed receipt, a completed dispatch
    // (`receipt-bill.service`, `dispatch-invoice.service`); a transfer-only session is never offered either.
    const NONE: MovementViewer = { transferOnly: false, can: can() }
    const viewers = [ALL, SELLER, NONE, { ...SELLER, can: can() }, { ...NONE, can: can('movements.revert') }, { ...NONE, can: can('movements.edit-booked') }]
    for (const status of ['draft', 'confirmed', 'completed', 'cancelled'] as const) {
      for (const type of ['receipt', 'dispatch', 'transfer', 'adjustment'] as const) {
        const d = detail({
          status, type,
          billable: status === 'completed' && type === 'receipt',
          invoiceable: status === 'completed' && type === 'dispatch',
        })
        for (const who of viewers) {
          if (rowActionKeys(d, who).length) expect({ status, type, who: who.transferOnly, offered: rowMenuOffered(d, who) }).toEqual({ status, type, who: who.transferOnly, offered: true })
        }
      }
    }
  })

  it('no menu where the page could offer none of them: a draft, a confirmed or cancelled one, a session that may not', () => {
    for (const status of ['draft', 'confirmed', 'cancelled']) expect(rowMenuOffered({ status, type: 'receipt' }, ALL)).toBe(false)
    const NONE: MovementViewer = { transferOnly: false, can: can() }
    expect(rowMenuOffered({ status: 'completed', type: 'transfer' }, NONE)).toBe(false)
    expect(rowMenuOffered({ status: 'completed', type: 'receipt' }, { ...SELLER, can: can() })).toBe(false)
    // A completed receipt may be made into its bill: the read decides whether it still may.
    expect(rowMenuOffered({ status: 'completed', type: 'receipt' }, NONE)).toBe(true)
    expect(rowMenuOffered({ status: 'completed', type: 'transfer' }, { ...NONE, can: can('movements.revert') })).toBe(true)
  })

  it('never one the page does not offer, in the page\'s order', () => {
    const shapes = [
      detail(), billableReceipt(), invoiceableDispatch(), detail({ status: 'draft' }), detail({ recordOnly: true }),
      detail({ notes: 'sklisk:1' }), detail({ status: 'cancelled' }), detail({ type: 'receipt', invoiceId: 'b1', bill: { id: 'b1', number: 'B' } }),
    ]
    for (const who of [ALL, SELLER, { ...ALL, can: can() }]) {
      for (const d of shapes) {
        const page = detailActionKeys(d, who)
        expect(page.filter(k => rowActionKeys(d, who).includes(k))).toEqual(rowActionKeys(d, who))
        expect(rowActionKeys(d, who).filter(k => !page.includes(k))).toEqual([])
      }
    }
  })

  it('a draft\'s Confirm and Delete are offered where its page offers „Запази и потвърди"', () => {
    for (const status of ['draft', 'confirmed', 'completed', 'cancelled']) {
      for (const type of ['receipt', 'dispatch', 'transfer', 'adjustment']) {
        for (const who of [ALL, SELLER]) {
          const page = detailActionKeys(detail({ status: status as StockMovementDetail['status'], type: type as StockMovementDetail['type'] }), who)
          expect(writesDraft({ status, type }, who.transferOnly), `${status} ${type} ${who.transferOnly}`).toBe(page.includes('save-and-confirm'))
        }
      }
    }
  })

  it('the list\'s Edit opens the page asking for the booked edit', () => {
    expect(EDIT_BOOKED_QUERY).toEqual({ edit: 'booked' })
  })
})

describe('movement-actions: the same words, icons and colours in both places', () => {
  const t = (key: string) => `«${key}»`

  it('the page\'s buttons, as the page made them', () => {
    expect(movementButton('save-and-confirm', t)).toEqual({ label: '«warehouse.saveAndConfirm»', icon: 'mdi-check-all', color: 'primary', primary: true })
    expect(movementButton('save', t)).toEqual({ label: '«common.save»', icon: 'mdi-content-save', color: 'primary', variant: 'outlined' })
    expect(movementButton('import', t)).toEqual({ label: '«docImport.importFile»', icon: 'mdi-file-upload-outline', color: 'secondary', variant: 'outlined' })
    expect(movementButton('incoming-invoice', t)).toEqual({ label: '«warehouse.incomingInvoice»', icon: 'mdi-receipt-text-plus-outline', color: 'primary' })
    expect(movementButton('sales-invoice', t)).toEqual({ label: '«warehouse.salesInvoice»', icon: 'mdi-receipt-text-plus-outline', color: 'primary' })
    expect(movementButton('edit-booked', t)).toEqual({
      label: '«warehouse.bookedEdit.action»', icon: 'mdi-pencil', color: 'primary', variant: 'outlined', key: 'edit-booked',
      testId: 'movement-edit-booked', title: '«warehouse.bookedEdit.hint»',
    })
    expect(movementButton('booked-save', t)).toEqual({
      label: '«warehouse.bookedEdit.save»', icon: 'mdi-content-save', color: 'primary', key: 'booked-save', testId: 'movement-booked-save', primary: true,
    })
    expect(movementButton('booked-cancel', t)).toEqual({
      label: '«common.cancel»', icon: 'mdi-close', color: '', variant: 'outlined', key: 'booked-cancel', testId: 'movement-booked-cancel',
    })
    expect(movementButton('revert', t)).toEqual({
      label: '«warehouse.revert.action»', icon: 'mdi-undo-variant', color: 'error', variant: 'outlined', key: 'revert', testId: 'movement-revert',
    })
    expect(movementButton('print', t)).toEqual({
      label: '«warehouse.printMovement»', icon: 'mdi-printer', color: '', variant: 'outlined', key: 'print', testId: 'movement-print',
    })
  })

  it('a row\'s menu item: the button\'s words, icon and colour, keyed `row-action-<key>`', () => {
    for (const key of Object.keys(MOVEMENT_ACTION_LOOKS) as MovementActionKey[]) {
      const button = movementButton(key, t)
      const item = movementRowAction(key, t)
      expect(item.key).toBe(key)
      expect([item.label, item.icon, item.color ?? '']).toEqual([button.label, button.icon ?? '', button.color ?? ''])
    }
  })
})

describe('movement-actions: the rules it reads', () => {
  it('a revert\'s two ends, and whether it may be reverted', () => {
    expect(revertEndsOf(detail())).toEqual({ blocked: false })
    expect(revertEndsOf(detail({ reversedBy: 'm2', reversedByNumber: 'SM-2' }))).toEqual({ reversedBy: { id: 'm2', number: 'SM-2' }, blocked: true })
    expect(revertEndsOf(detail({ reversalOf: 'm0' }))).toEqual({ reversalOf: { id: 'm0', number: '' }, blocked: true })
    expect(revertEndsOf(detail({ recordOnly: true }))).toEqual({ blocked: true })
  })

  it('a booked edit: completed, held by nothing, no import\'s, and the capability', () => {
    expect(editsBooked(detail(), ALL.can)).toBe(true)
    expect(editsBooked(detail({ status: 'draft' }), ALL.can)).toBe(false)
    expect(editsBooked(detail(), can('movements.revert'))).toBe(false)
  })
})
