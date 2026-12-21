/**
 * #1485: the rows that hold the document back (`../line-checks.ts`), marked on each row in red and said at the top
 * once a save, an issue or a conversion was asked for, and from then on as the person edits: a row fixed or deleted
 * loses its mark, and the top message goes with the last one. Until then nothing is sent.
 *
 * A row without an article is one of them where the org allows none (`settings.invoicing.allowTypedLines: false`).
 */
import { computed, ref, watch } from 'vue'
import { typedLinesAllowedOf } from 'config/zero-lines'
import { formLineProblems, lineProblemKey } from '../line-checks'
import type { FormState } from './state'

export function useFormLineChecks(s: FormState) {
  const { config, t, form, feedback, invoiceData, appStore } = s

  /** Whether the marks are shown: from the first save, issue or conversion asked for. */
  const shown = ref(false)
  /** Whether the org lets a row carry a description with no article (unset: yes). */
  const typedLines = computed(() => typedLinesAllowedOf(appStore.currentOrg))
  const problems = computed(() => formLineProblems(
    { type: config.apiType, direction: config.direction, cashSaleRef: invoiceData.value?.cashSaleRef },
    form.lines,
    // The cash sale's terminal shows its article rows only.
    { blankRows: config.docType !== 'cash_sale', typedLines: typedLines.value },
  ))
  const blockedWords = (): string => t('invoicing.lineRefusal.blocked', { lines: [...problems.value.keys()].map(i => i + 1).join(', ') })
  let said = ''

  /** Why `line` holds the document back, in the reader's words, or ''. */
  function lineProblemOf(line: any): string {
    if (!shown.value) return ''
    const problem = problems.value.get(form.lines.indexOf(line))
    return problem ? t(lineProblemKey(problem, { typedLines: typedLines.value })) : ''
  }

  /** Whether the lines may be sent; when not, every faulty row is marked and the top says which. */
  function linesFit(): boolean {
    if (!problems.value.size) return true
    shown.value = true
    said = blockedWords()
    feedback.refused(said)
    return false
  }

  // The top message follows the rows it names, and goes with the last one (FR-31.8 keeps a refusal until then). It is
  // said again only when the rows it names change: `problems` is a new map at every edit of a line, and saying the
  // same words again put the message line back up at every keystroke after the person had closed it.
  watch(problems, (now) => {
    if (!said || feedback.refusal.value !== said) return
    if (!now.size) {
      feedback.dismissRefusal()
      said = ''
      return
    }
    const words = blockedWords()
    if (words === said) return
    said = words
    feedback.refused(said)
  })

  return { lineProblemOf, linesFit }
}

export type FormLineChecks = ReturnType<typeof useFormLineChecks>
