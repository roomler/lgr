<template>
  <EntityFormShell
    :title="isEdit ? $t('warehouse.editProduct') : $t('warehouse.newProduct')"
    :subtitle="isEdit ? form.name : ''"
    :status="isEdit ? { steps: [$t('common.active'), $t('common.archived')], current: form.isActive !== false ? $t('common.active') : $t('common.archived') } : undefined"
    :actions="formActions"
    :loading="loading"
    :load-error="loadError"
    :refusal="refusal"
    back-to="/products"
    @retry="loadProduct"
    @dismiss-refusal="dismissRefusal"
  >
    <!-- FR-22.47: what the article leads to, read from the article as stored. -->
    <template #header-actions>
      <ProductDocActions v-if="isEdit" :product="storedProduct" />
    </template>

    <LongWait :busy="loading" />
    <v-form ref="formRef" :disabled="!writes" @submit.prevent="handleSubmit">
      <ProductTabBar :active-tab="urlTab" :is-new="!isEdit" :product-id="(route.params.id as string) || ''" />
      <!-- Edit, Price and Settings: ONE form with the New Product dialog of every document line (owner, 2026-12-14). -->
      <ProductFormTabs :pf="pf" :tab="formTab" />
    </v-form>
  </EntityFormShell>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { sessionViewer } from 'ui-shared/composables/useStorageIdentity'
import { writesInventory } from 'ui-shared/nav/page-registry'
import { useRoute, useRouter } from 'vue-router'
import { useAppStore } from '../store/app.store'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { usePendingChanges } from 'ui-shared/composables/usePendingChanges'
import { useFormFeedback } from 'ui-shared/composables/useFormFeedback'
import { useProductForm } from 'ui-shared/composables/product-form/useProductForm'
import { PRODUCT_FORM_TABS, type ProductFormTab } from 'ui-shared/composables/product-form/tabs'
import ProductFormTabs from 'ui-shared/components/product-form/ProductFormTabs.vue'
import LongWait from 'ui-shared/components/LongWait.vue'
import EntityFormShell from 'ui-shared/components/EntityFormShell.vue'
import type { FormAction } from 'ui-shared/components/EntityFormShell.vue'
import ProductTabBar from '../components/ProductTabBar.vue'
import ProductDocActions from '../components/ProductDocActions.vue'
import type { ProductForActions } from '../composables/product-doc-actions'
import { createProduct, getProduct, updateProduct, type Product } from '../api/products'

const { t } = useI18n()
// FR-26.8.7: without `inventory.write` (a Seller) the page reads, and offers no New, Save or Delete.
const writes = writesInventory(sessionViewer())
const route = useRoute()
const router = useRouter()
const appStore = useAppStore()
const { showSuccess } = useSnackbar()
// FR-31.6 / .8: an article that did not load says so; a refused save stays at the top of the form.
const { loadError, refusal, loadStarted, loadFailed, refused, succeeded, dismissRefusal } = useFormFeedback()

const formRef = ref()
const loading = ref(false)
const isEdit = computed(() => !!route.params.id)
function orgUrl() { return `/org/${appStore.currentOrg?.id}` }

/**
 * The form's fields, prices and rules (`ui-shared/composables/product-form/useProductForm`), drawn by
 * `ProductFormTabs`. This page adds its frame: the article's address and other tabs, the edits kept for later, the
 * article as stored for its actions, and the save.
 */
const pf = useProductForm({ orgUrl, isEdit: () => isEdit.value })
const { form, priceTiers } = pf

// The address names the tab: `edit|pricing|settings`, the form's own names. The article's other tabs are other pages.
const urlTab = computed(() => (route.params.tab as string) || 'edit')
const formTab = computed<ProductFormTab>(() => PRODUCT_FORM_TABS.find(x => x.value === urlTab.value)?.value ?? 'edit')

/**
 * FR-22.47: the article as stored, which its „Продай" / „Резервирай" read — not the form, whose
 * „Активен" switch means nothing until it is saved. Null until the article has loaded.
 */
const storedProduct = ref<ProductForActions | null>(null)
function keepStored(p: Product) {
  storedProduct.value = {
    _id: p._id,
    isActive: p.isActive !== false,
    trackInventory: p.trackInventory !== false,
  }
}

const { markSaved, markLoaded, tryRestore, snapshot } = usePendingChanges({
  appId: 'inventory',
  entityType: 'product',
  icon: 'mdi-package-variant',
  // The tiers are part of what the form holds: left out, an edit of a tier alone was no unsaved change (the form
  // let it go without a word), and edits kept for later came back with an empty tier table.
  getFormData: () => ({ ...form, priceTiers: priceTiers.value }),
  getPreviewFields: () => [
    { label: t('warehouse.sku'), value: form.sku },
    { label: t('common.name'), value: form.name },
  ],
  setFormData: (data) => {
    const { priceTiers: pt, ...rest } = data
    // Edits kept before 2026-12-14 also carry `priceEntries`, the legacy prices no screen shows: not a field of the form.
    delete rest.priceEntries
    Object.assign(form, rest)
    if (Array.isArray(pt)) priceTiers.value = pt
  },
  isEdit: () => isEdit.value,
  entityId: () => route.params.id as string,
})

// ── EntityFormShell actions & smart buttons ──

const formActions = computed<FormAction[]>(() => {
  if (!writes) return []
  const actions: FormAction[] = [
    {
      label: t('common.save'),
      icon: 'mdi-content-save',
      color: 'primary',
      handler: handleSubmit,
      loading: loading.value,
    },
  ]
  if (isEdit.value) {
    actions.push({
      label: form.isActive !== false ? t('common.archive') : t('common.restore'),
      icon: form.isActive !== false ? 'mdi-archive' : 'mdi-archive-arrow-up',
      color: form.isActive !== false ? 'warning' : 'success',
      variant: 'outlined',
      handler: () => {
        form.isActive = !form.isActive
        handleSubmit()
      },
    })
  }
  return actions
})

// ── API ──

async function handleSubmit() {
  const { valid } = await formRef.value.validate()
  if (!valid) {
    // What must be filled is on the Edit tab. Asked from another tab, the save did nothing and said nothing: the
    // field that stops it is shown instead.
    if (urlTab.value !== 'edit' && pf.editTabIncomplete()) router.replace({ params: { ...route.params, tab: 'edit' } })
    return
  }
  loading.value = true
  try {
    // Every field and tier, the category's name following the chosen one, and no figure the role does not see.
    const payload = pf.payload()
    if (isEdit.value) {
      const { product } = await updateProduct(route.params.id as string, payload)
      // The form stays open on what it saved, on the current tab: an edit from here is unsaved again (FR-31.1).
      markSaved()
      keepStored(product)
      succeeded()
      showSuccess(t('common.savedSuccessfully'))
    } else {
      const { product } = await createProduct(payload)
      form.sku = product.sku || form.sku // the SKU the series gave it, when none was typed
      // The new article opens as itself in this same form: what is edited there is unsaved again.
      markSaved()
      succeeded()
      showSuccess(t('common.savedSuccessfully'))
      const newId = product._id
      if (newId) router.push({ name: 'inventory.products.edit', params: { id: newId, tab: urlTab.value } })
      else router.push({ name: 'inventory.products' })
    }
  } catch (e: any) {
    refused(e?.response?.data?.message || t('common.operationFailed'))
  } finally { loading.value = false }
}

onMounted(async () => {
  // Helpers the form offers, never a condition of reading the article: a role without contacts or categories (a role
  // made for products alone, FR-27.4) still opens it. `Promise.all` left the form empty on the first refusal.
  await Promise.allSettled([pf.tierContacts.search(), pf.fetchCategories()])
  if (tryRestore()) {
    // The form holds the restored edits; the header's actions still read the article as stored.
    if (isEdit.value) {
      getProduct(route.params.id as string)
        .then(({ product }) => {
          keepStored(product)
          // Edits kept before the tiers were kept with them: the table shows the stored tiers, not nothing.
          if (!priceTiers.value.length) {
            pf.showTiers(product)
            snapshot()
          }
        })
        .catch(() => { /* no actions until it can be read */ })
    } else if (!priceTiers.value.length) {
      pf.startNew()
    }
    return
  }
  if (isEdit.value) {
    await loadProduct()
  } else {
    // What a new article starts with is its clean state.
    await markLoaded(async () => {
      pf.startNew()
      await pf.applyOrgDefaultVat()
    })
  }
})

/** The article, read into the form; a failure is said by the form, with Back and Retry (FR-31.6). */
async function loadProduct() {
  loadStarted()
  try {
    const { product: p } = await getProduct(route.params.id as string)
    // The clean state is the loaded article, taken once the field watchers have run (FR-22.13, FR-31.2).
    await markLoaded(() => {
      pf.fillFrom(p)
      keepStored(p)
    })
  } catch (e) {
    loadFailed(e)
  }
}
</script>
