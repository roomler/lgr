<template>
  <!-- Always there, so a screen reader hears the words as they come. -->
  <div role="status">
    <v-alert v-if="long" type="info" variant="tonal" density="compact" class="mb-3" data-testid="long-wait">{{ $t('common.longWait') }}</v-alert>
  </div>
</template>

<script setup lang="ts">
/** What a person is told while a large request takes long: it may be waiting its turn on the server (#1758). */
import { useLongWait } from '../composables/useLongWait'
const props = defineProps<{ busy: boolean }>()
const long = useLongWait(() => props.busy)
</script>
