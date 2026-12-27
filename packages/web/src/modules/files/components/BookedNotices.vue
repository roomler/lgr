<template>
  <!-- `scrollable`: the title and Close stay in view, however many documents have something to say (#1602). -->
  <v-dialog v-model="open" max-width="760" scrollable>
    <v-card data-testid="booked-notices">
      <v-card-title class="text-subtitle-1 text-wrap">{{ headline }}</v-card-title>
      <v-divider />
      <v-card-text class="px-4 py-3">
        <div v-for="(r, i) in rows" :key="i" class="mb-3 notice">
          <div class="text-body-2 font-weight-medium">{{ r.number }}</div>
          <div v-if="r.error" class="text-body-2 text-error">{{ warningText(r.error, $t) }}</div>
          <div v-for="(w, j) in r.warnings" :key="j" class="text-body-2">{{ w }}</div>
        </div>
      </v-card-text>
      <v-divider />
      <v-card-actions><v-spacer /><v-btn variant="text" @click="open = false">{{ $t('common.close') }}</v-btn></v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
/** What an import has to say of the documents it booked, and of those it did not: it stays until a person closes it. */
import { warningText } from 'ui-shared/composables/docWarningText'
export interface BookedNotice { number: string; error?: string; warnings: string[] }
defineProps<{ headline: string; rows: BookedNotice[] }>()
const open = defineModel<boolean>({ required: true })
</script>

<style scoped>
.notice { overflow-wrap: anywhere; }
</style>
