<template>
  <v-dialog :model-value="!!paperBooked" max-width="560" @update:model-value="!$event && paperBooked?.answer(null)">
    <v-card v-if="paperBooked" data-testid="paper-booked-dialog">
      <v-card-title class="text-wrap">{{ $t('warehouse.paperBooked.title') }}</v-card-title>
      <v-card-text>
        <p class="mb-2">{{ $t('warehouse.paperBooked.text') }}</p>
        <div v-for="d in paperBooked.deliveries" :key="d.id" class="one">
          <a :href="router.resolve({ name: 'inventory.movements.view', params: { id: d.id } }).href" target="_blank" rel="noopener" class="font-weight-medium">{{ d.number }}</a>
          · {{ formatDate(d.date) }} · {{ d.supplier || $t('files.reconcile.whoseNoSupplier') }} · {{ $t('files.reconcile.whoseGoods', { quantity: formatQuantity(d.quantity), n: d.articles }, d.articles) }}<span v-if="d.warehouse"> · {{ d.warehouse }}</span>
        </div>
        <p v-if="paperBooked.draft" class="mt-2 mb-0" data-testid="paper-booked-draft">{{ $t('warehouse.paperBooked.draft') }} · {{ $t('files.reconcile.whoseGoods', { quantity: formatQuantity(paperBooked.draft.quantity), n: paperBooked.draft.articles }, paperBooked.draft.articles) }}</p>
        <p v-if="paperBooked.draft?.differs" class="mt-2 mb-0 font-weight-medium" data-testid="paper-booked-differs">{{ $t('warehouse.paperBooked.differs') }}</p>
      </v-card-text>
      <v-card-actions class="flex-column align-stretch ga-2 px-4 pb-4">
        <!-- ⚠ None stands out, and the one that deletes is the last: what was typed in is gone for good. -->
        <v-btn variant="outlined" class="wrap ml-0" @click="paperBooked.answer(null)">{{ $t('warehouse.paperBooked.leave') }}</v-btn>
        <v-btn variant="outlined" class="wrap ml-0" @click="paperBooked.answer('another')">{{ $t('warehouse.paperBooked.another') }}</v-btn>
        <v-btn color="error" variant="outlined" class="wrap ml-0" @click="paperBooked.answer('same')">{{ $t('warehouse.paperBooked.same') }}</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
/** #1763: the receipt being confirmed has the number of a paper that Files has booked: its goods may be in stock already. */
import { useRouter } from 'vue-router'
import { formatDate, formatQuantity } from 'ui-shared/format'
import { paperBooked } from '../composables/confirm-delivery'

const router = useRouter()
</script>

<style scoped>
.one { overflow-wrap: anywhere; }
.wrap { height: auto; min-height: 36px; padding-block: 6px; }
.wrap :deep(.v-btn__content) { white-space: normal; }
</style>
