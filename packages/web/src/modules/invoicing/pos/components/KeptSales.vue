<template>
  <!-- Said once the till was asked and gave no answer in time: it answers at once as a rule. -->
  <v-alert v-if="unsure === 'unreadable' || (unsure === 'silent' && silent)" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="kept-unsure">
    {{ $t(unsure === 'silent' ? 'pos.kept.silent' : 'pos.kept.unreadable', { journal: $t('nav.crSales') }) }}
    <template #append>
      <v-btn size="small" variant="flat" color="warning" class="ml-2" data-testid="kept-looked" @click="emit('looked')">{{ $t('pos.kept.looked') }}</v-btn>
    </template>
  </v-alert>
  <v-alert v-if="notCleared" type="error" variant="tonal" density="compact" class="mb-3" data-testid="kept-not-cleared">
    {{ $t('pos.kept.notCleared', words(notCleared)) }}
  </v-alert>
  <v-alert v-for="s in mine" :key="s.key" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="kept-mine">
    {{ $t('pos.kept.mine', words(s)) }}
    <template #append>
      <div class="d-flex flex-wrap justify-end ga-2 ml-2">
        <v-btn size="small" variant="flat" color="warning" :loading="busy === s.key" :disabled="!!busy" data-testid="kept-finish" @click="emit('finish', s)">{{ $t('pos.completeSale') }}</v-btn>
        <v-btn v-if="cancels" size="small" variant="outlined" :disabled="!!busy" data-testid="kept-cancel" @click="emit('cancel', s)">{{ $t('pos.kept.cancel') }}</v-btn>
      </div>
    </template>
  </v-alert>
  <v-alert v-for="s in others" :key="s.key" type="info" variant="tonal" density="compact" class="mb-3" data-testid="kept-others">
    {{ $t('pos.kept.others', words(s)) }}
  </v-alert>
</template>

<script setup lang="ts">
import { formatDate, timeInZone } from 'ui-shared/format'
import type { KeptSale } from '../kept-sales'

/**
 * FR-20.135: the sales with no answer yet that are not the basket on screen (`kept-sales.ts#sortKept`), and what the till cannot
 * say of them (`use-kept-sale.ts`). `cancels`: the server can say what became of one whose customer left.
 */
const props = defineProps<{
  mine: KeptSale[]; others: KeptSale[]; busy: string; money: (n: number) => string
  unsure: '' | 'silent' | 'unreadable'; silent: boolean; notCleared: KeptSale | null; cancels: boolean
}>()
const emit = defineEmits<{ finish: [sale: KeptSale]; cancel: [sale: KeptSale]; looked: [] }>()
const words = (s: KeptSale) => ({ total: props.money(s.body.total), time: `${formatDate(new Date(s.at).toISOString())} ${timeInZone(new Date(s.at).toISOString())}` })
</script>
