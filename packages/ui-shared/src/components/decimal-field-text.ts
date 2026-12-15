import { formatFixed, formatUpTo } from '../composables/price-precision'

/**
 * The text a `DecimalField` shows for a figure.
 *
 *  - At rest: every decimal it keeps (`2000.555`), or with `minDecimals` at least that many and the rest only when the
 *    figure has them (`12.5000`, `0.00012345`), so a column of figures reads as one.
 *  - While the field has the focus (#1260): plain, with only the decimals the figure has (`2.5`, `0.12`). The person is
 *    typing there, and a padded text under the cursor took the keys still to come as more decimals: „0.12" handed back
 *    as „0.1200", then „345678" typed, stored `0.12003457`. The field pads it once it is left.
 */
export function decimalFieldText(value: unknown, decimals: number, opts: { minDecimals?: number; focused?: boolean } = {}): string {
  if (opts.focused) return formatUpTo(value, decimals)
  return opts.minDecimals === undefined ? formatFixed(value, decimals) : formatUpTo(value, decimals, opts.minDecimals)
}
