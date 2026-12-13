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
    <!-- Wide enough that the theme switch stands clear of its label in every language. -->
    <v-list density="compact" min-width="272">
      <!-- Who is signed in, also when the bar shows only the initials, and their role in this org (owner, 2026-12-13). -->
      <template v-if="fullName">
        <v-list-item data-testid="user-menu-name">
          <v-list-item-title>{{ fullName }}</v-list-item-title>
          <v-list-item-subtitle>{{ user?.email }}</v-list-item-subtitle>
          <v-list-item-subtitle v-if="role" class="user-menu__role" data-testid="user-menu-role">{{ role }}</v-list-item-subtitle>
        </v-list-item>
        <v-divider />
      </template>
      <v-list-item prepend-icon="mdi-account" :title="$t('account.menu')" @click="$emit('profile')" />
      <!-- Owner, 2026-12-13: the theme flips here and the menu STAYS OPEN (`.stop`: the click never reaches the
           menu's close-on-content-click). The switch only shows the state: a click on it is the row's. -->
      <v-list-item
        prepend-icon="mdi-theme-light-dark"
        :title="$t('shell.darkMode')"
        role="menuitemcheckbox"
        :aria-checked="isDark ? 'true' : 'false'"
        data-testid="user-menu-theme"
        @click.stop="$emit('theme-toggle')"
      >
        <template #append>
          <v-switch
            :model-value="isDark"
            color="primary"
            density="compact"
            hide-details
            readonly
            tabindex="-1"
            aria-hidden="true"
            class="user-menu__switch"
          />
        </template>
      </v-list-item>
      <v-divider />
      <v-list-item prepend-icon="mdi-logout" :title="$t('auth.logout')" @click="$emit('logout')" />
    </v-list>
  </v-menu>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { liveRoleDisplay } from 'ui-shared/access/live-grant'
import type { ShellUser } from './types'

const props = defineProps<{
  user: ShellUser | null
  compact?: boolean
  isDark?: boolean
}>()

defineEmits<{
  logout: []
  profile: []
  'theme-toggle': []
}>()

const { t, te } = useI18n()
/**
 * The person's role in THIS org (owner, 2026-12-13), from the grant `/auth/me` and every sign-in answer carry (live: it
 * follows a role given or renamed). A built-in role by its translated name, as the org menu named it; any other by its
 * own name.
 */
const role = computed(() => {
  const display = liveRoleDisplay()
  if (!display) return ''
  return te(`settings.roles.${display}`) ? t(`settings.roles.${display}`) : display
})

const fullName = computed(() => {
  if (!props.user) return ''
  return `${props.user.firstName} ${props.user.lastName}`.trim()
})

const initials = computed(() => {
  if (!props.user) return ''
  return `${props.user.firstName?.[0] || ''}${props.user.lastName?.[0] || ''}`
})
</script>

<style scoped>
/* The role reads as a third line, not cut to the email's one. */
.user-menu__role {
  margin-top: 2px;
  font-weight: 500;
}
/* Shows the theme; the click is the row's (see the template). */
.user-menu__switch {
  pointer-events: none;
  margin-inline-start: 12px;
}
</style>
