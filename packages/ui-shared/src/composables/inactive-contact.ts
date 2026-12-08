/**
 * A deactivated contact in a picker. Deleting a contact on the Contacts page only deactivates it (`isActive: false`),
 * and every picker still offered it: regal-pz deleted „САМСАРА ООД" on 2026-12-08 and could still choose it on
 * invoices, proformas and notes.
 *
 * Now a picker lists it, so a search for it says why it cannot be had, marks it inactive in the error colour, and lets
 * nothing choose it, except the contact the field already holds: a document keeps the party it was made out to,
 * whatever became of the contact since. The server refuses the rest (`services/biz/inactive-contact.ts`, the
 * `contact_inactive` refusal). Filters (a report's, a ledger's) are no choice of a party and stay as they were.
 *
 * Import-pure: the components and `unit/inactive-contact.test.ts` read the same rules.
 */

/** The code the server refuses a deactivated party with (`services/biz/inactive-contact.ts`). */
export const CONTACT_INACTIVE = 'contact_inactive'

/** Whether a contact is deactivated. A contact without the field is active: older rows may lack it. */
export function isInactiveContact(c: unknown): boolean {
  return !!c && typeof c === 'object' && (c as { isActive?: unknown }).isActive === false
}

/** A contact's id, or an id as given: what a field holds and what a row carries compare as strings. */
function idOf(v: unknown): string {
  if (v && typeof v === 'object') {
    const o = v as { _id?: unknown; id?: unknown }
    return o._id != null ? String(o._id) : o.id != null ? String(o.id) : ''
  }
  return v == null ? '' : String(v)
}

/**
 * Whether a picker may choose `c`: an active contact always, a deactivated one only when it is among `held` (the
 * field's value, the stored document's party).
 */
export function canChooseContact(c: unknown, held: Iterable<unknown> = []): boolean {
  if (!isInactiveContact(c)) return true
  const id = idOf(c)
  if (!id) return false
  for (const h of held) if (idOf(h) === id) return true
  return false
}

type Translate = (key: string, params?: Record<string, unknown>) => string

/**
 * The server's `contact_inactive` refusal in the reader's language (`warehouse.refusals.contact_inactive`, naming the
 * contacts), or null for any other answer. The document form says it through `stockRefusalMessage`, which lists the
 * code; the dialogs that say a refusal their own way ask this first.
 */
export function inactiveContactRefusalText(e: unknown, t: Translate): string | null {
  const body = (e as { response?: { data?: { code?: unknown } & Record<string, unknown> } } | null)?.response?.data
  return body?.code === CONTACT_INACTIVE ? t('warehouse.refusals.contact_inactive', body) : null
}

/**
 * A contact picker's `item-props` (Vuetify `v-autocomplete` / `v-select`): a deactivated contact reads `label`
 * („Inactive", translated) under its name in the error colour, and is disabled, which Vuetify's list, keyboard and
 * auto-select all honour, unless it is among `held`. Every other contact keeps Vuetify's own props. A held one stays
 * enabled, which also keeps its chip in a `multiple` field closable: Vuetify disables the chip of a disabled item.
 *
 * `markOnly`: a field that names a contact without making it a party to anything new (an accounting analytic's link,
 * which the books of a former customer need) marks a deactivated one and lets it be chosen.
 */
export function inactiveContactItemProps(label: () => string, held: () => Iterable<unknown>, opts: { markOnly?: boolean } = {}) {
  return (item: unknown): Record<string, unknown> | undefined => {
    if (!isInactiveContact(item)) return undefined
    return {
      subtitle: label(),
      baseColor: 'error',
      disabled: !opts.markOnly && !canChooseContact(item, held()),
      'data-inactive': 'true',
    }
  }
}
