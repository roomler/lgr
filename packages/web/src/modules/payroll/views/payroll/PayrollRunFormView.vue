<template>
  <EntityFormShell
    :title="isEdit ? $t('common.edit') + ' ' + $t('payroll.payrollRun') : $t('common.create') + ' ' + $t('payroll.payrollRun')"
    :subtitle="isEdit ? form.name : ''"
    :status="isEdit && runStatus ? { steps: ['Draft', 'Calculated', 'Approved', 'Paid'], current: runStatus.charAt(0).toUpperCase() + runStatus.slice(1) } : undefined"
    :actions="formActions"
    :loading="loading"
    :load-error="loadError"
    :refusal="refusal"
    @retry="fetchItem"
    @dismiss-refusal="dismissRefusal"
    back-to="/runs"
    :back-label="$t('payroll.payrollRuns')"
  >
    <v-form ref="formRef" @submit.prevent="handleSubmit">
      <v-text-field v-model="form.name" :label="$t('common.name')" density="compact" />
      <v-row>
        <v-col cols="12" md="6">
          <v-text-field v-model="form.periodStart" :label="$t('payroll.periodStart')" type="date" density="compact" />
        </v-col>
        <v-col cols="12" md="6">
          <v-text-field v-model="form.periodEnd" :label="$t('payroll.periodEnd')" type="date" density="compact" />
        </v-col>
      </v-row>

      <!-- #1814: the amounts are of the period they were calculated for: what another one does, before and after it is saved. -->
      <v-alert v-if="backToDraft" type="warning" variant="tonal" density="compact" class="mt-2" data-testid="run-back-to-draft">
        {{ $t('payroll.backToDraft') }}
      </v-alert>
      <v-alert v-else-if="runStatus === 'calculated' && periodChanged" type="info" variant="tonal" density="compact" class="mt-2" data-testid="run-period-changed">
        {{ $t('payroll.periodPutsBack') }}
      </v-alert>

      <!-- FR-32.12 (D-5): the generic run computes no overtime, bonuses or allowances, and says so. -->
      <v-alert v-if="isEdit && runEngine !== 'bg'" type="info" variant="tonal" density="compact" class="mt-2" data-testid="legacy-not-computed">
        {{ $t('payroll.legacyNotComputed') }}
      </v-alert>

      <!-- Employees breakdown (edit mode) -->
      <template v-if="isEdit && employees.length">
        <div class="text-subtitle-2 mt-4 mb-2">{{ $t('payroll.employees') }}</div>
        <v-table density="compact">
          <thead>
            <tr>
              <th>{{ $t('payroll.employee') }}</th>
              <th class="text-end">{{ $t('payroll.grossPay') }}</th>
              <th class="text-end">{{ $t('payroll.deductions') }}</th>
              <th class="text-end">{{ $t('payroll.netPay') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="emp in employees" :key="emp._id">
              <td>{{ emp.name }}</td>
              <td class="text-end">{{ formatCurrency(emp.grossPay) }}</td>
              <td class="text-end">{{ formatCurrency(emp.deductions) }}</td>
              <td class="text-end">{{ formatCurrency(emp.netPay) }}</td>
            </tr>
            <tr v-if="!employees.length">
              <td colspan="4" class="text-center text-grey">{{ $t('common.noData') }}</td>
            </tr>
          </tbody>
        </v-table>
      </template>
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
import { usePayrollStore } from '../../store/payroll.store'
import { useAppStore } from '../../store/app.store'
import { useCurrency } from 'ui-shared/composables/useCurrency'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { usePendingChanges } from 'ui-shared/composables/usePendingChanges'
import { useFormFeedback } from 'ui-shared/composables/useFormFeedback'
import EntityFormShell from 'ui-shared/components/EntityFormShell'
import type { FormAction } from 'ui-shared/components/EntityFormShell.vue'

const route = useRoute()
const router = useRouter()
const { t } = useI18n()
const store = usePayrollStore()
const appStore = useAppStore()
const { formatCurrency } = useCurrency()
const { showSuccess, showError } = useSnackbar()
// FR-31.6 / .8: a record that did not load says so; a refused action stays at the top of the form.
const { loadError, refusal, loadStarted, loadFailed, refused, succeeded, dismissRefusal } = useFormFeedback()

const isEdit = computed(() => !!route.params.id)
const loading = ref(false)
const saving = ref(false)
const formRef = ref()
const runStatus = ref('')
const runEngine = ref('')
const employees = ref<any[]>([])
const storedPeriod = ref({ from: '', to: '' })
const backToDraft = ref(false)

const form = ref({ _id: '', name: '', periodStart: '', periodEnd: '', currency: 'EUR' })

const { markSaved, markLoaded, tryRestore, saveFirst, mayWrite, noteRead, unsaved } = usePendingChanges({
  appId: 'payroll',
  entityType: 'payrollRun',
  icon: 'mdi-calculator',
  getFormData: () => ({ ...form.value }),
  getPreviewFields: () => [
    { label: t('common.name'), value: form.value.name || '' },
    { label: t('payroll.period'), value: form.value.periodStart || '' },
  ],
  setFormData: (data) => { form.value = { ...form.value, ...data } },
  isEdit: () => isEdit.value,
  entityId: () => route.params.id as string,
  record: { load: () => fetchItem(), read: async () => (({ data }) => data.payrollRun || data)(await httpClient.get(`${appStore.orgUrl()}/payroll/run/${route.params.id}`)), heldAs: { periodStart: 'period', periodEnd: 'period' } }, // #1808
})

const periodChanged = computed(() => form.value.periodStart !== storedPeriod.value.from || form.value.periodEnd !== storedPeriod.value.to)

/** What the server says of the run beside its fields: after a load, and after a save, which may put it back to draft. */
function takeState(item: any) {
  runStatus.value = item.status || ''
  runEngine.value = item.engine || ''
  employees.value = item.employees || []
  storedPeriod.value = { from: item.period?.from?.slice(0, 10) || '', to: item.period?.to?.slice(0, 10) || '' }
}

const formActions = computed<FormAction[]>(() => {
  const actions: FormAction[] = [
    { label: t('common.save'), color: 'primary', icon: 'mdi-content-save', handler: handleSubmit, cap: isEdit.value ? ['payroll-runs.create', 'payroll-runs.edit'] : 'payroll-runs.create', loading: saving.value },
  ]
  if (isEdit.value && (runStatus.value === 'draft' || runStatus.value === 'calculated')) {
    actions.push({ label: t(runStatus.value === 'calculated' || backToDraft.value ? 'payroll.calculateAgain' : 'payroll.calculate'), color: 'info', icon: 'mdi-calculator', handler: calculate, cap: ['payroll-runs.create', 'payroll-runs.edit'] })
  }
  if (isEdit.value && runStatus.value === 'calculated') {
    actions.push({ label: t('payroll.approve'), color: 'success', icon: 'mdi-check-circle', handler: approve, cap: 'payroll-runs.approve', disabled: unsaved.value, disabledHint: unsaved.value ? t('keptRecord.saveFirst') : undefined })
  }
  return actions
})

async function fetchItem() {
  if (!isEdit.value) return
  loading.value = true
  loadStarted()
  try {
    const { data } = await httpClient.get(`${appStore.orgUrl()}/payroll/run/${route.params.id}`)
    const item = data.payrollRun || data
    noteRead(item)
    await markLoaded(() => {
      form.value = { _id: item._id, name: item.name || '', periodStart: item.period?.from?.slice(0, 10) || '', periodEnd: item.period?.to?.slice(0, 10) || '', currency: item.currency || 'EUR' }
    })
    takeState(item)
    backToDraft.value = false
  } catch (e: any) {
    loadFailed(e)
  } finally {
    loading.value = false
  }
}

/** True when the run is stored as the form shows it. */
async function handleSubmit(): Promise<boolean> {
  saving.value = true
  try {
    const payload = { name: form.value.name, period: { from: form.value.periodStart, to: form.value.periodEnd }, currency: form.value.currency }
    if (isEdit.value) {
      if (!(await mayWrite())) return false
      const { data } = await httpClient.put(`${appStore.orgUrl()}/payroll/run/${route.params.id}`, payload)
      const calculated = runStatus.value === 'calculated'
      takeState(data.payrollRun || data)
      if (calculated && runStatus.value === 'draft') backToDraft.value = true
      noteRead(data.payrollRun || data)
    } else {
      const { data } = await httpClient.post(`${appStore.orgUrl()}/payroll/run`, payload)
      const newId = data.payrollRun?._id || data._id
      if (newId) {
        markSaved()
        succeeded()
        showSuccess(t('common.savedSuccessfully'))
        // The same form stays mounted, so nothing else reads the run's status for the next step.
        await router.replace({ name: 'payroll.runs.edit', params: { id: newId } })
        await fetchItem()
        return true
      }
    }
    markSaved()
    succeeded()
    showSuccess(t('common.savedSuccessfully'))
    return true
  } catch (e: any) {
    refused(e?.response?.data?.message || t('common.operationFailed'))
    return false
  } finally {
    saving.value = false
  }
}

// #1808: what is calculated is the run on the screen: its period used to be the stored one. Approve saves nothing: the
// amounts were calculated for the stored period, so with another on the screen it is not offered.
async function calculate() {
  if (!(await saveFirst(handleSubmit))) return
  try {
    await store.calculatePayroll(route.params.id as string)
    await fetchItem()
    succeeded()
    showSuccess(t('common.completedSuccessfully'))
  } catch (e: any) {
    refused(e?.response?.data?.message || t('common.operationFailed'))
  }
}

async function approve() {
  try {
    await store.approvePayroll(route.params.id as string)
    await fetchItem()
    succeeded()
    showSuccess(t('common.completedSuccessfully'))
  } catch (e: any) {
    refused(e?.response?.data?.code === 'amounts_not_of_period' ? t('payroll.amountsNotOfPeriod') : e?.response?.data?.message || t('common.operationFailed'))
  }
}

onMounted(async () => {
  if (isEdit.value) await fetchItem()
  tryRestore()
})
</script>
