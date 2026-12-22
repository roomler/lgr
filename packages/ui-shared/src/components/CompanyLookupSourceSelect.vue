<template>
  <v-select
    v-model="source"
    :items="items"
    :label="$t('invoicing.eikLookupSource')"
    data-testid="company-lookup-source"
  />
</template>

<script setup lang="ts">
/** The dropdown beside a contact's EIK: where the magnifier looks a Bulgarian company up (#1497). */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { CompanyLookupSource } from 'config/company-lookup-sources'

const source = defineModel<CompanyLookupSource>({ required: true })
const { t } = useI18n()
const items = computed<Array<{ title: string; value: CompanyLookupSource }>>(() => [
  { title: t('invoicing.commercialRegister'), value: 'registryagency.bg' },
  { title: 'eik.bg', value: 'eik.bg' },
])
</script>
