<template>
  <!-- FR-27 `sales-docs.manual-price`: a role that may type a price gets the combobox, whose free text is a price; one
       that may not gets a select of the same prices, which takes no text at all (`typed`). -->
  <component
    :is="typed ? VCombobox : VSelect"
    ref="field"
    v-model:menu="menu"
    :model-value="wrong.text.value || currentDisplay"
    :items="comboItems"
    item-title="title"
    item-value="value"
    return-object
    :loading="loading"
    density="compact"
    hide-details
    variant="underlined"
    style="min-width: 130px"
    class="one-line-value price-combobox"
    :class="{ 'one-line-value--typing': typing }"
    :error="wrong.marked.value"
    :title="wrong.marked.value ? $t('typedFigure.notNumber', { text: wrong.text.value }) : undefined"
    :placeholder="$t('invoicing.unitPrice')"
    data-testid="price-combobox"
    :data-typed="typed ? 'true' : 'false'"
    @input="onInput"
    @update:model-value="onValueChange"
    @update:search="search = $event ?? ''"
    @update:focused="onFocused"
  >
    <template v-if="!typed" #prepend-inner>
      <v-icon size="x-small" icon="mdi-lock-outline" :title="$t('invoicing.pricePickOnly')" :aria-label="$t('invoicing.pricePickOnly')" data-testid="price-pick-only" />
    </template>
    <!-- Closed control shows ONLY the number (four decimals, no name); the "— {tag name}"
         appears only in the open dropdown items (#item below). min-width fits 4 decimals + arrow.
         ⚠ A `#selection` slot is what made the field grow a second line on focus: `one-line-value`
         (ui-shared/styles/line-grid.css) keeps it on one, and a typed price takes the number's place. -->
    <!-- The figure can be selected with the mouse and copied (owner, 2026-12-12). Vuetify cancels the default action
         of a mouse-down anywhere off its <input>, and that action is what starts a selection; the combobox's empty
         input also lay over the figure. The figure takes its own mouse-down and lies on top, so a drag or a
         double-click selects it, and a plain click opens the prices as before (`onValueClick`). -->
    <template #selection>
      <span
        class="text-truncate price-combobox__value"
        data-testid="price-value"
        @mousedown.stop="onValueMousedown"
        @click.stop="onValueClick"
        @dblclick.stop="menu = false"
      >{{ wrong.text.value || displayNumber }}</span>
    </template>
    <template #item="{ item, props: itemProps }">
      <v-list-item v-bind="itemProps">
        <template #prepend>
          <v-icon size="small" :color="typeColor(item.raw.raw?.type)">
            {{ typeIcon(item.raw.raw?.type) }}
          </v-icon>
        </template>
      </v-list-item>
    </template>
  </component>
</template>

<script setup lang="ts">
import { formatNumber } from '../format/format'
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import { VCombobox, VSelect } from 'vuetify/components'
import { fetchPriceOptions, formatPriceItem, priceOptionLabel, type PriceOption } from '../composables/usePriceOptions'
import { PRICE_DECIMALS, PRICE_MIN_DECIMALS, readPrice, roundPrice } from '../composables/price-precision'
import { useTypedText } from '../composables/typed-figures'
import { latestOnly } from '../composables/latest-only'
import { PRICE_LOOKUP_DELAY_MS, priceAsked, priceQuestion, waitingPriceLookup } from '../composables/price-lookups'

const props = withDefaults(defineProps<{
  modelValue: number
  productId?: string
  contactId?: string
  quantity?: number
  orgUrl: string
  currency?: string
  resolvedPrice?: number
  priceExplanation?: { type: string; label: string; price: number }[]
  /** When false, never overwrite modelValue with the backend-resolved price (lines
   *  loaded from a persisted document keep their historical price + explanation). */
  autoApplyResolved?: boolean
  /** List EVERY named price, the filterless „Цена N" slots included (`/pricing/options?all=true`,
   *  what PriceSelectButton shows). Off: only the prices that apply to this contact/quantity. */
  all?: boolean
  /**
   * FR-27 (`sales-docs.manual-price`): may the person TYPE a price? Off: only the prices offered here (and the line's
   * Select-price icon beside it) can be chosen; a price already on the line still shows as it is.
   */
  typed?: boolean
  /** How many times a person gave the line its price or its article: another count takes away a text that is no price. */
  given?: number
  /** How many times the line got the price it should have, here or by the form's own question (#1898). */
  came?: number
  /**
   * #1833: the line has its answer to this very question already (`answered`), from this field before its row was
   * scrolled away. Drawn again, it asks nothing until it is opened or its question changes.
   */
  answered?: boolean
}>(), {
  currency: 'EUR',
  quantity: 1,
  autoApplyResolved: true,
  all: false,
  typed: true,
})

const emit = defineEmits<{
  'update:modelValue': [price: number]
  'update:priceExplanation': [steps: { type: string; label: string; price: number }[]]
  'price-selected': [option: PriceOption | null]
  /**
   * The person typed or picked this price, so a resolved one must not come back over it.
   * `update:modelValue` cannot say so: a resolved price arrives by it too.
   */
  'chosen': []
  /** The resolved price is on the line. */
  'resolved': []
  /** The resolved price for this question (`priceQuestion`) is on the line, or there is none. */
  'answered': [question: string]
}>()

const { t, locale } = useI18n()
const options = ref<PriceOption[]>([])
const resolvedKey = ref('')
const loading = ref(false)
const field = ref<{ focus?: () => void; $el?: HTMLElement } | null>(null)
/** Something is typed into the field: it is shown in the price's place, on the same line. */
const search = ref('')
const typing = computed(() => !!search.value)
/**
 * The text typed for a price that is none (#1882): it stands in the price's place until the person types or picks a
 * price, empties it, or puts another article on the line. ⚠ A late answer (#1892) is none of these: it gives the line
 * its price under the text, and neither the text nor its mark goes. `VCombobox` is handed the text as its value while
 * it stands: it tells of a change only, and the price typed as it was before is none to a value that never changed.
 */
const wrong = useTypedText(() => field.value?.$el, () => { if (search.value.trim()) onValueChange(search.value) })
watch(() => [props.productId, props.given], () => wrong.clear())

const comboItems = computed(() =>
  options.value.map(opt => ({
    title: formatPriceItem({ ...opt, name: priceOptionLabel(opt, t, locale.value) }, props.currency),
    value: opt.price,
    raw: opt,
  }))
)

// Show the selected item (formatted) or raw number if no match
const currentDisplay = computed(() => {
  const match = comboItems.value.find(item => item.value === props.modelValue)
  return match || (props.modelValue != null ? String(props.modelValue) : '')
})

// Closed-state text: the price only, no name, like every price: four decimals at least, eight at most (FR-31 D-5:
// `12.5000`, `0.00012345`).
const displayNumber = computed(() => {
  if (props.modelValue == null || props.modelValue === ('' as any)) return ''
  const n = Number(props.modelValue)
  if (Number.isNaN(n)) return String(props.modelValue)
  return formatNumber(n, { minDecimals: PRICE_MIN_DECIMALS, maxDecimals: PRICE_DECIMALS, grouping: false })
})

function typeIcon(type?: string) {
  switch (type) {
    case 'base': return 'mdi-tag-outline'
    case 'tag': return 'mdi-label'
    case 'contact': return 'mdi-account'
    case 'category': return 'mdi-shape'
    case 'tier': return 'mdi-stairs'
    default: return 'mdi-currency-usd'
  }
}

function typeColor(type?: string) {
  switch (type) {
    case 'base': return 'grey'
    case 'tag': return 'blue'
    case 'contact': return 'green'
    case 'category': return 'orange'
    case 'tier': return 'purple'
    default: return 'grey'
  }
}

/**
 * FR-31.4: the prices of the latest question only. A slow answer for a quantity already replaced used to set the
 * line's price after the answer for the quantity on the screen.
 */
const lookup = latestOnly((signal, orgUrl: string, productId: string, contactId: string | undefined, quantity: number | undefined, all: boolean) =>
  fetchPriceOptions(orgUrl, productId, contactId, quantity, all, signal))

/** Which question a save waits for (#1895): the latest, and none once the person gave the price or the line is gone. */
let question = 0
/** `look`: the person opens the price to see the others. The line's price is no question then, so no answer holds no save (#1898). */
function loadOptions(look = false): Promise<void> {
  const mine = look ? question : ++question
  // #1833: a row drawn again has its price. Opened in a short document, the list is there already and changes nothing.
  const keeps = look && !!answeredBefore
  const came = props.came
  return priceAsked(() => readOptions(keeps), () => !keeps && mine === question && !!props.autoApplyResolved, { stands: () => look || props.came !== came })
}
async function readOptions(keeps: boolean) {
  if (!props.productId) {
    lookup.cancel()
    loading.value = false
    options.value = []
    return
  }
  loading.value = true
  const about = priceQuestion(props.productId, props.contactId, props.quantity)
  const answer = await lookup(props.orgUrl, props.productId, props.contactId, props.quantity, props.all)
  // A newer lookup owns the options and the spinner.
  if (!answer.latest) return
  options.value = answer.value.options
  resolvedKey.value = answer.value.resolvedKey
  loading.value = false

  // Auto-select the resolved option and emit its price
  await nextTick()
  if (!keeps) autoSelectResolved()
  if (answer.value.failed) throw new Error('no answer')
  // ⚠ Not without an answer: the line still waits for its price, so its row stays drawn (#1833) and a save says so (#1898).
  emit('answered', about)
}

/**
 * FR-31.5: the quantity's lookup waits for the typing to stop, so a three-digit quantity makes one lookup. While it
 * waits, leaving the quantity field or saving runs it at once (`flushPriceLookups`): the line never carries the price
 * of a quantity that was already replaced.
 */
let quantityTimer: ReturnType<typeof setTimeout> | null = null
let stopWaiting: (() => void) | null = null
function lookupNow(): Promise<void> {
  if (quantityTimer) { clearTimeout(quantityTimer); quantityTimer = null }
  stopWaiting?.()
  stopWaiting = null
  return deferred() ? Promise.resolve() : loadOptions()
}
function lookupAfterTyping() {
  answeredBefore = false
  if (deferred()) return
  if (quantityTimer) clearTimeout(quantityTimer)
  quantityTimer = setTimeout(() => { void lookupNow() }, PRICE_LOOKUP_DELAY_MS)
  if (!stopWaiting) stopWaiting = waitingPriceLookup(lookupNow)
}
onBeforeUnmount(() => {
  if (quantityTimer) clearTimeout(quantityTimer)
  stopWaiting?.()
  question++
  lookup.cancel()
})

/**
 * Build the full price explanation chain: always starts with selling price,
 * then shows the winning step (tag/contact/category) if different.
 */
function buildExplanationChain(selected: PriceOption): { type: string; label: string; price: number }[] {
  const steps: { type: string; label: string; price: number }[] = []

  // Step 1: Always include the base selling price as the starting point
  const base = options.value.find(o => o.type === 'base')
  if (base) {
    steps.push({ type: 'base', label: base.name, price: base.price })
  }

  // Step 2: If the selected option is not the base, add it as the override step
  if (selected.type !== 'base') {
    steps.push({ type: selected.type, label: selected.name, price: selected.price })
  }

  return steps
}

/**
 * After options load, find the option matching resolvedKey and emit its price.
 * This is the core of tag-based pricing: the backend resolves the best price
 * (base → category → tag lowest → contact), and we auto-select it here.
 */
function autoSelectResolved() {
  // Persisted lines are historical facts — never rewrite their price on load/refetch.
  if (!props.autoApplyResolved) return
  if (!resolvedKey.value || options.value.length === 0) return

  const resolved = options.value.find(o => o.key === resolvedKey.value)
  if (!resolved) return

  const chain = buildExplanationChain(resolved)
  emit('resolved')

  if (props.modelValue === resolved.price) {
    // Price is already correct — just ensure the explanation chain is set
    emit('update:priceExplanation', chain)
    return
  }

  // Emit the resolved price as the new value
  emit('update:modelValue', resolved.price)
  emit('update:priceExplanation', chain)
  emit('price-selected', resolved)
}

/** The person emptied the field: the text that was no price goes, and the line's own price shows. */
function onInput(e: Event) {
  if (!(e.target as HTMLInputElement).value) wrong.clear()
}

function onValueChange(val: any) {
  // With return-object, dropdown selection emits the full item object
  // Free-text entry emits a raw string
  let price: number | null
  let selectedOption: PriceOption | null = null

  if (val && typeof val === 'object' && 'value' in val) {
    // Dropdown selection — item object with { title, value, raw }
    price = Number(val.value)
    selectedOption = val.raw || null
  } else {
    // Free text is a price only for a role that may type one (FR-27 `sales-docs.manual-price`).
    if (!props.typed) return
    // Free-text entry — might be "10.00 — Selling price" or just "42.50". A comma is a decimal point: "12,5" is 12.5.
    // Kept to the decimals a price keeps, as a `DecimalField` keeps what is typed into it.
    const typed = readPrice(val)
    if (Number.isNaN(typed)) {
      wrong.hold(String(val).trim(), true)
      return
    }
    price = typed === null ? null : roundPrice(typed)
  }

  // Emptied (a Backspace over the price): the line keeps its own.
  if (price === null) wrong.clear()
  if (price === null || Number.isNaN(price) || price < 0) return

  wrong.clear()
  gaveIt()
  emit('update:modelValue', price)

  // Build full price explanation chain
  if (selectedOption) {
    // User selected from dropdown — build chain from base → selected
    emit('update:priceExplanation', buildExplanationChain(selectedOption))
  } else {
    // Free-text override — build chain from base → manual override
    const base = options.value.find(o => o.type === 'base')
    const steps: { type: string; label: string; price: number }[] = []
    if (base) steps.push({ type: 'base', label: base.name, price: base.price })
    // The label is the stored trail's marker, never read: the trail shows an override step as `pricing.manualOverride`.
    steps.push({ type: 'override', label: 'Manual override', price })
    emit('update:priceExplanation', steps)
  }

  emit('price-selected', selectedOption)
}

/**
 * The figure is text to select and copy (owner, 2026-12-12), and a click on it still opens the prices. Its mouse-down
 * never reaches the field, whose handler would cancel the selection; the click that ends it opens the menu, unless the
 * mouse selected something (a drag, a double-click), which stays selected for Ctrl+C; a double-click closes what its
 * first click opened. A click while the menu is open closes it: the mouse-down took the focus off the field.
 */
const menu = ref(false)
let menuWasOpen = false
function onValueMousedown() {
  menuWasOpen = menu.value
}
function onValueClick() {
  const selected = window.getSelection()
  if (selected && !selected.isCollapsed && selected.toString()) return
  if (menuWasOpen) {
    menu.value = false
    return
  }
  field.value?.focus?.()
  menu.value = true
}

/**
 * FR-30.10: a line that keeps its price (`autoApplyResolved` off: loaded from a saved document, or pinned) needs its
 * options only once someone opens its price, so it asks for them then. A saved document of 30 lines asked for 30 sets
 * of options as it opened, none of which could change a price. A line that applies the resolved price asks at once.
 */
const opened = ref(false)
/** Only as drawn: after a change of the article, the customer or the quantity it is a field like any other. */
let answeredBefore = props.answered
const deferred = () => (!props.autoApplyResolved || answeredBefore) && !opened.value
function onFocused(focused: boolean) {
  if (!focused) keepTyped()
  if (!focused || opened.value) return
  opened.value = true
  // The first question is on its way still: its answer is this one's.
  if (!loading.value && (!options.value.length || !resolvedKey.value)) void loadOptions(true)
}
/**
 * #1892: the price typed is the one the line already shows. The combobox takes no notice of it, so nothing said the
 * person gave it, and the answer still on its way came over it.
 */
function keepTyped() {
  const typed = readPrice(field.value?.$el?.querySelector('input')?.value)
  if (props.typed && typed !== null && !Number.isNaN(typed) && roundPrice(typed) === props.modelValue) gaveIt()
}
function gaveIt() {
  question++
  emit('chosen')
}
function maybeLoad() {
  if (deferred()) return
  void loadOptions()
}

// Watch for prop changes that should trigger re-fetch + auto-select
function askAgain() {
  answeredBefore = false
  maybeLoad()
}

watch(() => props.productId, askAgain)
watch(() => props.contactId, askAgain)
watch(() => props.all, askAgain)
watch(() => props.quantity, lookupAfterTyping, { flush: 'post' })
// A line that starts applying the resolved price (a change of contact re-resolves every line) asks now.
watch(() => props.autoApplyResolved, (on) => { if (on) { answeredBefore = false; void loadOptions() } })

onMounted(maybeLoad)
</script>

<style>
/* The figure fills the field's value area and lies over the combobox's search <input> (which `.one-line-value` lays
   over the value, see line-grid.css), and that empty input takes no mouse until something is typed in it: a drag that
   crossed into it lost the selection. While something is typed the figure is hidden, and the input takes the mouse.
   The figure keeps its place: its text follows the cell's alignment (`text-end` in a line grid). */
.price-combobox .v-combobox__selection,
.price-combobox .v-select__selection {
  position: relative;
  z-index: 1;
  flex: 1 1 auto;
  min-width: 0;
}
.price-combobox:not(.one-line-value--typing) .v-field__input > input {
  pointer-events: none;
}
.price-combobox .price-combobox__value {
  flex: 1 1 auto;
  min-width: 0;
  cursor: text;
  user-select: text;
}
</style>
