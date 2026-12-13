<template>
  <!-- Opens on a click only (owner, 2026-12-13: hover-open withdrawn). -->
  <v-menu>
    <template #activator="{ props }">
      <v-btn v-bind="props" :icon="compact" variant="text" :title="compact ? fullName : undefined">
        <v-avatar size="32" color="primary">
          <span class="text-caption text-white">{{ initials }}</span>
        </v-avatar>
        <span v-if="!compact" class="ml-2">{{ fullName }}</span>
      </v-btn>
    </template>
    <v-list density="compact">
      <!-- Who is signed in, also when the bar shows only the initials. -->
      <template v-if="fullName">
        <v-list-item :title="fullName" :subtitle="user?.email" data-testid="user-menu-name" />
        <v-divider />
      </template>
      <v-list-item prepend-icon="mdi-account" :title="$t('account.menu')" @click="$emit('profile')" />
      <v-divider />
      <v-list-item prepend-icon="mdi-logout" :title="$t('auth.logout')" @click="$emit('logout')" />
    </v-list>
  </v-menu>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { ShellUser } from './types'

const props = defineProps<{
  user: ShellUser | null
  compact?: boolean
}>()

defineEmits<{
  logout: []
  profile: []
}>()

const fullName = computed(() => {
  if (!props.user) return ''
  return `${props.user.firstName} ${props.user.lastName}`.trim()
})

const initials = computed(() => {
  if (!props.user) return ''
  return `${props.user.firstName?.[0] || ''}${props.user.lastName?.[0] || ''}`
})
</script>
