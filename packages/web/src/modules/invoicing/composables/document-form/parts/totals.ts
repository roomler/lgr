/**
 * FR-32.22 (#797): the document's totals, a line's amounts, and money as the form shows it. All of it is computed by
 * the pure `document-payload.ts`, from the same rounded parts the payload carries.
 */
import { computed } from 'vue'
import { formatPrice } from 'ui-shared/format'
import { discountOnLine, lineFigures } from 'config/line-amounts'
import { shownAmount } from 'config/money-sign'
import { computeTotals, round2 } from '../document-payload'
import type { FormState, Line } from './state'

export function useFormTotals(s: FormState) {
  const { config, form, storedDocument, roundsLines, baseCurrency, localeCode, formatCurrency } = s

  // ── totals + formatting ──
  const totals = computed(() => computeTotals(form.lines, config, roundsLines.value, { whole: form.documentDiscount, stored: storedDocument.value }))
  const subtotal = computed(() => totals.value.subtotal)
  const discountTotal = computed(() => totals.value.discountTotal)
  const taxTotal = computed(() => totals.value.taxTotal)
  const documentTotal = computed(() => totals.value.total)

  /** What the lines come to after their own discounts: the most a discount of the whole document can take off. */
  const linesNet = computed(() => {
    const own = computeTotals(form.lines, config, roundsLines.value)
    return own.subtotal - own.discountTotal
  })

  /** What VAT is charged on: the subtotal less the discounts, from the same rounded parts as the total. */
  const taxBase = computed(() => round2(totals.value.subtotal) - round2(totals.value.discountTotal))

  const comesOff = (l: Line) => discountOnLine(l, config.line.hasDiscount, !!config.line.discountWhereGiven)
  /** The line's gross for the lineTotal column, to the cent: the figure every print of the document shows for it. */
  function computeLineTotal(l: Line): number {
    return lineFigures(l, comesOff(l), roundsLines.value).gross
  }
  /**
   * The line's net amount for the lineSubtotal column: qty × unit price LESS the line discount,
   * before tax. It showed qty × unit price, so a discounted line displayed its pre-discount
   * amount as the line's value — what users asked to have fixed. To the cent, by the rule every print of the
   * document reads (`config/line-amounts#lineFigures`, owner, 2026-12-12), so the page and the PDF say the same.
   */
  function computeLineSubtotal(l: Line): number {
    return lineFigures(l, comesOff(l), roundsLines.value).net
  }
  function fmtCurrency(amount: number): string {
    return formatCurrency(amount, form.currency || baseCurrency.value, localeCode.value)
  }
  /**
   * One of the document's amounts as it is shown (owner, 2026-12-17, #1340): a credit note's with a minus, on the sales
   * side and the purchase side alike (`config/money-sign`). Display only: the lines keep the positive quantities and
   * prices the person types, and the totals the payload and „Словом" are built from stay as they are.
   */
  function fmtAmount(amount: number): string {
    return fmtCurrency(shownAmount(config.apiType, amount))
  }
  /** A unit price (a line's, the cost a line was received at): four decimals, where an amount has two (FR-31 D-5). */
  function fmtPrice(price: number): string {
    return formatPrice(price, form.currency || baseCurrency.value, { lang: localeCode.value })
  }

  return { totals, subtotal, discountTotal, taxTotal, documentTotal, taxBase, linesNet, computeLineTotal, computeLineSubtotal, fmtCurrency, fmtAmount, fmtPrice }
}

export type FormTotals = ReturnType<typeof useFormTotals>
