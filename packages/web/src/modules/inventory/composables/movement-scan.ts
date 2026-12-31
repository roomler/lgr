import { lineForScan, useLineScan } from 'ui-shared/composables/line-scan'

/**
 * The caret to a movement line's quantity, chosen by click, by Enter, by a scan or in the new-article dialog. Deferred
 * past the search's own close and a dialog's focus return, which would otherwise take it back.
 */
export function focusMovementQuantity(root: HTMLElement | undefined, idx: number, after = 200) {
  setTimeout(() => {
    const row = root?.querySelectorAll('tbody > tr')[idx]
    // By its column, not its place: the columns are the person's to show and order.
    const input = row?.querySelector('td[data-col="qty"] input') as HTMLInputElement | null
    if (!input || input.disabled) return
    input.focus()
    try { input.select() } catch { /* number inputs may refuse select() */ }
  }, after)
}

/** FR-33.21: a code scanned on a movement's lines, wherever the cursor stands, gives its line. */
export function useMovementScan(opts: {
  orgUrl: () => string
  enabled: () => boolean
  lines: () => any[]
  root: () => HTMLElement | undefined
  blank: () => any
  /** A pick on that line: its article, its stock, its cost. */
  take: (idx: number, product: any) => Promise<void>
  /** #1914: the article the receipt was opened from is still being read. */
  filling: () => boolean
}) {
  return useLineScan({
    orgUrl: opts.orgUrl,
    enabled: opts.enabled,
    filling: opts.filling,
    lineOf: (el) => opts.lines()[[...(opts.root()?.querySelectorAll('tbody > tr') ?? [])].indexOf(el.closest('tr')!)] ?? null,
    place: async (product, from, here) => {
      const idx = lineForScan<any>(opts.lines(), from, here, opts.blank, (l) => !l.productId)
      const line = opts.lines()[idx]
      await opts.take(idx, product)
      return line
    },
    focusQuantity: (line) => focusMovementQuantity(opts.root(), opts.lines().indexOf(line), 0),
  })
}
