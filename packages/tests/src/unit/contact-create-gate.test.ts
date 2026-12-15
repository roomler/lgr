import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Every document form can make a new contact from its party picker: the last entry of the dropdown, and the button
 * beside the select. Both need `contacts.create`, the capability the Contacts page's own New button asks (FR-27.7's
 * `v-cap`). A role may write documents and not contacts, and the server refuses its save (`writes('contacts')`), so
 * the dialog is not offered to it.
 *
 * Read from the source: these are components, which `access-read-only.test.ts` (views only) does not scan, and nothing
 * here mounts a Vue tree.
 */
const ROOT = join(import.meta.dir, '..', '..', '..', '..')
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8')
const GATE = `v-cap="'contacts.create'"`

describe('a new contact from a document form needs contacts.create', () => {
  it("the dropdown's create entry sits inside the gate", () => {
    const src = read('packages/ui-shared/src/components/ContactAutocompleteWithCreate.vue')
    const slot = src.match(/<template #append-item>([\s\S]*?)<\/template>/)?.[1] ?? ''
    expect(slot).toContain('openCreateDialog')
    expect(slot).toContain(GATE)
    expect(slot.indexOf(GATE)).toBeLessThan(slot.indexOf('openCreateDialog'))
  })

  it("the banner's button carries the same gate", () => {
    const src = read('packages/web/src/modules/invoicing/components/document-form/DocumentForm.vue')
    const button = src.match(/<v-btn\b(?:(?!<v-btn\b|\/>)[\s\S])*data-testid="create-contact-btn"(?:(?!\/>)[\s\S])*\/>/)?.[0] ?? ''
    expect(button).toContain('openCreateDialog')
    expect(button).toContain(GATE)
  })
})

/**
 * Owner, 2026-12-13: the party of every financial document is edited from the document, in the picker's own dialog
 * (`ContactDialog`). The button needs `contacts.edit` (the Contacts page's Save asks it of an edit) and a chosen
 * contact. The document forms open the picker's dialog (`openEditDialog`), right of „Create New Contact"; the stock
 * movement, the orders and a reservation's client open it through `ContactEditButton`.
 */
describe('the party is edited from the document by a person with contacts.edit', () => {
  const EDIT_GATE = `v-cap="'contacts.edit'"`
  const button = (src: string) => src.match(/<v-btn\b(?:(?!<v-btn\b|\/>)[\s\S])*data-testid="edit-contact-btn"(?:(?!\/>)[\s\S])*\/>/)?.[0] ?? ''

  it('ContactEditButton carries the gate, shows only for a chosen contact, and opens the shared dialog to edit', () => {
    const src = read('packages/ui-shared/src/components/ContactEditButton.vue')
    expect(button(src)).toContain(EDIT_GATE)
    expect(button(src)).toContain('v-if="contactId"')
    expect(src).toContain('<ContactDialog')
    expect(src).toContain('openEdit(props.contactId)')
  })

  it('the picker opens the same dialog to edit as to create', () => {
    const src = read('packages/ui-shared/src/components/ContactAutocompleteWithCreate.vue')
    expect(src).toContain('<ContactDialog')
    expect(src).toContain('openEdit(props.modelValue)')
    // #1263: and marks itself required when an issue finds no party.
    expect(src).toContain('defineExpose({ openCreateDialog, openEditDialog, markRequired })')
  })

  for (const [form, path, held] of [
    ['the document forms (INV, BILL, CRS, PRF, OFR, the notes)', 'packages/web/src/modules/invoicing/components/document-form/DocumentForm.vue', 'form.contactId'],
  ] as const) {
    it(`${form}: gated, for a chosen contact, in the picker's own dialog`, () => {
      const b = button(read(path))
      expect(b).toContain(EDIT_GATE)
      expect(b).toContain(`v-if="${held}"`)
      expect(b).toContain('openEditDialog()')
    })
  }

  it('the document forms put it right of „Create New Contact"', () => {
    const src = read('packages/web/src/modules/invoicing/components/document-form/DocumentForm.vue')
    expect(src.indexOf('data-testid="create-contact-btn"')).toBeGreaterThan(-1)
    expect(src.indexOf('data-testid="edit-contact-btn"')).toBeGreaterThan(src.indexOf('data-testid="create-contact-btn"'))
  })

  for (const [form, path, held] of [
    ['the stock movement (SM): its partner', 'packages/web/src/modules/inventory/views/MovementFormView.vue', 'form.contactId'],
    ['the supplier order (ORDO): each supplier', 'packages/web/src/modules/invoicing/views/OrderFormView.vue', 'group.supplierId'],
    ['the supplier order (ORDO): a reservation\'s client in the tree', 'packages/web/src/modules/invoicing/views/OrderFormView.vue', 'draft.contactId'],
    ['the customer order (ORDI): its customer', 'packages/web/src/modules/invoicing/views/InternalOrderFormView.vue', 'form.contactId'],
    ['a reservation\'s client changed on the supplier order (RES)', 'packages/web/src/modules/invoicing/components/order-form/ClientChangeDialog.vue', 'state.contactId'],
    ['a new reservation\'s client (RES)', 'packages/web/src/modules/invoicing/components/ReservationCreateDialog.vue', 'contactId'],
  ] as const) {
    it(`${form}: ContactEditButton on the contact the field holds`, () => {
      expect(read(path)).toContain(`<ContactEditButton :contact-id="${held}"`)
    })
  }
})
