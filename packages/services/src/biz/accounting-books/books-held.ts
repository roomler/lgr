/**
 * Whether an org still holds a part of a company's books: rows only the books' import, the VAT import, the shadow run or
 * the accountant's own pages write (#1718). Asked of a store whose books another org keeps, before it is linked so and
 * before it moves to a server of its own (FR-25 §3.11).
 *
 * ⚠ Its own chart, journals and bank accounts are not named: a shop may keep those by itself. `books-out` takes the
 * analytic tree out LAST, so a store it left half done still answers here.
 */
import { AccountingAnalytic, BOOKS_IMPORT, GroupCostOverride, JournalEntry, PostingRule, ProductGroupMap, TaxReturn, VatRegisterEntry } from 'db/models'

/** The first part of a company's books the org holds, in words a person reads, or null. */
export async function companyBooksHeldIn(orgId: unknown): Promise<string | null> {
  const asked: [string, { exists(filter: Record<string, unknown>): PromiseLike<unknown> }, Record<string, unknown>][] = [
    ['entries of the company\'s ledger', JournalEntry as any, { $or: [{ sourceModule: BOOKS_IMPORT }, { ledger: 'shadow' }] }],
    ['VAT registers', VatRegisterEntry as any, {}],
    ['VAT returns', TaxReturn as any, { kind: { $exists: true } }],
    ['posting rules', PostingRule as any, {}],
    ['accounting groups of its products', ProductGroupMap as any, {}],
    ['the accountant\'s costs of goods groups', GroupCostOverride as any, {}],
    ['the accountant\'s analytic tree', AccountingAnalytic as any, {}],
  ]
  for (const [words, model, filter] of asked) if (await model.exists({ orgId, ...filter })) return words
  return null
}
