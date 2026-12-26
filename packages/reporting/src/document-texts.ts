import { AMOUNT_IN_WORDS_RE } from './invoice-doc.i18n.js'

/** Longest print note a document prints; beyond this it would crowd the parties band. The model caps it the same. */
export const HEADER_NOTE_MAX = 300

/**
 * What a document says in words beside its figures, as its PDF (`pdf/invoice.pdf.ts`) and its sheet
 * (`excel/invoicing-single.excel.ts`) print it: one reading, so the two files never say different things.
 *
 * Owner, 2026-12-15 (#1253): the print note, the terms and the reason print whenever they hold text, on every document
 * that has a PDF or an Excel, and the sheet prints the notes too. A text of whitespace only is no text: it prints
 * nothing, not even its label.
 */
export interface DocumentTexts {
  /** „Словом : …" without its tax-base tail: printed beside the totals. */
  words: string
  /** The print note: under the title and the number block. */
  printNote: string
  /** A credit or debit note's „Основание" (its form's Reason), without the „Словом" line its form writes there. */
  reason: string
  /** The notes, without the „Словом" line. */
  notes: string
  terms: string
}

const textOf = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/**
 * Split the notes into the amount-in-words line ("Словом : …") and everything else. The
 * printed form shows the words beside the totals and any remaining note underneath, and the
 * ", Данъчна основа X.XX €" tail is dropped because the totals block already states it.
 *
 * The tail is cut structurally — at the first comma after the label — rather than by matching
 * its wording: the line is written in whatever language the user's UI was in when the document
 * was saved, which need not be the language it is printed in, and the two vocabularies differ
 * anyway ("Tax base" when written vs "Taxable amount" on the form). Spelled amounts carry no
 * comma of their own in any supported language, so the first one always opens the tail.
 *
 * ⚠ A line with NO comma is PlusMinus's, imported verbatim before 2026-10-13: "Словом :
 * деветнадесет евро и 76 цента Данъчна основа 16.47 €". For that one only, the tail is found by
 * its label followed by a figure, or it prints beside the totals that already state it.
 */
const TAX_BASE_TAIL = /\s+(Данъчна основа|Даночна основа|Tax base|Taxable amount|Steuerbasis)\s*:?\s*-?\d/i

export function splitNotes(notes: string | undefined): { words: string; rest: string } {
  if (!notes) return { words: '', rest: '' }
  const lines = String(notes).split('\n')
  const idx = lines.findIndex(l => AMOUNT_IN_WORDS_RE.test(l))
  if (idx === -1) return { words: '', rest: notes.trim() }
  let words = lines[idx].trim()
  const tail = words.indexOf(',')
  // Only a tail that states a figure is the tax-base cross-check; anything else is prose.
  if (tail !== -1 && /\d/.test(words.slice(tail))) words = words.slice(0, tail).trimEnd()
  else {
    const m = TAX_BASE_TAIL.exec(words)
    if (m) words = words.slice(0, m.index).trimEnd()
  }
  const rest = lines.filter((_, i) => i !== idx).join('\n').trim()
  return { words, rest }
}

/** A supplier order's notes and terms, as both its sheets print them (`order-sheet.pdf.ts`, `order-sheet.excel.ts`). */
export function orderTexts(order: { notes?: unknown; terms?: unknown }): { notes: string; terms: string } {
  return { notes: textOf(order.notes), terms: textOf(order.terms) }
}

/**
 * The document's texts. `printNote` is this print's own when the request supplies one (the PDF route keeps it for the
 * next print); unset, the document's stored one prints.
 *
 * „Словом" comes from the notes, where an invoice's form writes it. A credit or debit note's form binds its Reason box
 * in place of the notes and writes it there (`notesFieldModel: 'reason'`), so a note's words come from its reason, and
 * the reason prints without them.
 */
export function documentTexts(
  doc: { notes?: unknown; reason?: unknown; terms?: unknown; printNote?: unknown },
  printNote?: string,
): DocumentTexts {
  const notes = splitNotes(textOf(doc.notes))
  const reason = splitNotes(textOf(doc.reason))
  return {
    words: notes.words || reason.words,
    printNote: textOf(printNote ?? doc.printNote).slice(0, HEADER_NOTE_MAX),
    reason: reason.rest,
    notes: notes.rest,
    terms: textOf(doc.terms),
  }
}
