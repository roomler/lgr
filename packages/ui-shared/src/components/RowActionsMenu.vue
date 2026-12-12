<template>
  <!-- FR-22.23: a list row's actions in one compact menu. A row of icons ran past the table's edge
       at 1366 px, and stacked, made each row several lines tall. Each list passes the actions the
       API allows for that row (`show`); nothing else is listed. -->
  <v-menu v-if="shown.length || lazy" location="bottom end" @update:model-value="onToggle">
    <template #activator="{ props: menuProps }">
      <v-btn
        v-bind="menuProps"
        icon="mdi-dots-vertical"
        size="small"
        variant="text"
        density="comfortable"
        :aria-label="$t('common.actions')"
        :title="$t('common.actions')"
        data-testid="row-actions"
      />
    </template>
    <v-list density="compact" min-width="220" data-testid="row-actions-list">
      <!-- A list whose actions are read when it opens (`open`) says so while they are. -->
      <v-progress-linear v-if="loading" indeterminate color="primary" class="mb-1" data-testid="row-actions-loading" />
      <template v-for="(a, i) in shown" :key="a.key">
        <v-divider v-if="a.divider && i > 0" class="my-1" />
        <!-- FR-22.47: an action this row cannot take now says why. A disabled item takes no pointer
             events, so the reason hangs on a wrapper that does. -->
        <div v-if="a.disabled" :data-testid="`row-action-${a.key}-disabled`">
          <v-list-item
            :prepend-icon="a.icon"
            :title="a.label"
            disabled
            :data-testid="`row-action-${a.key}`"
          />
          <v-tooltip v-if="a.hint" activator="parent" location="start">{{ a.hint }}</v-tooltip>
        </div>
        <v-list-item
          v-else
          :prepend-icon="a.icon"
          :title="a.label"
          :base-color="a.color"
          :to="a.to"
          :href="a.href"
          :data-testid="`row-action-${a.key}`"
          @click="a.handler?.()"
        />
      </template>
      <!-- A list read when it opens may find nothing to offer: it says so rather than vanish under the pointer. -->
      <v-list-item v-if="lazy && !loading && !shown.length" :title="$t('common.noActions')" disabled data-testid="row-actions-none" />
    </v-list>
  </v-menu>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { capShows, type CapValue } from '../access/v-cap'

export interface RowAction {
  /** Stable id, also the item's `data-testid` (`row-action-<key>`). */
  key: string
  label: string
  icon: string
  /** Whether the row offers it — the API's own rule for that row. Default: offered. */
  show?: boolean
  color?: string
  /** A page to open in this app. */
  to?: RouteLocationRaw
  /** A page in another app — build it with `appHref` (ui-shared/nav/navigate), never a route name. */
  href?: string
  handler?: () => void
  /** A divider above it: what cannot be undone sits apart. */
  divider?: boolean
  /** FR-27.7: offered only to a role holding one of these (`v-cap`'s rule). The row's own rule is `show`. */
  cap?: CapValue
  /** Listed, but not to be taken on this row now; `hint` says why. */
  disabled?: boolean
  /** Why it is disabled, shown on hover. */
  hint?: string
}

const props = defineProps<{
  actions: RowAction[]
  /** The row's actions are still being read: the list says so, above what it already offers. */
  loading?: boolean
  /**
   * Its actions are read when it opens (`open`), and none may be known before: the ⋮ is offered anyway, and a list that
   * turns out to hold none says so. Without it a menu with nothing to offer is not drawn at all.
   */
  lazy?: boolean
}>()
/** The menu opened: a row whose actions depend on more than the list row reads them now. */
const emit = defineEmits<{ open: [] }>()
function onToggle(open: boolean) {
  if (open) emit('open')
}

const shown = computed(() => props.actions.filter((a) => a.show !== false && capShows(a.cap)))
</script>
