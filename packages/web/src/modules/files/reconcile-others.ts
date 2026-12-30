/** #1713: what a plan of a changed delivery says of the other movements of its number (`doc-reconcile.service.ts#OtherMovement`). */
export type Whose = 'mine' | 'theirs' | null
export interface OtherMovement { id: string; number: string; date: string; supplier: string | null; quantity: number; articles: number; whose: Whose; /** #1770: a person entered it: it may be the rest of the paper. */ hand?: boolean }

/** The answers, as the reconcile's address takes them. */
export function othersQuery(others: OtherMovement[] | undefined): string {
  return (['mine', 'theirs'] as const).map((whose) => {
    const ids = (others ?? []).filter(o => o.whose === whose).map(o => o.id)
    return ids.length ? `&${whose}=${ids.join(',')}` : ''
  }).join('')
}

/** What can be carried out: a difference, or the answers about the others, which also settle a version with the same goods (#1764). */
export function bookable(plan: { deltas?: unknown[]; others?: OtherMovement[] } | null | undefined): boolean {
  return !!plan?.deltas?.length || !!plan?.others?.length
}
export const unanswered = (plan: { others?: OtherMovement[] } | null | undefined): boolean => !!plan?.others?.some(o => !o.whose)

/** What was carried out, in words: what was booked, or that only the answer was kept (#1764). */
export const reconcileDone = (res: { bookedNow?: unknown[] }, t: (key: string, params: Record<string, unknown>) => string): string =>
  res.bookedNow?.length ? t('files.reconcile.done', { n: res.bookedNow.length }) : t('files.reconcile.settled', {})
