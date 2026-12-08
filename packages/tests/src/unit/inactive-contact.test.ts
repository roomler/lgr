import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CONTACT_INACTIVE,
  canChooseContact,
  inactiveContactItemProps,
  inactiveContactRefusalText,
  isInactiveContact,
} from 'ui-shared/composables/inactive-contact'
import { STOCK_REFUSAL_CODES, stockRefusalMessage } from 'ui-shared/composables/stock-refusals'
import { reservationErrorMessage } from '../../../web/src/modules/invoicing/composables/reservation-errors'

/**
 * Owner, 2026-12-08: a deleted (deactivated) contact is listed in every picker marked „Inactive" and cannot be chosen,
 * except the one a field already holds (`ui-shared/composables/inactive-contact.ts`). The server's refusal of one reads
 * in the staff's language wherever it lands.
 */

const PACKAGES = join(import.meta.dir, '..', '..', '..')
const read = (path: string) => readFileSync(join(PACKAGES, path), 'utf8')
const t = (key: string, params?: Record<string, unknown>) => `${key}${params ? JSON.stringify(params) : ''}`
const refusal = (data: Record<string, unknown>) => ({ response: { status: 422, data } })

const SAMSARA = { _id: '6a0000000000000000000001', companyName: 'САМСАРА ООД', isActive: false }
const ACTIVE = { _id: '6a0000000000000000000002', companyName: 'Друг ЕООД', isActive: true }
const OLD_ROW = { _id: '6a0000000000000000000003', companyName: 'Стар ред ООД' }

describe('a deactivated contact in a picker', () => {
  it('is the one whose isActive is false: a row without the field is active', () => {
    expect(isInactiveContact(SAMSARA)).toBe(true)
    expect(isInactiveContact(ACTIVE)).toBe(false)
    expect(isInactiveContact(OLD_ROW)).toBe(false)
    expect([null, undefined, '', SAMSARA._id].map(isInactiveContact)).toEqual([false, false, false, false])
  })

  it('cannot be chosen, unless the field already holds it (by id, or as a contact)', () => {
    expect(canChooseContact(ACTIVE)).toBe(true)
    expect(canChooseContact(OLD_ROW, [])).toBe(true)
    expect(canChooseContact(SAMSARA)).toBe(false)
    expect(canChooseContact(SAMSARA, [null, undefined, '', ACTIVE._id])).toBe(false)
    expect(canChooseContact(SAMSARA, [SAMSARA._id])).toBe(true)
    expect(canChooseContact(SAMSARA, [{ _id: SAMSARA._id }])).toBe(true)
    expect(canChooseContact(SAMSARA, [{ id: SAMSARA._id }])).toBe(true)
    // A row without an id is nobody's: never chosen by an empty match.
    expect(canChooseContact({ isActive: false }, ['', null])).toBe(false)
  })

  it('is marked „Inactive" in the error colour and disabled; an active one keeps Vuetify\'s own props', () => {
    let held: unknown[] = []
    let label = 'Inactive'
    const props = inactiveContactItemProps(() => label, () => held)
    expect(props(ACTIVE)).toBeUndefined()
    expect(props(OLD_ROW)).toBeUndefined()
    expect(props(SAMSARA)).toEqual({ subtitle: 'Inactive', baseColor: 'error', disabled: true, 'data-inactive': 'true' })
    // Both are read when the list is drawn: the field's value as it is then, the label in the language of the moment.
    held = [SAMSARA._id]
    label = 'Неактивен'
    expect(props(SAMSARA)).toEqual({ subtitle: 'Неактивен', baseColor: 'error', disabled: false, 'data-inactive': 'true' })
  })

  it('a field that names a contact without making it a party (an analytic\'s link) marks it and lets it be chosen', () => {
    const props = inactiveContactItemProps(() => 'Inactive', () => [], { markOnly: true })
    expect(props(SAMSARA)).toMatchObject({ subtitle: 'Inactive', baseColor: 'error', disabled: false })
    expect(props(ACTIVE)).toBeUndefined()
  })
})

describe('the server\'s refusal of a deactivated contact', () => {
  const body = { code: 'contact_inactive', message: 'САМСАРА ООД is deactivated: …', name: 'САМСАРА ООД', contactIds: [SAMSARA._id] }

  it('is one code, on both sides and in the document form\'s list', () => {
    expect(CONTACT_INACTIVE).toBe('contact_inactive')
    expect(read('services/src/biz/inactive-contact.ts')).toContain(`export const CONTACT_INACTIVE = '${CONTACT_INACTIVE}'`)
    expect(STOCK_REFUSAL_CODES as readonly string[]).toContain(CONTACT_INACTIVE)
  })

  it('reads as one sentence naming the contact: in the document form, in the dialogs, in the order screens', () => {
    const said = `warehouse.refusals.contact_inactive${JSON.stringify(body)}`
    expect(inactiveContactRefusalText(refusal(body), t)).toBe(said)
    expect(stockRefusalMessage(refusal(body), t)).toBe(said)
    expect(reservationErrorMessage(refusal(body), t)).toBe(said)
  })

  it('leaves any other answer to the caller', () => {
    expect(inactiveContactRefusalText(refusal({ code: 'contact_not_found', message: 'Customer not found' }), t)).toBeNull()
    expect(inactiveContactRefusalText(refusal({ message: 'x' }), t)).toBeNull()
    expect(inactiveContactRefusalText(new Error('Network Error'), t)).toBeNull()
    expect(inactiveContactRefusalText(null, t)).toBeNull()
  })

  it('names the contact in all four languages, each in its own words', () => {
    const texts = ['en', 'bg', 'de', 'mk'].map((l) => JSON.parse(read(`ui-shared/src/locales/${l}.json`)).warehouse.refusals.contact_inactive)
    for (const text of texts) expect(text).toContain('{name}')
    expect(new Set(texts).size).toBe(4)
    // A vue-i18n message with a pipe is a plural: the sentence would be cut at it.
    for (const text of texts) expect(text).not.toContain('|')
  })
})
