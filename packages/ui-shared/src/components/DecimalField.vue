<template>
  <v-text-field
    ref="field"
    :model-value="text"
    :type="asText ? 'text' : 'number'"
    step="any"
    inputmode="decimal"
    class="decimal-field"
    :rules="checks"
    :error="error || wrong.marked.value"
    :title="wrong.marked.value ? $t('typedFigure.notNumber', { text: wrong.text.value }) : undefined"
    @update:model-value="onType"
    @update:focused="onFocused"
    @beforeinput="onBeforeinput"
    @input="onInput"
    @change="onChange"
    @click="onClick"
  />
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { QTY_DECIMALS, formatUpTo, isGrouped, plainFigure, readFigure, roundTo } from '../composables/price-precision'
import { insertedText, shownIn } from '../composables/typed-insert'
import { useTypedText } from '../composables/typed-figures'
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
 *   - Both signs, or a space or an apostrophe between thousands, are read too: „1 234,50" and „1.234,50" are 1234.5. A
 *     text that is no figure („3,,50") stays, is marked once the field is left, and stops the form's actions (#1882,
 *     `typed-figures.ts`): the model keeps what it held, and nothing is emitted for it. A letter typed goes in nowhere.
 *   - ⚠ A figure typed reaches who reads it at `change` too (the till's cart), and no later than the field is left: a
 *     browser sends none when the last key brings back the text a script put in („3,5," and a Backspace; the till sold 1).
 *   - No spin buttons, so the mouse wheel over a focused field changes nothing (the style below).
 *   - An emptied field is 0, and says so with `cleared` too: a parent for which an empty field means "no figure" (a
 *     goods receipt's product column, where a blank changes nothing on the article) takes that instead. Left, the
 *     field then shows what the parent holds: blank for no figure. With `blank` it is no figure at all, '', as a
 *     plain number field says it: an optional figure, or one its form asks for.
 *   - `rules` are asked of the figure (`''` for none), never of the text: „1 234,50" is not more than 2000.
 *
 * Every other attribute goes to the `v-text-field` (label, density, variant, suffix, disabled, `aria-label`, …).
 */
const props = defineProps<{
  modelValue?: number | string | null
  /** Decimal places kept of what is typed, and shown at rest. Not given: a plain figure, eight kept and shown as it is. */
  decimals?: number
  /** Show at least this many at rest, and more only when the figure has them (up to `decimals`). */
  minDecimals?: number
  /** Emptied, it holds nothing: `''` is told, never a 0 nobody typed. */
  blank?: boolean
  // Vuetify's own type of a rule is looser than the figure this one is handed.
  rules?: readonly ((figure: any) => any)[]
  error?: boolean
}>()

const places = () => props.decimals ?? QTY_DECIMALS
const least = () => props.minDecimals ?? (props.decimals === undefined ? 0 : undefined)

const emit = defineEmits<{
  'update:modelValue': [value: number]
  /** The person emptied the field (after `update:modelValue` with 0). */
  cleared: []
  /** A text that is no figure stands in the field: a parent whose late answer would come over it drops that answer (#1892). */
  unread: []
}>()

const field = ref<{ focus?: () => void; $el?: HTMLElement } | null>(null)
/** The caret into the field, for a parent that puts it there (the product form's first price, `ProductFormTabs`). */
defineExpose({ focus: () => field.value?.focus?.(), select: () => input()?.select() })

const isBlank = (value: unknown) => value === null || value === undefined || value === ''

/** The figure as the field shows it at rest. */
function atRest(value: unknown): string {
  return decimalFieldText(value, places(), { minDecimals: least() })
}

const text = ref(atRest(props.modelValue))
/** The figure the text stands for: what was typed last, or what the parent last handed in. */
let held = roundTo(props.modelValue, places())
/** The figure a listener to `change` knows: the one handed in, or the one last entered. */
let told = held
/** The person has typed since the field took focus. */
let typing = false
/** The figures typed since then: one handed back (a code read over it is taken back, `line-scan.ts`) is still to be told. */
const typedFigures = new Set<number>()
/** The field has the focus: a figure handed in is shown plain, and padded once the field is left (#1260). */
let focused = false

watch(() => [props.modelValue, places()] as const, ([value, decimals]) => {
  const next = roundTo(value, decimals)
  // The parent handing back the figure just typed is no reason to rewrite the text under the cursor.
  if (typing && next === held) return
  held = next
  if (!(focused && typedFigures.has(next))) told = next
  wrong.clear()
  asText.value = false
  text.value = decimalFieldText(value, decimals, { minDecimals: least(), focused })
})

const input = () => field.value?.$el?.querySelector('input') ?? null
/** What stands in the field is no figure (#1882): it stays, the model keeps what it held, and nothing is saved with it. */
const wrong = useTypedText(() => field.value?.$el, tell)
/** A text that is no figure is marked for that (`figuresRead` stops the form): no rule can judge it. */
const checks = computed(() => props.rules?.map((rule) => (shown: unknown) => wrong.text.value ? true : rule(readFigure(shown) ?? '')))
/** The field shows a text a number field cannot: „1 234,50", „3,,50". It takes text until it holds a figure and is left. */
const asText = ref(false)
/** The sign in the field was typed as a comma, and stands there as a point. */
let comma = false
let inserting = false
let heard = false

/** A number field that cannot read its text gives '' for it, and the `v-text-field` says nothing of '' after '': „2-" and „2-1". */
function onInput(e: Event) {
  if (!heard && !(e.target as HTMLInputElement).value) onType('')
  heard = false
}

function onType(value: unknown) {
  heard = typing = true
  text.value = value === null || value === undefined ? '' : String(value)
  const el = input()
  // „-", „1e", and where decimals are written with a comma „12.": the browser gives no text for what it cannot read.
  const typed = !text.value && el?.type === 'number' && el.validity.badInput ? Object.values(shownIn(el)).join('') : text.value
  const figure = readFigure(typed)
  if (Number.isNaN(figure)) {
    wrong.hold(typed)
    emit('unread')
    return
  }
  wrong.clear()
  held = roundTo(figure ?? 0, places())
  typedFigures.add(held)
  const none = !typed.trim()
  // As `v-model.number` gives it: the forms' types know no '' for a figure either way.
  emit('update:modelValue', none && props.blank ? ('' as unknown as number) : held)
  if (none) emit('cleared')
}

/** The field takes text from here on, `shown` in it. */
function takeText(el: HTMLInputElement, shown: string) {
  asText.value = true
  el.type = 'text'
  el.value = shown
}

/** It holds a figure again: a number field, as at rest. */
function takeNumber(el: HTMLInputElement | null) {
  if (!asText.value) return
  asText.value = false
  // Emptied is said as empty, as a number field says it: a 0 would take the line off the till's cart.
  text.value = text.value.trim() && formatUpTo(held, places())
  if (!el) return
  el.type = 'number'
  el.value = text.value
}

/**
 * What the number field would drop or misread as it is typed or pasted. One sign is a decimal point, and a comma goes in
 * as one. A second sign, a space or an apostrophe is part of „1.234,50" or „1 234,50": the text is shown as it is typed.
 * A pasted text goes in as the figure it stands for, or as it is when it is none.
 */
function onBeforeinput(e: InputEvent) {
  const el = e.target as HTMLInputElement
  if (inserting) return
  const typed = insertedText(e)
  if (!typed) return
  if (el.type !== 'number') {
    // Typed over the whole text: a number field again, and what is typed goes in as into any other.
    if (!el.value || el.selectionStart !== 0 || el.selectionEnd !== el.value.length) return
    asText.value = false
    comma = false
    el.type = 'number'
    el.value = text.value = ''
    // What the field cannot take alone is read below; the rest the browser puts in, over nothing.
  }
  const key = typed.length === 1
  if (key ? !/[.,\s'’]/.test(typed) : /^\d+$/.test(typed)) return
  const shown = shownIn(el)
  const { before, after } = shown
  const signed = /[.,]/.test(before + after)
  const figure = plainFigure(typed)
  e.preventDefault()
  if (key && !/[.,]/.test(typed)) {
    if (before) showText(el, shown, typed)
  } else if (key ? !signed : figure !== null && (isGrouped(typed) ? !before && !after : !signed || !/[.,]/.test(typed))) {
    if (/[.,]/.test(typed)) comma = typed.includes(',') && !isGrouped(typed)
    insert(key ? '.' : figure!)
  } else showText(el, shown, typed.trim() || typed)
}

function insert(what: string) {
  inserting = true
  document.execCommand('insertText', false, what)
  inserting = false
}

/** What the number field shows with `typed` in it, as a text: the cursor stays where it was. */
function showText(el: HTMLInputElement, { before, picked, after }: ReturnType<typeof shownIn>, typed: string) {
  const all = before + picked + after
  takeText(el, comma ? all.replace('.', ',') : all)
  el.setSelectionRange(before.length, before.length + picked.length)
  insert(typed)
}

/** Entered. A parent that takes the figure from this event (the till's cart) reads it off the field: never a text. */
function onChange(e: Event) {
  if (wrong.text.value) return e.stopImmediatePropagation()
  told = held
  const el = input()
  takeNumber(el)
  // „12." where decimals are written with a comma: the field shows it, and gives nothing for it.
  if (el?.validity.badInput) el.value = text.value = formatUpTo(held, places())
}

/** The figure typed is entered, if the browser did not say so. */
function tell() {
  if (!wrong.text.value && held !== told) input()?.dispatchEvent(new Event('change', { bubbles: true }))
}

/**
 * A zero nobody has typed is there to be typed over: „150" typed behind a padded „0.00" is 0.0015, and 0 where two decimals
 * are kept. So it is shown plain and selected once the cursor comes.
 */
function overZero() {
  const el = input()
  if (!el || el.readOnly || typing || held !== 0 || !text.value || wrong.text.value) return
  el.value = text.value = '0'
  el.select()
}

/** Clicked again, it stays so. ⚠ Not in the click itself: the browser takes the selection away after it, and „150" typed before the zero is 1500. */
function onClick() {
  setTimeout(() => { if (focused) overZero() })
}

function onFocused(isFocused: boolean) {
  focused = isFocused
  if (isFocused) {
    typedFigures.clear()
    overZero()
    return
  }
  comma = false
  typing = false
  if (wrong.text.value) {
    const el = input()
    text.value = wrong.text.value
    if (el) takeText(el, text.value)
    wrong.mark()
    return
  }
  takeNumber(input())
  tell()
  // Left: padded at rest, what was typed and a figure handed in while it had the focus alike. A parent that took the
  // emptied field as no figure holds none: the field shows that, not a 0 nobody will store.
  text.value = isBlank(props.modelValue) ? '' : atRest(held)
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
