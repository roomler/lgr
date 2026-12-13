/**
 * FR-31.22 (#796, slice B5) — jump to a document by its number: what the lookup answers.
 *
 * `GET /api/org/:orgId/lookup/documents?number=…` (`services/biz/document-lookup.service.ts`) matches the number
 * exactly, then anywhere inside a number (owner, 2026-12-13: the numbers that begin with it first), over the invoices
 * of every type, supplier orders, customer orders, reservations and stock movements, and finds an issued document by
 * the draft number it had. The top bar's field (`ui-shell/components/DocumentJump.vue`) lists the matches as the
 * person types, and Enter opens the one match.
 *
 * Import-pure: the server and the browser read the same shapes.
 */

/**
 * Where a match belongs, which is also the page that opens it. The invoices are four: the sales documents (an invoice,
 * a credit or a debit note), the quotes (a proforma, an offer), the bills (every incoming document) and the till's
 * documents (a cash sale, its storno, a payment's receipt and its storno), each read by its own capability.
 */
export const LOOKUP_FAMILIES = ['sales', 'proforma', 'bill', 'cash', 'supplierOrder', 'customerOrder', 'reservation', 'movement'] as const
export type LookupFamily = (typeof LOOKUP_FAMILIES)[number]

export interface LookupMatch {
  family: LookupFamily
  id: string
  /** The document's number today. */
  number: string
  /** Set when the number asked for is the draft number this issued document had. */
  draftNumber?: string
  /** An invoice's type (`credit_note`, `offer`, …) or a movement's (`receipt`, `transfer`, …). */
  type?: string
  /** A till document's origin (`pos`, `backoffice`, `import`): it decides which page opens it. */
  origin?: string
  status?: string
  /** ISO: an invoice's or an order's issue date, a movement's date, when a reservation was made. */
  date?: string
  contactName?: string
}

export interface LookupAnswer {
  /** The number asked for, trimmed. */
  number: string
  /**
   * The matches are exact (the number, or a draft number). Otherwise they contain it: those that begin with it first,
   * then the rest, each newest first (the match's date, then the higher number).
   */
  exact: boolean
  matches: LookupMatch[]
  /** More documents match than are listed (owner, 2026-12-13: the field asks for more of the number). */
  more: boolean
}

/** At most this many matches are listed (owner, 2026-12-13). */
export const LOOKUP_LIMIT = 10

/** The longest number the field sends: every series of the app is far shorter. */
export const LOOKUP_MAX_LENGTH = 64

/** The number as it is looked up: trimmed, inner spaces kept (a typed number has none, a pasted one may end in one). */
export function lookupNumber(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().slice(0, LOOKUP_MAX_LENGTH) : ''
}

/**
 * The spellings looked for: as typed, and in capitals, since every series the app numbers in is written in capitals
 * (`INV-`, `DRF-`, `SM-`, …) and a person types „inv-2026-7". Each is an exact value of the numbers' indexes, never a
 * case-insensitive scan of them.
 */
export function lookupSpellings(number: string): string[] {
  const upper = number.toUpperCase()
  return upper === number ? [number] : [number, upper]
}

/** The text as itself inside a pattern: a dot is a dot, a bracket a bracket. */
const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A spelling as the start of a number: an anchored, escaped pattern, which an index reads as a range. */
export function prefixPattern(spelling: string): RegExp {
  return new RegExp(`^${literal(spelling)}`)
}

/**
 * The number as a part of one, anywhere, in any case (owner, 2026-12-13). Unanchored, it is no range of an index: the
 * query names the org (and an invoice's side), so the database reads that stretch of the number index and matches the
 * pattern on its keys, fetching only the documents that match (`integration/document-lookup.flow`, its explain).
 */
export function containsPattern(number: string): RegExp {
  return new RegExp(literal(number), 'i')
}

/** Whether a number begins with what was asked, in any case: those come first. */
export function beginsWith(number: string, asked: string): boolean {
  return number.toLowerCase().startsWith(asked.toLowerCase())
}
