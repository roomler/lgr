/**
 * The line-items grid of the document forms (2026-11-08): the invoicing documents (sales
 * invoice, bill, proforma, offer, credit and debit note, cash sale and storno), the protocol and
 * the certificate printed beside them, and the stock movement. The list and report exports keep
 * their own banded table (house-style.ts).
 *
 * - **A small inset at the outer edges.** The grid's box runs from margin to margin, as the
 *   parties band above it and the totals box below it do, and the first and last columns' text
 *   sits `GRID_EDGE_PADDING_PX` inside that box. The first version (2026-11-08) set the text
 *   flush on the box's edges: on paper the line numbers and the amounts then touched the ends
 *   of the shaded heading band and of the rules, so since 2026-11-10 there are at least 5px.
 * - **Columns as wide as their contents.** Every column but the item's name gets `GRID_FIT_CLASS`,
 *   which makes it exactly as wide as its widest entry, heading or value. The name takes the
 *   rest of the line. With the old fixed percentages a quantity of „2" sat alone in a column a
 *   fifth of the line wide, and long names wrapped to three lines next to the empty space.
 * - **One gutter between neighbours.** `GRID_GUTTER_PX` is the whole gap between two columns'
 *   text, split evenly over the two cells. It is the narrowest gap at which two wide neighbours
 *   still read as two columns. The tight case is two amounts side by side, a quantity of
 *   „1000" before a price of „9999.99": Bulgarian groups thousands with a space, so at a word
 *   space's distance the pair reads as ONE figure. Rendered side by side on 2026-11-08, 6px and
 *   8px still read that way, 10px did not. The old grid had 12px plus fixed column widths.
 *
 * - **A dotted rule between two lines** (owner, 2026-12-14): `LINE_SEPARATOR`, the same on every
 *   document, PDF and Excel.
 *
 * Each form keeps its own `table.lines` rules (type size, the solid rules of the heading and of
 * the table's end, shading, vertical padding) and writes its horizontal cell padding as
 * `GRID_CELL_PADDING_X`. `LINE_GRID_CSS` then sets the outer edges, sizes the fitted columns and
 * rules the lines apart. Its selectors are more specific than those per-form rules, so it does not
 * depend on where in the stylesheet it is placed.
 */

/** The whole gap between two neighbouring columns' text. */
export const GRID_GUTTER_PX = 10

/** Horizontal padding of every grid cell: half the gutter on each side of a column boundary. */
export const GRID_CELL_PADDING_X = `${GRID_GUTTER_PX / 2}px`

/**
 * The space between the grid's box and the text of its first and last columns: before the line
 * numbers, after the amounts. Never below 5px. It is its own number, not the half gutter it
 * happens to equal today, because it answers a different question (text against the box's edge,
 * not text against its neighbour): narrowing the gutter must not take the edges with it.
 */
export const GRID_EDGE_PADDING_PX = 5

/** `GRID_EDGE_PADDING_PX` as CSS, for what lines up with the first column's text. */
export const GRID_EDGE_PADDING_X = `${GRID_EDGE_PADDING_PX}px`

/**
 * The class that sizes a column to its widest entry. Every column but the free text has it: the
 * item's name, and on the protocol and the certificate their remark column.
 */
export const GRID_FIT_CLASS = 'fit'

/**
 * The rule between two line items (owner, 2026-12-14: „Line items in all printed docs separated
 * with dotted lines"). Dotted and grey, it reads lighter than the solid black rules every form
 * draws under its heading and under its last line, and those stay: the rule falls only between
 * two lines, never above the first or under the last. It is the row's border, so a line whose
 * text wraps over several rows gets one rule under all of it. A document's Excel sheet draws it
 * in the same grey (`excel/base.excel.ts`, `LINE_RULE`).
 */
export const LINE_SEPARATOR = '1px dotted #777'

/**
 * Edges, fitted columns and the rule between two lines, for a grid whose cells are
 * `table.lines thead th` and `table.lines tbody td`; every band of a banded table is a
 * `table.lines` of its own and gets them all. A fitted cell never wraps: the column's width is its
 * widest entry, and the name column, which may wrap, absorbs whatever is left of the line.
 *
 * ⚠ The free-text cells break ANYWHERE as a last resort. A fitted column cannot give up any
 * width, so a name with nothing to break at (a long product code) would otherwise push the
 * whole grid past the right margin — 290px past it, measured, for a 90-character code. Only
 * `anywhere` lowers the cell's minimum width, which is what the table layout reads; with
 * `break-word` the grid still overflows. Text that has spaces wraps at them exactly as before.
 * NB this is a template literal: no backticks in the CSS comments.
 */
export const LINE_GRID_CSS = `
  table.lines thead th:first-child, table.lines tbody td:first-child { padding-left: ${GRID_EDGE_PADDING_X}; }
  table.lines thead th:last-child, table.lines tbody td:last-child { padding-right: ${GRID_EDGE_PADDING_X}; }
  table.lines th.${GRID_FIT_CLASS}, table.lines td.${GRID_FIT_CLASS} { width: 1%; white-space: nowrap; }
  table.lines th:not(.${GRID_FIT_CLASS}), table.lines td:not(.${GRID_FIT_CLASS}) { overflow-wrap: anywhere; }
  table.lines tbody tr:not(:last-child) td { border-bottom: ${LINE_SEPARATOR}; }
`

/**
 * The same rule on the sheets printed from markdown (the supplier order's two, the customer
 * order's), passed as their `css`. Their line table is the page's second table: the first holds
 * the two parties, and is left as it is.
 *
 * ⚠ The renderer's own stylesheet (`assets/markdown.css`) rules every row of every table in a
 * solid light grey, and where a dotted and a solid border meet on one edge, the solid one is drawn.
 * So the rule takes the edge on both sides: the upper row's cells' bottom, and the lower row's and
 * its cells' top.
 *
 * A row whose first cell, the line's number, is empty continues the line above it (the internal
 * sheet's allocations and reservations, and its remainder), so the rule falls above a line's first
 * row only: under all the rows of a line, as under a line whose text wraps. The rows within one
 * line keep the sheet's own grey rules.
 */
export const SHEET_LINE_SEPARATOR_CSS = `
  table:nth-of-type(2) tbody tr:has(+ tr > td:first-child:not(:empty)) > td { border-bottom: ${LINE_SEPARATOR}; }
  table:nth-of-type(2) tbody tr + tr:has(> td:first-child:not(:empty)),
  table:nth-of-type(2) tbody tr + tr:has(> td:first-child:not(:empty)) > td { border-top: ${LINE_SEPARATOR}; }
`
