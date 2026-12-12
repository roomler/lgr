import { httpClient } from './useHttpClient'

/** How long one answer serves the tab's lists: a category added since is offered once this has passed. */
export const CATEGORY_NAMES_FRESH_MS = 5 * 60_000

const answers = new Map<string, { at: number; names: Promise<string[]> }>()

/**
 * Owner, 2026-12-08: the choices of a document list's category filter (`ProductCategoryFilterField`): the names of the
 * org's active product categories, in the org's own order, as the Products list's category filter offers them. Asked
 * for once and shared by every list of the tab, for a few minutes (`CATEGORY_NAMES_FRESH_MS`). A failure is not kept,
 * so the next use asks again; a refusal (a role that reads no categories) gives no names, and the HTTP client says a
 * network failure or a 5xx.
 */
export function productCategoryNames(orgUrl: string, now: () => number = Date.now): Promise<string[]> {
  const kept = answers.get(orgUrl)
  if (kept && now() - kept.at < CATEGORY_NAMES_FRESH_MS) return kept.names
  // `size: 0` is every category (within a list's ceiling): the route's own page is 100.
  const names: Promise<string[]> = httpClient
    .get(`${orgUrl}/warehouse/product-category`, { params: { isActive: 'true', size: 0 } })
    .then(({ data }) => namesOf(data))
    .catch(() => {
      // Reference data: the choice stays empty, and the answer is not kept, so the next use asks again.
      if (answers.get(orgUrl)?.names === names) answers.delete(orgUrl)
      return []
    })
  answers.set(orgUrl, { at: now(), names })
  return names
}

function namesOf(data: unknown): string[] {
  const rows = (data as { productCategories?: unknown } | null)?.productCategories
  if (!Array.isArray(rows)) return []
  return rows.map((c: { name?: unknown } | null) => c?.name).filter((name): name is string => typeof name === 'string' && name.length > 0)
}
