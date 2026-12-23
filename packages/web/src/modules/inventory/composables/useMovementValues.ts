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
    noteLoaded: (note: { lines?: readonly ValuedLine[]; totalAmount?: number }) => {
      stored.value = ruleOfTotal(lineRoundingOf(org()), note.totalAmount, r => totalBy(note.lines ?? [], r), false)
    },
  }
}

interface ImportedFrom { fileId: string; sourceText?: string }

/**
 * #1536: an imported line's cost. A role without costs is not sent it, and then it stays out: the server fills it in from
 * the analysis the line names. A 0 in its place would be booked, and pull down the article's average.
 */
export const importedCost = (l: { unitCost?: number | null; sourceText?: string }, fileId?: string): { unitCost?: number; importedFrom?: ImportedFrom } => {
  if (l.unitCost != null) return { unitCost: Number(l.unitCost) || 0 }
  return { unitCost: undefined, ...(fileId ? { importedFrom: { fileId, sourceText: l.sourceText } } : {}) }
}

/** What a save says of a line's cost: nothing where the page was not sent one, of an imported line or of a stored one. */
export const costToSend = (l: { unitCost?: number | null; importedFrom?: ImportedFrom }): { unitCost?: number; importedFrom?: ImportedFrom } =>
  (l.unitCost == null ? (l.importedFrom ? { importedFrom: l.importedFrom } : {}) : { unitCost: l.unitCost || 0 })
