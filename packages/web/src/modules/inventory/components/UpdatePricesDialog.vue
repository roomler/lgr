<template>
  <!-- `scrollable`: the prices scroll between the title and the buttons, which stay in view. -->
  <v-dialog :model-value="modelValue" max-width="640" scrollable @update:model-value="onModel">
    <v-card data-testid="update-prices-dialog">
      <v-card-title class="d-flex align-center">
        <v-icon class="mr-2">mdi-percent-outline</v-icon>
        <span>{{ $t('productPrices.title') }}</span>
      </v-card-title>

      <v-card-text>
        <template v-if="step === 'edit'">
          <!-- Which articles: the list's result on every page, or only the ticked ones when some are. -->
          <v-radio-group v-if="tickedCount" v-model="scope" :label="$t('productPrices.scope.label')" density="compact" hide-details data-testid="update-prices-scope">
            <v-radio value="result" :label="$t('productPrices.scope.result', { n: fmt(resultCount) })" data-testid="update-prices-scope-result" />
            <v-radio value="ticked" :label="$t('productPrices.scope.ticked', { n: fmt(tickedCount) })" data-testid="update-prices-scope-ticked" />
          </v-radio-group>
          <p v-else class="text-body-1" data-testid="update-prices-scope-result">{{ $t('productPrices.scope.result', { n: fmt(resultCount) }) }}</p>

          <v-divider class="my-3" />

          <strong>{{ $t('productPrices.pricesLabel') }}</strong>
          <p class="text-body-2 text-medium-emphasis mt-1 mb-2">{{ $t('productPrices.hint') }}</p>
          <div class="d-flex align-center flex-wrap ga-3 mb-2">
            <v-switch v-model="form.same" :label="$t('productPrices.same')" color="primary" density="compact" hide-details class="flex-grow-0" data-testid="update-prices-same" />
            <v-text-field
              v-if="form.same"
              v-model="form.samePercent"
              :label="$t('productPrices.percent')"
              suffix="%"
              inputmode="decimal"
              density="compact"
              hide-details="auto"
              :error-messages="percentError(form.samePercent, tr)"
              class="percent-field"
              data-testid="update-prices-same-percent"
            />
          </div>
          <div v-for="line in form.lines" :key="line.key" class="d-flex align-center ga-3" :data-testid="`update-prices-line-${line.key}`">
            <v-checkbox v-model="line.ticked" :label="line.label" density="compact" hide-details class="flex-grow-1" :data-testid="`update-prices-tick-${line.key}`" />
            <v-text-field
              v-if="!form.same"
              v-model="line.percent"
              :aria-label="`${line.label} %`"
              :disabled="!line.ticked"
              suffix="%"
              inputmode="decimal"
              density="compact"
              hide-details="auto"
              :error-messages="line.ticked ? percentError(line.percent, tr) : ''"
              class="percent-field"
              :data-testid="`update-prices-percent-${line.key}`"
            />
          </div>
        </template>

        <!-- The confirm step: what will change, counted by the server over the same articles, before anything does. -->
        <template v-else>
          <p class="text-body-1 mb-2">{{ scopeText }}</p>
          <ul class="mb-3 ps-5" data-testid="update-prices-summary">
            <li v-for="p in sent" :key="p.key">{{ labelOf(p.key) }}: {{ signedPercent(p.percent, fmtPercent) }}</li>
          </ul>
          <v-alert :type="preview && preview.productsUpdated ? 'warning' : 'info'" variant="tonal" density="compact" data-testid="update-prices-preview">
            {{ preview ? previewText(preview, tr, fmt) : '' }}
          </v-alert>
          <!-- #1231: the run confirmed is still going (409); the button asks again under its key. -->
          <v-alert v-if="stillRunning" type="info" variant="tonal" density="compact" class="mt-3" data-testid="update-prices-still-running">
            {{ $t('productPrices.stillRunning') }}
          </v-alert>
        </template>

        <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-3" data-testid="update-prices-error">
          {{ error }}
          <div v-if="retrySafe" class="mt-1" data-testid="update-prices-retry-safe">{{ $t('productPrices.retrySafe') }}</div>
        </v-alert>
      </v-card-text>

      <v-card-actions class="px-4 pb-3">
        <span v-if="busy" class="text-body-2 text-medium-emphasis" data-testid="update-prices-busy">{{ $t(step === 'edit' ? 'productPrices.counting' : 'productPrices.running') }}</span>
        <v-spacer />
        <v-btn variant="text" :disabled="busy" data-testid="update-prices-cancel" @click="close">{{ $t('common.cancel') }}</v-btn>
        <template v-if="step === 'edit'">
          <v-btn color="primary" variant="flat" :loading="busy" :disabled="!canApply(form)" data-testid="update-prices-apply" @click="count">
            {{ $t('common.apply') }}
          </v-btn>
        </template>
        <template v-else>
          <v-btn variant="text" :disabled="busy" data-testid="update-prices-back" @click="back">{{ $t('common.back') }}</v-btn>
          <v-btn
            color="primary"
            variant="flat"
            :loading="busy"
            :disabled="!preview || !preview.productsUpdated"
            data-testid="update-prices-confirm"
            @click="run"
          >
            {{ $t(stillRunning ? 'productPrices.checkAgain' : 'productPrices.confirm') }}
          </v-btn>
        </template>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script lang="ts">
import { newIdempotencyKey } from 'ui-shared/composables/idempotency'
import { createRunKeys } from '../composables/product-price-update'

/**
 * #1231: the confirmed run's `Idempotency-Key`, kept across the dialog's openings (it is mounted only while open): a
 * person who closes it after an error and confirms the same choice again retries that run, and never applies it twice.
 */
const runKeys = createRunKeys(newIdempotencyKey)
</script>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { CapabilityId } from 'config/access'
import { priceUpdateRow, type PriceUpdateKey } from 'config/price-update'
import { formatNumber } from 'ui-shared/format'
import { useAccess } from 'ui-shared/access/useAccess'
import type { ProductList } from 'ui-shared/composables/product-list/useProductList'
import type { ProductSelection } from 'ui-shared/composables/product-list/useProductSelection'
import { updatePrices, type UpdatePricesBody, type UpdatePricesResult } from '../api/pricing'
import {
  canApply,
  defaultPriceScope,
  emptyForm,
  isStillRunning,
  mayHaveRun,
  offeredPriceRows,
  percentError,
  previewText,
  priceLabel,
  signedPercent,
  updateBody,
  updateFailure,
  type PriceUpdateForm,
  type PriceUpdateScope,
} from '../composables/product-price-update'

/**
 * #1224 — Update Prices on the Products page: every price the role sees, each with a tick and its own percentage (or
 * one for all), over every article of the list's result or the ticked ones. Apply asks the server what would change
 * (`dryRun`); the confirm step says it; only then does the run write. What it decides is
 * `composables/product-price-update.ts`'s; this wires it to the page.
 *
 * Mounted when it opens (`v-if`): the selection, the list's filter and the counts are taken as they are then; the page
 * cannot change behind a modal.
 */
const props = defineProps<{
  modelValue: boolean
  list: ProductList
  selection: ProductSelection
}>()
const emit = defineEmits<{
  'update:modelValue': [open: boolean]
  done: [result: UpdatePricesResult]
}>()

const { t, locale } = useI18n()
const tr = (key: string, params?: Record<string, unknown>) => (params ? t(key, params) : t(key))
const fmt = (n: number) => formatNumber(n, { lang: locale.value, maxDecimals: 0 })
const fmtPercent = (n: number) => formatNumber(n, { lang: locale.value, maxDecimals: 3 })
const access = useAccess()

const rows = offeredPriceRows((cap: CapabilityId) => access.can(cap))
const labelOf = (key: PriceUpdateKey) => {
  const row = priceUpdateRow(key)
  return row ? priceLabel(row, tr, String(locale.value)) : key
}

const step = ref<'edit' | 'confirm'>('edit')
const busy = ref(false)
const error = ref('')
/** The confirmed run is still going: the server said so (409), and the button asks again. */
const stillRunning = ref(false)
/** The last run failed in a way that may have changed prices: pressing again finishes it, applying nothing twice. */
const retrySafe = ref(false)
const form = ref<PriceUpdateForm>(emptyForm(rows, (row) => priceLabel(row, tr, String(locale.value))))
const scope = ref<PriceUpdateScope>('result')
const preview = ref<UpdatePricesResult | null>(null)
/** The request the confirm step stands for: the run sends exactly what was counted. */
const counted = ref<UpdatePricesBody | null>(null)
/** The page as it was when the dialog opened. */
const taken = ref<{ selection: { productIds?: string[]; filter?: Record<string, string> }; listFilter: Record<string, string> }>({ selection: {}, listFilter: {} })
const resultCount = ref(0)
const tickedCount = ref(0)

const sent = computed(() => counted.value?.prices ?? [])
const scopeText = computed(() => (scope.value === 'ticked'
  ? t('productPrices.scope.ticked', { n: fmt(tickedCount.value) })
  : t('productPrices.scope.result', { n: fmt(resultCount.value) })))

function open() {
  const body = props.selection.body()
  taken.value = {
    selection: { ...(body.productIds ? { productIds: body.productIds } : {}), ...(body.filter ? { filter: body.filter } : {}) },
    listFilter: { ...(props.list.filters as Record<string, string>) },
  }
  resultCount.value = props.list.pagination.total
  tickedCount.value = props.selection.count
  scope.value = defaultPriceScope(tickedCount.value)
  form.value = emptyForm(rows, (row) => priceLabel(row, tr, String(locale.value)))
  step.value = 'edit'
  preview.value = null
  counted.value = null
  error.value = ''
  stillRunning.value = false
  retrySafe.value = false
  busy.value = false
}

/** Apply: the server counts what the run would change, over the same articles, and nothing is written yet. */
async function count() {
  if (!canApply(form.value) || busy.value) return
  const body = updateBody(scope.value, taken.value.selection, taken.value.listFilter, form.value, false)
  busy.value = true
  error.value = ''
  try {
    preview.value = await updatePrices({ ...body, dryRun: true })
    counted.value = body
    step.value = 'confirm'
  } catch (e) {
    error.value = updateFailure(e, tr)
  } finally {
    busy.value = false
  }
}

/**
 * The run, under its key (#1231): pressing again after an error or while it is still going sends the same key, and the
 * server answers that run's outcome or goes on with it, never applying it twice.
 */
async function run() {
  if (!counted.value || busy.value) return
  busy.value = true
  error.value = ''
  stillRunning.value = false
  retrySafe.value = false
  try {
    const result = await updatePrices(counted.value, runKeys.keyFor(counted.value))
    runKeys.done()
    emit('done', result)
    emit('update:modelValue', false)
  } catch (e) {
    if (isStillRunning(e)) {
      stillRunning.value = true
    } else {
      error.value = updateFailure(e, tr)
      retrySafe.value = mayHaveRun(e)
    }
  } finally {
    busy.value = false
  }
}

function back() {
  step.value = 'edit'
  error.value = ''
  stillRunning.value = false
  retrySafe.value = false
}

function close() { emit('update:modelValue', false) }
function onModel(v: boolean) { if (!v && !busy.value) close() }

watch(() => props.modelValue, (isOpen) => { if (isOpen) open() }, { immediate: true })
</script>

<style scoped>
/* Room for a percentage with three decimals and its sign, in every language's number format. */
.percent-field {
  flex: 0 0 140px;
  max-width: 140px;
}
</style>
