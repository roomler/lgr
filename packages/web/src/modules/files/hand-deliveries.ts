/** #1763: a delivery entered by hand that a paper may be (`doc-import/types.ts#HandDelivery`), and what the person says of each. */
export interface HandDelivery { id: string; number: string; date: string; supplier: string | null; warehouse: string | null; quantity: number; articles: number; draft?: boolean }
export type HandAnswers = Record<string, 'same' | 'another'>

/** One of them is this paper's delivery, or none is. Another one left open is asked about in the plan, where the paper says more than the first (#1770). */
export const handAnswered = (hand: HandDelivery[] | undefined, answers: HandAnswers | undefined): boolean =>
  !hand?.length || hand.some(h => answers?.[h.id] === 'same') || hand.every(h => answers?.[h.id] === 'another')

/** Each has its own answer: a delivery may have come in parts, and then several are this one (#1770). */
export const answerHand = (answers: HandAnswers | undefined, id: string, says: 'same' | 'another'): HandAnswers => ({ ...answers, [id]: says })

/** #1770: the parts of it that are in stock, where there is more than one, and how much they are together: one press says that they are this delivery. */
export function handTogether(hand: HandDelivery[] | undefined): { quantity: number; answers: HandAnswers } | null {
  const parts = (hand ?? []).filter(h => !h.draft)
  return parts.length < 2 ? null : { quantity: +parts.reduce((s, h) => s + h.quantity, 0).toFixed(6), answers: Object.fromEntries(parts.map(h => [h.id, 'same' as const])) }
}

/** What the import of one document takes along of the answers. */
export function handBody(answers: HandAnswers | undefined): { same?: string[]; another?: string[] } {
  const said = (what: 'same' | 'another') => Object.entries(answers ?? {}).filter(([, a]) => a === what).map(([id]) => id)
  const same = said('same'), another = said('another')
  return { ...(same.length ? { same } : {}), ...(another.length ? { another } : {}) }
}
