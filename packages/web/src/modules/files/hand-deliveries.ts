/** #1763: a delivery entered by hand that a paper may be (`doc-import/types.ts#HandDelivery`), and what the person says of each. */
export interface HandDelivery { id: string; number: string; date: string; supplier: string | null; warehouse: string | null; quantity: number; articles: number; draft?: boolean }
export type HandAnswers = Record<string, 'same' | 'another'>

/** One of them is this paper's delivery, or none is. Another one left open is asked about in the plan, where the paper says more than the first (#1770). */
export const handAnswered = (hand: HandDelivery[] | undefined, answers: HandAnswers | undefined): boolean =>
  !hand?.length || hand.some(h => answers?.[h.id] === 'same') || hand.every(h => answers?.[h.id] === 'another')

/** Each has its own answer: a delivery may have come in parts, and then several are this one (#1770). */
export const answerHand = (answers: HandAnswers | undefined, id: string, says: 'same' | 'another'): HandAnswers => ({ ...answers, [id]: says })

/** How much the paper says came, as it would be booked; undefined where that is not read. */
export function paperQuantity(mapped: { lines?: { quantity?: unknown }[] } | null | undefined): number | undefined {
  const all = (mapped?.lines ?? []).map(l => (l.quantity == null ? NaN : Number(l.quantity)))
  return all.length && all.every(Number.isFinite) ? +all.reduce((s, q) => s + q, 0).toFixed(6) : undefined
}

/**
 * #1770: the parts of it that are in stock, where there is more than one, and how much they are together: one press says that they are
 * this delivery. ⚠ Not where they are more than the paper: one of them is another delivery then, and the person says which.
 */
export function handTogether(hand: HandDelivery[] | undefined, paper?: number): { quantity: number; answers: HandAnswers } | null {
  const parts = (hand ?? []).filter(h => !h.draft)
  const quantity = +parts.reduce((s, h) => s + h.quantity, 0).toFixed(6)
  return parts.length < 2 || quantity > (paper ?? Infinity) ? null : { quantity, answers: Object.fromEntries(parts.map(h => [h.id, 'same' as const])) }
}

/** What the import of one document takes along of the answers. */
export function handBody(answers: HandAnswers | undefined): { same?: string[]; another?: string[] } {
  const said = (what: 'same' | 'another') => Object.entries(answers ?? {}).filter(([, a]) => a === what).map(([id]) => id)
  const same = said('same'), another = said('another')
  return { ...(same.length ? { same } : {}), ...(another.length ? { another } : {}) }
}
