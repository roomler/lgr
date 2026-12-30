import { computed, ref } from 'vue'
import { lineRoundingOf, ruleOfTotal } from 'config/line-rounding'
import { fullPrecision, roundMoney } from 'config/pos-totals'

interface ValuedLine { quantity?: number; unitCost?: number }

const valueBy = (l: ValuedLine, rounds: boolean): number => {
  const value = (Number(l.quantity) || 0) * (Number(l.unitCost) || 0)
  return rounds ? roundMoney(fullPrecision(value)) : value
}
const totalBy = (lines: readonly ValuedLine[], rounds: boolean): number => {
  const sum = lines.reduce((s, l) => s + valueBy(l, rounds), 0)
  return rounds ? roundMoney(sum) : sum
}

/**
 * #1537: what a stock note's lines are worth. Where the org rounds its lines (`config/line-rounding`) each is to the
 * cent before they are summed. A stored note keeps no mark of its rule: its total tells it (`noteLoaded`), so one from
 * before the setting shows, and saves again, the total it has.
 */
export function useMovementValues(org: () => Parameters<typeof lineRoundingOf>[0], lines: () => readonly ValuedLine[]) {
  const stored = ref<boolean | null>(null)
  const rounds = computed(() => stored.value ?? lineRoundingOf(org()))
  return {
    lineValue: (l: ValuedLine) => valueBy(l, rounds.value),
    computedTotal: computed(() => totalBy(lines(), rounds.value)),
    /** The lines with an article, as a save sends them. */
    linesToSend: () => (lines() as readonly (ValuedLine & Parameters<typeof costToSend>[0] & { productId?: string | null })[])
      .filter(l => l.productId)
      .map(l => ({ productId: l.productId as string, quantity: l.quantity as number, ...costToSend(l), totalCost: valueBy(l, rounds.value) })),
    noteLoaded: (note: { lines?: readonly ValuedLine[]; totalAmount?: number }) => {
      stored.value = ruleOfTotal(lineRoundingOf(org()), note.totalAmount, r => totalBy(note.lines ?? [], r), false)
    },
  }
}

/** Where a line without a cost had one: its place in the analysis of the document it came from, or on the stored note. */
interface ImportedFrom { fileId: string; sourceText?: string; line?: number }
interface CostSource { unitCost?: number; importedFrom?: ImportedFrom; storedLine?: number }

/**
 * #1536: an imported line's cost. A role without costs is not sent it, and then it stays out: the server fills it in from
 * the analysis the line names, by its place there (two lines may have the same words). `at` is that place.
 */
export const importedCost = (l: { unitCost?: number | null; sourceText?: string }, fileId?: string, at?: number): CostSource => {
  if (l.unitCost != null) return { unitCost: Number(l.unitCost) || 0 }
  return { unitCost: undefined, ...(fileId ? { importedFrom: { fileId, sourceText: l.sourceText, line: at } } : {}) }
}

/** The same of a stored note's line, by its place on the note: an article may stand on two of its lines at two costs. */
export const storedCost = (l: { unitCost?: number | null }, at: number): CostSource =>
  (l.unitCost == null ? { unitCost: undefined, storedLine: at } : { unitCost: l.unitCost })

/** What a save says of a line's cost: where the server finds it, when the page was not sent one. */
export const costToSend = (l: { unitCost?: number | null; importedFrom?: ImportedFrom; storedLine?: number }): CostSource => {
  if (l.unitCost != null) return { unitCost: l.unitCost || 0 }
  if (l.importedFrom) return { importedFrom: l.importedFrom }
  return l.storedLine === undefined ? {} : { storedLine: l.storedLine }
}
