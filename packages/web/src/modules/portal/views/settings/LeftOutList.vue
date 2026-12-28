<template>
  <!-- #1690: each file that did not fit a replaced server's export, to download, on lgrai.app and on that server. -->
  <v-btn size="small" variant="tonal" prepend-icon="mdi-download" :loading="busy" data-test="left-out-list" @click="download">{{ $t('servers.fenced.leftOutList') }}</v-btn>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { triggerBlobDownload } from 'ui-shared/composables/useInvoicingExport'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { leftOutCsv } from './fenced-exports'

const props = defineProps<{ url: string }>()
const { t, te, locale } = useI18n()
const { showSnackbar } = useSnackbar()
const busy = ref(false)

async function download() {
  busy.value = true
  try {
    const { files } = (await httpClient.get(props.url)).data
    triggerBlobDownload(new Blob([leftOutCsv(files, t, te, String(locale.value))], { type: 'text/csv;charset=utf-8' }), 'lgr-files.csv')
  } catch (e: any) {
    showSnackbar(e?.response?.data?.message ?? t('common.operationFailed'), 'error')
  } finally {
    busy.value = false
  }
}
</script>
