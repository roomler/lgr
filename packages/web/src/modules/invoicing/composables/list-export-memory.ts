import { computed, ref } from 'vue'
import { rememberedSetting } from 'ui-shared/composables/useUserDefaults'
import type { ExportMode } from 'ui-shared/composables/useExportColumns'
import { readPrintSettings, writePrintSettings } from './print-settings'

/** What a list's Export remembers of this user's last export of the list (`lgr:list-export:<list>:<user>:<org>`). */
export interface ListExportMemory {
  /** The mode the list's own file was last exported in. */
  mode?: ExportMode
  /** The columns last chosen, per mode; `aggregated` the cash sales' per-product pivot's. */
  columns?: Partial<Record<ExportMode | 'aggregated', string[]>>
}

/** What the Export dialog confirms. */
export interface ListExportChoice {
  format: 'xlsx' | 'pdf'
  mode: ExportMode
  columns?: string[]
  aggregated?: boolean
  zip?: boolean
}

/**
 * #1438 (owner, 2026-12-20): a list's Export opens on the columns this user chose last, per user and org. The list's own
 * file remembers them per list and per mode (and the mode); „Original / ZIP" is the documents' print, so it starts
 * from the user's last print and is remembered as one (`print-settings.ts`, FR-22.20): the Print dialog and a row's
 * „Печат" then take the same choice. The line items are the line grid's own choice, remembered by the grid.
 */
export function useListExportMemory(list: string) {
  const store = rememberedSetting<ListExportMemory>(`list-export:${list}`)
  const memory = ref<ListExportMemory>(store.read() ?? {})
  const lastPrint = ref(readPrintSettings())

  function refresh() {
    memory.value = store.read() ?? {}
    lastPrint.value = readPrintSettings()
  }

  function remember(choice: ListExportChoice) {
    if (choice.zip) {
      writePrintSettings({ format: choice.format, mode: choice.mode, columns: [...(choice.columns ?? [])] })
    } else {
      const was = store.read() ?? {}
      const key = choice.aggregated ? 'aggregated' : choice.mode
      store.write({
        mode: choice.aggregated ? was.mode : choice.mode,
        columns: { ...(was.columns ?? {}), [key]: [...(choice.columns ?? [])] },
      })
    }
    refresh()
  }

  return {
    /** The mode the list's file opens in. */
    mode: computed(() => memory.value.mode),
    /** The list's remembered columns, per mode. */
    columns: computed(() => memory.value.columns ?? {}),
    /** Where „Original / ZIP" starts: the last print's mode and columns. */
    zipInitial: computed(() => ({ mode: lastPrint.value.mode, columns: lastPrint.value.columns })),
    remember,
    refresh,
  }
}
