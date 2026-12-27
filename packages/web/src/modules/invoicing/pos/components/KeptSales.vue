<template>
  <v-alert v-for="s in mine" :key="s.key" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="kept-mine">
    {{ $t('pos.kept.mine', words(s)) }}
    <template #append>
      <v-btn size="small" variant="flat" color="warning" :loading="busy === s.key" :disabled="!!busy" data-testid="kept-finish" @click="emit('finish', s)">{{ $t('pos.completeSale') }}</v-btn>
    </template>
  </v-alert>
  <v-alert v-for="s in others" :key="s.key" type="info" variant="tonal" density="compact" class="mb-3" data-testid="kept-others">
    {{ $t('pos.kept.others', words(s)) }}
  </v-alert>
</template>

<script setup lang="ts">
import { formatDate, timeInZone } from 'ui-shared/format'
import type { KeptSale } from '../kept-sales'

/** FR-20.135: the sales with no answer yet that are not the basket on screen (`kept-sales.ts#sortKept`). */
const props = defineProps<{ mine: KeptSale[]; others: KeptSale[]; busy: string; money: (n: number) => string }>()
const emit = defineEmits<{ finish: [sale: KeptSale] }>()
const words = (s: KeptSale) => ({ total: props.money(s.body.total), time: `${formatDate(new Date(s.at).toISOString())} ${timeInZone(new Date(s.at).toISOString())}` })
</script>
