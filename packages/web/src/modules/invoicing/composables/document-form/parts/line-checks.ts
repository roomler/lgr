/**
 * #1485: the rows that hold the document back (`../line-checks.ts`), marked on each row in red and said at the top
 * once a save, an issue or a conversion was asked for, and from then on as the person edits: a row fixed or deleted
 * loses its mark, and the top message goes with the last one. Until then nothing is sent.
 */
import { computed, ref, watch } from 'vue'
import { formLineProblems, LINE_PROBLEM_KEYS } from '../line-checks'
import type { FormState } from './state'

export function useFormLineChecks(s: FormState) {
  const { config, t, form, feedback, invoiceData } = s

  /** Whether the marks are shown: from the first save, issue or conversion asked for. */
  const shown = ref(false)
  const problems = computed(() => formLineProblems(
    { type: config.apiType, direction: config.direction, cashSaleRef: invoiceData.value?.cashSaleRef },
    form.lines,
    // The cash sale's terminal shows its article rows only.
    { blankRows: config.docType !== 'cash_sale' },
  ))
  const blockedWords = (): string => t('invoicing.lineRefusal.blocked', { lines: [...problems.value.keys()].map(i => i + 1).join(', ') })
  let said = ''

  /** Why `line` holds the document back, in the reader's words, or ''. */
  function lineProblemOf(line: any): string {
    if (!shown.value) return ''
    const problem = problems.value.get(form.lines.indexOf(line))
    return problem ? t(LINE_PROBLEM_KEYS[problem]) : ''
  }

  /** Whether the lines may be sent; when not, every faulty row is marked and the top says which. */
  function linesFit(): boolean {
    if (!problems.value.size) return true
    shown.value = true
    said = blockedWords()
    feedback.refused(said)
    return false
  }

  // The top message follows the rows it names, and goes with the last one (FR-31.8 keeps a refusal until then).
  watch(problems, (now) => {
    if (!said || feedback.refusal.value !== said) return
    if (!now.size) {
      feedback.dismissRefusal()
      said = ''
      return
    }
    said = blockedWords()
    feedback.refused(said)
  })

  return { lineProblemOf, linesFit }
}

export type FormLineChecks = ReturnType<typeof useFormLineChecks>
