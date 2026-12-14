import type { CapabilityId } from 'config/access'
import { parseTyped } from 'config/price-precision'
import { tierLabel } from 'config/price-tiers'
import { PRICE_UPDATE_PERCENT, PRICE_UPDATE_ROWS, type PriceUpdateKey, type PriceUpdateRow } from 'config/price-update'
import type { UpdatePricesBody, UpdatePricesResult } from '../api/pricing'

/**
 * #1224 — the Products page's Update Prices, as its dialog decides it: which prices it offers and under what names,
 * which articles it sends, what a percentage typed means, when Apply can be pressed, the run's key (#1231), and what it
 * says. Pure: `unit/product-price-update.test.ts` holds the rules. `components/UpdatePricesDialog.vue` only wires them
 * to the page.
 */

type Translate = (key: string, params?: Record<string, unknown>) => string

// ── the prices ──

/** The prices this session may change: each one it sees (the server refuses any other, 422 `price_not_visible`). */
export function offeredPriceRows(sees: (cap: CapabilityId) => boolean): PriceUpdateRow[] {
  return PRICE_UPDATE_ROWS.filter((row) => sees(row.cap))
}

/** A price's name in the reader's language. A slot is drawn by its label (`tierLabel`), never by its stored name. */
export function priceLabel(row: PriceUpdateRow, t: Translate, locale?: string): string {
  if (row.key === 'purchasePrice') return t('warehouse.purchasePrice')
  if (row.key === 'sellingPrice') return t('warehouse.sellingPrice')
  if (row.key === 'other') return t('productPrices.other')
  return tierLabel(row.tier, locale, 'long')
}

/** One price of the dialog: whether it changes, and its own percentage as typed. */
export interface PriceLine {
  key: PriceUpdateKey
  label: string
  ticked: boolean
  percent: string
}

export interface PriceUpdateForm {
  lines: PriceLine[]
  /** "The same percentage for every ticked price": `samePercent` stands for each line's own. */
  same: boolean
  samePercent: string
}

/** The dialog as it opens: every offered price, none ticked, no percentage. */
export function emptyForm(rows: readonly PriceUpdateRow[], label: (row: PriceUpdateRow) => string): PriceUpdateForm {
  return { lines: rows.map((row) => ({ key: row.key, label: label(row), ticked: false, percent: '' })), same: false, samePercent: '' }
}

/** A percentage as typed (a comma is a decimal point): null for nothing, `NaN` for what is no percentage a run takes. */
export function percentOf(text: string): number | null {
  if (!String(text ?? '').trim()) return null
  const n = parseTyped(text)
  return n !== null && n > PRICE_UPDATE_PERCENT.above && n <= PRICE_UPDATE_PERCENT.max ? n : Number.NaN
}

/** What a line's field says under it: why its percentage cannot be taken, or nothing. */
export function percentError(text: string, t: Translate): string {
  return Number.isNaN(percentOf(text)) ? t('productPrices.percentRange', { above: PRICE_UPDATE_PERCENT.above, max: PRICE_UPDATE_PERCENT.max }) : ''
}

/** The percentage a ticked line changes its price by: its own, or the one for every price. */
const percentText = (form: PriceUpdateForm, line: PriceLine) => (form.same ? form.samePercent : line.percent)

/** The prices a run changes: the ticked ones with a percentage that is not 0, each with its percentage. */
export function pricesToSend(form: PriceUpdateForm): Array<{ key: PriceUpdateKey; percent: number }> {
  const out: Array<{ key: PriceUpdateKey; percent: number }> = []
  for (const line of form.lines) {
    if (!line.ticked) continue
    const percent = percentOf(percentText(form, line))
    if (percent !== null && !Number.isNaN(percent) && percent !== 0) out.push({ key: line.key, percent })
  }
  return out
}

/** Apply: once a ticked price has a percentage that is not 0, and no ticked price has one that cannot be taken. */
export function canApply(form: PriceUpdateForm): boolean {
  const ticked = form.lines.filter((l) => l.ticked)
  if (ticked.some((l) => Number.isNaN(percentOf(percentText(form, l))))) return false
  return pricesToSend(form).length > 0
}

// ── the articles ──

/** Every article of the list's result, on every page; or only the ticked ones, when some are. */
export type PriceUpdateScope = 'result' | 'ticked'

/** The ticked articles when there are any (what a person ticked is what they mean), else the list's result. */
export function defaultPriceScope(tickedCount: number): PriceUpdateScope {
  return tickedCount > 0 ? 'ticked' : 'result'
}

/**
 * Which articles the run takes, as the export and the order dialogs send a selection:
 *   - `result`: the list's query, every article it matches on every page. The FILTER travels, never its ids.
 *   - `ticked`: the selection exactly as `useProductSelection().body()` gives it: the ids ticked one by one and "all
 *     that match" as the filter it was chosen under (the server takes the union). Not its warehouse: that scopes the
 *     order dialogs' figures and selects nothing.
 */
export function scopeBody(
  scope: PriceUpdateScope,
  selection: { productIds?: string[]; filter?: Record<string, string> },
  listFilter: Record<string, string>,
): Pick<UpdatePricesBody, 'productIds' | 'filter'> {
  if (scope === 'result') return { filter: { ...listFilter } }
  return {
    ...(selection.productIds?.length ? { productIds: [...selection.productIds] } : {}),
    ...(selection.filter ? { filter: { ...selection.filter } } : {}),
  }
}

/** The request: the articles, the prices, and whether it only counts. */
export function updateBody(
  scope: PriceUpdateScope,
  selection: { productIds?: string[]; filter?: Record<string, string> },
  listFilter: Record<string, string>,
  form: PriceUpdateForm,
  dryRun: boolean,
): UpdatePricesBody {
  return { ...scopeBody(scope, selection, listFilter), prices: pricesToSend(form), ...(dryRun ? { dryRun: true } : {}) }
}

// ── the run's key (#1231) ──

/**
 * One `Idempotency-Key` per confirmed run, the same on every retry of it: after an error, after a 409, after the dialog
 * was closed and opened again on the same choice. The server answers a key it knows with that run's outcome, or goes on
 * with it where it stopped, and never applies it twice. A run that answered is over, and the next is a new one; so is
 * any other choice of articles, prices or percentages (the server refuses one key for two requests, 422).
 */
export interface RunKeys {
  /** The key for this request: the one held when it is the same request, else a new one. */
  keyFor(body: UpdatePricesBody): string
  /** The run answered: the next one confirmed is a new run. */
  done(): void
}

export function createRunKeys(make: () => string): RunKeys {
  let held: { key: string; request: string } | null = null
  return {
    keyFor(body) {
      const request = JSON.stringify(body)
      if (!held || held.request !== request) held = { key: make(), request }
      return held.key
    },
    done() {
      held = null
    },
  }
}

/** The run under this key is still going (409): the dialog says so, and lets the person ask again. */
export function isStillRunning(e: any): boolean {
  return e?.response?.status === 409 && e?.response?.data?.code === 'idempotency_in_progress'
}

/**
 * A failure after which the run may have changed prices: no answer, a proxy's (408, 502, 504) or the server's own (5xx).
 * Pressing again finishes it under the same key. Any other answer is a refusal, and nothing changed.
 */
export function mayHaveRun(e: any): boolean {
  const status = e?.response?.status
  return !status || status === 408 || status >= 500
}

// ── the words ──

/** A percentage as the summary shows it: its sign always („+10 %", „−5 %"). */
export function signedPercent(percent: number, fmt: (n: number) => string): string {
  return `${percent > 0 ? '+' : percent < 0 ? '−' : ''}${fmt(Math.abs(percent))} %`
}

/** The confirm step: what the run will change, or that it changes nothing. */
export function previewText(r: Pick<UpdatePricesResult, 'productsUpdated' | 'pricesAdjusted'>, t: Translate, fmt: (n: number) => string): string {
  if (!r.productsUpdated) return t('productPrices.nothing')
  return t('productPrices.preview', { products: fmt(r.productsUpdated), prices: fmt(r.pricesAdjusted) })
}

/** The snackbar after the run: what it changed, and the articles it left because someone saved them meanwhile. */
export function doneText(r: Pick<UpdatePricesResult, 'productsUpdated' | 'pricesAdjusted' | 'skipped'>, t: Translate, fmt: (n: number) => string): string {
  const done = t('productPrices.done', { products: fmt(r.productsUpdated), prices: fmt(r.pricesAdjusted) })
  return r.skipped ? `${done} ${t('productPrices.skipped', { n: fmt(r.skipped) })}` : done
}

/** What a failed request says: the server's own words, else that it failed. */
export function updateFailure(e: any, t: Translate): string {
  const message = e?.response?.data?.message
  return typeof message === 'string' && message ? message : t('common.operationFailed')
}
