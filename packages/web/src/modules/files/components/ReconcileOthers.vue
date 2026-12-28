<template>
  <v-alert v-if="others.length" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="reconcile-others">
    <div class="text-body-2">{{ $t('files.reconcile.whoseTitle', { n: others.length }, others.length) }}<span v-if="unrecorded"> {{ $t('files.reconcile.whoseUnrecorded') }}</span></div>
    <div v-for="o in others" :key="o.id" class="mt-2" data-testid="reconcile-other">
      <div class="text-body-2 other">
        <a :href="router.resolve({ name: 'inventory.movements.view', params: { id: o.id } }).href" target="_blank" rel="noopener" class="font-weight-medium">{{ o.number }}</a>
        · {{ formatDate(o.date) }} · {{ o.supplier || $t('files.reconcile.whoseNoSupplier') }} · {{ $t('files.reconcile.whoseGoods', { quantity: formatQuantity(o.quantity), n: o.articles }, o.articles) }}
      </div>
      <v-radio-group :model-value="o.whose" :disabled="disabled || executed" :inline="!xs" :aria-label="o.number" density="compact" hide-details @update:model-value="say(o.id, $event as Whose)">
        <v-radio value="theirs" :label="$t('files.reconcile.whoseTheirs')" />
        <v-radio value="mine" :label="$t('files.reconcile.whoseMine')" />
      </v-radio-group>
    </div>
  </v-alert>
</template>

<script setup lang="ts">
/**
 * #1713: other stock movements of a changed delivery's number, which nobody can tell from its own. A person says of each whose
 * it is; the plan is read again with the answers, and nothing is booked before each has one.
 */
import { useRouter } from 'vue-router'
import { useDisplay } from 'vuetify'
import { formatDate, formatQuantity } from 'ui-shared/format'
import type { OtherMovement, Whose } from '../reconcile-others'

const props = withDefaults(defineProps<{ others?: OtherMovement[]; unrecorded?: boolean; executed?: boolean; disabled?: boolean }>(), { others: () => [] })
const emit = defineEmits<{ answer: [others: OtherMovement[]] }>()
const router = useRouter()
const { xs } = useDisplay()
const say = (id: string, whose: Whose) => emit('answer', props.others.map(o => (o.id === id ? { ...o, whose } : o)))
</script>

<style scoped>
.other { overflow-wrap: anywhere; }
</style>
