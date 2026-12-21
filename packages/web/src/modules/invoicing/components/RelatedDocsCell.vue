<template>
  <!-- The sales list's „Свързани документи" cell: the documents this one goes with, one under the other.
         - The invoice a credit or debit note corrects (a till storno's original sale too), or the proforma or the offer
           an invoice was made from: a link to that document's form.
         - The declaration of conformity and the handover protocol printed for it, each under the number its first
           print gave it: a click downloads that same document as a PDF (`useRowPrint#printCompanion`), so nothing is
           numbered from the list.
       More than one stand in small type, a line each: three fit the 36 px row, so the row stays one line tall, and the
       column is no wider than a number. FR-22.23: a column of their own did not fit; its header alone took 127 px,
       and a page holding an invoice for a cash sale ran 70 px past 1366. -->
  <div v-if="count" class="related-docs" :class="{ 'related-docs--stacked': count > 1 }">
    <EntityLink
      v-if="item.relatedInvoiceId"
      :label="item.relatedInvoiceNumber || ''"
      :to="{ name: 'invoicing.sales.edit', params: { id: item.relatedInvoiceId } }"
    />
    <EntityLink v-if="item.proformaId" :label="item.proformaNumber || ''" :to="{ name: 'invoicing.proforma.edit', params: { id: item.proformaId } }" />
    <span v-else-if="item.proformaNumber">{{ item.proformaNumber }}</span>
    <EntityLink v-else-if="item.offerId" :label="item.offerNumber || ''" :to="{ name: 'invoicing.offer.edit', params: { id: item.offerId } }" />
    <!-- FR-35: a document delivered by deliveries counts its active deliveries and certificates here; the badge opens
         them all (each DEL with its PPP, each CERT), and a new delivery while anything remains. Its own CERT/PPP numbers
         live there now. A document whose payment method requires delivery (R6) and is not fully delivered says so. -->
    <button
      v-if="showsDeliveries"
      type="button"
      class="companion-link deliveries-badge"
      :class="required ? 'text-warning font-weight-bold' : 'text-primary'"
      :title="badgeTitle"
      data-testid="deliveries-badge"
      @click.stop="emit('deliveries')"
    >
      <v-icon size="12" class="companion-link__icon">{{ required ? 'mdi-truck-alert-outline' : 'mdi-truck-delivery-outline' }}</v-icon>{{ badgeCount }}
    </button>
    <button
      v-for="c in companions"
      :key="c.kind"
      type="button"
      class="companion-link text-primary"
      :title="`${$t(c.i18n)} · PDF`"
      :data-testid="`companion-${c.kind}`"
      @click.stop="emit('print', c)"
    >
      <v-icon size="12" class="companion-link__icon">mdi-file-pdf-box</v-icon>{{ c.number }}
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import EntityLink from 'ui-shared/components/EntityLink'
import { rowCompanions, type RowCompanion } from '../composables/useRowPrint'
import { deliveryBadgeCount, rowDeliverable, rowInScope, useDeliveryRequired, type DeliveredRow } from '../composables/deliveries'

/** What the list's rows carry of the documents they go with (`document-list.ts` resolves the numbers). */
export interface RelatedDocsRow extends DeliveredRow {
  relatedInvoiceId?: string | null
  relatedInvoiceNumber?: string | null
  proformaId?: string | null
  proformaNumber?: string | null
  offerId?: string | null
  offerNumber?: string | null
  certificateNumber?: string | null
  ppProtocolNumber?: string | null
}

const props = defineProps<{ item: RelatedDocsRow }>()
const emit = defineEmits<{ print: [companion: RowCompanion]; deliveries: [] }>()
const { t } = useI18n()
const requiredOf = useDeliveryRequired()

/** FR-35 R2: an invoice, a credit or a debit note: its protocols and certificates are its deliveries'. */
const inScope = computed(() => rowInScope(props.item))
const badgeCount = computed(() => deliveryBadgeCount(props.item))
/** The badge: on a document deliveries can be made for, or one that has some (a voided one's, reversed). */
const showsDeliveries = computed(() => inScope.value && (rowDeliverable(props.item) || badgeCount.value > 0))
const required = computed(() => showsDeliveries.value && requiredOf(props.item))
const badgeTitle = computed(() => {
  const counts = t('orders.deliveries.badgeTitle', { deliveries: props.item.deliveryCount || 0, certificates: props.item.certificateCount || 0 })
  return required.value ? `${t('orders.deliveries.notFullyDelivered')}: ${t('orders.deliveries.requiredTooltip')}. ${counts}` : counts
})

/** The document-level CERT/PPP numbers: only of a document outside deliveries (a proforma, an offer, a cash sale). */
const companions = computed(() => (inScope.value ? [] : rowCompanions(props.item)))
/** How many lines the cell holds: the corrected invoice, the quote, the deliveries badge, and each companion with a number. */
const count = computed(() =>
  (props.item.relatedInvoiceId ? 1 : 0)
  + (props.item.proformaId || props.item.proformaNumber || props.item.offerId ? 1 : 0)
  + (showsDeliveries.value ? 1 : 0)
  + companions.value.length,
)
</script>

<style scoped>
.related-docs {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}
/* More than one: small type, an 11 px line each, so three take 33 px of the 36 px row (at 12 px they filled it, and
   its border made it 37). The numbers are capitals and digits: nothing hangs below the line, so nothing is cut. */
.related-docs--stacked {
  font-size: 0.75rem;
  line-height: 11px;
}
.related-docs--stacked > * {
  height: 11px;
}
.related-docs--stacked :deep(.entity-link),
.related-docs--stacked > span {
  font-size: inherit;
  line-height: inherit;
}
.companion-link {
  display: inline-flex;
  align-items: center;
  font: inherit;
  font-size: 0.75rem;
  line-height: inherit;
  white-space: nowrap;
  background: none;
  border: 0;
  padding: 0;
  cursor: pointer;
}
.companion-link:hover,
.companion-link:focus-visible {
  text-decoration: underline;
}
.companion-link:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: 1px;
}
.companion-link__icon {
  margin-right: 2px;
}
</style>
