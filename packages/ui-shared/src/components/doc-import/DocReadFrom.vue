<template>
  <v-chip v-if="from === 'scan' || from === 'unknown'" size="x-small" color="warning" label prepend-icon="mdi-text-recognition" :title="$t(`docImport.readFrom.${from}Hint`)">
    {{ $t(`docImport.readFrom.${from}`) }}
  </v-chip>
</template>

<script setup lang="ts">
/**
 * #1530: the mark on a document whose text was recognised from an image, where a digit may be misread.
 * `unknown`: it was read before that was recorded. A text layer needs no mark.
 */
import type { ReadFrom } from '../../composables/useDocImport'

defineProps<{ from?: ReadFrom | null }>()
</script>
