<template>
  <!-- #1620: under the status of a list row that is voided while its deliveries still stand: it says so, and whoever may
       void it finishes it with one press. One line of small type: the row grows by 3 px. -->
  <div class="void-mark" :title="$t('orders.deliveries.voidUnfinished')" data-testid="void-unfinished">
    <v-icon size="12" class="void-mark__icon">mdi-alert-outline</v-icon>{{ $t('orders.deliveries.voidUnfinishedShort') }}
    <button v-cap="VOID_FINISH_CAPS" type="button" class="void-mark__press" :disabled="busy" data-testid="void-finish" @click.stop="emit('finish')">
      {{ $t('orders.deliveries.voidFinishShort') }}
    </button>
  </div>
</template>

<script setup lang="ts">
import { VOID_FINISH_CAPS } from '../../composables/void-finish'

defineProps<{ busy?: boolean }>()
const emit = defineEmits<{ finish: [] }>()
</script>

<style scoped>
.void-mark {
  display: flex;
  align-items: center;
  font-size: 0.75rem;
  line-height: 12px;
  white-space: nowrap;
  color: rgb(var(--v-theme-error));
}
.void-mark__icon {
  margin-right: 2px;
}
.void-mark__press {
  margin-left: 4px;
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  font-weight: 700;
  color: rgb(var(--v-theme-primary));
  text-decoration: underline;
  cursor: pointer;
}
.void-mark__press:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: 1px;
}
</style>
