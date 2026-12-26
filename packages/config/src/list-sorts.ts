/**
 * FR-30.2: what each large list can be sorted by, and how the database serves that sort.
 *
 * A grid column's key goes to the server as `sortBy`. Before this table a list sorted on whatever it was sent: a
 * column whose cell the server computes (a contact's name, a warehouse's name) sorted on a field no document has,
 * and every sort read the organization's whole collection to sort it in memory. Now:
 * - the server sorts on a key of its list's table and on nothing else; any other `sortBy` is the list's default sort;
 * - the grid offers a sort only on a key of the table (`sortableHeaders`);
 * - each key says how it is served:
 *   - `index`: an index whose first key is `orgId` continues with the field, so the database reads a page and not
 *     the collection (`integration/list-plans.flow.test.ts` asserts it from `explain`, by the index name given here);
 *   - `scan`: no index orders it, so the database reads every document the filter keeps and sorts them, as every sort
 *     did before FR-30. Each says why it is kept. The test holds this list as it is: a new `scan` key is a decision.
 *   - `aggregate`: a name on another collection, which no index of the list orders. The Movements list looks its names
 *     up in an aggregation (`MOVEMENT_SORT_BY_REF`), which reads every row the filter keeps, as a `scan` does. The
 *     Stock levels list reads its articles by name off their own index, a page's worth (`stock-level-order`).
 *
 * ⚠ `_id` is a key of EVERY list, and no grid offers it. It is for a client that reads a whole list in pages: the
 * import and audit tooling (`fetchAll` in `scripts/compare-stock-api.ts`, `.claude/skills/daily-import/predict.ts`
 * and others) sends `page=N&sortBy=_id&sortOrder=asc` until a page adds nothing. Pages need an order with no ties:
 * rows whose sort keys are equal come in whatever order the database finds them, which may differ for another skip,
 * so a page can repeat a row and leave another out, and nothing tells the reader. A default sort here can have ties
 * (a name, the moment a batch was inserted, a number issued twice: FR-20.51); the id has none. `unit/list-sorts.test.ts`
 * holds what the scripts and skills send to this table.
 *
 * Import-pure: the API and the grids read the same table.
 */

export type ListSortId = 'products' | 'invoices' | 'stockLevels' | 'movements'

export type SortServed =
  | { index: string }
  | { scan: string }
  | { aggregate: string }

export interface ListSortKey {
  /** The stored field the key sorts on (the grid's key when they are the same). */
  field: string
  served: SortServed
}

export interface ListSortSpec {
  /** The sort of a request that names none, or names a key outside `keys`. */
  defaultKey: string
  defaultOrder: 'asc' | 'desc'
  keys: Record<string, ListSortKey>
  /**
   * Keys served by a path of their own, before this table is read (the Products list's price-tier and stock
   * columns: FR-22, FR-28). The grid offers them; the server's own code decides them.
   */
  special?: (key: string) => boolean
}

const SCAN_FIGURE = 'a figure of the row; no index orders it, so the filtered rows are sorted in memory'
const SCAN_SMALL_DOMAIN = 'a field of a few values; an index on it would not bound a page'
/**
 * Served as before FR-30: in the id's order through the collection's own `_id` index, past the other organizations'
 * rows, so a deep page costs what it skips. Whoever asks for it reads the whole list anyway.
 */
const WHOLE_LIST = 'the one order with no ties, for a client that reads the whole list in pages (the import and audit tooling); no index orders it inside an organization'
const BY_ID: ListSortKey = { field: '_id', served: { scan: WHOLE_LIST } }

/** The Products list's price-tier columns (`tier_<slot>`) and its stock columns: FR-22.44 and FR-28.3. */
const PRODUCT_SPECIAL_SORT = /^(tier_[a-z0-9_]+|stock|reserved|onOrder)$/

export const LIST_SORTS: Record<ListSortId, ListSortSpec> = {
  // `GET /warehouse/product`. By name, A to Z: the API's own default and what the grid asks for (owner, 2026-12-08: the
  // grid used to ask for the newest first).
  products: {
    defaultKey: 'name',
    defaultOrder: 'asc',
    keys: {
      _id: BY_ID,
      createdAt: { field: 'createdAt', served: { index: 'orgId_1_createdAt_-1' } },
      name: { field: 'name', served: { index: 'orgId_1_name_1' } },
      sku: { field: 'sku', served: { index: 'orgId_1_sku_1' } },
      category: { field: 'category', served: { index: 'orgId_1_category_1' } },
      type: { field: 'type', served: { scan: SCAN_SMALL_DOMAIN } },
      unit: { field: 'unit', served: { scan: SCAN_SMALL_DOMAIN } },
      isActive: { field: 'isActive', served: { scan: SCAN_SMALL_DOMAIN } },
      minStockLevel: { field: 'minStockLevel', served: { scan: SCAN_FIGURE } },
      purchasePrice: { field: 'purchasePrice', served: { scan: SCAN_FIGURE } },
      sellingPrice: { field: 'sellingPrice', served: { scan: SCAN_FIGURE } },
    },
    special: (key) => PRODUCT_SPECIAL_SORT.test(key),
  },
  // `GET /invoices`: Sales invoices, Bills, and every other list of documents (proforma, offers, cash sales).
  // Owner, 2026-12-08: a list opens on the number, the highest first, and so do the grids. The number is text: another
  // prefix of the series sorts where its letters fall. Owner, 2026-12-15 (#1296): the drafts first (`DRAFTS_FIRST`).
  // ⚠ A list of one `type` and no direction (Proforma, Offers, the cash register's documents) is not ordered by the
  // direction's index: each part of its page is read through an index that bounds it (its type, or the drafts) and
  // sorted in memory, as it was by `createdAt` before. They are few beside the sales documents;
  // `integration/list-plans.flow.test.ts` holds it.
  invoices: {
    defaultKey: 'invoiceNumber',
    defaultOrder: 'desc',
    keys: {
      _id: BY_ID,
      createdAt: { field: 'createdAt', served: { index: 'orgId_1_direction_1_createdAt_-1' } },
      issueDate: { field: 'issueDate', served: { index: 'orgId_1_direction_1_issueDate_-1' } },
      // The grids' № column. The stored field is `invoiceNumber` (FR-22.10).
      number: { field: 'invoiceNumber', served: { index: 'orgId_1_direction_1_invoiceNumber_1' } },
      invoiceNumber: { field: 'invoiceNumber', served: { index: 'orgId_1_direction_1_invoiceNumber_1' } },
      dueDate: { field: 'dueDate', served: { index: 'orgId_1_dueDate_1_status_1' } },
      // `{ orgId, status }` exists, but not inside a direction: Bills sorted by status read the sales documents of every
      // status that sorts first.
      status: { field: 'status', served: { scan: SCAN_SMALL_DOMAIN } },
      type: { field: 'type', served: { scan: SCAN_SMALL_DOMAIN } },
      currency: { field: 'currency', served: { scan: SCAN_SMALL_DOMAIN } },
      reference: { field: 'reference', served: { scan: 'the supplier\'s own number of a bill; no index orders it' } },
      subtotal: { field: 'subtotal', served: { scan: SCAN_FIGURE } },
      taxTotal: { field: 'taxTotal', served: { scan: SCAN_FIGURE } },
      total: { field: 'total', served: { scan: SCAN_FIGURE } },
      amountDue: { field: 'amountDue', served: { scan: SCAN_FIGURE } },
      // Owner, 2026-12-12: every column of a list sorts across its pages, the contact by its name as the row prints it
      // (`document-list#CONTACT_NAME_KEY`), which only an aggregation can order by.
      contactName: { field: 'contactName', served: { aggregate: 'the contact\'s name, looked up' } },
    },
  },
  // `GET /warehouse/stock-level`. The product's and the warehouse's names are looked up after the page. By the article's
  // name, A to Z (owner, 2026-12-08: it used to open on the newest level), which a level does not carry.
  stockLevels: {
    defaultKey: 'productName',
    defaultOrder: 'asc',
    keys: {
      _id: BY_ID,
      createdAt: { field: 'createdAt', served: { index: 'orgId_1_createdAt_-1' } },
      quantity: { field: 'quantity', served: { scan: SCAN_FIGURE } },
      productName: { field: 'productName', served: { aggregate: 'the article\'s name: the articles by name off their own index, then their levels (stock-level-order)' } },
    },
  },
  // `GET /warehouse/movement`. Owner, 2026-12-08: the list opens on the number, the highest first, and so does the grid;
  // the drafts first since 2026-12-15 (#1296, `DRAFTS_FIRST`).
  movements: {
    defaultKey: 'number',
    defaultOrder: 'desc',
    keys: {
      _id: BY_ID,
      date: { field: 'date', served: { index: 'orgId_1_date_-1' } },
      createdAt: { field: 'createdAt', served: { index: 'orgId_1_createdAt_-1' } },
      number: { field: 'movementNumber', served: { index: 'orgId_1_movementNumber_1' } },
      type: { field: 'type', served: { index: 'orgId_1_type_1_date_-1' } },
      status: { field: 'status', served: { scan: SCAN_SMALL_DOMAIN } },
      // FR-27.11.C.2: refused to a role without the costs (`sortsByMovementTotal`), which gets the default.
      total: { field: 'totalAmount', served: { scan: SCAN_FIGURE } },
      fromWarehouseName: { field: 'fromWarehouseName', served: { aggregate: 'the warehouse\'s name, looked up' } },
      toWarehouseName: { field: 'toWarehouseName', served: { aggregate: 'the warehouse\'s name, looked up' } },
      contactName: { field: 'contactName', served: { aggregate: 'the contact\'s name, looked up' } },
    },
  },
}

/**
 * #1296 (owner, 2026-12-15: "yes, drafts first on every list"). Under its number sort, the default or a chosen one, in
 * either order, a list puts its drafts first, then the rest, each part ordered by the number in the order asked. The
 * number is text, so a new draft (`DRF-…`) sorted where its letters fall: after every issued number on most lists, off
 * the first page that „Запази" returns to (#1264). A sort on any other column is the person's alone: drafts get no
 * place of their own there.
 *
 * A page is read in two parts (`services/biz/drafts-first`): the drafts (`status: 'draft'`) through `DRAFTS_INDEX`, a
 * partial index of the drafts alone on `{ orgId, …, status, <number> }`, then the rest (`status: { $ne: 'draft' }`)
 * through the number's own index. Each part is a page read off its index (`integration/list-plans.flow.test.ts`).
 * Reservations and cash orders have no draft status: their lists are as they were.
 */
export const DRAFT_STATUS = 'draft'
/** The partial index a list's drafts are read through, by name: the same name on each collection of `DRAFTS_FIRST`. */
export const DRAFTS_INDEX = 'drafts_by_number'

export type DraftsFirstListId = 'invoices' | 'movements' | 'orders' | 'internalOrders' | 'paymentOrders'

/** Each list that puts its drafts first, and the stored number it does it under. */
export const DRAFTS_FIRST: Record<DraftsFirstListId, { number: string }> = {
  // `GET /invoices`: Sales, Bills, Proforma, Offers, and the Reports register's documents.
  invoices: { number: 'invoiceNumber' },
  // `GET /warehouse/movement`.
  movements: { number: 'movementNumber' },
  // Supplier orders (ORDO), client orders (ORDI), payment orders.
  orders: { number: 'orderNumber' },
  internalOrders: { number: 'orderNumber' },
  paymentOrders: { number: 'orderNumber' },
}

/** Does a list sorted on the stored `field` put its drafts first: only under its number, in either order. */
export function putsDraftsFirst(list: DraftsFirstListId, field: string): boolean {
  return DRAFTS_FIRST[list].number === field
}

export interface ChosenSort {
  /** The key as the table names it: what the list was asked for when it is declared, else the default. */
  key: string
  /** The stored field to sort on. */
  field: string
  order: 1 | -1
}

/**
 * What breaks a tie in the sort `chooseListSort` chose: nothing for a key an index serves (its index scan returns equal
 * keys in one order for every page), the id for any other. The database sorts those rows in memory, and rows with equal
 * keys (every document in EUR, every one of a status) could come in another order for another skip: a page repeated a
 * row and left another out (owner, 2026-12-12: "sorting with pagination works properly on all columns").
 */
export function tieBreakOf(list: ListSortId, sort: ChosenSort): Record<string, 1 | -1> {
  const served = LIST_SORTS[list].keys[sort.key]?.served
  // The id has no ties, and a second `_id` would take the order asked away from it.
  return sort.field === '_id' || (served && 'index' in served) ? {} : { _id: 1 }
}

/** Is `key` a sort the list offers: a key of its table, or one of its special ones. */
export function isListSortKey(list: ListSortId, key: unknown): key is string {
  const spec = LIST_SORTS[list]
  return typeof key === 'string' && (Object.hasOwn(spec.keys, key) || !!spec.special?.(key))
}

/**
 * The sort a list runs for `sortBy` and `sortOrder` as a request sent them. A key outside the list's table is its
 * default sort, in the default order (`sortOrder` is about the column that was asked for). A special key is returned
 * as it was asked, with `field` = the key, for the list's own path to take.
 */
export function chooseListSort(list: ListSortId, sortBy: unknown, sortOrder: unknown): ChosenSort {
  const spec = LIST_SORTS[list]
  const order = (o: unknown, fallback: 'asc' | 'desc'): 1 | -1 => (o === 'asc' ? 1 : o === 'desc' ? -1 : fallback === 'asc' ? 1 : -1)
  if (isListSortKey(list, sortBy) && sortBy) {
    const declared = spec.keys[sortBy]
    return { key: sortBy, field: declared?.field ?? sortBy, order: order(sortOrder, spec.defaultOrder) }
  }
  return { key: spec.defaultKey, field: spec.keys[spec.defaultKey]!.field, order: order(undefined, spec.defaultOrder) }
}

/**
 * The grid's headers with a sort offered only on the list's keys. A header that already says `sortable: false` stays
 * so; one that names no key of the table (a name the server looks up after the page) is made `sortable: false`.
 */
export function sortableHeaders<H extends { key?: string; sortable?: boolean }>(list: ListSortId, headers: readonly H[]): H[] {
  return headers.map((h) => (h.sortable !== false && !isListSortKey(list, h.key) ? { ...h, sortable: false } : h))
}
