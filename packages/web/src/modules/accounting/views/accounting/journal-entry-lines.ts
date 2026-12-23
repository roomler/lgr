/**
 * The journal entry form's lines (#1535). The form shows an account, words and two amounts; a line has more (its currency
 * and rate, the partner it is on), and a save replaces the entry's lines whole. So each keeps what it had: until this, a
 * held entry of 111.18 USD at 0.8571 corrected here was saved, and posted, as 111.18 EUR.
 */
export interface EntryFormLine {
  accountId: string
  description: string
  debit: number
  credit: number
  currency?: string
  exchangeRate?: number
  contactId?: string
  tags?: string[]
}

type StoredLine = Partial<Record<keyof EntryFormLine, unknown>>

const kept = (l: StoredLine) => ({
  ...(l.currency ? { currency: String(l.currency) } : {}),
  ...(typeof l.exchangeRate === 'number' ? { exchangeRate: l.exchangeRate } : {}),
  ...(l.contactId ? { contactId: String(l.contactId) } : {}),
  ...(Array.isArray(l.tags) && l.tags.length ? { tags: l.tags.map(String) } : {}),
})

export const formLineOf = (l: StoredLine): EntryFormLine => ({
  accountId: String(l.accountId || ''),
  description: String(l.description || ''),
  debit: Number(l.debit) || 0,
  credit: Number(l.credit) || 0,
  ...kept(l),
})

/** What a save sends of a line. Its base amounts are the server's, from the amounts and the rate. */
export const linePayloadOf = (l: EntryFormLine) => ({ accountId: l.accountId, description: l.description, debit: l.debit, credit: l.credit, ...kept(l) })

/** The currencies and rates the lines are in, each once. */
const moneys = (lines: readonly EntryFormLine[]) => new Set(lines.map(l => `${l.currency || 'EUR'} ${l.exchangeRate ?? 1}`))

/** A new line: in the entry's currency, at its rate, where its lines agree on one. */
export function blankLine(lines: readonly EntryFormLine[]): EntryFormLine {
  const { currency, exchangeRate } = moneys(lines).size === 1 ? lines[0]! : {}
  return { accountId: '', description: '', debit: 0, credit: 0, ...kept({ currency, exchangeRate }) }
}

/** The two sides: in the lines' currency, or in the base one where they name several, as the server compares them. */
export function totalsOf(lines: readonly EntryFormLine[], base: string): { debit: number; credit: number; currency: string } {
  const named = new Set(lines.map(l => l.currency).filter(Boolean))
  const mixed = new Set(lines.map(l => l.currency || 'EUR')).size > 1
  const sum = (side: 'debit' | 'credit') =>
    lines.reduce((s, l) => s + (mixed ? Math.round((l[side] || 0) * (l.exchangeRate ?? 1) * 100) / 100 : l[side] || 0), 0)
  return { debit: sum('debit'), credit: sum('credit'), currency: !mixed && named.size === 1 ? [...named][0]! : base }
}
