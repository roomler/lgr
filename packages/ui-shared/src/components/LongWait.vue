<template>
  <!-- Always there, so a screen reader hears the words as they come. -->
  <div role="status">
    <v-alert v-if="long" type="info" variant="tonal" density="compact" class="mb-3" data-testid="long-wait">{{ $t(takesTurn ? 'common.longWait' : 'common.longSave') }}</v-alert>
  </div>
</template>

<script setup lang="ts">
/** What a person is told while a request takes long. `takesTurn`: it may be waiting its turn on the server (#1758), as a file does and a product's save never (#1765). */
import { useLongWait } from '../composables/useLongWait'
const props = defineProps<{ busy: boolean; takesTurn?: boolean }>()
const long = useLongWait(() => props.busy)
</script>
