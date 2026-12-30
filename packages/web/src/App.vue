<template>
  <!-- FR-24.14: the first navigation failed and no reload is coming. Blank, this tab would be a dead one. -->
  <v-app v-if="deadStart">
    <v-main>
      <v-container class="fill-height justify-center">
        <v-card max-width="460" data-testid="dead-start">
          <v-card-text>{{ $t('common.pageNotLoaded') }}</v-card-text>
          <v-card-actions>
            <v-spacer />
            <v-btn href="/">{{ $t('appHub.title') }}</v-btn>
            <v-btn color="primary" variant="flat" @click="reloadNow">{{ $t('common.reload') }}</v-btn>
          </v-card-actions>
        </v-card>
      </v-container>
    </v-main>
  </v-app>
  <router-view v-else />
  <v-snackbar
    v-model="snackbar.visible"
    :color="snackbar.color"
    :timeout="snackbar.timeout"
    location="top"
  >
    <span style="white-space: pre-line">{{ snackbar.message }}</span>
    <template #actions>
      <v-btn variant="text" @click="hideSnackbar">{{ $t('common.close') }}</v-btn>
    </template>
  </v-snackbar>
  <!-- FR-24.14: a newer build is served; offered, never forced while a form is dirty or a printer is up. -->
  <!-- FR-31.17: the one confirm dialog (`ui-shared/composables/confirm#askConfirm`). -->
  <ConfirmDialogHost />
  <PaperBookedQuestion v-if="paperBooked" />
  <PriceBelowZeroQuestion v-if="belowZero" :currency="appStore.currentOrg?.baseCurrency" />

  <v-snackbar :model-value="newBuild && !deadStart" :timeout="-1" location="bottom" color="info" data-testid="new-build">
    {{ $t('common.newVersion') }}
    <template #actions>
      <v-btn variant="text" @click="reloadNow">{{ $t('common.reload') }}</v-btn>
    </template>
  </v-snackbar>
  <v-snackbar v-model="moveFailed" location="top" color="error" data-testid="move-failed">{{ $t('common.pageNotLoaded') }}</v-snackbar>
</template>

<script setup lang="ts">
import { defineAsyncComponent } from 'vue'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import ConfirmDialogHost from 'ui-shared/components/ConfirmDialogHost.vue'
import { belowZero } from 'ui-shared/composables/price-below-zero'
import { paperBooked } from './modules/inventory/composables/confirm-delivery'
import { useAppStore } from 'ui-shared/stores/app.store'
import { deadStart, moveFailed, newBuild, reloadNow } from './stale'

// #1763: asked by whatever confirms a receipt (`confirm-delivery.ts`).
const PaperBookedQuestion = defineAsyncComponent(() => import('./modules/inventory/components/PaperBookedQuestion.vue'))

const PriceBelowZeroQuestion = defineAsyncComponent(() => import('ui-shared/components/PriceBelowZeroQuestion.vue'))

const appStore = useAppStore()
const { snackbar, hideSnackbar } = useSnackbar()
</script>
