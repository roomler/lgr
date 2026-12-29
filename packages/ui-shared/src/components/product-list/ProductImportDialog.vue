<template>
  <!-- `scrollable`: the preview scrolls between the title and the buttons, which stay in view. -->
  <v-dialog :model-value="modelValue" max-width="760" scrollable @update:model-value="onModel">
    <v-card data-testid="product-import-dialog">
      <v-card-title class="d-flex align-center">
        <v-icon class="mr-2">mdi-upload</v-icon>
        <span>{{ $t('productImport.title') }}</span>
      </v-card-title>

      <v-card-text>
        <p class="text-body-2 text-medium-emphasis mb-3">{{ $t('productImport.hint') }}</p>
        <v-file-input
          v-model="file"
          accept=".xlsx"
          :label="$t('productImport.file')"
          prepend-icon="mdi-file-excel"
          show-size
          variant="outlined"
          density="compact"
          :disabled="busy || applied !== null"
          data-testid="product-import-file"
          @update:model-value="onFile"
        />

        <!-- The preview: what the import would change. Nothing is written until Apply. -->
        <template v-if="summary && applied === null">
          <div class="d-flex flex-wrap ga-4 text-body-2 mb-3" data-testid="product-import-counts">
            <span data-testid="product-import-rows">{{ $t('productImport.rows', { n: fmt(summary.rows) }) }}</span>
            <span data-testid="product-import-matched">{{ $t('productImport.matched', { n: fmt(summary.matched) }) }}</span>
            <span data-testid="product-import-changed">{{ $t('productImport.changedArticles', { n: fmt(summary.changedArticles) }) }}</span>
          </div>

          <!-- The fields the file carries: ticked as the dialog suggests, a field the role may not change disabled with why.
               The name is the tick's own label, so a click on it ticks. `flex-0-0`: a selection control grows from a
               zero width by default, which put the name in the middle of the row and took clicks that missed the box;
               only growing switched off, its label broke at every letter. -->
          <strong>{{ $t('productImport.fields') }}</strong>
          <p class="text-body-2 text-medium-emphasis mb-1">{{ $t('productImport.fieldsHint') }}</p>
          <div data-testid="product-import-fields">
            <div v-for="f in summary.fields" :key="f.key" class="d-flex align-center import-field" :data-testid="`product-import-field-${f.key}`">
              <v-checkbox-btn
                :model-value="ticked.includes(f.key)"
                :disabled="busy || !f.allowed"
                :label="fieldLabel(f.key, headings, tr)"
                density="compact"
                class="flex-0-0"
                :data-testid="`product-import-tick-${f.key}`"
                @update:model-value="tick(f.key)"
              />
              <v-spacer />
              <span v-if="f.allowed" class="text-body-2" :data-testid="`product-import-changes-${f.key}`">{{ $t('productImport.changes', { n: fmt(f.changes) }) }}</span>
              <span v-else class="text-body-2 text-medium-emphasis" :data-testid="`product-import-refusal-${f.key}`">
                <v-icon size="small" class="mr-1">mdi-information-outline</v-icon>{{ refusalText(f, tr) }}
              </span>
            </div>
          </div>
          <p v-if="summary.tiersFollowPurchase" class="text-body-2 text-medium-emphasis mt-2" data-testid="product-import-tiers-follow">
            {{ $t('productImport.tiersFollow', { n: fmt(summary.tiersFollowPurchase) }) }}
          </p>

          <!-- The categories an apply creates (a role without `categories.create` gets a problem per row instead). -->
          <div v-if="summary.newCategories.length" class="mt-3" data-testid="product-import-new-categories">
            <div class="text-body-2 mb-1">{{ $t('productImport.newCategories', { n: fmt(summary.newCategories.length) }) }}</div>
            <v-chip v-for="c in summary.newCategories" :key="c" size="small" class="mr-1 mb-1" prepend-icon="mdi-tag-outline">{{ c }}</v-chip>
          </div>
          <!-- #1832: a deleted category keeps its name, so an article of that name goes into it, and it stays deleted. -->
          <div v-if="summary.deletedCategories?.length" class="mt-3" data-testid="product-import-deleted-categories">
            <div class="text-body-2 mb-1">{{ $t('productImport.deletedCategories', { n: fmt(summary.deletedCategories.length) }) }}</div>
            <v-chip v-for="c in summary.deletedCategories" :key="c" size="small" color="warning" class="mr-1 mb-1" prepend-icon="mdi-tag-off-outline">{{ c }}</v-chip>
          </div>

          <!-- A quantity is a stock change: booked per warehouse as a completed inventory count. -->
          <template v-if="stockOffered">
            <v-divider class="my-3" />
            <strong>{{ $t('productImport.stock.title') }}</strong>
            <p class="text-body-2 text-medium-emphasis mb-2">{{ $t('productImport.stock.hint') }}</p>
            <v-select
              v-if="summary.stock.columns.includes('stock')"
              v-model="stockWarehouse"
              :items="warehouseItems"
              :label="$t('productImport.stock.warehouse')"
              prepend-inner-icon="mdi-warehouse"
              variant="outlined"
              density="compact"
              :disabled="busy"
              :hint="$t('productImport.stock.warehouseHint', { column: headings.stock ?? 'stock' })"
              persistent-hint
              class="mb-2"
              data-testid="product-import-warehouse"
              @update:model-value="onWarehouse"
            />
            <v-table v-if="summary.stock.changes.length" density="compact" data-testid="product-import-stock-changes">
              <thead>
                <tr>
                  <th>{{ $t('warehouse.warehouse') }}</th>
                  <th class="text-end">{{ $t('productImport.stock.articles') }}</th>
                  <th class="text-end">{{ $t('productImport.stock.difference') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="w in summary.stock.changes" :key="w.warehouseId" :data-testid="`product-import-stock-${w.warehouseId}`">
                  <td>{{ w.name }}</td>
                  <td class="text-end">{{ fmt(w.articles) }}</td>
                  <td class="text-end">{{ signed(w.difference) }}</td>
                </tr>
              </tbody>
            </v-table>
            <p v-else class="text-body-2 text-medium-emphasis" data-testid="product-import-stock-none">{{ $t('productImport.stock.none') }}</p>
          </template>

          <p v-if="summary.unknownColumns.length" class="text-body-2 text-medium-emphasis mt-3" data-testid="product-import-unknown">
            {{ $t('productImport.unknownColumns', { list: summary.unknownColumns.join(', ') }) }}
          </p>

          <!-- The rows it skips or cannot read, each list by row. -->
          <v-expansion-panels v-if="reports.length" variant="accordion" multiple class="mt-3" data-testid="product-import-reports">
            <v-expansion-panel v-for="r in reports" :key="r.key" :data-testid="`product-import-report-${r.key}`">
              <v-expansion-panel-title>
                <v-icon size="small" class="mr-2" color="warning">mdi-alert-outline</v-icon>{{ $t(`productImport.report.${r.key}`, { n: fmt(r.count) }) }}
              </v-expansion-panel-title>
              <v-expansion-panel-text>
                <div v-for="(line, i) in r.lines" :key="i" class="text-body-2">{{ line }}</div>
                <div v-if="r.count > r.lines.length" class="text-caption text-medium-emphasis mt-1">
                  {{ $t('productImport.report.more', { n: fmt(r.count - r.lines.length) }) }}
                </div>
              </v-expansion-panel-text>
            </v-expansion-panel>
          </v-expansion-panels>
        </template>

        <!-- What the apply wrote: the articles, the categories, and each count with the movement it booked. -->
        <template v-if="applied">
          <v-alert type="success" variant="tonal" density="compact" icon="mdi-check-circle-outline" data-testid="product-import-done">
            {{ $t('productImport.done.updated', { n: fmt(applied.updated) }) }}
          </v-alert>
          <div v-if="appliedFields.length" class="mt-2 text-body-2" data-testid="product-import-done-fields">
            <div v-for="f in appliedFields" :key="f.key">{{ $t('productImport.done.field', { field: fieldLabel(f.key, headings, tr), n: fmt(f.changes) }) }}</div>
          </div>
          <div v-if="applied.categories.length" class="mt-2 text-body-2" data-testid="product-import-done-categories">
            {{ $t('productImport.done.categories', { list: applied.categories.map((c) => c.name).join(', ') }) }}
          </div>
          <div v-for="c in applied.counts" :key="c.id" class="mt-2 text-body-2" data-testid="product-import-done-count">
            {{ $t('productImport.done.count', { warehouse: warehouseName(c.warehouseId) }) }}
            <EntityLink :label="c.number" :to="{ name: 'inventory.inventory-counts.edit', params: { id: c.id } }" data-testid="product-import-count-link" />
            <template v-if="c.movementId">
              · {{ $t('productImport.done.movement') }}
              <EntityLink :label="c.movementNumber || c.movementId" :to="{ name: 'inventory.movements.view', params: { id: c.movementId } }" data-testid="product-import-movement-link" />
            </template>
          </div>
        </template>

        <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-3" data-testid="product-import-error">{{ error }}</v-alert>
      </v-card-text>

      <v-card-actions class="px-4 pb-3">
        <span v-if="busy" class="text-body-2 text-medium-emphasis" data-testid="product-import-busy">
          {{ applying ? $t('productImport.applying') : $t('productImport.reading') }}
        </span>
        <v-spacer />
        <v-btn variant="text" :disabled="applying" data-testid="product-import-cancel" @click="close">{{ applied ? $t('common.close') : $t('common.cancel') }}</v-btn>
        <v-btn
          v-if="!applied"
          color="primary"
          variant="flat"
          prepend-icon="mdi-upload"
          :loading="applying"
          :disabled="busy || !canApply(summary, ticked)"
          data-testid="product-import-apply"
          @click="apply"
        >
          {{ $t('productImport.apply') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ProductImportOptions, ProductImportSummary } from 'config/product-import'
import { formatNumber, formatQuantity } from '../../format/format'
import EntityLink from '../EntityLink.vue'
import { exportHeadings } from './product-export-dialog'
import {
  IMPORT_LANGUAGES,
  canApply,
  catalogueTranslator,
  fieldLabel,
  fileRefusal,
  importFailure,
  importHeadings,
  importOptions,
  initialTicks,
  keptTicks,
  limitParams,
  refusalText,
  rowReports,
  toggleTick,
  warehouseLabelsOf,
} from './product-import-dialog'

/**
 * The Products page's Import (owner, 2026-12-14, #1225): the Export's Excel file back, with any of its columns in any
 * order, matched to the articles by SKU (`POST /warehouse/product/import`, `config/product-import`). A file chosen is
 * previewed at once (nothing written); the person ticks what to change, and Apply sends the same file again with the
 * ticks. What it decides is `product-import-dialog.ts`'s; this wires it to the page.
 *
 * Mounted when it opens (`v-if`). The page hands it the request (`send`: its API module's function), so the screen's
 * module makes the call (FR-32.24).
 */
const props = defineProps<{
  modelValue: boolean
  send: (file: File, options: ProductImportOptions) => Promise<ProductImportSummary>
}>()
const emit = defineEmits<{
  'update:modelValue': [open: boolean]
  /** It closed after an apply was sent: the page's list shows what changed. */
  applied: []
}>()

const { t, locale } = useI18n()
const tr = (key: string, params?: Record<string, unknown>) => (params ? t(key, params) : t(key))
const fmt = (n: number) => formatNumber(n, { lang: locale.value, maxDecimals: 0 })
const signed = (n: number) => (n > 0 ? '+' : '') + formatQuantity(n, { lang: locale.value })

/**
 * The four catalogues: a file's headings may be in any of the app's languages, and the app's i18n holds only the
 * person's. The same chunks `plugins/i18n` loads, so the person's own is not fetched twice.
 */
const CATALOGUES: Record<(typeof IMPORT_LANGUAGES)[number], () => Promise<{ default: Record<string, unknown> }>> = {
  en: () => import('../../locales/en.json'),
  bg: () => import('../../locales/bg.json'),
  de: () => import('../../locales/de.json'),
  mk: () => import('../../locales/mk.json'),
}

interface HeadingWords { headings: ProductImportOptions['headings']; warehouseLabels: string[] }
let words: Promise<HeadingWords> | null = null
/** The Export's headings in every language, and the word its header block names a warehouse by: once per opening. */
function headingWords(): Promise<HeadingWords> {
  words ??= Promise.all(IMPORT_LANGUAGES.map(async (l) => [l, catalogueTranslator((await CATALOGUES[l]()).default)] as const))
    .then((list) => {
      const translators = Object.fromEntries(list)
      return { headings: importHeadings(translators), warehouseLabels: warehouseLabelsOf(translators) }
    })
    .catch((e) => {
      // A catalogue that did not arrive is asked for again by the next request.
      words = null
      throw e
    })
  return words
}

// ── the dialog's state ──
const file = ref<File | File[] | null>(null)
const summary = ref<ProductImportSummary | null>(null)
const ticked = ref<string[]>([])
/** The warehouse the file's Stock column is of; '' for none (the column then changes nothing). */
const stockWarehouse = ref('')
const applied = ref<NonNullable<ProductImportSummary['applied']> | null>(null)
const appliedSummary = ref<ProductImportSummary | null>(null)
/** An apply was sent: even one that failed half way may have written, so the page reads its list again on close. */
const applySent = ref(false)
const busy = ref(false)
const applying = ref(false)
const error = ref('')
/** The newest request: an answer to an older one (another file, another warehouse) is dropped. */
let ticket = 0

/** The person's words for each Export column: the labels of the fields. */
const headings = computed(() => exportHeadings(tr, String(locale.value)))
const reports = computed(() => (summary.value ? rowReports(summary.value, tr, headings.value) : []))
const stockOffered = computed(() => !!summary.value?.fields.some((f) => f.key === 'quantity' && f.allowed))
const warehouseItems = computed(() => [
  { title: t('productImport.stock.noWarehouse'), value: '' },
  ...(summary.value?.stock.warehouses ?? []).map((w) => ({ title: w.name, value: w.id })),
])
const appliedFields = computed(() => (appliedSummary.value?.fields ?? []).filter((f) => f.changes > 0))

function warehouseName(id: string): string {
  return appliedSummary.value?.stock.warehouses.find((w) => w.id === id)?.name ?? ''
}

function chosenFile(): File | null {
  const f = file.value
  return (Array.isArray(f) ? f[0] : f) ?? null
}

/** The file with the options: a preview (`dryRun`) asks about every field, an apply names the ticked ones. */
async function request(f: File, dryRun: boolean): Promise<ProductImportSummary> {
  const w = await headingWords()
  return props.send(f, importOptions({
    dryRun,
    ticked: ticked.value,
    // Before the first preview the server suggests the warehouse; after it, the select says it ('' is none).
    stockWarehouseId: summary.value ? stockWarehouse.value || null : undefined,
    headings: w.headings,
    warehouseLabels: w.warehouseLabels,
    language: String(locale.value),
  }))
}

/** What the file would change. `again`: the same file with another warehouse; the person's ticks stay. */
async function preview(again: boolean) {
  const f = chosenFile()
  if (!f) return
  const mine = ++ticket
  busy.value = true
  error.value = ''
  try {
    const answer = await request(f, true)
    if (mine !== ticket) return
    ticked.value = again ? keptTicks(ticked.value, answer) : initialTicks(answer)
    summary.value = answer
    stockWarehouse.value = answer.stock.warehouseId ?? ''
  } catch (e) {
    if (mine === ticket) error.value = importFailure(e, tr, fmt)
  } finally {
    if (mine === ticket) busy.value = false
  }
}

function tick(key: string) {
  if (summary.value) ticked.value = toggleTick(ticked.value, key, summary.value)
}

function onFile() {
  ticket++
  summary.value = null
  ticked.value = []
  stockWarehouse.value = ''
  error.value = ''
  busy.value = false
  const f = chosenFile()
  if (!f) return
  const refusal = fileRefusal(f)
  if (refusal) {
    error.value = t(refusal, limitParams(fmt))
    return
  }
  void preview(false)
}

function onWarehouse() {
  if (summary.value) void preview(true)
}

async function apply() {
  const f = chosenFile()
  if (!f || busy.value || !canApply(summary.value, ticked.value)) return
  const mine = ++ticket
  busy.value = true
  applying.value = true
  applySent.value = true
  error.value = ''
  try {
    const answer = await request(f, false)
    if (mine !== ticket) return
    appliedSummary.value = answer
    applied.value = answer.applied ?? { updated: 0, categories: [], counts: [] }
  } catch (e) {
    if (mine === ticket) error.value = importFailure(e, tr, fmt)
  } finally {
    if (mine === ticket) {
      busy.value = false
      applying.value = false
    }
  }
}

// A preview writes nothing, so the dialog closes while one runs (its answer is dropped); an apply is waited for.
function close() {
  if (applying.value) return
  ticket++
  if (applySent.value) emit('applied')
  emit('update:modelValue', false)
}
function onModel(v: boolean) { if (!v) close() }

watch(() => props.modelValue, (isOpen) => {
  if (!isOpen) return
  // Each opening starts from no file; the catalogues start loading while the person picks one.
  ticket++
  file.value = null
  summary.value = null
  ticked.value = []
  stockWarehouse.value = ''
  applied.value = null
  appliedSummary.value = null
  applySent.value = false
  busy.value = false
  applying.value = false
  error.value = ''
  void headingWords().catch(() => { /* the preview that needs them asks again, and says so if it fails */ })
}, { immediate: true })
</script>

<style scoped>
.import-field {
  min-height: 36px;
}
</style>
