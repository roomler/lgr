<template>
  <span />
</template>

<script setup lang="ts">
/**
 * A module's home (`homeRoute`): it asks the route's `meta.landing` where this person starts, and goes there in
 * place. It mounts after `router.beforeEach`, so the grant is known by then (`whenAccessSettled`).
 */
import { useRoute, useRouter, type RouteLocationRaw } from 'vue-router'
import { sessionViewer } from 'ui-shared/composables/useStorageIdentity'
import type { PageViewer } from 'ui-shared/nav/page-registry'

const landing = useRoute().meta.landing as (who: PageViewer | null) => RouteLocationRaw
useRouter().replace(landing(sessionViewer()))
</script>
