<template>
  <!-- FR-33.21 (#1833): the scanned codes no line was made for, and what was typed before a code's line was there. It stays
       until the person closes it. -->
  <v-alert v-if="missed.length" type="error" variant="tonal" density="compact" class="my-2" closable role="alert" data-testid="scan-missed" @click:close="emit('clear')">
    <div v-for="m in missed" :key="`${m.why} ${m.code}`">{{ $t(`lineScan.${m.why}`, { code: m.code }) }}</div>
  </v-alert>
  <!-- A code whose answer takes long: its line is not there yet. -->
  <v-alert v-if="waiting.length" type="info" variant="tonal" density="compact" class="my-2" role="status" data-testid="scan-waiting">
    <div v-for="(code, i) in waiting" :key="i">{{ $t('lineScan.waiting', { code }) }}</div>
  </v-alert>
</template>

<script setup lang="ts">
import type { MissedScan } from '../composables/line-scan'

defineProps<{ missed: readonly MissedScan[]; waiting: readonly string[] }>()
const emit = defineEmits<{ clear: [] }>()
</script>
