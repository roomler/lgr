/**
 * How many articles one stock request names: `GET /warehouse/stock-level/for-lines` takes no more, and the forms ask for
 * a longer document in pieces of this size (#1833, FR-33.6). An id is 24 characters, and the ids travel in the query
 * string: 200 of them are 5 KB.
 */
export const STOCK_IDS_PER_REQUEST = 200

/** How many of a document's lines one price request names (`/pricing/resolve/for-lines`, `/pricing/options/for-lines`, #1833). */
export const PRICED_LINES_PER_REQUEST = 100
