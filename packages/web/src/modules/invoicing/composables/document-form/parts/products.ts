/**
 * FR-32.22 (#797): an article put on a line — picked on the line, in the picker (one or several), or from the
 * customer's ledger — and what follows: its unit, VAT and price, the document-wide and last-customer prices, a bill's
 * product update, the next blank line, and the cursor on the quantity.
 */
import { computed } from 'vue'
import { cursorWherePickLeft } from 'ui-shared/composables/pick-cursor'
import type { FormState, Line } from './state'
import type { FormPricing } from './pricing'
import type { FormProductUpdate } from './product-update'

export function useFormProducts(s: FormState, pricing: FormPricing, gr: FormProductUpdate) {
  const { config, form, emptyLine, grColumnsVisible, productPickerOpen, productPickerRowIdx, productPickerText, rememberCodes } = s
  const { resolvePriceForLine, docPriceKey, applyDocPriceToLine, useLastPrice, applyLastPriceToLines } = pricing
  const { seedPickedLines, seedUnseededLines } = gr

  function onAddLedgerLines(entries: any[]) {
    for (const entry of entries) {
      form.lines.push({
        productId: entry.productId || undefined,
        description: entry.productName || '',
        quantity: entry.quantity || 1,
        unit: 'pcs',
        unitPrice: entry.unitPrice || 0,
        discount: 0,
        taxRate: entry.taxRate || 0,
        taxAmount: 0,
        lineTotal: 0,
        accountId: undefined,
        warehouseId: entry.warehouseId || undefined,
      })
    }
    void seedUnseededLines()
  }

  async function onProductSelected(idx: number, product: any) {
    const line = form.lines[idx]
    if (!line) return
    takeArticle(line, product)
    await afterPick([line])
  }

  /** The article on its line, as far as it is known without asking. */
  function takeArticle(line: Line, product: any) {
    // Its codes come with it: the code columns show them without reading the article again.
    rememberCodes(product)
    // …and its name: the line's chip reads no article to show it (#1833: a request for each article picked).
    if (product?._id && typeof product.name === 'string') line.knownProduct = { id: String(product._id), name: product.name }
    // A price chosen for the previous product means nothing for this one, nor the price the corrected
    // document charged for it (#1339)…
    line.pricePinned = false
    line.chargedPrice = undefined
    // …nor does what was staged for its product: the line is seeded again, for this one.
    line.productUpdate = {}
    line.priceTiers = []
    line.productBase = undefined
    line.unitPrice = product[config.priceField] ?? 0
    line.unit = product.unit || line.unit
    if (config.resetDiscountOnProductSelect) line.discount = 0
    line.taxRate = product.taxRate ?? line.taxRate
  }

  /**
   * What an article on its line still needs, for all the lines of one pick together (#1833): each question is asked for
   * all of them in one request. The cursor goes to the first.
   */
  async function afterPick(lines: Line[]) {
    const pricesAtPick = lines.map((l) => l.unitPrice)
    const picked = lines.filter((l) => l.productId)
    await Promise.all(picked.map(resolvePriceForLine))
    // A document-wide price covers products added after it was chosen, too.
    if (docPriceKey.value) await Promise.all(picked.map(applyDocPriceToLine))
    // …and the customer's last price (#145), which wins over it.
    if (useLastPrice.value && picked.length) await applyLastPriceToLines(picked)
    if (grColumnsVisible.value && picked.length) await seedPickedLines(lines, pricesAtPick)
    // Selecting a product on the last row appends a fresh blank row (matches legacy UX).
    if (form.lines.indexOf(lines[lines.length - 1]) === form.lines.length - 1) form.lines.push(emptyLine())
    // FR-28.27: the quantity is what the line needs next, so the cursor goes there.
    focusLineQuantity(form.lines.indexOf(lines[0]))
  }

  /**
   * After a pick the cursor goes to the line's quantity, deferred past the search closing (and a dialog handing focus
   * back). Only while the cursor is still where the pick left it (`ui-shared` `pick-cursor.ts`): on this line (its
   * search field or Details button), nowhere, or in Details while it leaves (#974). A user who has already moved on
   * to another field, the next blank line's search among them, keeps it.
   */
  function focusLineQuantity(idx: number) {
    if (typeof document === 'undefined') return
    setTimeout(() => {
      const row = document.querySelectorAll('.line-table tbody tr')[idx] as HTMLElement | undefined
      const input = row?.querySelector('input[type="number"]') as HTMLInputElement | null
      if (!row || !input || input.disabled || input.readOnly) return
      if (!cursorWherePickLeft(document.activeElement, document.body, (el) => row.contains(el))) return
      input.focus()
      try { input.select() } catch { /* a number input may refuse select() */ }
    }, 200)
  }

  function onProductCleared(idx: number) {
    const line = form.lines[idx]
    if (!line) return
    line.productId = undefined
    line.priceExplanation = undefined
    line.resolvedPrice = undefined
    line.productUpdate = {}
    line.priceTiers = []
    line.productBase = undefined
  }

  function openProductPicker(idx: number, text = '') {
    productPickerRowIdx.value = idx
    productPickerText.value = text
    productPickerOpen.value = true
  }

  /** FR-28.28: the articles already on the document are marked in the dialog, not hidden from it. */
  const existingProductIds = computed(() => form.lines.map((l: any) => String(l.productId || '')).filter(Boolean))

  /** The line after `idx` that is free for an article: the blank one that follows, else a new one inserted there. */
  function lineAfter(idx: number): number {
    const next = idx + 1
    const line = form.lines[next]
    if (line && !line.productId && !line.description) return next
    form.lines.splice(next, 0, emptyLine())
    return next
  }

  /**
   * FR-28.28: several articles at once. The first goes on the line the dialog was opened from, as one pick would;
   * each of the others on the next free line, in the order ticked: all of them at once, and their prices after (#1833). A repeated article is a line of its own, as it is when picked one at a time.
   */
  async function onProductsPicked(products: any[]) {
    let idx = productPickerRowIdx.value
    productPickerRowIdx.value = -1
    if (idx < 0 || !products.length || !form.lines[idx]) return
    const lines: Line[] = []
    for (const [i, product] of products.entries()) {
      if (i > 0) idx = lineAfter(idx)
      const line = form.lines[idx]
      line.productId = product._id
      line.description = product.name
      takeArticle(line, product)
      lines.push(line)
    }
    await afterPick(lines)
  }

  async function onProductPicked(product: any) {
    const idx = productPickerRowIdx.value
    productPickerRowIdx.value = -1
    if (idx < 0) return
    const line = form.lines[idx]
    if (!line) return
    line.productId = product._id
    line.description = product.name
    await onProductSelected(idx, product)
  }

  return {
    onAddLedgerLines, onProductSelected, onProductCleared, openProductPicker, existingProductIds, onProductsPicked,
    onProductPicked,
  }
}

export type FormProducts = ReturnType<typeof useFormProducts>
