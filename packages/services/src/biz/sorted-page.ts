import type { AggregateStage, BaseEntity, Filter, IBatchRepository, PageResult, Projection } from 'dal'
import { pageUnderCeiling } from 'config/list-rows'

/**
 * The stages that order the filter's rows by `sortKey` (set by `keyStages`), as `findPageSortedBy` pages them and
 * `orderedIdsBy` lists them: a row without a key last in either direction, ties to `tieBreak`, then `_id`. One
 * definition, so a page and an export of every page cannot order the same rows differently.
 */
function orderingStages(filter: unknown, keyStages: Record<string, unknown>[], order: 1 | -1, tieBreak: Record<string, 1 | -1>): Record<string, unknown>[] {
  return [
    { $match: filter },
    ...keyStages,
    // Only what the order needs goes through the sort.
    { $project: { sortKey: 1, ...Object.fromEntries(Object.keys(tieBreak).map((k) => [k, 1])) } },
    { $addFields: { noKey: { $cond: [{ $in: [{ $ifNull: ['$sortKey', null] }, [null, '']] }, 1, 0] } } },
    { $sort: { noKey: 1, sortKey: order, ...tieBreak, _id: 1 } },
  ]
}

/**
 * One page of a repository's rows, ordered by a value a plain find cannot sort by: a price inside
 * an array, the name of the warehouse or contact a row points at, a product's stock.
 *
 * `keyStages` are aggregation stages that set `sortKey` on each row. A row without one (null,
 * missing, or an empty string) goes last in either direction; ties fall to `tieBreak`, then `_id`.
 * An aggregation orders the ids and cuts the page; the rows themselves come from the repository's
 * usual read, so a sorted page carries exactly what an unsorted one does (`select`: a list's rows, FR-30.7).
 *
 * FR-30.8: "All" (`size <= 0`) and a size above the ceiling read one page of `LIST_CEILING` rows, and say so
 * (`truncated`) when there were more.
 */
export async function findPageSortedBy<T extends BaseEntity>(
  repo: IBatchRepository<T>,
  filter: Filter<T>,
  keyStages: Record<string, unknown>[],
  order: 1 | -1,
  page: number,
  size: number,
  tieBreak: Record<string, 1 | -1> = {},
  select?: Projection,
): Promise<PageResult<T>> {
  const { take, asked } = pageUnderCeiling(size)
  if (asked === Infinity) page = 0
  size = take
  const [ordered, total] = await Promise.all([
    repo.aggregate<{ _id: unknown }>([
      ...orderingStages(filter, keyStages, order, tieBreak),
      { $skip: page * size },
      { $limit: size },
      { $project: { _id: 1 } },
    ] as any),
    repo.count(filter),
  ])

  const items = await loadInOrder(repo, ordered.map((d) => String(d._id)), select)
  return pageOf(items, total, page, size, asked)
}

/**
 * Every id the filter matches, in the order `findPageSortedBy` pages them, past the list ceiling: for server code
 * that reads the whole set on purpose (the Products export), which then reads the rows in batches of its own.
 */
export async function orderedIdsBy<T extends BaseEntity>(
  repo: IBatchRepository<T>,
  filter: Filter<T>,
  keyStages: Record<string, unknown>[],
  order: 1 | -1,
  tieBreak: Record<string, 1 | -1> = {},
): Promise<string[]> {
  const pipeline = [...orderingStages(filter, keyStages, order, tieBreak), { $project: { _id: 1 } }]
  const rows = await repo.aggregate<{ _id: unknown }>(pipeline as unknown as AggregateStage[])
  return rows.map((d) => String(d._id))
}

/**
 * `findPageSortedBy` for a key computed outside the database: `keys` maps a row's id to its value,
 * for a figure a service already computes, which an aggregation could only copy. Every row the
 * filter matches is ranked before the page is cut, by the same rules: a row the map does not name
 * goes last in either direction, and ties fall to `tieBreak` (ascending), then the id.
 */
export async function findPageSortedByKeys<T extends BaseEntity>(
  repo: IBatchRepository<T>,
  filter: Filter<T>,
  keys: ReadonlyMap<string, number>,
  order: 1 | -1,
  page: number,
  size: number,
  tieBreak: string,
  select?: Projection,
): Promise<PageResult<T>> {
  const { take, asked } = pageUnderCeiling(size)
  if (asked === Infinity) page = 0
  size = take
  const ranked = await rankedIdsByKeys(repo, filter, keys, order, tieBreak)

  const items = await loadInOrder(repo, ranked.slice(page * size, (page + 1) * size), select)
  return pageOf(items, ranked.length, page, size, asked)
}

/**
 * Every id the filter matches, ranked as `findPageSortedByKeys` pages them (no ceiling): a row the map does not name
 * last in either direction, ties to `tieBreak` (ascending), then the id.
 */
export async function rankedIdsByKeys<T extends BaseEntity>(
  repo: IBatchRepository<T>,
  filter: Filter<T>,
  keys: ReadonlyMap<string, number>,
  order: 1 | -1,
  tieBreak: string,
): Promise<string[]> {
  const rows = await repo.aggregate<{ _id: unknown; tie?: unknown }>([
    { $match: filter },
    { $project: { tie: `$${tieBreak}` } },
  ] as any)
  const ranked = rows.map((r) => {
    const id = String(r._id)
    return { id, key: keys.get(id), tie: r.tie == null ? '' : String(r.tie) }
  })
  ranked.sort((a, b) =>
    Number(a.key === undefined) - Number(b.key === undefined)
    || (a.key !== undefined && b.key !== undefined ? (a.key - b.key) * order : 0)
    || compare(a.tie, b.tie)
    || compare(a.id, b.id))
  return ranked.map((r) => r.id)
}

/** A page's answer. "All" answers as it always did (page 0, its rows' count as the size), cut or not. */
export function pageOf<T>(items: T[], total: number, page: number, size: number, asked: number): PageResult<T> {
  const cut = asked > size && total - page * size > size ? { truncated: true as const } : {}
  if (asked === Infinity) return { items, total, page: 0, size: items.length, totalPages: 1, ...cut }
  return { items, total, page, size, totalPages: Math.ceil(total / size), ...cut }
}

/** Code-unit order, which is how `$sort` orders strings without a collation. */
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** The rows with these ids, from the repository's usual read, in the order given (so the read itself sorts nothing). */
export async function loadInOrder<T extends BaseEntity>(repo: IBatchRepository<T>, ids: string[], select?: Projection): Promise<T[]> {
  const found = ids.length ? await repo.findMany({ id: { $in: ids } } as Filter<T>, {}, select ? { select } : undefined) : []
  const byId = new Map(found.map((row: any) => [String(row.id ?? row._id), row]))
  return ids.map((id) => byId.get(id)).filter(Boolean) as T[]
}
