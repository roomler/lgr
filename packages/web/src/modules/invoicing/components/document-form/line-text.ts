import { decimalFieldText } from 'ui-shared/components/decimal-field-text'
import { isProductCodeKey } from 'ui-shared/composables/line-product-codes'
import { PRICE_DECIMALS, PRICE_MIN_DECIMALS, QTY_DECIMALS } from 'ui-shared/composables/price-precision'
import { tierPriceOf } from 'ui-shared/composables/gr-product-update'
import type { LineGridColumn } from 'ui-shared/composables/useInvoiceLineColumns'

/**
 * #1833: what a line's cell says while the row is out of view and drawn as text: the value its field shows
 * (`DocumentLineTable`). A column added there with a field of its own gets its words here, or its far rows are blank.
 */
export interface LineTextContext {
  codeOf: (productId: string | undefined, key: any) => string
  fmtAmount: (amount: number) => string
  subtotalOf: (line: any) => number
  totalOf: (line: any) => number
  units: readonly { value: string; short?: string; title?: string }[]
  warehouses: readonly { _id: string; name: string }[]
  categories: readonly any[]
  productTypes: readonly { value: string; title: string }[]
  /** A bill updating its products shows the code it will write. */
  editsCodes: boolean
}

const price = (value: unknown) => decimalFieldText(value, PRICE_DECIMALS, { minDecimals: PRICE_MIN_DECIMALS })
const percent = (value: unknown) => (value === null || value === undefined || value === '' ? '' : `${value}%`)
const unitText = (unit: unknown, ctx: LineTextContext) => ctx.units.find((u) => u.value === unit)?.short || String(unit ?? '')

export function lineText(line: any, col: LineGridColumn, ctx: LineTextContext): string {
  if (isProductCodeKey(col.key)) return String((ctx.editsCodes ? line.productUpdate?.[col.key] : undefined) ?? (ctx.codeOf(line.productId, col.key) || ''))
  switch (col.key) {
    case 'qty': return decimalFieldText(line.quantity, QTY_DECIMALS, { minDecimals: 0 })
    case 'unit': return unitText(line.unit, ctx)
    case 'unitPrice': return price(line.unitPrice)
    case 'discount': return percent(decimalFieldText(line.discount, 2, { minDecimals: 0 }))
    case 'lineSubtotal': return ctx.fmtAmount(ctx.subtotalOf(line))
    case 'lineTotal': return ctx.fmtAmount(ctx.totalOf(line))
    case 'taxRate': return percent(line.taxRate)
    case 'warehouse': return ctx.warehouses.find((w) => w._id === line.warehouseId)?.name ?? ''
  }
  const gr = col.gr
  if (!gr) return ''
  if (gr.tierName) return price(tierPriceOf(line.priceTiers, gr.tierName))
  const value = line.productUpdate?.[gr.productField || '']
  switch (gr.key) {
    case 'type': return ctx.productTypes.find((x) => x.value === value)?.title ?? String(value ?? '')
    case 'categoryId': return ctx.categories.find((c) => c._id === value)?.name ?? ''
    case 'unit': return unitText(value, ctx)
    case 'purchasePrice':
    case 'sellingPrice': return price(value)
    default: return String(value ?? '')
  }
}
