/**
 * #1801: what an entry of the Pending Changes panel is known by. Two of a kind stand side by side there, so each form
 * names its own by what the person knows it by (`getPreviewFields`: the party, the first article), and the panel adds
 * the time. Pure, for the panel, the leave dialog and `unit/kept-preview.test.ts`.
 */
import type { PendingChangeEntry } from '../stores/pending-changes.types'
import { formatDate } from '../format/format'

type NamedLine = { description?: unknown; productName?: unknown }

/** The first line that names something, and how many more do: „Болт М8 +2". '' when no line does. */
export function firstLineText(lines: readonly NamedLine[] | undefined): string {
  const named = (lines ?? []).map((l) => String(l.productName || l.description || '').trim()).filter(Boolean)
  return named.length > 1 ? `${named[0]} +${named.length - 1}` : named[0] ?? ''
}

/** What the entry is known by, in one line: at most three of its values, a day written as the person's language writes it. */
export function keptName(entry: Pick<PendingChangeEntry, 'previewFields'>): string {
  return entry.previewFields
    .map((f) => String(f.value ?? '').trim())
    .filter(Boolean)
    .slice(0, 3)
    .map((v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? formatDate(v) : v))
    .join(' · ')
}

/** When it was kept: the hour and minute, after the day when that is not today. */
export function keptAt(entry: Pick<PendingChangeEntry, 'capturedAt'>, now: Date = new Date()): string {
  const at = formatDate(entry.capturedAt, { time: true })
  return at.startsWith(formatDate(now)) ? at.slice(-5) : at
}

/** The catalogue's word for the entry's kind („Изходяща фактура"), by its form's `entityType`. */
export const keptKindKey = (entry: Pick<PendingChangeEntry, 'entityType'>): string => `pendingChanges.kinds.${entry.entityType}`
