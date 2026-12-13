<template>
  <v-chip
    v-if="warehouse?.name"
    :color="fill"
    :variant="fill ? 'flat' : 'tonal'"
    :size="size"
    label
    class="warehouse-badge"
    data-testid="warehouse-badge"
    :data-color="warehouse.color || 'none'"
  >{{ warehouse.name }}</v-chip>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { warehouseFill, type OrgWarehouse } from 'config/warehouse-colors'

/**
 * The org's own warehouse as a badge (owner, 2026-12-13): two orgs of one company carry one name, and the org menu
 * tells them apart by the shop's default warehouse („София", „Пазарджик"), in that warehouse's colour. No colour: a
 * neutral badge. No warehouse: nothing.
 */
const props = withDefaults(defineProps<{ warehouse?: OrgWarehouse | null; size?: string }>(), { size: 'x-small' })

const fill = computed(() => warehouseFill(props.warehouse?.color))
</script>

<style scoped>
.warehouse-badge {
  flex: none;
  font-weight: 600;
  vertical-align: middle;
  pointer-events: none;
}
</style>
