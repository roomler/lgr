/**
 * What a role is told of the document an import found already in the system (#1551). The analysis and the commit name
 * it by its id and number; a role that does not read documents of that kind is told only that it is here. The document
 * still counts as a duplicate, so it stays out of the pre-selection and is not booked twice.
 */
import { GOODS_UNSURE, REPLACED_SINCE, SUPPLIER_UNSURE, TAKEN_BACK, asksWhose } from './dedupe.js'
import { mayRead, mayReadMovements, type ImportActor } from './target-access.js'

/** `dedupe.ts` says more; `docWarningText` has a sentence for this one too. */
export const ALREADY_HERE = 'already in the system'
/** #1563: the code of an invoice that is here as a draft: a cut left it, or a person keeps it, and nobody can tell which. */
export const DRAFT_HERE = 'import_draft'
/** #1700: the code of one whose supplier cannot be told from the document's in the system: a person compares the two. */
export const UNSURE_HERE = 'import_supplier_unsure'
/** #1563: the same of a document that is not whole there: to a role that may not read it, whom to ask. */
export const PART_HERE = 'in the system, but not whole — ask somebody whose role reads this kind of document to look at it'

/** A question about it without its number. */
const unnamed = (reason: unknown): string => [TAKEN_BACK, GOODS_UNSURE, REPLACED_SINCE].find(q => String(reason ?? '').startsWith(q)) ?? SUPPLIER_UNSURE

/** The duplicate is of the document's own kind: `dedupe.ts` looks for the same type and direction. */
function readsDuplicate(user: ImportActor, target: unknown, mapped: any): boolean {
  if (target === 'movement') return mayReadMovements(user)
  // A cash sale is a sale whatever direction the body gives it, as `kindOfImport` has it.
  return mayRead(user, mapped?.type === 'cash_sale' ? { type: 'cash_sale', direction: 'outgoing' } : mapped)
}

/**
 * An analysis (a job's, or the one a stored document keeps) as this role may read it. ⚠ The Files list leaves the mapping
 * out: the analysis's own direction then says a purchase from a sale, and a reader makes no quote.
 */
export function duplicateFor<T extends Record<string, any>>(user: ImportActor, a: T, target: unknown = a?.target): T {
  if (!a?.duplicate || readsDuplicate(user, target, a.mapped ?? { direction: a.direction })) return a
  // A row of Files says of the duplicate only that there is one, and asks among its warnings.
  if (typeof a.duplicate !== 'object') return Array.isArray(a.warnings) ? { ...a, hand: undefined, warnings: a.warnings.map((w: string) => (asksWhose(w) ? unnamed(w) : w)) } : a
  return { ...a, duplicate: { reason: asksWhose(a.duplicate.reason) ? unnamed(a.duplicate.reason) : ALREADY_HERE } }
}

/** A commit's answer for one document, the same. */
export function duplicateResultFor<T extends { duplicate?: boolean; unfinished?: boolean; code?: string; id?: string; ids?: string[]; number?: string; hand?: unknown }>(user: ImportActor, target: unknown, mapped: any, r: T): T {
  if (!r?.duplicate || readsDuplicate(user, target, mapped)) return r
  const said: T & { error?: string } = { ...r, error: r.code === UNSURE_HERE ? unnamed((r as { error?: string }).error) : r.unfinished && r.code !== DRAFT_HERE ? PART_HERE : ALREADY_HERE }
  if (r.code === DRAFT_HERE) { delete said.code; delete said.unfinished }
  delete said.id
  delete said.ids
  delete said.number
  delete said.hand
  return said
}

/**
 * A row of the Files list: `supersededBy` is the number of the document that won. Its state still says that there is one.
 * ⚠ The number outlives the analysis it was stamped with (a re-upload drops the one and keeps the other), and the kind of
 * the new one says nothing of it: outside the state `superseded` it is told to nobody but who reads every kind.
 */
export function supersededFor<T extends { status?: string; supersededBy?: string }>(user: ImportActor, doc: T, kind: { target: string; mapped: unknown } | undefined): T {
  if (!doc.supersededBy) return doc
  if (doc.status === 'superseded' && kind && readsDuplicate(user, kind.target, kind.mapped)) return doc
  const { supersededBy: _number, ...rest } = doc
  return rest as T
}

/** `till-overlap.ts#tillOverlapWarning` where it names the booked cash sale, not the day's own export. */
const NAMED_TILL = /( are covered by )(?!the day's till export \()[^(]*\([^)]*\)\./
const withoutTill = (warning: string): string => warning.replace(NAMED_TILL, '$1a cash sale already booked, which your role may not see.')

/** An analysis whose warnings name the day's cash sale (#1556), as this role may read it. The stored one keeps the number. */
export function tillFor<T extends Record<string, any>>(user: ImportActor, a: T): T {
  if (mayRead(user, { type: 'cash_sale', direction: 'outgoing' })) return a
  const of = (warnings: unknown) => (Array.isArray(warnings) ? warnings.map(withoutTill) : warnings)
  return {
    ...a,
    ...(a.warnings ? { warnings: of(a.warnings) } : {}),
    ...(a.diagnostics?.warnings ? { diagnostics: { ...a.diagnostics, warnings: of(a.diagnostics.warnings) } } : {}),
  }
}
