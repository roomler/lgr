/**
 * The words a report's Excel and PDF head a column with where they are not the screen's (owner, 2026-12-10): the unit
 * and the quantity columns print abbreviated in every export, in every language („Мяр." / „Кол.", „UoM" / „Qty",
 * „ME" / „Mge.", „Мер." / „Кол."), and so does a heading that spells the quantity out as a word of its own beside
 * another („Мин. количество" → „Мин. кол.", „Menge Soll" → „Mge. Soll"). The runner's table on screen keeps the
 * screen's words.
 *
 * Keyed by the column's `labelKey` (the registry's, `services/src/biz/report-registry.ts` and `reports/*.report.ts`),
 * so every report whose column carries one of these keys, a new one included, prints the short word. The registry
 * names a column by i18n key and only the UI resolves it, which is why the file's words are chosen here.
 */
export const EXPORT_HEADING_KEYS: ReadonlyMap<string, string> = new Map([
  ['reports.columns.unit', 'export.heading.unit'],
  ['reports.columns.quantity', 'export.heading.quantity'],
  ['reports.columns.minStock', 'export.heading.minStock'],
  ['reports.accountingBooks.columns.turnoverDebitQuantity', 'export.heading.debitQuantity'],
  ['reports.accountingBooks.columns.turnoverCreditQuantity', 'export.heading.creditQuantity'],
])

/** The i18n key a column is headed with in the exported file: its export heading, else its screen label. */
export function exportHeadingKey(labelKey: string): string {
  return EXPORT_HEADING_KEYS.get(labelKey) ?? labelKey
}
