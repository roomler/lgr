import { pageUnderCeiling } from 'config/list-rows'
import { DRAFT_STATUS } from 'config/list-sorts'
import type { BaseEntity, Filter, IBatchRepository, PageResult, Projection, SortSpec } from 'dal'
import { pageOf } from './sorted-page.js'

/**
 * #1296 (owner, 2026-12-15): a list under its number sort puts its drafts first, then the rest, each part in the list's
 * sort (`config/list-sorts#DRAFTS_FIRST`). A page is read in two parts, each a page off its own index: the drafts through
 * the partial index of the drafts (`DRAFTS_INDEX`), the rest through the number's index. A find cannot sort by "is a
 * draft", and an aggregation that computed it would read every row the filter keeps for every page.
 */

type Query = Record<string, any>

export interface DraftParts {
  /** The filter's drafts, or null when the filter keeps none (a status filter without the draft). */
  drafts: Query | null
  /** The rest, or null when the filter keeps the drafts only. */
  rest: Query | null
}

/**
 * A list's filter in its two parts. A status filter the list sends (one status, or `{ $in }` of several) is split where
 * the draft is in it, and a filter that keeps no draft is the rest as it was, the same query as before. A condition
 * on the status of any other shape stays as it is, and each part adds its own beside it.
 */
export function draftParts(filter: Query): DraftParts {
  const status = filter.status
  if (status === undefined) return { drafts: { ...filter, status: DRAFT_STATUS }, rest: { ...filter, status: { $ne: DRAFT_STATUS } } }
  const listed: unknown[] | null = typeof status === 'string'
    ? [status]
    : status && typeof status === 'object' && !Array.isArray(status) && Object.keys(status).length === 1 && Array.isArray(status.$in)
      ? status.$in
      : null
  if (!listed) {
    const and = Array.isArray(filter.$and) ? filter.$and : []
    return {
      drafts: { ...filter, $and: [...and, { status: DRAFT_STATUS }] },
      rest: { ...filter, $and: [...and, { status: { $ne: DRAFT_STATUS } }] },
    }
  }
  if (!listed.includes(DRAFT_STATUS)) return { drafts: null, rest: filter }
  const others = listed.filter((s) => s !== DRAFT_STATUS)
  return {
    drafts: { ...filter, status: DRAFT_STATUS },
    rest: others.length === 0 ? null : { ...filter, status: others.length === 1 ? others[0] : { $in: others } },
  }
}

export interface PartWindow {
  skip: number
  limit: number
}

/**
 * Where the rows `skip` to `skip + size` of a list fall when its `drafts` drafts come first: how many of the drafts the
 * page takes and from where, then how many of the rest and from where. A page before the last draft takes drafts only,
 * one past it the rest only, and the page the last draft is on takes both.
 */
export function draftsFirstWindow(skip: number, size: number, drafts: number): { drafts: PartWindow; rest: PartWindow } {
  const from = Math.max(0, skip)
  const room = Math.max(0, size)
  const fromDrafts = Math.max(0, Math.min(room, drafts - from))
  return {
    drafts: { skip: Math.min(from, drafts), limit: fromDrafts },
    rest: { skip: Math.max(0, from - drafts), limit: room - fromDrafts },
  }
}

export interface PartReader<T> {
  /** At most `limit` rows of `filter` from `skip`, in the list's sort. */
  read(filter: Query, skip: number, limit: number): Promise<T[]>
  count(filter: Query): Promise<number>
}

/**
 * The rows `skip` to `skip + limit` of a list under its number sort, the drafts first, and the filter's count as the
 * total (the drafts and the rest together, the same query a page counted before). When the filter keeps only one part,
 * it is one read, as before.
 */
export async function readDraftsFirst<T>(filter: Query, skip: number, limit: number, reader: PartReader<T>): Promise<{ items: T[]; total: number }> {
  const { drafts, rest } = draftParts(filter)
  if (!drafts || !rest) {
    const only = (drafts ?? rest)!
    const [items, total] = await Promise.all([limit > 0 ? reader.read(only, skip, limit) : [], reader.count(filter)])
    return { items, total }
  }
  const [total, inDrafts] = await Promise.all([reader.count(filter), reader.count(drafts)])
  const window = draftsFirstWindow(skip, limit, inDrafts)
  const [first, then] = await Promise.all([
    window.drafts.limit > 0 ? reader.read(drafts, window.drafts.skip, window.drafts.limit) : [],
    window.rest.limit > 0 && total > inDrafts + window.rest.skip ? reader.read(rest, window.rest.skip, window.rest.limit) : [],
  ])
  return { items: [...first, ...then], total }
}

/** A page of a list read by `reader`: the drafts first when `draftsFirst`, else one read in the list's sort, as before. */
export async function readListPage<T>(filter: Query, skip: number, limit: number, reader: PartReader<T>, draftsFirst: boolean): Promise<{ items: T[]; total: number }> {
  if (draftsFirst) return readDraftsFirst(filter, skip, limit, reader)
  const [items, total] = await Promise.all([reader.read(filter, skip, limit), reader.count(filter)])
  return { items, total }
}

/** What a Mongoose model's list reads, as a `PartReader`: lean rows in `sort`. */
export function leanReader(model: { find(filter: any): any; countDocuments(filter: any): any }, sort: Record<string, 1 | -1>): PartReader<any> {
  return {
    read: (f, skip, limit) => model.find(f).sort(sort).skip(skip).limit(limit).lean().exec(),
    count: (f) => model.countDocuments(f).exec(),
  }
}

/** The first `limit` rows of a list under its number sort, the drafts first, and nothing counted: what its export takes. */
export async function firstDraftsFirst<T>(filter: Query, limit: number, read: PartReader<T>['read']): Promise<T[]> {
  const { drafts, rest } = draftParts(filter)
  const first = drafts ? await read(drafts, 0, limit) : []
  const then = rest && first.length < limit ? await read(rest, 0, limit - first.length) : []
  return [...first, ...then]
}

/**
 * `findAll`'s page of a repository's list under its number sort, the drafts first: the same answer (the ceiling of
 * FR-30.8 and `truncated` included), its rows read in two parts.
 */
export async function findDraftsFirstPage<T extends BaseEntity>(
  repo: IBatchRepository<T>,
  filter: Filter<T>,
  sort: SortSpec,
  page: number,
  size: number,
  select?: Projection,
): Promise<PageResult<T>> {
  const { take, asked } = pageUnderCeiling(size)
  if (asked === Infinity) page = 0
  const { items, total } = await readDraftsFirst<T>(filter as Query, page * take, take, {
    read: (f, skip, limit) => repo.findRange(f as Filter<T>, { sort, skip, limit }, select ? { select } : undefined),
    count: (f) => repo.count(f as Filter<T>),
  })
  return pageOf(items, total, page, take, asked)
}
