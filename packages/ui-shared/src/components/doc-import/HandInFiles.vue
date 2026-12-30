<template>
  <div v-if="hand?.length" class="text-body-2 my-1" data-testid="hand-in-files">
    <template v-if="opens">
      {{ $t('docImport.hand.same') }}
      <a :href="FILES" target="_blank" rel="noopener" class="font-weight-medium">{{ $t('docImport.hand.open') }}</a>
    </template>
    <template v-else>{{ $t('docImport.hand.ask') }}</template>
    <div>{{ $t(single ? 'docImport.hand.anotherForm' : 'docImport.hand.another') }}</div>
  </div>
</template>

<script setup lang="ts">
/**
 * #1763: a delivery entered by hand may be this paper's. The import dialog says where that is answered: only a document of
 * Files is kept with it, since only there it is compared with it, and let go of again. „Another delivery" is answered here.
 */
import { opensTarget } from '../../access/page-access'

defineProps<{ hand?: unknown[]; single?: boolean }>()
const FILES = '/files/upload'
const opens = opensTarget(FILES)
</script>
