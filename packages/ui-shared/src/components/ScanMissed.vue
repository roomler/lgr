<template>
  <!-- FR-33.21 (#1833): the scanned codes no line was made for. It stays until the person closes it. -->
  <v-alert v-if="missed.length" type="error" variant="tonal" density="compact" class="my-2" closable role="alert" data-testid="scan-missed" @click:close="emit('clear')">
    <div v-for="m in missed" :key="m.code">{{ $t(m.why === 'failed' ? 'lineScan.failed' : 'lineScan.unknown', { code: m.code }) }}</div>
  </v-alert>
</template>

<script setup lang="ts">
import type { MissedScan } from '../composables/line-scan'

defineProps<{ missed: readonly MissedScan[] }>()
const emit = defineEmits<{ clear: [] }>()
</script>
