import { ref } from 'vue'

/** #1841: goods a request would bring in at a price below zero (`services/biz/price-below-zero`). No `price`: the role sees no costs. */
export interface BelowZeroLine { productId?: string; product: string; sku: string; unit?: string; quantity: number; price?: number; currency?: string }
export const PRICE_BELOW_ZERO = 'price_below_zero'

/** The question of `PriceBelowZeroQuestion.vue`, which stands once in the app: every page that takes goods in may raise it. */
export const belowZero = ref<{ lines: BelowZeroLine[]; answer: (right: boolean) => void } | null>(null)

async function saidRight(lines: BelowZeroLine[]): Promise<boolean> {
  const right = await new Promise<boolean>((resolve) => { belowZero.value = { lines, answer: resolve } })
  belowZero.value = null
  return right
}

/**
 * Sends a request that may bring goods in. Refused with the question, it asks, and a „yes" sends the same request with the
 * answer. Otherwise the refusal is thrown on, which the page words (`warehouse.refusals.price_below_zero`).
 */
export async function askingBelowZero<T>(send: (take: { takeBelowZero?: true }) => Promise<T>): Promise<T> {
  try {
    return await send({})
  } catch (e: any) {
    const said = e?.response?.data
    if (said?.code !== PRICE_BELOW_ZERO || !(await saidRight(said.belowZero ?? []))) throw e
    return send({ takeBelowZero: true })
  }
}

/**
 * The same of an import, which answers for each document: those that ask are asked about at once, and a „yes" sends them
 * again (`again`, by `idOf`) while the others stand. The results in the order they came.
 */
export async function askedBelowZero<R extends { code?: string; belowZero?: BelowZeroLine[] }>(results: R[], idOf: (r: R) => unknown, again: (asked: R[]) => Promise<R[]>): Promise<R[]> {
  const asked = results.filter(r => r.code === PRICE_BELOW_ZERO)
  if (!asked.length || !(await saidRight(asked.flatMap(r => r.belowZero ?? [])))) return results
  const then = new Map((await again(asked)).map(r => [idOf(r), r]))
  return results.map(r => (r.code === PRICE_BELOW_ZERO ? then.get(idOf(r)) ?? r : r))
}
