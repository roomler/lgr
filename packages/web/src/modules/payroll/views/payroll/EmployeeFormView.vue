<template>
  <v-container fluid>
    <div class="d-flex align-center mb-4">
      <v-btn :aria-label="$t('common.back')" :title="$t('common.back')" icon="mdi-arrow-left" variant="text" @click="$router.back()" />
      <h1 class="text-h4 ml-2">{{ isNew ? $t('payroll.newEmployee') : $t('payroll.editEmployee') }}</h1>
    </div>

    <!-- FR-31.6, as `EntityFormShell` says it: an employee that could not be read is said so, with Back and Retry. -->
    <v-card v-if="loadError" data-testid="form-load-error" :data-failure="loadError">
      <EmptyState
        :icon="loadError === 'not_found' ? 'mdi-file-question-outline' : loadError === 'forbidden' ? 'mdi-lock-outline' : 'mdi-cloud-alert-outline'"
        :title="$t(`common.loadFailure.${loadError}.title`)"
        :description="$t(`common.loadFailure.${loadError}.text`)"
      >
        <template #actions>
          <v-btn variant="text" data-testid="form-load-error-back" @click="$router.back()">{{ $t('common.back') }}</v-btn>
          <v-btn color="primary" variant="flat" data-testid="form-load-error-retry" @click="loadEmployee">{{ $t('common.retry') }}</v-btn>
        </template>
      </EmptyState>
    </v-card>
    <v-card v-else>
      <!-- #1260, as `EntityFormShell` does it: until the form holds the employee, no field takes typing and Save does
           nothing. -->
      <v-progress-linear v-if="recordLoadPending" indeterminate absolute location="top" color="primary" height="2" data-testid="form-record-load" />
      <!-- #1808: this page has no form shell to say it. -->
      <KeptRecordAlert />
      <fieldset class="form-record-load" role="presentation" :disabled="recordLoadPending || undefined" :inert="recordLoadPending || undefined">
      <v-card-text>
        <v-tabs v-model="tab">
          <v-tab value="personal">{{ $t('payroll.personalInfo') }}</v-tab>
          <v-tab value="employment">{{ $t('payroll.employmentDetails') }}</v-tab>
          <v-tab value="salary">{{ $t('payroll.salary') }}</v-tab>
          <v-tab value="deductions">{{ $t('payroll.deductions') }}</v-tab>
          <v-tab value="benefits">{{ $t('payroll.benefits') }}</v-tab>
        </v-tabs>
        <v-tabs-window v-model="tab" class="mt-6 pt-4">
          <v-tabs-window-item value="personal">
            <v-row>
              <v-col cols="4"><v-text-field v-model="form.firstName" :label="$t('common.firstName')" /></v-col>
              <v-col cols="4"><v-text-field v-model="form.middleName" :label="$t('common.middleName')" /></v-col>
              <v-col cols="4"><v-text-field v-model="form.lastName" :label="$t('common.lastName')" /></v-col>
              <v-col cols="6"><v-text-field v-model="form.email" :label="$t('common.email')" type="email" /></v-col>
              <v-col cols="6"><v-text-field v-model="form.phone" :label="$t('common.phone')" /></v-col>
              <EmployeePersonalNotice :personal="personal" :employee-id="String(route.params.id || '')" />
              <v-col cols="6"><v-text-field v-model="personal.values.dateOfBirth" :readonly="!personal.editable.value" :label="$t('payroll.dateOfBirth')" type="date" /></v-col>
              <v-col cols="6"><v-text-field v-model="personal.values.nationalId" :readonly="!personal.editable.value" :label="$t('payroll.nationalId')" /></v-col>
              <v-col cols="6"><v-text-field v-model="personal.values.address.street" :readonly="!personal.editable.value" :label="$t('payroll.street')" /></v-col>
              <v-col cols="6"><v-text-field v-model="personal.values.address.city" :readonly="!personal.editable.value" :label="$t('payroll.city')" /></v-col>
              <v-col cols="4"><v-text-field v-model="personal.values.address.state" :readonly="!personal.editable.value" :label="$t('payroll.state')" /></v-col>
              <v-col cols="4"><v-text-field v-model="personal.values.address.postalCode" :readonly="!personal.editable.value" :label="$t('payroll.postalCode')" /></v-col>
              <v-col cols="4"><v-text-field v-model="personal.values.address.country" :readonly="!personal.editable.value" :label="$t('payroll.country')" /></v-col>
            </v-row>
          </v-tabs-window-item>

          <v-tabs-window-item value="employment">
            <v-row>
              <v-col cols="6"><v-text-field v-model="form.employeeNumber" :label="$t('payroll.employeeNumber')" /></v-col>
              <v-col cols="6"><v-text-field v-model="form.department" :label="$t('payroll.department')" /></v-col>
              <v-col cols="6"><v-text-field v-model="form.position" :label="$t('payroll.position')" /></v-col>
              <v-col cols="6">
                <v-select v-model="form.employmentType" :label="$t('payroll.employmentType')" :items="employmentTypes" />
              </v-col>
              <v-col cols="6"><v-text-field v-model="form.contractStartDate" :label="$t('payroll.contractStartDate')" type="date" /></v-col>
              <v-col cols="6"><v-text-field v-model="form.contractEndDate" :label="$t('payroll.contractEndDate')" type="date" /></v-col>
              <v-col cols="6"><v-text-field v-model="form.probationEndDate" :label="$t('payroll.probationEndDate')" type="date" /></v-col>
              <v-col cols="6">
                <v-select v-model="form.status" :label="$t('common.status')" :items="statuses" />
              </v-col>
            </v-row>
          </v-tabs-window-item>

          <v-tabs-window-item value="salary">
            <v-row>
              <v-col cols="6"><CurrencyInput v-model="form.salary.baseSalary" :label="$t('payroll.baseSalary')" /></v-col>
              <v-col cols="3"><v-text-field v-model="form.salary.currency" :label="$t('payroll.currency')" /></v-col>
              <v-col cols="3">
                <v-select v-model="form.salary.frequency" :label="$t('payroll.frequency')" :items="salaryFrequencies" />
              </v-col>
              <EmployeePersonalNotice :personal="personal" :employee-id="String(route.params.id || '')" />
              <v-col cols="6"><v-text-field v-model="personal.values.bankAccountNumber" :readonly="!personal.editable.value" :label="$t('payroll.bankAccountNumber')" /></v-col>
              <v-col cols="6"><v-text-field v-model="personal.values.bankName" :readonly="!personal.editable.value" :label="$t('payroll.bankName')" /></v-col>
              <v-col cols="6"><v-text-field v-model="personal.values.iban" :readonly="!personal.editable.value" :label="$t('payroll.iban')" /></v-col>
              <v-col cols="6"><v-text-field v-model="personal.values.taxId" :readonly="!personal.editable.value" :label="$t('payroll.taxId')" /></v-col>
            </v-row>
          </v-tabs-window-item>

          <v-tabs-window-item value="deductions">
            <v-row v-for="(ded, i) in form.deductions" :key="rowKey(ded)" class="align-center">
              <v-col cols="3"><v-text-field v-model="ded.type" :label="$t('common.type')" /></v-col>
              <v-col cols="3"><v-text-field v-model="ded.name" :label="$t('common.name')" /></v-col>
              <v-col cols="2"><DecimalField v-model="ded.amount" :label="$t('common.amount')" :min-decimals="2" blank /></v-col>
              <v-col cols="2"><DecimalField v-model="ded.percentage" :label="$t('common.percentage')" blank /></v-col>
              <v-col cols="2"><v-btn :aria-label="$t('common.delete')" :title="$t('common.delete')" icon="mdi-delete" size="small" color="error" variant="text" @click="form.deductions.splice(i, 1)" /></v-col>
            </v-row>
            <v-btn variant="outlined" prepend-icon="mdi-plus" @click="form.deductions.push({ type: '', name: '', amount: 0, percentage: 0 })">
              {{ $t('payroll.addDeduction') }}
            </v-btn>
          </v-tabs-window-item>

          <v-tabs-window-item value="benefits">
            <v-row v-for="(ben, i) in form.benefits" :key="rowKey(ben)" class="align-center">
              <v-col cols="4"><v-text-field v-model="ben.name" :label="$t('common.name')" /></v-col>
              <v-col cols="3"><v-text-field v-model="ben.type" :label="$t('common.type')" /></v-col>
              <v-col cols="3"><DecimalField v-model="ben.value" :label="$t('common.value')" :min-decimals="2" blank /></v-col>
              <v-col cols="2"><v-btn :aria-label="$t('common.delete')" :title="$t('common.delete')" icon="mdi-delete" size="small" color="error" variant="text" @click="form.benefits.splice(i, 1)" /></v-col>
            </v-row>
            <v-btn variant="outlined" prepend-icon="mdi-plus" @click="form.benefits.push({ name: '', type: '', value: 0 })">
              {{ $t('payroll.addBenefit') }}
            </v-btn>
          </v-tabs-window-item>
        </v-tabs-window>
      </v-card-text>
      </fieldset>
      <v-card-actions>
        <v-spacer />
        <v-btn @click="$router.back()">{{ $t('common.cancel') }}</v-btn>
        <v-btn v-cap="'payroll-people.edit'" color="primary" :loading="saving" :disabled="recordLoadPending" @click="save">{{ $t('common.save') }}</v-btn>
      </v-card-actions>
    </v-card>
  </v-container>
</template>

<script setup lang="ts">
import EmployeePersonalNotice from '../../components/EmployeePersonalNotice.vue'
import { useEmployeePersonal } from '../../composables/useEmployeePersonal'
import { ref, reactive, computed, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { usePayrollStore } from '../../store/payroll.store'
import CurrencyInput from 'ui-shared/components/CurrencyInput'
import EmptyState from 'ui-shared/components/EmptyState.vue'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { useFormFeedback } from 'ui-shared/composables/useFormFeedback'
import { usePendingChanges } from 'ui-shared/composables/usePendingChanges'
import KeptRecordAlert from 'ui-shared/components/KeptRecordAlert.vue'
import DecimalField from 'ui-shared/components/DecimalField.vue'
import { rowKey } from 'ui-shared/composables/row-key'
import { useFigures } from 'ui-shared/composables/typed-figures'

const { t } = useI18n()
const { figuresRead } = useFigures()
const route = useRoute()
const router = useRouter()
const store = usePayrollStore()
const { showSuccess, showError } = useSnackbar()
const saving = ref(false)
const tab = ref('personal')

const isNew = computed(() => !route.params.id)

const statuses = ['active', 'on_leave', 'terminated', 'suspended']
const employmentTypes = ['full_time', 'part_time', 'contract', 'intern']
const salaryFrequencies = ['monthly', 'biweekly', 'weekly', 'hourly']

const emptyForm = () => ({
  firstName: '', middleName: '', lastName: '', email: '', phone: '',
  gender: '' as string,
  employeeNumber: '', department: '', position: '', managerId: '' as string,
  employmentType: 'full_time',
  contractStartDate: '', contractEndDate: '', probationEndDate: '',
  status: 'active',
  salary: { baseSalary: 0, currency: 'EUR', frequency: 'monthly' },
  deductions: [] as any[], benefits: [] as any[],
  notes: '',
})

const form = reactive(emptyForm())
// FR-25 §3.12: kept apart from `form`, which `usePendingChanges` writes to the browser's storage.
const personal = useEmployeePersonal()

const isEdit = computed(() => !!route.params.id)

const { loadError, loadStarted, loadFailed } = useFormFeedback()

const { markSaved, markLoaded, tryRestore, recordLoadPending, mayWrite, noteRead } = usePendingChanges({
  appId: 'payroll',
  entityType: 'employee',
  icon: 'mdi-account',
  getFormData: () => ({ ...form }),
  getPreviewFields: () => [
    { label: t('common.name'), value: form.firstName + ' ' + form.lastName },
    { label: t('payroll.employeeNumber'), value: form.employeeNumber || '' },
  ],
  setFormData: (data) => Object.assign(form, data),
  isEdit: () => isEdit.value,
  entityId: () => route.params.id as string,
  record: { load: () => loadEmployee(), read: () => store.fetchEmployee(route.params.id as string) }, // #1808
})

async function save() {
  if (!figuresRead()) return
  saving.value = true
  try {
    if (!(await mayWrite())) return
    await store.saveEmployee({ ...form, personal: personal.patch() })
    markSaved()
    router.push({ name: 'payroll.employees' })
    showSuccess(t('common.savedSuccessfully'))
  } catch (e: any) {
    showError(e?.response?.data?.message || t('common.operationFailed'))
  } finally {
    saving.value = false
  }
}

/**
 * Read the employee into the form. It ends with the form holding the employee or in the load error (Back and Retry): a
 * read that failed used to leave an empty form to type over, and the form takes no typing until it holds it (#1260).
 */
async function loadEmployee() {
  loadStarted()
  try {
    const employee = await store.fetchEmployee(route.params.id as string)
    if (!employee) {
      loadFailed(null)
      return
    }
    const empty = emptyForm()
    noteRead(employee)
    await markLoaded(() => {
      Object.assign(form, {
        ...empty,
        ...employee,
        salary: { ...empty.salary, ...employee.salary },
        deductions: employee.deductions?.length ? employee.deductions.map((d: any) => ({ ...d })) : [],
        benefits: employee.benefits?.length ? employee.benefits.map((b: any) => ({ ...b })) : [],
      })
    })
    personal.reset(employee)
  } catch (e) {
    loadFailed(e)
  }
}

onMounted(async () => {
  if (isEdit.value) await loadEmployee()
  tryRestore()
})
</script>

<style scoped>
/* #1260: the fieldset that takes the form's input away while the employee loads draws nothing of its own. */
.form-record-load {
  border: 0;
  margin: 0;
  padding: 0;
  min-width: 0;
}
</style>
