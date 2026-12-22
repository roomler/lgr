/**
 * #1485: the rows that hold the document back (`../line-checks.ts`), marked on each row in red and said at the top
 * once a save, an issue or a conversion was asked for, and from then on as the person edits: a row fixed or deleted
 * loses its mark, and the top message goes with the last one. Until then nothing is sent.
 *
 * A row without an article is one of them where the org allows none (`settings.invoicing.allowTypedLines: false`). A
 * note's rows that are its invoice's own are not (`config/zero-lines#correctedInvoiceOf`): the invoice is read when a
 * row would be marked without it. What only the server knows (an article that is not the org's, a switch turned off
 * since the page was opened) is marked from its answer (`refusedByServer`).
 */
import { computed, ref, shallowRef, watch } from 'vue'
import { correctedInvoiceOf, typedLinesAllowedOf } from 'config/zero-lines'
import { reportError } from 'ui-shared/composables/report-error'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { getDocument } from '../../../api/documents'
import { formLineProblems, lineProblemKey, refusedRows, type FormLineProblem } from '../line-checks'
import type { FormState } from './state'

/** A row the server refused, and what it held then: changed since, the server has not judged it. */
interface ServerMark { line: any; held: string; problem: FormLineProblem }
const heldBy = (l: any): string => JSON.stringify([l.productId, l.description, l.quantity, l.unitPrice].map(v => String(v ?? '')))

export function useFormLineChecks(s: FormState) {
  const { config, t, form, feedback, invoiceData, appStore } = s
  const { withdraw } = useSnackbar()

  /** Whether the marks are shown: from the first save, issue or conversion asked for. */
  const shown = ref(false)
  /** Whether the org lets a row carry a description with no article (unset: yes). */
  const typedLines = computed(() => typedLinesAllowedOf(appStore.currentOrg))
  /** The invoice this document corrects, and its lines once they are read. */
  const correctedId = computed(() => correctedInvoiceOf({
    type: config.apiType, relatedInvoiceId: form.relatedInvoiceId, stockSource: invoiceData.value?.stockSource,
  }))
  const corrected = shallowRef<{ id: string; lines: any[] } | null>(null)
  const serverMarks = shallowRef<ServerMark[]>([])

  /** What the form itself finds wrong. */
  const found = computed(() => formLineProblems(
    { type: config.apiType, direction: config.direction, cashSaleRef: invoiceData.value?.cashSaleRef },
    form.lines,
    {
      // The cash sale's terminal shows its article rows only.
      blankRows: config.docType !== 'cash_sale',
      typedLines: typedLines.value,
      originals: corrected.value && corrected.value.id === correctedId.value ? corrected.value.lines : null,
    },
  ))
  /** Every row marked: those, and the ones the server refused that are as it refused them. */
  const problems = computed(() => {
    const out = new Map(found.value)
    for (const m of serverMarks.value) {
      const i = form.lines.indexOf(m.line)
      if (i >= 0 && !out.has(i) && heldBy(m.line) === m.held) out.set(i, m.problem)
    }
    return new Map([...out].sort(([a], [b]) => a - b))
  })
  const blockedWords = (): string => t('invoicing.lineRefusal.blocked', { lines: [...problems.value.keys()].map(i => i + 1).join(', ') })
  let said = ''

  /** Why `line` holds the document back, in the reader's words, or ''. */
  function lineProblemOf(line: any): string {
    if (!shown.value) return ''
    const problem = problems.value.get(form.lines.indexOf(line))
    return problem ? t(lineProblemKey(problem, { typedLines: typedLines.value })) : ''
  }

  function sayBlocked() {
    shown.value = true
    said = blockedWords()
    feedback.refused(said)
  }

  /** Read the lines of the invoice this document corrects, once for each invoice. Unread, its rows are asked like every row. */
  async function readCorrected() {
    const id = correctedId.value
    if (!id || corrected.value?.id === id) return
    try {
      const { invoice } = await getDocument(id)
      if (correctedId.value === id) corrected.value = { id, lines: invoice.lines ?? [] }
    } catch (e) { reportError(e) }
  }
  // Another invoice picked while the marks are shown: its lines are the ones the note may carry.
  watch(correctedId, () => { if (shown.value && found.value.size) void readCorrected() })

  /** Whether the lines may be sent; when not, every faulty row is marked and the top says which. */
  async function linesFit(): Promise<boolean> {
    // The server judges the rows afresh: the org's switch may have changed since it refused them.
    serverMarks.value = []
    if (found.value.size) await readCorrected()
    if (!found.value.size) return true
    sayBlocked()
    return false
  }

  /**
   * The server refused the lines (`422 line_without_article`, `line_zero_value`): mark the rows it names, and say so in
   * the reader's words. False when `data` is another refusal, which the caller says.
   */
  function refusedByServer(data: any): boolean {
    const rows = refusedRows(data, form.lines)
    if (!rows) return false
    serverMarks.value = [...rows].map(([i, problem]) => ({ line: form.lines[i], held: heldBy(form.lines[i]), problem }))
    // Issuing has already said the server's own words on the message line (`useDocumentIssue`).
    if (data.message) withdraw(data.message)
    sayBlocked()
    return true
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

  return { lineProblemOf, linesFit, refusedByServer }
}

export type FormLineChecks = ReturnType<typeof useFormLineChecks>
