/**
 * FR-32.22 (#797): printing the document — the Print dialog's state, the user's last print settings, and the print
 * itself with its companion documents. What starts a print (the buttons, the Print dialog's answer, „Издай и
 * печатай") is `useDocumentForm`'s.
 */
import { computed, ref } from 'vue'
import { useInvoicingExport, lineColumnsParam, type CompanionDoc } from 'ui-shared/composables/useInvoicingExport'
import { documentColumns } from 'ui-shared/composables/useExportColumns'
import { readPrintSettings, writePrintSettings, type PrintSettings } from '../../print-settings'
import { createDelivery, getDocumentDeliveries, printCertificate, printDelivery } from '../../../api/deliveries'
import { deliveryRefusal, planPrintDelivery } from '../../deliveries'
import type { PrintChoice, PrintDeliveryChoice } from '../types'
import type { FormState } from './state'

type CreatedDelivery = Awaited<ReturnType<typeof createDelivery>>

export function useFormPrint(s: FormState) {
  const { t, route, appStore, showSuccess, showError, invoiceNumber, printNote, companionNumbers, deliveryState, selectedCols } = s

  // ── export ──
  const showExportDialog = ref(false)
  const { loading: filesLoading, exportOne } = useInvoicingExport(() => appStore.orgUrl())
  /** A print is under way, from its first request to its last file (`exportOne` alone is busy only per file). */
  const printing = ref(false)
  const exportLoading = computed(() => printing.value || filesLoading.value)

  /** FR-22.20: where a print starts — the user's last print settings (`../print-settings`). */
  const lastPrint = ref<PrintSettings>(readPrintSettings())

  /**
   * True once every file was handed to the browser as a download (`triggerBlobDownload`): the page may change after
   * that without losing it (#1264: „Издай и печатай" returns to the list after its print). False when it failed: why is
   * said, and the form stays.
   */
  async function onExportSingle(o: PrintChoice): Promise<boolean> {
    const id = route.params.id as string
    if (!id) return false
    // FR-35: one print at a time. A second click while a delivery was being made printed again and made a second one.
    if (printing.value) return false
    printing.value = true
    try {
      return await exportSingle(id, o)
    } finally {
      printing.value = false
    }
  }

  async function exportSingle(id: string, o: PrintChoice): Promise<boolean> {
    const base = invoiceNumber.value || id
    // The document itself, then one file per ticked companion. Sequential so the browser
    // treats them as user-initiated downloads rather than a popup burst.
    const jobs: Array<{ name: string; doc?: CompanionDoc }> = [{ name: base }]
    for (const c of o.companions || []) {
      jobs.push({ name: `${base}-${c}`, doc: c as CompanionDoc })
    }
    // Owner, 2026-12-10: the lines print with the grid's own columns, in its order (the Print dialog edits the same
    // choice). `columns` keeps only what it still decides.
    const lines = lineColumnsParam(selectedCols.value)
    const columns = documentColumns(o.columns)
    try {
      // FR-35: the new delivery is made before anything prints, so a refusal (nothing chosen, more than remains, an
      // over-delivery since the dialog opened, a role that makes none) comes before a download, not after it.
      const made = o.delivery?.create ? await makeDelivery(id, o.delivery) : null
      if (made === false) return false
      for (const job of jobs) {
        // The note and the line columns belong to the document itself; companion forms have their own layout.
        const printed = job.doc
          ? await exportOne(id, job.name, o.format, o.mode, columns, appStore.locale, job.doc)
          : await exportOne(id, job.name, o.format, o.mode, columns, appStore.locale, undefined, printNote.value, lines)
        // A companion's number, given by its first print and kept by every later one: the dialog shows it from now on.
        if (job.doc && printed.documentNumber) companionNumbers.value = { ...companionNumbers.value, [job.doc]: printed.documentNumber }
      }
      if (o.delivery) await printDeliveries(made, o.delivery, o.format)
      showExportDialog.value = false
      showSuccess(t('export.success'))
      // What the user printed with is where the next print starts.
      const settings: PrintSettings = { format: o.format, mode: o.mode, columns: columns.length ? columns : lastPrint.value.columns }
      lastPrint.value = settings
      writePrintSettings(settings)
      return true
    } catch (e: any) {
      showError(deliveryRefusal(e, t('export.failed')))
      return false
    }
  }

  /**
   * FR-35, before the document prints: a new delivery with its PPP (and a CERT over it when asked), made now, against
   * what remains now. False: refused here, said, nothing made (nothing chosen, more than a line has left). A refusal of
   * the server (an over-delivery since the dialog opened, a document out of reach) is thrown in its words.
   */
  async function makeDelivery(id: string, choice: PrintDeliveryChoice): Promise<CreatedDelivery | false> {
    const fresh = await getDocumentDeliveries(id)
    const plan = planPrintDelivery(fresh.lines, choice.quantities)
    if ('refused' in plan) {
      showError(t(plan.refused === 'over' ? 'orders.deliveries.printOverRemaining' : 'orders.deliveries.printNothingChosen'))
      return false
    }
    const made = await createDelivery({ invoiceId: id, lines: plan.lines, ...(choice.withCertificate ? { withCertificate: true } : {}) })
    deliveryState.value = made.state
    return made
  }

  /** After the document itself: the new delivery's PPP (and CERT), then the existing ones chosen to print again. */
  async function printDeliveries(made: CreatedDelivery | null, choice: PrintDeliveryChoice, format: 'xlsx' | 'pdf') {
    if (made) {
      await printDelivery(made.delivery, appStore.locale, format)
      if (made.certificate) await printCertificate(made.certificate, appStore.locale, format)
    }
    for (const d of choice.reprintDeliveries) await printDelivery({ _id: d }, appStore.locale, format)
    for (const c of choice.reprintCertificates) await printCertificate({ _id: c }, appStore.locale, format)
  }

  return { showExportDialog, exportLoading, lastPrint, onExportSingle }
}

export type FormPrint = ReturnType<typeof useFormPrint>
