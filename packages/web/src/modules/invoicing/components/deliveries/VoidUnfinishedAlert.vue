<template>
  <!-- #1620: the page of a document that is voided while its deliveries still stand: it says so, and one press finishes
       the void. Nothing is drawn once they are reversed, by this or one by one in the Deliveries dialog. -->
  <v-alert v-if="unfinished" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="void-unfinished">
    {{ $t('orders.deliveries.voidUnfinished') }}
    <template #append>
      <v-btn v-cap="VOID_FINISH_CAPS" size="small" variant="outlined" :loading="!!finishing" data-testid="void-finish" @click="finish({ _id: documentId, number })">
        {{ $t('orders.deliveries.voidFinish') }}
      </v-btn>
    </template>
  </v-alert>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { voidUnfinished } from 'config/deliveries'
import { getDocumentDeliveries, type DeliveryState } from '../../api/deliveries'
import { VOID_FINISH_CAPS, useVoidFinish } from '../../composables/void-finish'

const props = defineProps<{ documentId: string; number: string; type: string; direction: string; status: string; state: DeliveryState | null }>()
const emit = defineEmits<{ changed: [state: DeliveryState] }>()

const unfinished = computed(() => voidUnfinished({ type: props.type, direction: props.direction, status: props.status, ...props.state }))

const { finishing, finish } = useVoidFinish(async (state) => {
  let now = state
  try {
    now ??= await getDocumentDeliveries(props.documentId)
  } catch {
    /* The refusal is said already; unread, the page stays as it is, with its button. */
  }
  if (now) emit('changed', { deliveryStatus: now.deliveryStatus, deliveryCount: now.deliveryCount, certificateCount: now.certificateCount })
})
</script>
