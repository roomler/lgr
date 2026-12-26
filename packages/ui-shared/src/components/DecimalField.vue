<template>
  <v-text-field
    ref="field"
    :model-value="text"
    type="number"
    step="any"
    inputmode="decimal"
    class="decimal-field"
    @update:model-value="onType"
    @update:focused="onFocused"
    @keydown="onKeydown"
    @paste="onPaste"
  />
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { parseTyped, roundTo } from '../composables/price-precision'
import { decimalFieldText } from './decimal-field-text'

/**
 * A number with a count of decimals: a price to eight (0.00012345), a margin to three (2000.555), a line's quantity.
 *
 *   - At rest it shows every decimal (`2000.555`), so a column of figures reads as one; with `minDecimals` it shows at
 *     least that many and the rest only when the figure has them (`5`, `2.5` for a quantity; `12.5000`, `0.00012345`
 *     for a price, `PRICE_MIN_DECIMALS`).
 *   - While the person types, the text is theirs („12." on its way to 12.5) and the model already holds the figure
 *     rounded to `decimals`: a save by keyboard, with the field still focused, stores no ninth decimal.
 *   - ⚠ Never padded while it has the focus (#1260): a figure its parent hands in then (a reload that ends) is shown
 *     plain, `2.5`, and padded once the field is left. Padded under the cursor, „0.12" came back as „0.1200" and the
 *     keys still to come were taken as more decimals (`0.12003457`). The parent's figure still wins over the text:
 *     never write the typed one back over it, which loops with a parent that clamps.
 *   - ⚠ It emits only for what was TYPED. A figure it was handed is shown rounded and never written back: an article
 *     loaded with 0.0472312345 keeps it until somebody changes that price.
 *   - A decimal comma is a decimal point (FR-31.16), on every system: a number field drops a typed comma („1,5" became
 *     15), so the comma is typed as a point. A pasted figure with a comma is pasted with a point.
 *   - No spin buttons, so the mouse wheel over a focused field changes nothing (the style below).
 *   - An emptied field is 0, and says so with `cleared` too: a parent for which an empty field means "no figure" (a
 *     goods receipt's product column, where a blank changes nothing on the article) takes that instead. Left, the
 *     field then shows what the parent holds: blank for no figure.
 *
 * Every other attribute goes to the `v-text-field` (label, density, variant, suffix, disabled, `aria-label`, …).
 */
const props = defineProps<{
  modelValue?: number | string | null
  /** Decimal places kept of what is typed, and shown at rest. */
  decimals: number
  /** Show at least this many at rest, and more only when the figure has them (up to `decimals`). */
  minDecimals?: number
}>()

const emit = defineEmits<{
  'update:modelValue': [value: number]
  /** The person emptied the field (after `update:modelValue` with 0). */
  cleared: []
}>()

const field = ref<{ focus?: () => void } | null>(null)
/** The caret into the field, for a parent that puts it there (the product form's first price, `ProductFormTabs`). */
defineExpose({ focus: () => field.value?.focus?.() })

const isBlank = (value: unknown) => value === null || value === undefined || value === ''

/** The figure as the field shows it at rest. */
function atRest(value: unknown, decimals: number): string {
  return decimalFieldText(value, decimals, { minDecimals: props.minDecimals })
}

const text = ref(atRest(props.modelValue, props.decimals))
/** The figure the text stands for: what was typed last, or what the parent last handed in. */
let held = roundTo(props.modelValue, props.decimals)
/** The person has typed since the field took focus. */
let typing = false
/** The field has the focus: a figure handed in is shown plain, and padded once the field is left (#1260). */
let focused = false

watch(() => [props.modelValue, props.decimals] as const, ([value, decimals]) => {
  const next = roundTo(value, decimals)
  // The parent handing back the figure just typed is no reason to rewrite the text under the cursor.
  if (typing && next === held) return
  held = next
  text.value = decimalFieldText(value, decimals, { minDecimals: props.minDecimals, focused })
})

function onType(value: unknown) {
  typing = true
  text.value = value === null || value === undefined ? '' : String(value)
  held = roundTo(parseTyped(value) ?? 0, props.decimals)
  emit('update:modelValue', held)
  if (!text.value.trim()) emit('cleared')
}

function onFocused(isFocused: boolean) {
  focused = isFocused
  if (isFocused) return
  // Left: padded at rest, what was typed and a figure handed in while it had the focus alike. A parent that took the
  // emptied field as no figure holds none: the field shows that, not a 0 nobody will store.
  text.value = isBlank(props.modelValue) ? '' : atRest(held, props.decimals)
  typing = false
}

/** A comma typed is a point typed: the number field would drop it. */
function onKeydown(e: KeyboardEvent) {
  if (e.key !== ',' || e.ctrlKey || e.metaKey || e.altKey) return
  e.preventDefault()
  document.execCommand('insertText', false, '.')
}

/** A figure pasted with a decimal comma („12,5"): pasted with a point. */
function onPaste(e: ClipboardEvent) {
  const pasted = e.clipboardData?.getData('text') ?? ''
  if (!pasted.includes(',')) return
  e.preventDefault()
  document.execCommand('insertText', false, pasted.trim().replace(/\s/g, '').replace(',', '.'))
}
</script>

<style scoped>
/* No spin buttons: they take the room of two digits, step by a ten-thousandth, and turn a scroll of the wheel over a
   focused field into a changed price. `display: none` (not `appearance`) is what stops the wheel in Chrome. */
.decimal-field :deep(input[type='number']) {
  appearance: textfield;
  -moz-appearance: textfield;
}
.decimal-field :deep(input[type='number']::-webkit-inner-spin-button),
.decimal-field :deep(input[type='number']::-webkit-outer-spin-button) {
  display: none;
  margin: 0;
}
</style>
