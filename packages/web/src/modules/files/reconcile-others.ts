/** #1713: what a plan of a changed delivery says of the other movements of its number (`doc-reconcile.service.ts#OtherMovement`). */
export type Whose = 'mine' | 'theirs' | null
export interface OtherMovement { id: string; number: string; date: string; supplier: string | null; quantity: number; articles: number; whose: Whose }

/** The answers, as the reconcile's address takes them. */
export function othersQuery(others: OtherMovement[] | undefined): string {
  return (['mine', 'theirs'] as const).map((whose) => {
    const ids = (others ?? []).filter(o => o.whose === whose).map(o => o.id)
    return ids.length ? `&${whose}=${ids.join(',')}` : ''
  }).join('')
}

/** What can be booked: a difference, or a movement taken as this document's; and each of the others has its answer. */
export function bookable(plan: { deltas?: unknown[]; others?: OtherMovement[] } | null | undefined): boolean {
  return !!plan?.deltas?.length || !!plan?.others?.some(o => o.whose === 'mine')
}
export const unanswered = (plan: { others?: OtherMovement[] } | null | undefined): boolean => !!plan?.others?.some(o => !o.whose)
