<template>
  <v-container fluid>
    <h1 class="text-h5 mb-4">{{ $t('nav.deliveries') }}</h1>
    <EmptyState
      icon="mdi-truck-delivery-outline"
      :title="$t('orders.deliveries.comingTitle')"
      :description="$t('orders.deliveries.comingHint')"
    />
  </v-container>
</template>

<script setup lang="ts">
/**
 * FR-35 (#1437): a placeholder at the Deliveries list's address, until the list is built on its API. No menu entry
 * leads here yet. It is replaced by the list (view, details, create, storno).
 */
import EmptyState from 'ui-shared/components/EmptyState.vue'
</script>
