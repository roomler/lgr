<template>
  <!-- „New product" right beside a line's product search (owner, 2026-12-14): the Products page's form in a dialog, and
       the article made there goes on the line. Out of the tab order, as the search beside it is. Shown to a person who
       may create articles; the server's own check decides. -->
  <v-btn
    v-cap="'products.create'"
    v-bind="$attrs"
    icon="mdi-package-variant-plus"
    size="x-small"
    variant="text"
    tabindex="-1"
    :aria-label="$t('warehouse.newProduct')"
    :disabled="disabled"
    data-testid="product-new"
    @click="open = true"
  >
    <v-icon>mdi-package-variant-plus</v-icon>
    <v-tooltip activator="parent" location="top">{{ $t('warehouse.quickProduct.button') }}</v-tooltip>
  </v-btn>
  <NewProductDialog v-if="open" v-model="open" :org-url="orgUrl" :initial-name="name" @created="(p: any) => emit('created', p)" />
</template>

<script setup lang="ts">
import { defineAsyncComponent, ref } from 'vue'

// The form comes with the dialog, when it opens, and not with the document's screen (as the column picker, FR-30.23).
const NewProductDialog = defineAsyncComponent(() => import('./NewProductDialog.vue'))

// Two roots (the button and its dialog): a class given to the component goes to the button.
defineOptions({ inheritAttrs: false })

defineProps<{
  /** `/org/<id>` of the tab's org. */
  orgUrl: string
  /** What the line's field holds, the new article's name: nothing when the line has an article already. */
  name?: string
  disabled?: boolean
}>()

const emit = defineEmits<{
  /** The article the line takes: the one made, or the catalog's own when it had one by that name. */
  created: [product: any]
}>()

const open = ref(false)
</script>
