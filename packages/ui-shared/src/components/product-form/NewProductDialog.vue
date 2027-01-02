<template>
  <!-- A new article without leaving the document (FR-22.30): the Products page's own form, its three tabs and every field
       of them (owner, 2026-12-14). Mounted for one opening (`v-if`), so each opening starts a fresh article. Closes on a
       click outside or Esc only while nothing was changed: a form this long is not lost to a stray click. -->
  <!-- One height for the three tabs (the Pricing pane's, or the screen's: the pane scrolls inside it). Sized by its pane,
       the dialog re-centred on each tab, and the tab bar moved under the pointer between two clicks on it. On the
       dialog's box, not the card: the card is a flex child of it (`flex: 1 1 100%`), whose height a basis overrides. -->
  <v-dialog
    :model-value="modelValue"
    max-width="1100"
    height="min(820px, calc(100vh - 48px))"
    scrollable
    :persistent="dirty"
    @update:model-value="(v: boolean) => { if (!v) close() }"
  >
    <v-card data-testid="new-product-dialog">
      <v-card-title class="d-flex align-center ga-2">
        <v-icon color="primary">mdi-package-variant-plus</v-icon>
        {{ $t('warehouse.newProduct') }}
        <!-- Which article, whatever tab is open: the name is on the first one. -->
        <span v-if="pf.form.name" class="text-body-1 text-medium-emphasis text-truncate" data-testid="new-product-title-name">— {{ pf.form.name }}</span>
      </v-card-title>
      <v-tabs v-model="tab" density="compact" show-arrows class="px-4" data-testid="new-product-tabs">
        <v-tab v-for="x in PRODUCT_FORM_TABS" :key="x.value" :value="x.value" :data-testid="`new-product-tab-${x.value}`">
          <v-icon size="small" start>{{ x.icon }}</v-icon>
          {{ $t(x.labelKey) }}
        </v-tab>
      </v-tabs>
      <v-divider />
      <v-card-text>
        <v-defaults-provider :defaults="FIELD_DEFAULTS">
          <v-form ref="formRef" @submit.prevent="create">
            <ProductFormTabs ref="tabsRef" :pf="pf" v-model:tab="tab" :category-hint="categoryHint" />
          </v-form>
        </v-defaults-provider>
      </v-card-text>
      <v-divider />
      <!-- Over the buttons, outside the part that scrolls: seen from whatever tab and place the person is at. -->
      <div v-if="existing || error" class="px-4 pt-3">
        <!-- The catalog has it already: take that one rather than fork it. -->
        <v-alert v-if="existing" type="warning" variant="tonal" density="compact" data-testid="new-product-exists">
          {{ $t('warehouse.quickProduct.exists', { sku: existing.sku || '', name: existing.name || '' }) }}
          <template #append>
            <v-btn size="small" variant="flat" color="warning" data-testid="new-product-use-existing" @click="useExisting">{{ $t('warehouse.quickProduct.useExisting') }}</v-btn>
          </template>
        </v-alert>
        <v-alert v-else type="error" variant="tonal" density="compact" role="alert" data-testid="new-product-error">{{ error }}</v-alert>
      </div>
      <LongWait :busy="saving" class="px-4 pt-1" />
      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" data-testid="new-product-cancel" @click="close">{{ $t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="saving" data-testid="new-product-create" @click="create">{{ $t('common.create') }}</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useFigures } from '../../composables/typed-figures'
import { useProductForm } from '../../composables/product-form/useProductForm'
import { PRODUCT_FORM_TABS, type ProductFormTab } from '../../composables/product-form/tabs'
import { createProductFromLine } from '../../composables/product-form/product-form-api'
import ProductFormTabs from './ProductFormTabs.vue'
import LongWait from '../LongWait.vue'

/**
 * Where an article made from a line lands until it is recategorised: the server's default (`quick-product.service`),
 * which it makes the first time it is needed. A category the person picks instead is taken.
 */
const DEFAULT_CATEGORY = 'Общи'

/** The dialog's fields as the quick dialog had them: outlined and compact, so the three tabs fit a laptop's height. */
const FIELD_DEFAULTS = {
  VTextField: { density: 'compact', variant: 'outlined' },
  VTextarea: { density: 'compact', variant: 'outlined' },
  VSelect: { density: 'compact', variant: 'outlined' },
  VAutocomplete: { density: 'compact', variant: 'outlined' },
}

const props = defineProps<{
  modelValue: boolean
  /** `/org/<id>` of the tab's org. */
  orgUrl: string
  /** What was typed on the line: the new article's name. */
  initialName?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [open: boolean]
  /** The article the line should take: the one created, or the catalog's own when it had it. */
  created: [product: any]
}>()

const { t } = useI18n()
const { figuresRead } = useFigures()
const pf = useProductForm({ orgUrl: () => props.orgUrl, isEdit: () => false })

const tab = ref<ProductFormTab>('edit')
const formRef = ref<any>()
const tabsRef = ref<InstanceType<typeof ProductFormTabs> | null>(null)
const saving = ref(false)
const error = ref('')
const existing = ref<any | null>(null)

/** The form as it stood once the dialog had set it up: an edit since makes it `dirty`. */
const clean = ref<string | null>(null)
const state = () => JSON.stringify({ form: pf.form, tiers: pf.priceTiers.value })
const dirty = computed(() => clean.value !== null && state() !== clean.value)

/** The default category does not exist yet: the person is told it will be made, as the quick dialog told them. */
const categoryHint = computed(() =>
  (!pf.form.categoryId && pf.form.category === DEFAULT_CATEGORY && !pf.loadingCategories.value
    ? t('warehouse.quickProduct.defaultCategoryNew', { name: DEFAULT_CATEGORY })
    : ''))

onMounted(async () => {
  pf.form.name = String(props.initialName || '').replace(/\s+/g, ' ').trim()
  // „Общи" unless the person picks another: linked to the org's own once the categories are read.
  pf.form.category = DEFAULT_CATEGORY
  pf.startNew()
  // Helpers the form offers, never a condition of creating the article (a role that reads no categories still can).
  await Promise.allSettled([pf.tierContacts.search(), pf.fetchCategories(), pf.applyOrgDefaultVat()])
  pf.linkCategoryByName()
  await nextTick()
  clean.value = state()
  tabsRef.value?.focusName()
})

// The Price tab opens with the caret in its first price (the purchase price, else the selling one), as the quick dialog
// put it there: the name was typed on the line, the prices are what is left to type. Once the pane is drawn.
watch(tab, async (now) => {
  if (now !== 'pricing') return
  await nextTick()
  tabsRef.value?.focusFirstPrice()
})

function close() {
  emit('update:modelValue', false)
}

async function create() {
  if (!figuresRead()) return
  // What must be filled is on the Edit tab: asked from another tab, it is shown with the field that stops the save.
  if (pf.editTabIncomplete() && tab.value !== 'edit') {
    tab.value = 'edit'
    await nextTick()
  }
  const { valid } = await formRef.value.validate()
  if (!valid || pf.editTabIncomplete()) return
  saving.value = true
  error.value = ''
  existing.value = null
  try {
    const { product } = await createProductFromLine(props.orgUrl, { ...pf.payload() })
    emit('created', product)
    close()
  } catch (e: any) {
    const res = e?.response?.data
    if (res?.code === 'product_exists' && res.product) existing.value = res.product
    else error.value = res?.message || t('common.operationFailed')
  } finally {
    saving.value = false
  }
}

function useExisting() {
  if (!existing.value) return
  emit('created', existing.value)
  close()
}
</script>
