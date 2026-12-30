import { lineForScan, useLineScan } from 'ui-shared/composables/line-scan'
import { focusLineQuantityNow, focusQuantityAfterPick } from './shared'

/**
 * FR-33.21: a code scanned on an order's lines, wherever the cursor stands, gives its line (on a supplier order, among
 * the lines of the supplier the cursor is on); and FR-28.27's cursor to a picked line's quantity. Both order forms'.
 */
export function useOrderScan<L extends { productId?: string; description: string }>(opts: {
  orgUrl: () => string
  open: () => boolean
  /** The form's lines: one list, or one for each supplier. */
  groups: () => L[][]
  /** The line's row in its tree. */
  idOf: (line: L, group: number, index: number) => string
  root: () => ParentNode | null | undefined
  blank: () => L
  /** A pick on that line. */
  take: (line: L, product: any) => void
}) {
  const free = (line: L) => !line.productId && !line.description
  function rowOf(line: L): string | null {
    const gi = opts.groups().findIndex((lines) => lines.includes(line))
    return gi < 0 ? null : opts.idOf(line, gi, opts.groups()[gi].indexOf(line))
  }
  const { missed, waiting, clearMissed } = useLineScan({
    orgUrl: opts.orgUrl,
    enabled: opts.open,
    lineOf: (el) => {
      const id = el.closest<HTMLElement>('[data-root-id]')?.dataset.rootId
      for (const [gi, lines] of opts.groups().entries()) {
        const line = id && lines.find((l, li) => opts.idOf(l, gi, li) === id)
        if (line) return line
      }
      return null
    },
    place: (product, from, here) => {
      const groups = opts.groups()
      const lines = groups.find((g) => from && g.includes(from)) ?? groups[groups.length - 1]
      const line = lines[lineForScan(lines, from as L | null, here, opts.blank, free)]
      opts.take(line, product)
      return line
    },
    focusQuantity: (line) => {
      const id = rowOf(line)
      if (id) focusLineQuantityNow(id, opts.root())
    },
  })
  return { missed, waiting, clearMissed, focusLineQuantity: (line: L) => focusQuantityAfterPick(() => rowOf(line), opts.root) }
}
