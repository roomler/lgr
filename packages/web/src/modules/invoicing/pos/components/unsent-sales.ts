import { intlLocale } from 'ui-shared/format'

/** #1553: the hour a sale without a number is told by. */
export const saleTimeOf = (s: { at: string }, locale: string) => new Date(s.at).toLocaleTimeString(intlLocale(locale), { hour: '2-digit', minute: '2-digit' })
