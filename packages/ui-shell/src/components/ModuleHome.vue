<template>
  <span />
</template>

<script setup lang="ts">
/**
 * A module's home (`homeRoute`): it asks the route's `meta.landing` where this person starts, and goes there in
 * place. ⚠ The grant is known when it mounts: the layout shows no page before (`usePageAccess`, `waiting`; #1628).
 */
import { useRoute, useRouter, type RouteLocationRaw } from 'vue-router'
import { sessionViewer } from 'ui-shared/composables/useStorageIdentity'
import type { PageViewer } from 'ui-shared/nav/page-registry'

const landing = useRoute().meta.landing as (who: PageViewer | null) => RouteLocationRaw
useRouter().replace(landing(sessionViewer()))
</script>
