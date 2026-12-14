import { computed, ref, watch, type ComputedRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { peekNextSku } from './product-form-api'

/** What the SKU field binds besides its value and label: Vuetify's text-field props. */
export interface SkuFieldProps {
  placeholder?: string
  persistentPlaceholder?: boolean
  hint?: string
  persistentHint?: boolean
}

/**
 * The SKU field of a NEW article (owner, 2026-12-09): it may stay empty, and the server then gives the article the next
 * SKU of the org's series, which the field shows as its placeholder (`GET /warehouse/product/next-sku`, a look that
 * draws nothing). A SKU typed there is kept as typed. An article being edited binds nothing: its field is as it was.
 */
export function useNextSku(isNew: () => boolean, orgUrl: () => string): ComputedRef<SkuFieldProps> {
  const { t } = useI18n()
  const next = ref('')
  // Asked each time the view becomes a new article's: the same view shows an article being edited.
  watch(isNew, async now => {
    next.value = ''
    if (!now) return
    try {
      next.value = (await peekNextSku(orgUrl())).next
    } catch {
      // No placeholder then: the server still gives the article the next SKU when the field is left empty.
    }
  }, { immediate: true })
  return computed(() => (isNew()
    ? { placeholder: next.value || undefined, persistentPlaceholder: !!next.value, hint: t('warehouse.skuAuto'), persistentHint: true }
    : {}))
}
