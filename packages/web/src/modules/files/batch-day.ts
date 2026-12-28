import { ref, watch, type Ref } from 'vue'

/** The day a batch's file names carry (`storeAvailability_20260914_223839.xlsx`), or '' when none does or they disagree. */
export function batchDay(names: string[]): string {
  const days = new Set<string>()
  for (const name of names) {
    const m = name.match(/_(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])_/)
    if (m) days.add(`${m[1]}-${m[2]}-${m[3]}`)
  }
  return days.size === 1 ? [...days][0]! : ''
}

/**
 * The day an upload is kept under, filled in from the batch the user just picked.
 *
 * A PlusMinus PDF has no date in its filename, so with this box left empty a whole day lands in
 * `inbox` — which is exactly what happened to 2026-09-14's 45 PDFs. The spreadsheets in the same
 * folder DO carry it, so read it from them and show it, rather than making the operator retype what
 * they just selected. Never over a date the user has typed; one filled in here goes with its batch,
 * or the next batch would be kept under the day of the one before.
 */
export function useBatchDay(files: Ref<File[]>): Ref<string> {
  const day = ref('')
  let filled = ''
  watch(files, (picked) => {
    if (day.value && day.value !== filled) return
    day.value = filled = batchDay((picked || []).map(f => String(f.name || '')))
  })
  return day
}
