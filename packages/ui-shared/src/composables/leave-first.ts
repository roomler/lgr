/**
 * #1898: leaving a page wins over what was pressed on it and is not sent yet (a Save that waits for a price or for a scanned
 * code). The form is kept under Pending Changes and nothing is stored, or the one document would be there twice: stored, and
 * kept as new. While the question about leaving stands nothing is sent; staying lets what was pressed go on.
 */
const presses = new Set<(kept: boolean) => void>()
let question: Promise<unknown> | null = null

/** What was pressed waits: `dropped` is told when the page is left first, and whether its form was kept. Returns its end. */
export function waitsToBeSent(dropped: (kept: boolean) => void): () => void {
  presses.add(dropped)
  return () => { presses.delete(dropped) }
}
export const pressWaits = (): boolean => presses.size > 0

/** The person is asked whether to leave: the answer, which `leaveAnswered` waits for. */
export async function askedToLeave<T>(answer: Promise<T>): Promise<T> {
  question = answer
  try {
    return await answer
  } finally {
    question = null
  }
}
export async function leaveAnswered(): Promise<void> {
  // One turn more than the answer: the guard has kept the form, or not, before anything goes on.
  while (question) { await question; await new Promise((r) => setTimeout(r, 0)) }
}

/** The page is left. */
export function leftFirst(kept: boolean): void {
  for (const dropped of [...presses]) { presses.delete(dropped); dropped(kept) }
}
