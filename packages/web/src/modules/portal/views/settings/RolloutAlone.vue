<template>
  <!-- FR-20 B59: a till somebody else installs takes no turn. Nothing prints on it until it says how its install ended. -->
  <div v-for="a in alone" :key="a.desktopId" :class="{ 'text-warning': a.silent }" data-testid="rollout-alone" :data-desktop="a.desktopId">
    {{ $t(a.silent ? 'desktops.rollout.aloneSilent' : 'desktops.rollout.aloneInstalls', { name: name(a.desktopId), time: formatDateTime(a.since) }) }}
    <div v-if="a.silent" class="mt-1">
      <v-btn v-cap="'desktops.manage'" size="small" variant="tonal" color="warning" data-testid="rollout-alone-release" @click="emit('release', a.desktopId)">
        {{ $t('desktops.rollout.releaseDevices', { name: name(a.desktopId) }) }}
      </v-btn>
    </div>
  </div>
</template>

<script setup lang="ts">
import { formatDateTime } from 'ui-shared/format'
import type { AloneInstall } from './rollout.types'

defineProps<{ alone: AloneInstall[]; name: (id: string) => string }>()
const emit = defineEmits<{ release: [desktopId: string] }>()
</script>
