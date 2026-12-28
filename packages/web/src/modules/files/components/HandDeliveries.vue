<template>
  <v-alert v-if="hand?.length" type="warning" variant="tonal" density="compact" class="my-2 text-left" data-testid="hand-deliveries">
    <!-- The page's own ink: the alert's orange is hard to read on white. -->
    <div class="text-body-2 text-high-emphasis">{{ $t('files.hand.title', { n: hand.length }, hand.length) }}</div>
    <div v-for="h in hand" :key="h.id" class="mt-2 text-high-emphasis">
      <div class="text-body-2 one">
        <a :href="router.resolve({ name: 'inventory.movements.view', params: { id: h.id } }).href" target="_blank" rel="noopener" class="font-weight-medium">{{ h.number }}</a>
        · {{ formatDate(h.date) }} · {{ h.supplier || $t('files.reconcile.whoseNoSupplier') }} · {{ $t('files.reconcile.whoseGoods', { quantity: formatQuantity(h.quantity), n: h.articles }, h.articles) }}<span v-if="h.warehouse"> · {{ h.warehouse }}</span>
      </div>
      <v-radio-group :model-value="answers?.[h.id] ?? null" :disabled="disabled" :aria-label="h.number" density="compact" hide-details @update:model-value="emit('answer', answerHand(answers, h.id, $event as 'same' | 'another'))">
        <v-radio value="same" :disabled="h.draft" :label="$t(h.draft ? 'files.hand.draft' : 'files.hand.same')" />
        <v-radio value="another" :label="$t('files.hand.another')" />
      </v-radio-group>
    </div>
  </v-alert>
</template>

<script setup lang="ts">
/** #1763: deliveries entered by hand with this paper's number. Nothing is booked before the person says whether one of them is it. */
import { useRouter } from 'vue-router'
import { formatDate, formatQuantity } from 'ui-shared/format'
import { answerHand, type HandAnswers, type HandDelivery } from '../hand-deliveries'

defineProps<{ hand?: HandDelivery[]; answers?: HandAnswers; disabled?: boolean }>()
const emit = defineEmits<{ answer: [answers: HandAnswers] }>()
const router = useRouter()
</script>

<style scoped>
.one { overflow-wrap: anywhere; }
</style>
