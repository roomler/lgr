import { wholeDiscountOf, type DiscountedDocument } from 'config/document-discount'
import { roundMoney } from 'config/pos-totals'

/**
 * The two rows a print's totals take between the lines' sum and the VAT (#1784): what the discounts take off, and what is
 * left to charge VAT on. For a document we received, whose page says both; and for any document with a discount of the
 * whole of it, which no line of the print shows. Null: neither is printed. ⚠ A document we issue with discounts of its
 * lines alone prints as it always did: the discount stands in its lines' column.
 */
export function discountRowsOf(doc: DiscountedDocument & { direction?: string | null; subtotal?: unknown }): { discount: number; taxBase: number } | null {
  const discount = Number(doc.discountTotal) || 0
  if (!(discount > 0) || doc.type === 'cash_sale' || (doc.direction !== 'incoming' && !wholeDiscountOf(doc))) return null
  return { discount: roundMoney(discount), taxBase: roundMoney((Number(doc.subtotal) || 0) - discount) }
}
