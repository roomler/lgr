/** #1763: a delivery entered by hand that a paper may be (`doc-import/types.ts#HandDelivery`), and what the person says of each. */
export interface HandDelivery { id: string; number: string; date: string; supplier: string | null; warehouse: string | null; quantity: number; articles: number; draft?: boolean }
export type HandAnswers = Record<string, 'same' | 'another'>

/** One of them is this paper's delivery, or none is: nothing is left open. */
export const handAnswered = (hand: HandDelivery[] | undefined, answers: HandAnswers | undefined): boolean =>
  !hand?.length || hand.some(h => answers?.[h.id] === 'same') || hand.every(h => answers?.[h.id] === 'another')

/** Said to be this one, no other of them is. */
export const answerHand = (answers: HandAnswers | undefined, id: string, says: 'same' | 'another'): HandAnswers =>
  ({ ...(says === 'same' ? Object.fromEntries(Object.entries(answers ?? {}).filter(([, a]) => a !== 'same')) : answers), [id]: says })
