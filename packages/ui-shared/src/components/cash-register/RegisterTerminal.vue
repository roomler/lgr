<template>
  <!-- FR-21.29: one selling surface for every cash-register document — the till's
       (`/invoicing/cash-sales/new`) and the back-office form a saved sale opens on
       (`/invoicing/cash-sales/:id/edit`). Each keeps what is its own (the till: session, fiscal
       bridge, last sale, payment; the form: the document header) and hands it in through the slots. -->
  <v-row ref="terminalRoot" dense class="register-terminal">
    <!-- ── Left: the catalog ── -->
    <v-col v-if="!readonly" cols="12" md="7">
      <v-card variant="outlined" class="pa-3 register-catalog">
        <div class="d-flex ga-2 mb-3 flex-wrap">
          <v-text-field
            ref="searchField"
            v-model="search"
            :label="searchLabel || $t('pos.searchProducts')"
            prepend-inner-icon="mdi-magnify"
            single-line
            hide-details
            clearable
            autofocus
            style="min-width: 200px; flex: 2 1 220px"
            @update:model-value="onSearchChange"
            @keydown.enter.prevent="onSearchEnter"
            @keydown.f4.prevent="openDetails"
          />
          <!-- FR-28.25: the grid stays the till's search; "Details" is the Products list in a window, reading this
               catalog (active articles, this warehouse's stock), for the article the grid does not show. -->
          <ProductDetailsButton class="align-self-center" @click="openDetails" />
          <!-- Owner, 2026-12-14: an article the catalog does not have yet, made here in the Products page's form and put
               in the cart; what was typed in the search is its name. -->
          <NewProductButton class="align-self-center" :org-url="orgUrl" :name="search || ''" @created="addCreated" />
          <v-select
            v-model="categoryFilter"
            :items="categoryOptions"
            :label="$t('warehouse.category')"
            clearable
            hide-details
            density="compact"
            style="min-width: 150px; flex: 1 1 150px"
            @update:model-value="fetchCatalog(0)"
          />
          <v-select
            v-if="filters?.type"
            v-model="typeFilter"
            :items="typeOptions"
            :label="$t('common.type')"
            clearable
            hide-details
            density="compact"
            style="min-width: 130px; flex: 1 1 130px"
            @update:model-value="fetchCatalog(0)"
          />
          <TagInput
            v-if="filters?.tags"
            v-model="tagFilter"
            type="product"
            :org-url="orgUrl"
            :label="$t('pos.filterByTags')"
            style="min-width: 200px; flex: 2 1 200px"
            @update:model-value="fetchCatalog(0)"
          />
        </div>

        <div v-if="catalogLoading && !products.length" class="d-flex justify-center py-8">
          <v-progress-circular indeterminate color="primary" />
        </div>
        <!-- One article a row, the full width: its name on the first line; its code, its price and its stock
             on the second, the price and the stock lined up down the right edge. The stock's colour is the
             out-of-stock signal (the box itself is no longer tinted: a page of red rows reads as an error).
             Beside the cart the list scrolls in its own box (see the style). -->
        <div v-else ref="listEl" class="register-list" data-testid="register-list">
          <v-card
            v-for="p in products"
            :key="p.productId"
            class="register-card px-3"
            variant="tonal"
            data-testid="register-card"
            @click="pick([p])"
          >
            <div class="register-card-name text-body-1 font-weight-medium text-truncate" :title="p.productName" data-testid="register-card-name">{{ p.productName }}</div>
            <div class="register-card-meta">
              <span class="register-card-sku text-caption text-medium-emphasis text-truncate" data-testid="register-card-sku">{{ p.sku }}</span>
              <span class="register-card-price font-weight-bold" data-testid="register-card-price">{{ fmt(p.unitPrice || 0, 4) }}</span>
              <v-chip
                v-if="p.stockAvailable != null"
                :color="p.stockAvailable > 0 ? 'stock-in' : 'stock-out'"
                variant="tonal"
                density="compact"
                class="register-card-stock"
                data-testid="register-card-stock"
              >
                {{ $t('pos.stock') }}: {{ p.stockAvailable }}
              </v-chip>
            </div>
          </v-card>
          <div v-if="!products.length && !catalogLoading" class="text-center text-disabled pa-8">
            {{ $t('common.noData') }}
          </div>
        </div>
        <div v-if="totalPages > 1" class="d-flex justify-center mt-4">
          <v-pagination v-model="page" :length="totalPages" :total-visible="5" density="compact" @update:model-value="(p: number) => fetchCatalog(p - 1)" />
        </div>
      </v-card>
    </v-col>

    <!-- ── Right: the cart, its totals, and the door's own actions ── -->
    <v-col cols="12" :md="readonly ? 12 : 5">
      <v-card variant="outlined">
        <v-card-title class="d-flex align-center">
          {{ $t('pos.cart') }} ({{ lines.length }})
          <v-spacer />
          <!-- The door's own controls for its lines (the cash-sale form: its line columns). -->
          <slot name="cart-title" />
        </v-card-title>
        <v-card-text>
          <slot name="cart-top" />
          <v-list v-if="lines.length" density="compact">
            <v-list-item v-for="(line, idx) in lines" :key="rowKey(line)" :data-testid="`cart-line-${idx}`">
              <v-list-item-title class="register-line-name">{{ line.name ?? line.description }}</v-list-item-title>
              <v-list-item-subtitle class="d-flex align-center ga-1 flex-wrap">
                <template v-if="!readonly">
                  <slot name="line-price" :line="line" :idx="idx">
                    <span>{{ line.quantity }} x {{ fmt(line.unitPrice, 4) }}</span>
                    <span v-if="line.priceName" class="text-caption">({{ tierLabel(line.priceName, $i18n.locale) }})</span>
                    <PriceSelectButton
                      :product-id="line.productId"
                      :contact-id="contactId"
                      :quantity="line.quantity"
                      :org-url="orgUrl"
                      :currency="currency"
                      @select="emit('price', idx, $event)"
                    />
                  </slot>
                  <!-- The till's line discount, while its Discount column is on (owner, 2026-12-13): the invoice's cell,
                       taken as the quantity is: when the cursor leaves it, Enter back to the search, a scan to the search.
                       It reads „− 10 %", as a saved sale's line says it; a floating label would sit under the line's name. -->
                  <DecimalField
                    v-if="discountField"
                    :key="`discount-${discountResets[idx] || 0}`"
                    :model-value="line.discount || 0"
                    :decimals="2"
                    :min-decimals="0"
                    min="0"
                    max="100"
                    prefix="−"
                    suffix="%"
                    density="compact"
                    hide-details
                    variant="underlined"
                    :aria-label="$t('invoicing.discount')"
                    :title="$t('invoicing.discount')"
                    class="register-discount"
                    data-testid="cart-discount"
                    @change="(e: Event) => onDiscountTyped(idx, (e.target as HTMLInputElement).value)"
                    @focus="($event.target as HTMLInputElement)?.select()"
                    @keydown="onFigureKey"
                    @keydown.enter.prevent="focusSearch(true)"
                  />
                </template>
                <span v-else>{{ line.quantity }} × {{ fmt(line.unitPrice, 4) }}</span>
                <span v-if="readonly && Number(line.discount) > 0" data-testid="cart-line-discount">−{{ line.discount }} %</span>
              </v-list-item-subtitle>
              <template v-if="!readonly" #prepend>
                <div class="d-flex align-center mr-2">
                  <v-btn icon="mdi-minus" size="x-small" variant="text" :aria-label="$t('pos.decreaseQty')" @click="setQuantity(idx, Number(line.quantity || 0) - 1)" />
                  <!-- #145: a large quantity is typed, not clicked. A pick leaves the cursor here (`pick`);
                       Enter hands it back to the search, and the move away commits what was typed. -->
                  <DecimalField
                    :key="qtyResets[idx] || 0"
                    :model-value="line.quantity"
                    :decimals="FISCAL_QTY_DECIMALS"
                    :min-decimals="0"
                    min="0"
                    hide-details
                    density="compact"
                    variant="outlined"
                    class="register-qty mx-1"
                    :aria-label="$t('pos.quantity')"
                    data-testid="cart-qty"
                    @change="(e: Event) => onQuantityTyped(idx, (e.target as HTMLInputElement).value)"
                    @focus="($event.target as HTMLInputElement)?.select()"
                    @keydown="onFigureKey"
                    @keydown.enter.prevent="focusSearch(true)"
                  />
                  <v-btn icon="mdi-plus" size="x-small" variant="text" :aria-label="$t('pos.increaseQty')" @click="setQuantity(idx, Number(line.quantity || 0) + 1)" />
                </div>
              </template>
              <template #append>
                <span class="text-body-2 font-weight-bold mr-2">{{ fmt(lineGross(line)) }}</span>
                <v-btn v-if="!readonly" icon="mdi-close" size="x-small" variant="text" color="error" :aria-label="$t('common.delete')" @click="emit('remove', idx)" />
              </template>
            </v-list-item>
          </v-list>
          <div v-else-if="!$slots['cart-top']" class="text-center text-disabled pa-8">{{ $t('pos.emptyCart') }}</div>
        </v-card-text>
        <v-divider />
        <!-- FR-21.30: one totals function for every cash-register document — the till's, the server's
             check and the fiscal device's: gross rounded once per VAT rate. -->
        <v-card-text>
          <div class="d-flex justify-space-between mb-1"><span>{{ $t('pos.subtotal') }}</span><span data-testid="register-subtotal">{{ fmt(totals.subtotal) }}</span></div>
          <!-- As on an invoice's totals: while the door's discount is on, or a line has one (owner, 2026-12-13). -->
          <div v-if="showDiscount" class="d-flex justify-space-between mb-1">
            <span>{{ $t('invoicing.discountTotal') }}</span><span class="text-error" data-testid="register-discount">-{{ fmt(totals.discountTotal ?? 0) }}</span>
          </div>
          <div class="d-flex justify-space-between mb-1"><span>{{ $t('pos.tax') }}</span><span data-testid="register-tax">{{ fmt(totals.taxTotal) }}</span></div>
          <v-divider class="my-2" />
          <div class="d-flex justify-space-between text-h6"><span>{{ $t('pos.total') }}</span><span data-testid="register-total">{{ fmt(totals.total) }}</span></div>
        </v-card-text>
        <v-card-text v-if="$slots['cart-actions']">
          <slot name="cart-actions" :totals="totals" />
        </v-card-text>
      </v-card>
    </v-col>

    <!-- FR-28.26: a pick adds one unit, as a card click does; several ticked add one of each. -->
    <ProductPickerDialog
      v-if="!readonly"
      v-model="detailsOpen"
      source="till"
      multiple
      :org-url="orgUrl"
      :base-currency="currency"
      :locale="localeTag"
      :stock-warehouse-id="warehouseId"
      :initial-search="detailsText"
      @select="(p: any) => pick([p])"
      @select-many="pick"
    />
  </v-row>
</template>

<script lang="ts">
/** A cart line as either door holds it: the till's cart item, or a document line. */
export interface RegisterLine {
  productId: string
  name?: string
  description?: string
  quantity: number
  unitPrice: number
  taxRate?: number
  discount?: number
  priceName?: string
}
</script>

<!-- Generic over the door's own line (`L`), so the `line-price` slot hands a door back its line as it
     holds it: a document line's price trail, the till's cart item. Outside `<script setup>`, so the
     generic can name it. -->
<script setup lang="ts" generic="L extends RegisterLine">
import { rowKey } from '../../composables/row-key'
import { formatMoney, intlLocale } from '../../format/format'
import DecimalField from '../DecimalField.vue'
import { FISCAL_QTY_DECIMALS, formatQtyText, readFigure, roundTo } from '../../composables/price-precision'
import { SCAN_KEY_GAP_MS, SCAN_PACE_MS, paceOf, type KeyRun } from '../../composables/scan-burst'
import { textOf } from '../../composables/typed-insert'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, toRaw, watch, type ComponentPublicInstance } from 'vue'
import { useI18n } from 'vue-i18n'
import { useDisplay } from 'vuetify'
import { httpClient } from '../../composables/useHttpClient'
import { listensToScans } from '../../composables/pending-scans'
import { useSnackbar } from '../../composables/useSnackbar'
import TagInput from '../TagInput.vue'
import PriceSelectButton from '../PriceSelectButton.vue'
import { tierLabel } from 'config/price-tiers'
import ProductDetailsButton from '../ProductDetailsButton.vue'
import NewProductButton from '../product-form/NewProductButton.vue'
import ProductPickerDialog from '../ProductPickerDialog.vue'

/** An article as `/trade/pos/catalog` answers it. */
export interface RegisterCatalogProduct {
  productId: string
  productName: string
  sku?: string
  barcode?: string
  unitPrice: number
  taxRate: number
  unit?: string
  type?: string
  category?: string
  stockAvailable: number | null
}

// ⚠ A boolean prop that is not passed is `false`, not `undefined` (Vue's boolean casting): without
// the default, a door that never passes `active` (the back office) never loaded its catalog.
const props = withDefaults(defineProps<{
  orgUrl: string
  currency: string
  /** The warehouse whose stock and prices the catalog shows: the session's, or the document's. */
  warehouseId?: string | null
  lines: L[]
  /** A saved document: the cart only, no catalog, nothing editable. */
  readonly?: boolean
  /** Whether the catalog is live (the till's: only with an open session). */
  active?: boolean
  searchLabel?: string
  /** The till's extra filters. */
  filters?: { type?: boolean; tags?: boolean }
  /** The customer, for prices that depend on one. */
  contactId?: string
  /**
   * FR-21.30: the cart's totals and each line's gross, from `config/pos-totals#computePosTotals` —
   * the one function the till, the server's check and the fiscal device's arithmetic share. The
   * door computes them: it holds the lines.
   */
  totals: { subtotal: number; taxTotal: number; total: number; discountTotal?: number }
  lineGross: (line: L) => number
  /** The „Discount Total" row, `totals.discountTotal` off the subtotal (the door decides when, as an invoice does). */
  showDiscount?: boolean
  /** A discount field on each line, emitting `discount` (the till's, while its Discount column is on). */
  discountField?: boolean
}>(), { active: true, readonly: false, showDiscount: false, discountField: false })

const emit = defineEmits<{
  (e: 'add', product: RegisterCatalogProduct): void
  (e: 'quantity', idx: number, quantity: number): void
  (e: 'remove', idx: number): void
  (e: 'price', idx: number, option: any): void
  /** A line's discount, in percent, 0 to 100. */
  (e: 'discount', idx: number, discount: number): void
  /** A code that gave no article; `takeOut` takes it out of the search, where it stays otherwise. */
  (e: 'missed', code: string, takeOut: () => void): void
}>()

const { t, locale } = useI18n()
const { showSnackbar } = useSnackbar()

/** The app's language as a BCP 47 tag, for the figures the dialog prints. */
const localeTag = computed(() => intlLocale(String(locale.value)))

// ── FR-28.25: Details ──
const detailsOpen = ref(false)
/** What was typed in the grid's search when Details was asked for: the dialog opens searching for it. */
const detailsText = ref('')
function openDetails() {
  detailsText.value = search.value || ''
  detailsOpen.value = true
}

// ── A pick leaves the cursor in its line's quantity (goran, 2026-11-12) ──
//
// A click on an article, or a pick in Details, adds it (the door's `add`: a new line, or one more on
// the line that holds it) and puts the cursor in THAT line's quantity with its figure selected, so
// the clerk types how many at once. Several picked at once: the last one's line.
//
// Not the scanner's Enter in the search (`addTypedCode`): the next scan must land in the search
// again (FR-22.55). And not while the cart sits under the catalog (a phone): the cursor would pull
// the page down to the cart, away from the article just tapped, on every tap.
const terminalRoot = ref<ComponentPublicInstance | null>(null)
const { mdAndUp: cartBesideCatalog } = useDisplay()

async function pick(ps: RegisterCatalogProduct[]) {
  const last = ps[ps.length - 1]
  if (!last) return
  const before = new Map<RegisterLine, number>(props.lines.map((l) => [toRaw(l), Number(l.quantity)]))
  for (const p of ps) emit('add', p)
  if (!cartBesideCatalog.value) return
  // Both doors place the article before `add` returns; its line is on screen after this tick.
  await nextTick()
  // The line the door put it on: one that was not in the cart before, else the one whose quantity
  // grew. Neither (a door that refused it: a sale on its way) leaves the cursor where it was.
  const lines = props.lines
  let idx = lines.findIndex((l) => l.productId === last.productId && !before.has(toRaw(l)))
  if (idx < 0) idx = lines.findIndex((l) => l.productId === last.productId && Number(l.quantity) > (before.get(toRaw(l)) ?? Infinity))
  if (idx >= 0) focusQuantity(idx)
}

function focusQuantity(idx: number) {
  const root = terminalRoot.value?.$el as HTMLElement | undefined
  const input = root?.querySelectorAll<HTMLInputElement>('.register-qty input')[idx]
  if (!input) return
  input.focus()
  // Already focused (no focus event to select it): the figure is selected all the same.
  input.select()
}

/** The cursor back in the search; `select` so the next text typed or scanned replaces the last one. */
function focusSearch(select = false) {
  searchField.value?.focus()
  if (select) searchField.value?.select?.()
}

/**
 * Per line, bumped to put its quantity field back to the line's figure (the field is mounted anew).
 * A field shows what was typed in it until its line's quantity changes, so an entry that did NOT
 * change the quantity would otherwise stay on screen as if it had.
 */
const qtyResets = ref<Record<number, number>>({})
function resetQuantityField(idx: number) {
  qtyResets.value[idx] = (qtyResets.value[idx] || 0) + 1
}

/**
 * A whole number this long is a barcode, not a quantity. With the cursor left in a quantity after a
 * click, the next scan types its code there and ends with Enter, which as a quantity would sell
 * billions of units. It goes where a scan goes: to the search's lookup, which adds the article.
 */
const SCANNED_CODE = /^\d{8,}$/

/**
 * The keys typed last into a quantity or a discount without a pause, and what stood in the field before them: a code
 * read behind „2,5" still being typed made it 2.538 and gave no article (#1882). By its pace it is a code, and what
 * stood there is the figure.
 */
let keyRun: (KeyRun & { held: string }) | null = null
function onFigureKey(e: KeyboardEvent) {
  if (['Enter', 'Tab', 'Shift'].includes(e.key)) return
  if (e.key.length !== 1 || e.ctrlKey || e.metaKey) { keyRun = null; return }
  if (!keyRun || e.timeStamp - keyRun.last > SCAN_KEY_GAP_MS.number) keyRun = { typed: '', first: e.timeStamp, last: 0, held: textOf(e.target as HTMLInputElement) }
  keyRun.typed += e.key
  keyRun.last = e.timeStamp
}
/** What was entered, a code read behind a figure apart from it: the figure as text, and the code. */
function entered(typed: string): { figure: string | null; code: string } {
  const run = keyRun
  keyRun = null
  const code = typed.trim()
  if (!run || run.typed === code || !SCANNED_CODE.test(run.typed) || paceOf(run) > SCAN_PACE_MS) return { figure: null, code }
  const held = readFigure(run.held)
  return { figure: held === null || Number.isNaN(held) ? null : String(held), code: run.typed }
}

function onQuantityTyped(idx: number, typed: string) {
  const line = props.lines[idx]
  if (!line) return
  const before = line.quantity
  const { figure, code } = entered(typed)
  if (SCANNED_CODE.test(code)) {
    if (figure !== null) setQuantity(idx, figure)
    resetQuantityField(idx)
    search.value = code
    onSearchEnter()
    return
  }
  setQuantity(idx, typed)
  // The door kept the quantity it had (an unusable entry, or a sale on its way): show it, not the typing.
  if (props.lines[idx] === line && line.quantity === before && String(before) !== typed) resetQuantityField(idx)
}

/** Per line, as `qtyResets`, for the discount field. */
const discountResets = ref<Record<number, number>>({})

/**
 * A line's discount as typed (owner, 2026-12-13): percent, two decimals, held to the field's 0–100; an emptied field is
 * none. A scan that lands here, the cursor left in the field, is an article, as in the quantity: 100 % off a line would
 * be what the scanner's code otherwise meant.
 */
function onDiscountTyped(idx: number, typed: string) {
  const line = props.lines[idx]
  if (!line) return
  const before = Number(line.discount) || 0
  const { figure, code } = entered(typed)
  if (SCANNED_CODE.test(code)) {
    if (figure !== null) emit('discount', idx, discountOf(figure))
    discountResets.value[idx] = (discountResets.value[idx] || 0) + 1
    search.value = code
    onSearchEnter()
    return
  }
  emit('discount', idx, discountOf(code))
  // The door kept the discount it had (a sale on its way): show it, not the typing.
  if (props.lines[idx] === line && (Number(line.discount) || 0) === before && String(before) !== code) {
    discountResets.value[idx] = (discountResets.value[idx] || 0) + 1
  }
}

function discountOf(text: string): number {
  const d = Number(text)
  return Number.isFinite(d) ? Math.min(100, Math.max(0, Math.round(d * 100) / 100)) : 0
}

function fmt(n: number, decimals = 2) {
  return formatMoney(n || 0, props.currency || 'EUR', { decimals })
}

/**
 * #145: a typed quantity. Decimals are allowed (metres, kilograms); zero removes the line, which is
 * what the minus button does at 1; an empty or non-numeric entry goes back to 1 rather than leaving
 * a line the server would refuse. One below 0, or that is 0 at the device's three decimals, is
 * refused in words and the line keeps what it had (#1892).
 */
function setQuantity(idx: number, value: unknown) {
  // A number field reports a cleared entry, and one it cannot read, as '': `Number('')` is 0, which
  // removed the line. With the cursor left in the quantity after every pick, a stray Backspace did.
  if (typeof value === 'string' && !value.trim()) value = 1
  const q = Number(value)
  if (q === 0 || (typeof value === 'number' && value <= 0)) { emit('remove', idx); return }
  if (q < 0 || (q > 0 && roundTo(q, FISCAL_QTY_DECIMALS) === 0)) {
    showSnackbar(t('pos.quantityKept', { quantity: formatQtyText(Number(props.lines[idx]?.quantity) || 0) }), 'warning')
    return
  }
  // A fiscal device takes a quantity to three places (`FISCAL_QTY_DECIMALS`), and every line of the cart goes to one.
  emit('quantity', idx, Number.isFinite(q) && q > 0 ? roundTo(q, FISCAL_QTY_DECIMALS) : 1)
}

// ── The catalog ─────────────────────────────────────────────────────────────
const search = ref('')
const searchField = ref<{ focus: (how?: FocusOptions) => void; select?: () => void } | null>(null)
const categoryFilter = ref<string | null>(null)
const typeFilter = ref<string | null>(null)
const tagFilter = ref<string[]>([])
const categoryOptions = ref<{ title: string; value: string }[]>([])
const typeOptions = [
  { title: t('warehouse.goods'), value: 'goods' },
  { title: t('warehouse.service'), value: 'service' },
]
const products = ref<RegisterCatalogProduct[]>([])
const listEl = ref<HTMLElement | null>(null)
const page = ref(1)
const totalPages = ref(1)
const catalogLoading = ref(false)
let searchTimer: ReturnType<typeof setTimeout> | null = null
/** When a key last went into the search: a scan may be half way when a sale ends (`reset`). */
let typedAt = 0
/** A code waits for the grid of the one before it, and a save for the code (#1895): neither for ever. */
const LOOKUP_MS = 10_000

/** The grid's own parameters, besides the search: a code looked up on Enter is counted with them. */
function gridParams(): Record<string, any> {
  const params: Record<string, any> = {}
  if (props.warehouseId) params.warehouseId = props.warehouseId
  // The catalog filters `Product.category` by NAME. The till sent the category's id, so its filter
  // matched nothing; one component, one value.
  if (categoryFilter.value) params.category = categoryFilter.value
  if (typeFilter.value) params.type = typeFilter.value
  if (tagFilter.value.length) params.tags = tagFilter.value.join(',')
  return params
}

function onSearchChange() {
  typedAt = Date.now()
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => fetchCatalog(0), 300)
}

/** Catalog requests made, and the newest of them whose answer is on screen. */
let catalogSeq = 0
let catalogShown = 0
/** The search text of the grid on screen, or of the request about to replace it. */
let gridSearch = ''

async function fetchCatalog(p = 0) {
  if (props.readonly || props.active === false) return
  const seq = ++catalogSeq
  const text = search.value || ''
  gridSearch = text
  catalogLoading.value = true
  try {
    const params: Record<string, any> = { page: p, size: 24, ...gridParams() }
    if (text) params.search = text
    const { data } = await httpClient.get(`${props.orgUrl}/trade/pos/catalog`, { params, timeout: LOOKUP_MS })
    // An answer older than the one on screen (a debounced search answering after Enter has added
    // the article and cleared the search) must not put back a grid the user has left.
    if (seq < catalogShown) return
    catalogShown = seq
    products.value = data.products || []
    totalPages.value = data.totalPages || 1
    page.value = (data.page || 0) + 1
    // A new search or page starts at its first article, not where the last list was scrolled to.
    if (listEl.value) listEl.value.scrollTop = 0
  } catch {
    if (seq >= catalogShown) { catalogShown = seq; products.value = [] }
  } finally {
    if (seq >= catalogShown) catalogLoading.value = false
  }
}

async function fetchCategories() {
  try {
    const { data } = await httpClient.get(`${props.orgUrl}/warehouse/product-category`, { params: { size: 0 } })
    const cats = data.productCategories || data.categories || []
    categoryOptions.value = cats.map((c: any) => ({ title: c.name, value: c.name }))
  } catch { categoryOptions.value = [] }
}

// ── FR-22.55: Enter adds the article the search names ───────────────────────
//
// A barcode scanner types the code and presses Enter within milliseconds, before the 300 ms
// debounce has even filtered the grid, so the grid cannot say what was scanned: the server resolves
// the code (`/catalog/lookup`: the exact barcode, else the exact SKU, else the only article the
// search finds). Nothing unambiguous: nothing is added, the grid shows the search.
//
// Enters run in turn. A second scan typed while the first is still being looked up lands behind it
// in the search; the first takes only its own text out, so the second finds just its code.
let enterQueue: Promise<void> = Promise.resolve()
function onSearchEnter() {
  const look = startLooking()
  const add = () => addTypedCode(look)
  enterQueue = enterQueue.then(add, add)
}

// #1895: a save of the cart waits for the article of a code still looked up (`useAfterScans`), and says so if none came.
const looking = ref(0)
/** How many codes gave no article. */
let misses = 0
/** The codes looked up so far, and up to which of them a wait was given up: those are not waited for again (#1897), nor told again. */
let looks = 0
let givenUp = 0
function startLooking() {
  looking.value++
  return ++looks
}
function gaveNone(look: number) { if (look > givenUp) misses++ }
async function lookUp(code: string): Promise<RegisterCatalogProduct | null> {
  const { data } = await httpClient.get(`${props.orgUrl}/trade/pos/catalog/lookup`, { params: { ...gridParams(), code }, timeout: LOOKUP_MS })
  return data?.product ?? null
}
const settled = () => {
  if (!looking.value || givenUp === looks) return null
  const before = misses
  return new Promise<boolean>((done) => {
    const end = (came: boolean) => { stop(); clearTimeout(timer); done(came) }
    const stop = watch(looking, (n) => { if (!n) end(misses === before) }, { flush: 'sync' })
    // Codes are looked up in turn, so with a silent server each would add its own ten seconds.
    const timer = setTimeout(() => { givenUp = looks; end(false) }, LOOKUP_MS)
  })
}
let unlisten = () => {}
onMounted(() => { unlisten = listensToScans({ settled, missed: () => misses }) })
onBeforeUnmount(() => unlisten())

/**
 * The article made with New Product, into the cart as the till sells it: read through the catalog's own lookup (by its
 * SKU), so its price and stock are the grid's. One the catalog does not offer (made inactive) is only made.
 */
async function addCreated(created: { sku?: string; barcode?: string } | null) {
  const code = created?.sku || created?.barcode
  if (!code || props.readonly || props.active === false) return
  let product: RegisterCatalogProduct | null = null
  const look = startLooking()
  try {
    product = await lookUp(code)
  } catch { /* made, and the grid offers it: the clerk picks it there */ }
  const picked = product && pick([product]) // in the cart by now: only the cursor is awaited
  if (!product) gaveNone(look)
  looking.value--
  await picked
  await fetchCatalog(0)
}

async function addTypedCode(look: number) {
  const typed = search.value || ''
  const code = typed.trim()
  // Read-only by now, its answer lost: a code entered before is still looked up, so that the till can name its article.
  if (!code || props.active === false) { looking.value--; return }
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = null }
  let product: RegisterCatalogProduct | null = null
  try {
    product = await lookUp(code)
  } catch { /* the grid is the answer */ }
  const takeOut = () => {
    const now = search.value || ''
    search.value = now.startsWith(typed) ? now.slice(typed.length) : now
  }
  if (product) {
    emit('add', product)
    takeOut()
    searchField.value?.focus()
  } else {
    gaveNone(look)
    emit('missed', code, takeOut)
  }
  looking.value--
  if ((search.value || '') !== gridSearch) await fetchCatalog(0)
}

watch(() => [props.warehouseId, props.active], () => fetchCatalog(0))

onMounted(() => {
  if (props.readonly) return
  void fetchCategories()
  void fetchCatalog(0)
})

/**
 * What a door does after a sale: an empty search, the cursor in it, the stock figures fresh. ⚠ Not over a code that is looked
 * up or being read right now: it is the next customer's, and takes its own text out (#1897).
 */
function reset() {
  if (!looking.value && Date.now() - typedAt > SCAN_KEY_GAP_MS.number) search.value = ''
  searchField.value?.focus()
  return fetchCatalog(0)
}

defineExpose({ refresh: () => fetchCatalog(page.value - 1), reset, focusSearch: (still = false) => searchField.value?.focus({ preventScroll: still }) })
</script>

<style scoped>
.register-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
/* A row keeps its height when the list is capped (below): a flex item would shrink to fit instead. */
.register-list > * {
  flex-shrink: 0;
}
/* Beside the cart (md and up, as the columns) the list scrolls in its own box: the page, and the cart
   with it, stay where they are while the clerk looks down the list, so the cursor a pick puts in the
   cart (`pick`) does not pull the page back up to it, and the pager stays in view. 358px is what the
   till has above and below the list at 1366x768: the app bar, its title, the filters and the pager. */
@media (min-width: 960px) {
  .register-list {
    max-height: max(300px, calc(100vh - 358px));
    overflow-y: auto;
    padding-right: 4px;
  }
}
/* Two lines in under 50px: a laptop's list shows seven rows and more. */
.register-card {
  cursor: pointer;
  user-select: none;
  transition: transform 0.05s ease;
  padding-top: 3px;
  padding-bottom: 3px;
}
.register-card:active {
  transform: scale(0.995);
}
.register-card-name {
  line-height: 1.3;
}
/* The code takes what the price and the stock leave, and gives way first. */
.register-card-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.register-card-sku {
  flex: 1 1 auto;
  min-width: 0;
}
.register-card-price {
  flex: none;
  white-space: nowrap;
  font-size: 0.9375rem;
  font-variant-numeric: tabular-nums;
}
/* One width for every badge, so the prices beside them line up down the list. Its figure is read as the price beside
   it is (owner, 2026-12-10: the 14 px of a chip was not readable there): the price's 15 px, semibold. The width holds
   „Наличност: 9999" at that size (148 px), as 8.5rem held it at 14 px.
   Its ink is dark green / dark red on a pale tint of it, as the Products list's badges (owner, 2026-12-10, later:
   "darker text, more contrast"): the theme's `stock-in` / `stock-out`, tonal. The card is grey, so the badge stands on
   the surface's colour first: its tint and its contrast are then the list's (6.5:1), where over the grey they would
   fall under 5:1. */
.register-card .register-card-stock {
  flex: none;
  height: 22px;
  min-width: 9.25rem;
  justify-content: center;
  font-size: 0.9375rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  background-color: rgb(var(--v-theme-surface));
}
.register-line-name {
  white-space: normal;
  word-break: break-word;
}
.register-catalog {
  min-height: 420px;
}
/* #145: wide enough for a 5-digit quantity with decimals, narrow enough to keep the line on one row. */
.register-qty {
  width: 84px;
  flex: 0 0 84px;
}
.register-qty :deep(input) {
  text-align: center;
}
/* The till's line discount: „100.00 %" fits, as the cash-sale form's field. */
.register-discount {
  max-width: 90px;
  flex: 0 0 90px;
}
</style>
