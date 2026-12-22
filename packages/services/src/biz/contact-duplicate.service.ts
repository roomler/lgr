import { Contact } from 'db/models'

/**
 * The contact on file that already holds a new contact's ЕИК or VAT number (#1502; owner, 2026-12-22): one company is
 * one contact. A create asks this first, and an edit that changes a number (#1508) (`contact.controller.ts`), and so does a document import before it makes a
 * contact of its own (`doc-import/matching.ts`).
 */

interface CompanyNumbers {
  taxId?: string | null
  taxNumber?: string | null
  vatNumber?: string | null
}

/** Typed to fill the box ("999999999", "123456789"): it names no company, so two contacts may hold it. */
const PLACEHOLDER = /^(\d)\1+$|^0?123456789\d?$/

const bare = (v: unknown) => String(v ?? '').toUpperCase().replace(/[^\p{L}\p{N}]/gu, '')

/**
 * The numbers a company is known by, in one spelling: "BG 204 856 684" and "204856684" are the same one.
 *
 * - A foreign VAT number keeps its country, and so does the bare number beside it: `DE123456789`, stored with the tax
 *   number `123456789`, is not the Bulgarian company of that ЕИК.
 * - A branch (ЕИК of 13 digits) is known by that alone: its VAT number is its company's.
 */
export function companyNumbers(c: CompanyNumbers): string[] {
  const vat = bare(c.vatNumber)
  const country = /^[A-Z]{2}(?=.*\d)/.exec(vat)?.[0]
  const foreign = country && country !== 'BG' ? country : ''
  const own = [c.taxId, c.taxNumber].map(bare).filter(Boolean)
    .map(n => n.replace(/^BG(?=\d+$)/, ''))
    .map(n => (foreign && !n.startsWith(foreign) ? foreign + n : n))
  const branch = own.filter(n => /^\d{13}$/.test(n))
  const all = branch.length ? branch : [...own, vat.replace(/^BG(?=\d+$)/, '')]
  return [...new Set(all)].filter((n) => {
    const digits = n.replace(/\D/g, '')
    return digits.length >= 5 && !PLACEHOLDER.test(digits)
  })
}

export interface ContactOnFile {
  _id: unknown
  type: string
  companyName?: string
  firstName?: string
  lastName?: string
  taxId?: string
  taxNumber?: string
  vatNumber?: string
  isActive?: boolean
  addresses?: Array<{ street?: string; city?: string; postalCode?: string; country?: string; isDefault?: boolean }>
}

/**
 * The org's contact that holds one of these numbers, with the number: one in use before a deactivated one, then the
 * oldest. An edit gives `had`, the contact as stored: only a number it did not have is asked about, so the contact never
 * finds itself, and one of a pair already on file can still be edited.
 */
export async function contactHoldingNumber(orgId: string, numbers: CompanyNumbers, had?: CompanyNumbers): Promise<{ contact: ContactOnFile; number: string } | null> {
  const before = had ? companyNumbers(had) : []
  const wanted = companyNumbers(numbers).filter(n => !before.includes(n))
  if (!wanted.length) return null
  // Stored as typed ("204 856 684"), so the database is asked for the digits with anything between them, and the rule
  // above decides among what it finds.
  const patterns = wanted.map((n) => {
    const run = (n.match(/\d+/g) ?? []).reduce((longest, r) => (r.length > longest.length ? r : longest), '')
    return new RegExp(run.split('').join('[^0-9]{0,2}'))
  })
  const found = await Contact.find({
    orgId,
    $or: patterns.flatMap(p => [{ taxId: p }, { taxNumber: p }, { vatNumber: p }]),
  }).select('type companyName firstName lastName taxId taxNumber vatNumber isActive addresses').sort({ _id: 1 }).lean<ContactOnFile[]>()
  const holding = found.flatMap((contact) => {
    const number = companyNumbers(contact).find(n => wanted.includes(n))
    return number ? [{ contact, number }] : []
  })
  return holding.find(h => h.contact.isActive !== false) ?? holding[0] ?? null
}
