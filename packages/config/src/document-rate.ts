/**
 * One unit of a document's currency in the org's, by the document's own rate. ⚠ The rate counts only where the two currencies
 * differ (#1587): imports stored the lev's 1.95583 beside documents in euro, in orgs whose books are in euro. A document that
 * names no currency is in the org's.
 *
 * The one rule, for what posts or adds up a document and for what makes a new one of it (a note, a copy, a cash sale's
 * invoice, a payment's receipt). Import-pure: the services and the web app read it.
 */
export function documentRate(doc: { currency?: string; exchangeRate?: number }, baseCurrency: string | undefined): number {
  const base = (baseCurrency || 'EUR').toUpperCase()
  return (doc.currency || base).toUpperCase() === base ? 1 : Number(doc.exchangeRate) || 1
}
