/**
 * The request body for saving a contact, built from a contact form's state.
 *
 * PURE — no Vue, no I/O — so it is unit-tested directly
 * (`packages/tests/src/unit/contact-payload.test.ts`). Both contact editors use it: the
 * Contacts page and the "create contact" dialog of the party picker
 * (`ContactAutocompleteWithCreate`: the invoice forms, the cash sale, the goods receipt).
 *
 * It exists because the forms used to post their reactive state as-is, and three ordinary
 * things a person does each came back as a server error naming a schema path:
 *  - leaving the email empty: `''` failed the API's email format check, which users read as
 *    "email is required";
 *  - clearing a number box: `v-model.number` yields `''`, which the API's number type refuses;
 *  - pressing "Add address" / "Add bank account" and leaving the row blank: the model refuses
 *    an address with no street and a bank account with no name or number.
 */
import { cleanContactAliases } from 'config/contact-aliases'

export interface ContactFormAddress {
  _id?: string
  type?: string
  street?: string
  street2?: string
  city?: string
  state?: string
  postalCode?: string
  country?: string
  isDefault?: boolean
}

export interface ContactFormBankDetail {
  _id?: string
  bankName?: string
  accountNumber?: string
  iban?: string
  swift?: string
  currency?: string
  isDefault?: boolean
}

export interface ContactFormState {
  type: string
  companyName?: string
  firstName?: string
  lastName?: string
  email?: string
  phone?: string
  mobile?: string
  website?: string
  taxId?: string
  taxNumber?: string
  vatNumber?: string
  registrationNumber?: string
  notes?: string
  /**
   * The МОЛ, the person legally responsible for the company (FR-25a). A form that has no such field leaves
   * the key out, so an update from it never clears what an import stored.
   */
  representative?: string
  paymentTermsDays?: number | string | null
  isActive?: boolean
  tags?: string[]
  /** The contact's other names („Also known as"). A form that has no such field leaves the key out. */
  aliases?: string[]
  addresses?: ContactFormAddress[]
  bankDetails?: ContactFormBankDetail[]
}

const TEXT_FIELDS = [
  'companyName', 'firstName', 'lastName', 'email', 'phone', 'mobile', 'website',
  'taxId', 'taxNumber', 'vatNumber', 'registrationNumber', 'notes', 'representative',
] as const

/**
 * The API's own email check (Elysia's `format: 'email'`), so the form refuses exactly what the
 * server would and nothing more.
 */
const EMAIL_RE = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i

/** Empty is valid — the email is optional; anything typed must be an address the API accepts. */
export function isValidOptionalEmail(v: unknown): boolean {
  const s = typeof v === 'string' ? v.trim() : ''
  return !s || EMAIL_RE.test(s)
}

function text(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v)
}

/** `''` / null / not-a-number → undefined (the field is left out); anything else → a number. */
function toNumber(v: unknown): number | undefined {
  if (v === '' || v == null) return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

function cleanAddresses(list: ContactFormAddress[]): ContactFormAddress[] {
  const out: ContactFormAddress[] = []
  for (const a of list) {
    const street = text(a.street)
    const rest = {
      street2: text(a.street2),
      city: text(a.city),
      state: text(a.state),
      postalCode: text(a.postalCode),
      country: text(a.country),
    }
    // A row added and never filled in is not an address — drop it instead of failing the save.
    if (!street && !Object.values(rest).some(Boolean)) continue
    const addr: ContactFormAddress = { type: a.type || 'billing', street, isDefault: !!a.isDefault }
    if (a._id) addr._id = a._id
    // Empty optional parts are left out; an empty country lets the model's default (BG) apply.
    for (const [k, v] of Object.entries(rest)) if (v) (addr as any)[k] = v
    out.push(addr)
  }
  return out
}

function cleanBankDetails(list: ContactFormBankDetail[]): ContactFormBankDetail[] {
  const out: ContactFormBankDetail[] = []
  for (const b of list) {
    const bank = {
      bankName: text(b.bankName),
      accountNumber: text(b.accountNumber),
      iban: text(b.iban),
      swift: text(b.swift),
    }
    if (!Object.values(bank).some(Boolean)) continue
    const row: ContactFormBankDetail = {
      bankName: bank.bankName,
      accountNumber: bank.accountNumber,
      currency: text(b.currency) || 'EUR',
      isDefault: !!b.isDefault,
    }
    if (b._id) row._id = b._id
    if (bank.iban) row.iban = bank.iban
    if (bank.swift) row.swift = bank.swift
    out.push(row)
  }
  return out
}

/** A row of the dialog's address editor (`AddressBankEditor`): every box it shows holds a string. */
export type ContactDialogAddress = {
  _id?: string
  type: string
  street: string
  street2?: string
  city: string
  state?: string
  postalCode: string
  country: string
  isDefault: boolean
}

/** A row of the dialog's bank editor. */
export type ContactDialogBankDetail = {
  _id?: string
  bankName: string
  accountNumber: string
  iban: string
  swift: string
  currency: string
  isDefault: boolean
}

/** What the party picker's contact dialog shows (`ContactDialog`): the fields of a contact it creates or edits. */
export interface ContactDialogForm extends ContactFormState {
  companyName: string
  firstName: string
  lastName: string
  email: string
  phone: string
  mobile: string
  taxId: string
  taxNumber: string
  vatNumber: string
  website: string
  addresses: ContactDialogAddress[]
  bankDetails: ContactDialogBankDetail[]
}

/**
 * The dialog's state: empty, of `type`, to create a contact; the stored contact, to edit it (owner, 2026-12-13: the
 * party is edited from every document). Only the fields the dialog shows, its rows copied: an update built from it
 * (`buildContactPayload(…, 'update')`) names no other field, so what the dialog does not show (the notes, the МОЛ,
 * the other names, the tags, the payment terms, whether it is active) stays as stored.
 */
export function contactDialogForm(contact?: Partial<ContactFormState> | null, type = 'customer'): ContactDialogForm {
  const c = contact ?? {}
  return {
    companyName: c.companyName || '',
    type: c.type || type,
    firstName: c.firstName || '',
    lastName: c.lastName || '',
    email: c.email || '',
    phone: c.phone || '',
    mobile: c.mobile || '',
    taxId: c.taxId || '',
    taxNumber: c.taxNumber || '',
    vatNumber: c.vatNumber || '',
    website: c.website || '',
    // A box the stored row leaves out is an empty one here; the save leaves an empty one out again.
    addresses: (c.addresses ?? []).map(a => ({
      ...a,
      type: a.type || 'billing',
      street: a.street || '',
      city: a.city || '',
      postalCode: a.postalCode || '',
      country: a.country || '',
      isDefault: !!a.isDefault,
    })),
    bankDetails: (c.bankDetails ?? []).map(b => ({
      ...b,
      bankName: b.bankName || '',
      accountNumber: b.accountNumber || '',
      iban: b.iban || '',
      swift: b.swift || '',
      currency: b.currency || 'EUR',
      isDefault: !!b.isDefault,
    })),
  }
}

/**
 * `create` leaves out every text field left empty. `update` sends `''`, so that clearing a box
 * on an existing contact actually clears the stored value.
 */
export function buildContactPayload(form: ContactFormState, mode: 'create' | 'update'): Record<string, any> {
  const out: Record<string, any> = { type: form.type }
  for (const k of TEXT_FIELDS) {
    if (!(k in form)) continue
    const v = text(form[k])
    if (!v && mode === 'create') continue
    out[k] = v
  }
  const days = toNumber(form.paymentTermsDays)
  if (days !== undefined) out.paymentTermsDays = days
  if (typeof form.isActive === 'boolean') out.isActive = form.isActive
  if (Array.isArray(form.tags)) out.tags = form.tags
  // The other names as the API will store them. `create` leaves an empty list out, like every empty field;
  // `update` sends it, so that removing the last one clears what is stored.
  if (Array.isArray(form.aliases)) {
    const aliases = cleanContactAliases(form.aliases, form.companyName)
    if (aliases.length || mode === 'update') out.aliases = aliases
  }
  if (Array.isArray(form.addresses)) out.addresses = cleanAddresses(form.addresses)
  if (Array.isArray(form.bankDetails)) out.bankDetails = cleanBankDetails(form.bankDetails)
  return out
}
