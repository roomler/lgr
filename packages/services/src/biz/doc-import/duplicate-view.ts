/**
 * What a role is told of the document an import found already in the system (#1551). The analysis and the commit name
 * it by its id and number; a role that does not read documents of that kind is told only that it is here. The document
 * still counts as a duplicate, so it stays out of the pre-selection and is not booked twice.
 */
import { accessRefusal } from '../access/evaluate.js'
import { mayRead, type ImportActor } from './target-access.js'

/** `dedupe.ts` says more; `docWarningText` has a sentence for this one too. */
export const ALREADY_HERE = 'already in the system'
/** Who may read a stock document is asked of the route that shows one, so the two cannot differ. */
const MOVEMENT_ROUTE = '/api/org/:orgId/warehouse/movement/:id'

/** The duplicate is of the document's own kind: `dedupe.ts` looks for the same type and direction. */
function readsDuplicate(user: ImportActor, target: unknown, mapped: any): boolean {
  if (target === 'movement') return !accessRefusal(user, 'GET', MOVEMENT_ROUTE)
  // A cash sale is a sale whatever direction the body gives it, as `kindOfImport` has it.
  return mayRead(user, mapped?.type === 'cash_sale' ? { type: 'cash_sale', direction: 'outgoing' } : mapped)
}

/**
 * An analysis (a job's, or the one a stored document keeps) as this role may read it. ⚠ The Files list leaves the mapping
 * out: the analysis's own direction then says a purchase from a sale, and a reader makes no quote.
 */
export function duplicateFor<T extends Record<string, any>>(user: ImportActor, a: T, target: unknown = a?.target): T {
  if (!a?.duplicate || typeof a.duplicate !== 'object' || readsDuplicate(user, target, a.mapped ?? { direction: a.direction })) return a
  return { ...a, duplicate: { reason: ALREADY_HERE } }
}

/** A commit's answer for one document, the same. */
export function duplicateResultFor<T extends { duplicate?: boolean; id?: string; number?: string }>(user: ImportActor, target: unknown, mapped: any, r: T): T {
  if (!r?.duplicate || readsDuplicate(user, target, mapped)) return r
  const said: T & { error?: string } = { ...r, error: ALREADY_HERE }
  delete said.id
  delete said.number
  return said
}
