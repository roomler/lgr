<template>
  <!-- FR-34.1, .10: the profitability report's own page (`view: 'custom'`, route `/profitability`). The catalog says
       whether this person may run it (the registry's gate) and what its parameters are; the page itself is
       `ProfitabilityReport`, mounted once the entry is known so it binds its parameters to the address in setup. -->
  <v-container v-if="loading" fluid class="d-flex justify-center py-8">
    <v-progress-circular indeterminate color="primary" />
  </v-container>
  <v-container v-else-if="!meta" fluid>
    <ReportPageHeader :title="$t('reports.profitTree.title')" />
    <v-alert type="warning" variant="tonal" data-testid="profit-not-found">{{ $t('reports.runner.notFound') }}</v-alert>
  </v-container>
  <ProfitabilityReport v-else :meta="meta" />
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import ReportPageHeader from '../components/ReportPageHeader.vue'
import ProfitabilityReport from '../components/ProfitabilityReport.vue'
import { useAppStore } from '../store/app.store'
import type { ReportMeta } from '../types/report'
import { PROFIT_REPORT_ID } from './profitability-view'

const { t } = useI18n()
const appStore = useAppStore()
const { showError } = useSnackbar()

const meta = ref<ReportMeta | null>(null)
const loading = ref(true)

onMounted(async () => {
  try {
    if (!appStore.currentOrg?.id) await appStore.fetchProfile()
    const { data } = await httpClient.get(`${appStore.orgUrl()}/reports/catalog`)
    meta.value = (data.reports || []).find((r: ReportMeta) => r.id === PROFIT_REPORT_ID) || null
  } catch (e: any) {
    showError(e?.response?.data?.message || t('common.operationFailed'))
  } finally {
    loading.value = false
  }
})
</script>
