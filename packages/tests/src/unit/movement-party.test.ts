import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'
import type { CapabilityId } from 'config/access'
import type { StockMovementDetail } from '../../../web/src/modules/inventory/api/movements'
import {
  MOVEMENT_ACTION_LOOKS, detailActionKeys, movementActionKeys, movesParty, partyFollowsDocument, rowActionKeys,
  type MovementViewer,
} from '../../../web/src/modules/inventory/composables/movement-actions'
import { movementStateOf, partyChanged } from '../../../web/src/modules/inventory/composables/movement-state'

/**
 * #1391 (owner, 2026-12-19): a completed movement made by hand (no document holds it, no `invoiceId`) changes its
 * partner alone: the field stays open on its page, and „Запази контрагента" sends `{ contactId }` and nothing else. A
 * movement a document holds keeps the field closed and says it follows its document.
 */

const can = (...caps: CapabilityId[]) => (cap: CapabilityId) => caps.includes(cap)
const EDITOR: MovementViewer = { transferOnly: false, can: can('movements.edit') }
const BOOKED_EDITOR: MovementViewer = { transferOnly: false, can: can('movements.edit-booked') }
const READER: MovementViewer = { transferOnly: false, can: can() }
const SELLER: MovementViewer = { transferOnly: true, can: can('movements.edit', 'movements.edit-booked') }

function detail(over: Partial<StockMovementDetail> = {}): StockMovementDetail {
  return {
    _id: 'm1', id: 'm1', movementNumber: 'SM-2026-00001', number: 'SM-2026-00001', type: 'adjustment', status: 'completed',
    date: '2026-12-01', lines: [], fromExternal: false, toExternal: false, contactId: 'c1', ...over,
  }
}

describe('movement-actions#movesParty: who changes a booked movement\'s partner', () => {
  it('a completed movement no document holds, for a role that edits booked movements', () => {
    expect(movesParty(detail(), BOOKED_EDITOR)).toBe(true)
    expect(movesParty(detail({ type: 'receipt' }), BOOKED_EDITOR)).toBe(true)
  })

  it('for the movements work too: a party alone is no booked edit, and the server takes it with movements.create or movements.edit', () => {
    expect(movesParty(detail(), EDITOR)).toBe(true)
    expect(movementStateOf(detail(), EDITOR).movesParty).toBe(true)
    expect(movesParty(detail(), { transferOnly: false, can: can('movements.create') })).toBe(true)
    // Deleting is no party work: the server answers it 403 edit_booked_forbidden.
    expect(movesParty(detail(), { transferOnly: false, can: can('movements.delete') })).toBe(false)
  })

  it('not one a document holds, a draft (its form is open anyway), or a role that only reads', () => {
    expect(movesParty(detail({ invoiceId: 'i1' }), BOOKED_EDITOR)).toBe(false)
    expect(movesParty(detail({ status: 'draft' }), BOOKED_EDITOR)).toBe(false)
    expect(movesParty(detail(), READER)).toBe(false)
  })

  it('a transfer-only session, its transfers only', () => {
    expect(movesParty(detail(), SELLER)).toBe(false)
    expect(movesParty(detail({ type: 'transfer' }), SELLER)).toBe(true)
  })

  it('a completed movement a document holds follows it; one made by hand, or a draft, does not', () => {
    expect(partyFollowsDocument(detail({ invoiceId: 'i1' }))).toBe(true)
    expect(partyFollowsDocument(detail())).toBe(false)
    expect(partyFollowsDocument(detail({ status: 'draft', invoiceId: 'i1' }))).toBe(false)
  })
})

describe('the page: the partner changed, and its save', () => {
  it('the page holds what it read: whether the partner moves, follows, and the stored one', () => {
    expect(movementStateOf(detail(), BOOKED_EDITOR)).toMatchObject({ status: 'completed', movesParty: true, partyFollows: false, contactId: 'c1' })
    expect(movementStateOf(detail({ invoiceId: 'i1' }), BOOKED_EDITOR)).toMatchObject({ movesParty: false, partyFollows: true })
    expect(movementStateOf(detail({ contactId: undefined }), BOOKED_EDITOR).contactId).toBe('')
  })

  it('changed only when the field names another partner on a movement whose partner moves', () => {
    const state = movementStateOf(detail(), BOOKED_EDITOR)
    expect(partyChanged(state, 'c1')).toBe(false)
    expect(partyChanged(state, 'c2')).toBe(true)
    expect(partyChanged(state, undefined)).toBe(true)
    expect(partyChanged(movementStateOf(detail({ invoiceId: 'i1' }), BOOKED_EDITOR), 'c2')).toBe(false)
    expect(partyChanged(movementStateOf(detail(), READER), 'c2')).toBe(false)
  })

  it('a changed partner puts its save first on the page; nothing else changes, and a list row never offers it', () => {
    const facts = { saved: true, status: 'completed', type: 'adjustment', editsBooked: false }
    expect(movementActionKeys({ ...facts, partyChanged: true }, EDITOR)).toEqual(['party-save', 'print'])
    expect(movementActionKeys(facts, EDITOR)).toEqual(['print'])
    expect(detailActionKeys(detail(), EDITOR)).toEqual(['print'])
    expect(rowActionKeys(detail(), EDITOR)).toEqual([])
    // While the movement is edited and booked again, that edit's save sends the partner with the rest.
    expect(movementActionKeys({ ...facts, partyChanged: true, bookedEditing: true }, EDITOR)).toEqual(['booked-save', 'booked-cancel'])
    expect(MOVEMENT_ACTION_LOOKS['party-save']).toMatchObject({ labelKey: 'warehouse.partyEdit.save', testId: 'movement-party-save', primary: true, save: true })
  })
})

describe('a stored movement restored from Pending Changes reads its state first (#1391)', () => {
  // `?restore=` brought back the fields and read no movement: the page kept `{ status: 'draft' }`, and a restored
  // completed movement offered Save and Save and confirm with a full body.
  const PACKAGES = resolve(import.meta.dir, '../../..')
  const view = readFileSync(join(PACKAGES, 'web/src/modules/inventory/views/MovementFormView.vue'), 'utf8').replace(/\r\n/g, '\n')

  it('the page reads the movement\'s state before it restores, and the read assigns no field of the form', () => {
    const mount = view.slice(view.lastIndexOf('onMounted(async () => {'))
    const reads = mount.indexOf('if (isEdit.value && route.query.restore && !(await fetchItem({ stateOnly: true }))) return')
    expect(reads).toBeGreaterThan(-1)
    expect(reads).toBeLessThan(mount.indexOf('tryRestore()'))
    // The state is taken, and a state-only read returns before the form's fields are assigned.
    const item = view.slice(view.indexOf('async function fetchItem('))
    const stateOnly = item.indexOf('if (opts?.stateOnly) return true')
    expect(item.indexOf('movement.value = movementStateOf(detail, viewer)')).toBeLessThan(stateOnly)
    expect(item.indexOf('bookedLoaded(detail)')).toBeLessThan(stateOnly)
    expect(item.slice(0, stateOnly)).not.toMatch(/form\.value/)
  })

  it('what it reads makes a restored completed movement read-only, its partner alone saved', () => {
    const state = movementStateOf(detail(), BOOKED_EDITOR)
    const facts = { saved: true, status: state.status, type: 'adjustment', editsBooked: false, partyChanged: partyChanged(state, 'c2') }
    expect(movementActionKeys(facts, BOOKED_EDITOR)).toEqual(['party-save', 'print'])
  })
})
