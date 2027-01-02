<template>
  <EntityFormShell
    :title="isEdit ? $t('common.edit') + ' ' + $t('warehouse.category') : $t('common.create') + ' ' + $t('warehouse.category')"
    :subtitle="isEdit ? form.name : ''"
    :actions="formActions"
    :loading="loading"
    :load-error="loadError"
    :refusal="refusal"
    @retry="fetchItem"
    @dismiss-refusal="dismissRefusal"
    back-to="/categories"
    :back-label="$t('warehouse.categories')"
  >
    <v-form ref="formRef" :disabled="!writes" @submit.prevent="handleSubmit">
      <v-text-field v-model="form.name" :label="$t('common.name')" :rules="[rules.required]" density="compact" />
      <v-textarea v-model="form.description" :label="$t('common.description')" rows="3" density="compact" />
      <v-row>
        <v-col cols="12" md="4">
          <v-text-field v-model="form.icon" :label="$t('warehouse.categoryIcon')" placeholder="mdi-laptop" density="compact" />
        </v-col>
        <v-col cols="12" md="4">
          <v-text-field v-model="form.color" :label="$t('warehouse.categoryColor')" placeholder="#FF5733" density="compact" />
        </v-col>
        <v-col cols="12" md="4">
          <DecimalField v-model="form.sortOrder" :label="$t('warehouse.sortOrder')" blank density="compact" />
        </v-col>
      </v-row>
      <!-- #1805: the way back for a deleted one, whose name nothing else may take. The list's Delete is the way out. -->
      <v-switch v-if="deleted" v-model="form.isActive" :label="$t('common.active')" color="primary" density="compact" data-testid="category-active" />
    </v-form>

    <template #sidebar>
      <div class="text-caption text-medium-emphasis pa-2">{{ $t('common.noData') }}</div>
    </template>
  </EntityFormShell>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { sessionViewer } from 'ui-shared/composables/useStorageIdentity'
import { writesInventory } from 'ui-shared/nav/page-registry'
import { useAppStore } from '../store/app.store'
import { createProductCategory, getProductCategory, updateProductCategory } from '../api/product-categories'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { usePendingChanges } from 'ui-shared/composables/usePendingChanges'
import { useFormFeedback } from 'ui-shared/composables/useFormFeedback'
import EntityFormShell from 'ui-shared/components/EntityFormShell'
import type { FormAction } from 'ui-shared/components/EntityFormShell.vue'
import DecimalField from 'ui-shared/components/DecimalField.vue'

const route = useRoute()
const router = useRouter()
const { t } = useI18n()
// FR-26.8.7: without `inventory.write` (a Seller) the page reads, and offers no New, Save or Delete.
const writes = writesInventory(sessionViewer())
const appStore = useAppStore()
const { showSuccess, showError } = useSnackbar()
// FR-31.6 / .8: a record that did not load says so; a refused action stays at the top of the form.
const { loadError, refusal, loadStarted, loadFailed, refused, succeeded, dismissRefusal } = useFormFeedback()

const isEdit = computed(() => !!route.params.id)
const loading = ref(false)
const saving = ref(false)
const formRef = ref()

const emptyForm = () => ({ name: '', description: '', icon: '', color: '', sortOrder: 0, isActive: true })
const form = ref(emptyForm())
/** The category as stored is a deleted one: only then is its Active switch shown, and sent. */
const deleted = ref(false)

const { markSaved, markLoaded, tryRestore, mayWrite, noteRead } = usePendingChanges({
  appId: 'inventory',
  entityType: 'category',
  icon: 'mdi-shape',
  getFormData: () => ({ ...form.value }),
  getPreviewFields: () => [{ label: t('common.name'), value: form.value.name }],
  setFormData: (data) => { form.value = { ...form.value, ...data } },
  isEdit: () => isEdit.value,
  entityId: () => route.params.id as string,
  record: { load: () => fetchItem(), read: async () => (await getProductCategory(route.params.id as string)).productCategory }, // #1808
})

const rules = { required: (v: string) => !!v || t('validation.required') }

const formActions = computed<FormAction[]>(() => !writes ? [] : [
  { label: t('common.save'), color: 'primary', icon: 'mdi-content-save', handler: handleSubmit, loading: saving.value },
])

async function fetchItem() {
  if (!isEdit.value) return
  loading.value = true
  loadStarted()
  try {
    const { productCategory: item } = await getProductCategory(route.params.id as string)
    noteRead(item)
    await markLoaded(() => {
      form.value = {
        name: item.name,
        description: item.description || '',
        icon: item.icon || '',
        color: item.color || '',
        sortOrder: item.sortOrder ?? 0,
        isActive: item.isActive !== false,
      }
      deleted.value = item.isActive === false
    })
  } catch (e: any) {
    loadFailed(e)
  } finally {
    loading.value = false
  }
}

async function handleSubmit() {
  const { valid } = await formRef.value.validate()
  if (!valid) return
  saving.value = true
  const { isActive, ...fields } = form.value
  try {
    if (isEdit.value) {
      if (!(await mayWrite())) return
      const { productCategory } = await updateProductCategory(route.params.id as string, deleted.value ? { ...fields, isActive } : fields)
      noteRead(productCategory)
      deleted.value = productCategory.isActive === false
      form.value.isActive = !deleted.value // somebody may have deleted it while it stood open here
    } else {
      const { productCategory } = await createProductCategory(fields)
      const newId = productCategory._id
      if (newId) {
        noteRead(productCategory)
        markSaved()
        succeeded()
        showSuccess(t('common.savedSuccessfully'))
        router.replace({ name: 'inventory.categories.edit', params: { id: newId } })
        return
      }
    }
    markSaved()
    succeeded()
    showSuccess(t('common.savedSuccessfully'))
  } catch (e: any) {
    refused(e?.response?.data?.message || t('common.operationFailed'))
  } finally {
    saving.value = false
  }
}

onMounted(async () => {
  if (isEdit.value) await fetchItem()
  tryRestore()
})
</script>
