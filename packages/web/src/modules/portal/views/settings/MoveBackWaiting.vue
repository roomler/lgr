<template>
  <!-- FR-20.80, B31 (R11): what a move back waits on, and the issued sales that hold it, with what a person can do today. -->
  <template v-if="wait">
    <span data-test="move-back-waiting"> · {{ wait.waiting }}</span>
    <div v-if="wait.sales.length" class="text-caption mt-1" data-test="move-back-sales">{{ wait.sales.join(' ') }}</div>
  </template>
</template>

<script setup lang="ts">
import { formatDateTime } from 'ui-shared/format'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { moveBackWait, type MoveBackRow } from './move-back-wait'

const props = defineProps<{ move: MoveBackRow }>()
const { t } = useI18n()
// Since when, said with the time format of the server's banner (HomeBanner.vue's `when`).
const wait = computed(() => moveBackWait(props.move, t, formatDateTime))
</script>
