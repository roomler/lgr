<template>
  <EntityFormShell
    :title="isEdit ? $t('invoicing.editInternalOrder') : $t('invoicing.newInternalOrder')"
    :subtitle="documentNumber"
    :status="statusDef"
    :actions="formActions"
    :loading="loading"
    :load-error="loadError"
    :refusal="refusal"
    @retry="loadOrder()"
    @dismiss-refusal="dismissRefusal"
    back-to="/customer-orders"
    :back-label="$t('nav.internalOrders')"
    :entity-id="isEdit ? (route.params.id as string) : undefined"
  >
    <!-- FR-28.32 (D-14): the same banner as the documents'. The coverage chip stays beside the status. -->
    <template #document-header>
      <DocumentBanner :number="documentNumber" :status="$t(`invoicing.status.${orderStatus}`)">
        <template #chips>
          <v-chip v-if="isEdit" size="x-small" label variant="tonal" :color="coverageColor(coverage)">
            {{ $t(`invoicing.coverage.${coverage}`) }}
          </v-chip>
        </template>
      </DocumentBanner>
    </template>

    <v-form ref="formRef" @submit.prevent="onSave">
      <v-defaults-provider :defaults="{
        VTextField: { density: 'compact', variant: 'outlined' },
        VSelect: { density: 'compact', variant: 'outlined' },
        VAutocomplete: { density: 'compact', variant: 'outlined' },
        VTextarea: { density: 'compact', variant: 'outlined' },
      }">
        <!-- Header fields -->
        <v-row dense>
          <v-col cols="12" sm="6" md="4">
            <div class="d-flex align-center ga-1">
              <v-autocomplete
                v-model="form.contactId"
                :items="clientOptions"
                item-title="companyName"
                item-value="_id"
                :item-props="clientItemProps"
                :label="$t('invoicing.customer')"
                :rules="[rules.required]"
                no-filter
                class="flex-grow-1"
                :readonly="clientLocked"
                :loading="loadingContacts"
                @update:search="(s: string) => onContactSearch(s, 'client')"
              />
              <v-btn v-if="!clientLocked" icon="mdi-magnify-expand" size="x-small" variant="text" tabindex="-1" :title="$t('invoicing.searchContact')" :aria-label="$t('invoicing.searchContact')" @click="openContactPicker({ kind: 'client' })" />
              <ContactEditButton :contact-id="form.contactId" :org-url="orgUrl()" size="x-small" @updated="refreshContact" />
            </div>
          </v-col>
          <v-col cols="6" sm="3" md="2">
            <v-text-field v-model="form.issueDate" :label="$t('invoicing.issueDate')" type="date" :readonly="fieldsLocked" />
          </v-col>
          <v-col cols="6" sm="3" md="2">
            <v-text-field v-model="form.requestedDeliveryDate" :label="$t('invoicing.requestedDeliveryDate')" type="date" :rules="[rules.required]" :readonly="fieldsLocked" />
          </v-col>
          <v-col cols="6" sm="3" md="2">
            <v-select v-model="form.priority" :label="$t('invoicing.priority.label')" :items="priorityOptions" item-title="title" item-value="value" :readonly="fieldsLocked" />
          </v-col>
          <v-col cols="6" sm="3" md="2">
            <v-autocomplete v-model="form.warehouseId" :items="warehouses" item-title="name" item-value="_id" :label="$t('warehouse.warehouse')" clearable :readonly="fieldsLocked" />
          </v-col>
        </v-row>

        <!-- Lines. FR-28.43: a panel; folded, it still says how many lines, how much is needed and how much is reserved.
             FR-28.44: the lines are a tree of two levels, a line and the reservations that cover it, in the supplier
             order's columns and drawn by the same component. A reservation is still made, changed and released AT ONCE,
             each with its own dialog: nothing here is staged. What a row is and what it adds up to is the node model's
             (`composables/order-tree/customer-order-tree.ts`); the cells say it. -->
        <CollapsiblePanel ref="linesPanelRef" screen="internal-orders.edit" panel-id="lines" :summary="linesSummary" class="mt-2" data-testid="internal-order-lines">
          <template #title>
            <v-icon size="20" color="primary">mdi-format-list-bulleted</v-icon>
            {{ $t('invoicing.lineItems') }}
          </template>
          <template #actions>
            <!-- FR-28.42: open or close every line at once. -->
            <v-btn v-if="isEdit" size="x-small" variant="text" icon="mdi-unfold-more-horizontal" :title="$t('invoicing.tree.expandAll')" :aria-label="$t('invoicing.tree.expandAll')" data-testid="tree-expand-all" @click="treeRef?.expandAll()" />
            <v-btn v-if="isEdit" size="x-small" variant="text" icon="mdi-unfold-less-horizontal" :title="$t('invoicing.tree.collapseAll')" :aria-label="$t('invoicing.tree.collapseAll')" data-testid="tree-collapse-all" @click="treeRef?.collapseAll()" />
            <TreeColumnsButton :codes="codeColumns" />
          </template>
          <v-card-text class="pa-2">
            <ScanMissed :missed="missed" @clear="clearMissed" />
            <div ref="linesRef">
              <OrderTree ref="treeRef" :nodes="shownNodes" :columns="treeColumns">
                <template #item="{ node }">
                  <!-- The article: the line's own search and picker, as they were. From the top: the button stays
                       beside the field, not beside the field and its chip. -->
                  <div v-if="node.kind === 'line'" class="d-flex align-start ga-1 flex-grow-1" style="min-width: 0">
                    <ProductLineDescription
                      :description="lineOf(node).description"
                      :product-id="lineOf(node).productId"
                      :known="knownOf(lineOf(node).productId)"
                      price-field="sellingPrice"
                      class="flex-grow-1"
                      style="min-width: 0"
                      :stock-warehouse-id="form.warehouseId || undefined"
                      @update:description="lineOf(node).description = $event"
                      @update:product-id="setLineArticle(lineOf(node), $event)"
                      @product-selected="onProductSelected(lineOf(node), $event)"
                      @product-cleared="setLineArticle(lineOf(node), undefined)"
                      @details="openProductPicker(node.source.lineIndex!, $event)"
                    />
                    <ProductDetailsButton @click="openProductPicker(node.source.lineIndex!)" />
                    <NewProductButton v-if="!fieldsLocked" :org-url="orgUrl()" :name="lineOf(node).productId ? '' : lineOf(node).description" @created="takeNewProduct(lineOf(node), $event)" />
                  </div>
                  <!-- A reservation of the line (#203): its number, where the goods come from, and the warehouse. -->
                  <div v-else-if="node.kind === 'reservation' && node.reservation" class="d-flex align-center flex-wrap text-body-2" style="min-width: 0; column-gap: 8px">
                    <EntityLink
                      :label="node.reservation.number || ''"
                      :to="{ name: 'orders.reservations.detail', params: { id: String(node.reservation.resId) } }"
                      class="text-no-wrap"
                    />
                    <!-- FR-28.46: the supplier order opens on the line (and the warehouse) the reservation is on. -->
                    <v-chip
                      size="x-small"
                      variant="tonal"
                      :color="node.reservation.source === 'order' ? 'info' : undefined"
                      :to="rowOrderLink(node.reservation)"
                    >
                      {{ node.reservation.source === 'order' ? (orderNumbers[String(node.reservation.orderId)] || 'ORDO') : $t('invoicing.sourceStock') }}
                    </v-chip>
                    <span class="text-medium-emphasis">{{ warehouseName(node.reservation.warehouseId || '') }}</span>
                  </div>
                  <!-- Nothing reserved for the line yet. -->
                  <span v-else class="text-caption text-medium-emphasis ps-1">{{ $t('invoicing.tree.noReservations') }}</span>
                </template>

                <template #cells="{ node, open, hidden, span }">
                  <!-- A line with nothing reserved: one cell, with the same + Reserve as the line's own. -->
                  <template v-if="node.kind === 'placeholder'">
                    <td :colspan="span - 1" class="text-end">
                      <ReserveMenu :disabled="node.actions[0]?.disabled" @pick="onReservePick(node, $event)" />
                    </td>
                  </template>
                  <template v-else>
                    <td data-col="qty">
                      <v-text-field
                        v-if="node.kind === 'line'"
                        v-model.number="lineOf(node).quantity"
                        type="number"
                        min="0"
                        class="order-tree__num"
                        density="compact"
                        hide-details
                        variant="underlined"
                        :aria-label="$t('invoicing.qty')"
                        :data-line-qty="node.id"
                        :readonly="fieldsLocked"
                      />
                      <span v-else class="d-block text-end" :class="node.status === 'cancelled' ? 'text-decoration-line-through text-medium-emphasis' : ''">{{ node.figures.quantity }}</span>
                    </td>
                    <td data-col="unit">
                      <LineUnitSelect
                        v-if="node.kind === 'line'"
                        v-model="lineOf(node).unit"
                        :items="uomOptions"
                        :aria-label="$t('invoicing.unit')"
                        :readonly="fieldsLocked"
                      />
                    </td>
                    <td data-col="price">
                      <!-- The article's prices for this client, as on an invoice line („Select price"): the selling
                           price and every named one. A price that is picked, or typed, is the order's own: the line
                           is pinned (`config/order-line-price`), the button says so, and the order's invoice charges
                           it. Until then the figure is an indication and the invoice is priced for the client. -->
                      <div v-if="node.kind === 'line'" class="order-tree__num-group">
                        <!-- Only while the order can still be saved, and by this person: a price that cannot be stored
                             must not look chosen. -->
                        <PriceSelectButton
                          v-if="canSaveOrder()"
                          density="comfortable"
                          :product-id="lineOf(node).productId"
                          :contact-id="form.contactId || undefined"
                          :quantity="Number(lineOf(node).quantity) || 1"
                          :org-url="orgUrl()"
                          :currency="form.currency || baseCurrency"
                          :pinned="!!lineOf(node).pricePinned"
                          :pinned-title="$t('invoicing.orderPriceChosen')"
                          :release-label="$t('invoicing.orderPriceAuto')"
                          @select="pickLinePrice(lineOf(node), $event.price)"
                          @release="releaseLinePrice(lineOf(node), $event)"
                        />
                        <!-- A price typed here is the invoice's (#695), so it is the role's to give (FR-27
                             `sales-docs.manual-price`); without it the line takes a price picked with Select price.
                             Four decimals, as every price is shown (`12.5000`). -->
                        <DecimalField
                          v-model="lineOf(node).expectedUnitPrice"
                          :decimals="PRICE_DECIMALS"
                          :min-decimals="PRICE_MIN_DECIMALS"
                          min="0"
                          class="order-tree__num"
                          density="compact"
                          hide-details
                          variant="underlined"
                          :aria-label="$t('invoicing.expectedPrice')"
                          :readonly="fieldsLocked || !typesPrice"
                          :title="typesPrice ? undefined : $t('invoicing.pricePickOnly')"
                          data-testid="order-line-price"
                          @update:model-value="typeLinePrice(lineOf(node), $event)"
                        />
                      </div>
                    </td>
                    <template v-if="isEdit">
                      <td class="text-end" data-col="reserved">{{ figureOf(node, node.figures.reserved) }}</td>
                      <td class="text-end" data-col="free">{{ figureOf(node, node.figures.free) }}</td>
                      <!-- Delivered is a column of its own while there is room; when there is not, its figure is the tooltip of Invoiced. -->
                      <td class="text-end" data-col="invoiced" :title="hidden.has('dispatched') ? invoicedAndDelivered(node.figures) : undefined">{{ figureOf(node, node.figures.invoiced, true) }}</td>
                      <td v-if="!hidden.has('dispatched')" class="text-end" data-col="dispatched">{{ figureOf(node, node.figures.dispatched, true) }}</td>
                      <td data-col="status">
                        <div class="d-flex flex-wrap align-center ga-1 line-grid__line">
                          <v-chip v-for="c in statusChips(node, open)" :key="c.key" size="x-small" variant="tonal" :label="c.label" :color="c.color" :prepend-icon="c.icon" :title="c.title || c.text">{{ c.text }}</v-chip>
                        </div>
                      </td>
                    </template>
                    <td class="text-no-wrap text-end" data-col="actions">
                      <template v-for="a in node.actions" :key="a.type">
                        <ReserveMenu v-if="a.type === 'reserve'" :disabled="a.disabled" @pick="onReservePick(node, $event)" />
                        <v-btn
                          v-else
                          size="x-small"
                          variant="text"
                          :icon="actionIcon(a.type)"
                          :color="actionColor(a.type)"
                          :loading="a.type === 'reserveAgain' && repeating === node.reservation?.resId"
                          :tabindex="a.type === 'remove' ? -1 : undefined"
                          :title="actionTitle(a.type)"
                          :aria-label="actionTitle(a.type)"
                          :data-testid="`tree-${a.type}`"
                          @click="onAction(node, a.type)"
                        />
                      </template>
                    </td>
                  </template>
                </template>

                <!-- What the lines add up to, in the columns above. -->
                <template #totals="{ hidden, lead }">
                  <td data-col="item" :colspan="lead">{{ $t('invoicing.tree.totalsOrder') }}</td>
                  <td class="text-end" data-col="qty">{{ tree.totals.ordered }}</td>
                  <td data-col="unit"></td>
                  <td data-col="price"></td>
                  <template v-if="isEdit">
                    <td class="text-end" data-col="reserved">{{ tree.totals.reserved }}</td>
                    <td class="text-end" data-col="free">{{ tree.totals.short }}</td>
                    <td class="text-end" data-col="invoiced" :title="hidden.has('dispatched') ? invoicedAndDelivered({ invoiced: tree.totals.invoiced, dispatched: tree.totals.delivered }) : undefined">{{ tree.totals.invoiced }}</td>
                    <td v-if="!hidden.has('dispatched')" class="text-end" data-col="dispatched">{{ tree.totals.delivered }}</td>
                    <td data-col="status"></td>
                  </template>
                  <td data-col="actions"></td>
                </template>
              </OrderTree>
            </div>
            <v-btn v-if="!fieldsLocked" color="primary" variant="text" size="small" prepend-icon="mdi-plus" class="mt-1" @click="form.lines.push(emptyLine())">
              {{ $t('invoicing.addLine') }}
            </v-btn>
          </v-card-text>
        </CollapsiblePanel>

        <!-- Coverage toolbox + linked reservations. The order-wide buttons stay on the header, folded or
             not: they act on the whole order, not on what the panel shows. -->
        <CustomerReservationsCard
          v-if="isEdit"
          :reservations="reservations"
          :readonly="readonly"
          :can-reserve="canReserve"
          :reserving="reserving"
          :repeating="repeating"
          :order-numbers="orderNumbers"
          :warehouse-name="warehouseName"
          :line-description="lineDescription"
          :is-late="isLate"
          @reserve-available="reserveAvailable"
          @cover="onStored(() => shortages?.openCoverDialog())"
          @generate="onStored(() => shortages?.openGenerateDialog())"
          @release="openRelease"
          @reserve-again="reserveAgain"
        />
        <OrderInvoicesCard v-if="isEdit" screen="internal-orders.edit" :invoices="linkedInvoices" :contacts="contactNames" :currency="form.currency || baseCurrency" :locale-code="localeCode" />
        <ReservationQuantityDialog
          v-model="resEditDialog"
          :reservation="resEditing"
          :subtitle="resEditing ? lineDescription(resEditing) : ''"
          @saved="refreshReservations"
        />
        <!-- FR-22.37: the Reservations list's release dialog — all of it, or part. -->
        <ReservationReleaseDialog
          v-model="releaseDialog"
          :reservation="releasing"
          :subtitle="releasing ? lineDescription(releasing) : ''"
          @released="refreshReservations"
        />

        <OrderFormFooter
          v-model:notes="form.notes"
          v-model:terms="form.terms"
          v-model:tags="form.tags"
          tag-type="internal_order"
          :org-url="orgUrl()"
          :readonly="fieldsLocked"
          :is-edit="isEdit"
          :saving="saving"
          :ordered="totalOrdered"
          :reserved="totalReserved"
          moved-label="invoicing.deliveredQty"
          :moved="totalDelivered"
          :total="fmtCurrency(estimatedTotal)"
          @save="onSave"
        />
      </v-defaults-provider>
    </v-form>

    <template #sidebar>
      <EntityNotesPanel :org-url="orgUrl()" entity-type="internal_order" :entity-id="isEdit ? (route.params.id as string) : undefined" />
    </template>

    <ProductPickerDialog
      v-model="productPickerOpen"
      :org-url="orgUrl()"
      :base-currency="baseCurrency"
      :locale="localeCode"
      multiple
      :stock-warehouse-id="form.warehouseId || undefined"
      price-field="sellingPrice"
      :existing-product-ids="existingProductIds"
      :initial-search="productPickerText"
      @select-many="onProductsPicked"
    />
    <ContactPickerDialog v-model="contactPickerOpen" :org-url="orgUrl()" :type="contactPickerTarget?.kind === 'supplier' ? 'supplier' : 'customer'" :keep-ids="contactPickerTarget?.kind === 'supplier' ? [] : [form.contactId]" @select="onContactPicked" />

    <!-- Cover shortages, and a supplier order for them: opened from the Reservations card and from a line's + Reserve. -->
    <ShortageDialogs
      ref="shortages"
      :warehouse-id="form.warehouseId"
      :warehouses="warehouses"
      :supplier-options="supplierOptions"
      :loading-contacts="loadingContacts"
      :refresh="refreshReservations"
      @search-suppliers="(s: string) => onContactSearch(s, 'supplier')"
      @known-supplier="keepSupplier"
    />

    <!-- FR-22.41: what Cancel or Complete releases, asked before it happens. -->
    <OrderCascadeDialog
      v-model="cascade.open"
      side="client"
      :title="$t(cascade.action === 'cancel' ? 'invoicing.cascade.cancelClientTitle' : 'invoicing.cascade.completeClientTitle', { number: documentNumber })"
      :summary="cascadeNow"
      :confirm-label="cascade.action === 'cancel' ? $t('invoicing.cancelOrder') : $t('invoicing.completeOrder')"
      :confirm-color="cascade.action === 'cancel' ? 'error' : 'primary'"
      :loading="cascade.busy"
      :error="cascade.error"
      :unsaved-lost="unsaved"
      @confirm="confirmCascade"
    />
  </EntityFormShell>
</template>

<script setup lang="ts">
import { ref, reactive, computed, onMounted, watch, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useOrgDay } from 'ui-shared/composables/useOrgDay'
import { checkForm } from 'ui-shared/composables/check-form'
import {
  convertInternalOrder, createInternalOrder, customerOrderRoutes, getInternalOrder, reserveAvailable as reserveAvailableOn,
  updateInternalOrder, type InternalOrderRead,
} from '../../invoicing/api/internal-orders'
import { repeatReservation } from '../../invoicing/api/reservations'
import { usePendingChanges } from 'ui-shared/composables/usePendingChanges'
import { firstLineText } from 'ui-shared/composables/kept-preview'
import { useAccess } from 'ui-shared/access/useAccess'
import EntityFormShell, { type FormAction, type StatusDef } from 'ui-shared/components/EntityFormShell.vue'
import EntityNotesPanel from 'ui-shared/components/EntityNotesPanel.vue'
import ProductPickerDialog from 'ui-shared/components/ProductPickerDialog'
import NewProductButton from 'ui-shared/components/product-form/NewProductButton.vue'
import ProductDetailsButton from 'ui-shared/components/ProductDetailsButton.vue'
import LineUnitSelect from 'ui-shared/components/LineUnitSelect.vue'
import PriceSelectButton from 'ui-shared/components/PriceSelectButton'
import DecimalField from 'ui-shared/components/DecimalField.vue'
import ScanMissed from 'ui-shared/components/ScanMissed.vue'
import { lineForScan, useLineScan } from 'ui-shared/composables/line-scan'
import { PRICE_DECIMALS, PRICE_MIN_DECIMALS } from 'ui-shared/composables/price-precision'
import ContactPickerDialog from 'ui-shared/components/ContactPickerDialog'
import ContactEditButton from 'ui-shared/components/ContactEditButton.vue'
import EntityLink from 'ui-shared/components/EntityLink'
import CollapsiblePanel from 'ui-shared/components/CollapsiblePanel.vue'
import ProductLineDescription from '../../invoicing/components/ProductLineDescription.vue'
import ReservationQuantityDialog from '../../invoicing/components/ReservationQuantityDialog.vue'
import ReservationReleaseDialog from '../../invoicing/components/ReservationReleaseDialog.vue'
import OrderCascadeDialog from '../../invoicing/components/OrderCascadeDialog.vue'
import OrderInvoicesCard from '../../invoicing/components/OrderInvoicesCard.vue'
import DocumentBanner from '../../invoicing/components/document-form/DocumentBanner.vue'
import OrderTree from '../../invoicing/components/order-tree/OrderTree.vue'
import ReserveMenu from '../../invoicing/components/order-tree/ReserveMenu.vue'
import OrderFormFooter from '../../invoicing/components/order-form/OrderFormFooter.vue'
import CustomerReservationsCard from '../../invoicing/components/order-form/CustomerReservationsCard.vue'
import ShortageDialogs from '../../invoicing/components/order-form/ShortageDialogs.vue'
import TreeColumnsButton from '../../invoicing/components/order-form/TreeColumnsButton.vue'
import { useTreeCodeColumns } from '../../invoicing/composables/order-form/tree-codes'
import { useCustomerOrderPrint } from '../../invoicing/composables/useCustomerOrderPrint'
import { COLLAPSE } from '../../invoicing/composables/document-form/form-actions'
import { reservationErrorMessage } from '../../invoicing/composables/reservation-errors'
import { orderCoverage } from 'config/order-coverage'
import { pickLinePrice, releaseLinePrice, setLineArticle, typeLinePrice } from 'config/order-line-price'
import { buildCustomerOrderTree, customerLineNodeId } from '../../invoicing/composables/order-tree/customer-order-tree'
import { isLateReservation } from '../../invoicing/composables/order-tree/figures'
import type { TreeActionType, TreeNode } from '../../invoicing/composables/order-tree/types'
import { useOrderFormBase } from '../../invoicing/composables/order-form/useOrderFormBase'
import { fillPickedLines, focusLineQuantityNow, focusQuantityAfterPick, orderStatusDef } from '../../invoicing/composables/order-form/shared'
import { useCustomerOrderParty } from '../../invoicing/composables/order-form/order-party'
import {
  NO_FIGURES, coverageColor, customerLinesFrom, customerOrderBody, emptyLine, figuresByLine, rowOrderLink, type LineFigures, type LineRow,
} from '../../invoicing/composables/order-form/customer-order'
import {
  customerActionColor, customerActionIcon, customerActionTitle, customerStatusChips, customerTreeColumns, figureOf, invoicedAndDelivered as invoicedAndDeliveredOf,
} from '../../invoicing/composables/order-form/customer-tree-view'
import { inactiveContactItemProps } from 'ui-shared/composables/inactive-contact'

// The customer order (ORDI). What it shares with the supplier order's form is `useOrderFormBase` and
// `components/order-form` (FR-32.23); what is its own is here and in `composables/order-form`.
const { t } = useI18n()
/** The client picker's items: a deactivated contact is marked, and choosable only as the client the order holds. */
const clientItemProps = inactiveContactItemProps(() => t('common.inactive'), () => [form.contactId])
const route = useRoute()
const router = useRouter()
const {
  loadError, refusal, loadStarted, loadFailed, refused, succeeded, dismissRefusal, showSuccess, showError, showSnackbar, conversion, uomOptions,
  isEdit, formRef, loading, saving, orderStatus, orderNumber, documentNumber, readonly, baseCurrency, localeCode, rules, orgUrl, fmtCurrency,
  reservations, linkedInvoices, linkedOrderNumbers: orderNumbers, clientOptions, supplierOptions, loadingContacts,
  contactNames, knownProducts, knownOf, onContactSearch, fetchContacts, adoptContact, refreshContact, warehouses, fetchWarehouses, warehouseName,
  createAttempt, fetchPeekedNumber, deleteOrder, backToList, doAction, cascade, cascadeNow, cancelOrder, completeOrder, confirmCascade,
} = useOrderFormBase({
  routes: customerOrderRoutes,
  listRoute: 'orders.customer',
  side: 'client',
  deleteConfirmKey: 'invoicing.deleteInternalOrderConfirm',
  readonlyStatuses: ['completed', 'cancelled', 'delivered'],
  currency: () => form.currency,
  knownContactIds: (pool) => (pool === 'client' ? [form.contactId] : []),
  reload: () => loadOrder(),
  saveFirst: () => saveIfNeeded(),
  forget: () => markSaved(),
})
const canReserve = computed(() => ['confirmed', 'partially_delivered'].includes(orderStatus.value))

const form = reactive({
  contactId: '',
  issueDate: useOrgDay().today(), // the org's day, never the UTC one (#1402)
  requestedDeliveryDate: '',
  priority: 'normal',
  warehouseId: '' as string | undefined,
  currency: baseCurrency.value,
  exchangeRate: 1,
  notes: '',
  terms: '',
  tags: [] as string[],
  lines: [emptyLine()] as LineRow[],
})
// #1391: the client changes in every status; past `confirmed` the order's own fields are locked (`order-party.ts`).
const { storedContactId, partyOnly, fieldsLocked, clientLocked, partyMoved, saveParty } = useCustomerOrderParty({
  base: { isEdit, readonly, orderStatus, saving, succeeded, refused, showSuccess, showError }, t, form,
  orderId: () => route.params.id as string, markSaved: () => markSaved(),
})

const priorityOptions = computed(() => (['low', 'normal', 'high', 'urgent'] as const).map((p) => ({ value: p, title: t(`invoicing.priority.${p}`) })))

// ── reservations ──
function lineDescription(res: any) {
  return form.lines.find((l: any) => String(l._id) === String(res.internalOrderLineId))?.description || '—'
}
const resEditDialog = ref(false)
const resEditing = ref<any>(null)
function openResEdit(res: any) {
  resEditing.value = res
  resEditDialog.value = true
}
const repeating = ref('')
async function reserveAgain(res: any) {
  repeating.value = res._id
  try {
    const { reservation, created } = await repeatReservation(res._id, {})
    showSuccess(created
      ? t('invoicing.reservations.reservedAgain', { number: reservation.reservationNumber })
      : t('invoicing.reservations.alreadyReservedAgain', { number: reservation.reservationNumber }))
    await refreshReservations()
  } catch (e: any) {
    showError(reservationErrorMessage(e, t))
  } finally {
    repeating.value = ''
  }
}

/**
 * What the server derives per saved line, by line id. Kept apart from `form` on purpose: the
 * pending-changes snapshot is the form, and a reservation action or Convert changes these figures
 * without the user editing anything — inside the form they made an untouched order read as
 * „Незапазени промени" (the P7-chain flake).
 */
const lineFigures = ref<Record<string, LineFigures>>({})
function figuresOf(line: LineRow): LineFigures {
  return (line._id && lineFigures.value[String(line._id)]) || NO_FIGURES
}
/** The reservations, their orders' numbers and the names, as GET /internal-orders/:id answers them. */
function takeReservations(data: InternalOrderRead) {
  reservations.value = data.reservations
  linkedInvoices.value = data.lookup.invoices
  Object.assign(contactNames.value, data.lookup.contacts)
  knownProducts.value = data.lookup.products
  for (const [oid, info] of Object.entries(data.lookup.orders)) orderNumbers.value[oid] = info.orderNumber
}

/**
 * After a reservation action: the reservations and what the server derives from them (each line's
 * reserved / invoiced / delivered, the status) — never the fields the user may be editing. The
 * whole-form reload used here before threw unsaved line edits away.
 */
async function refreshReservations() {
  try {
    const data = await getInternalOrder(route.params.id as string)
    orderStatus.value = data.internalOrder.status
    lineFigures.value = figuresByLine(data.internalOrder.lines)
    takeReservations(data)
  } catch {
    showError(t('common.operationFailed'))
  }
}

/** One rule for "late" on the tree and on the flat card (`figures.ts`): a reservation still waiting for goods that a supplier order brings after the day asked for. */
function isLate(res: any) {
  return isLateReservation({ status: res.status, expectedDate: res.expectedDate }, form.requestedDeliveryDate)
}
/** FR-22.44: covered on stock (`full`), or partly only by a supplier order not sent yet (`ordered`). */
function coverageInput(line: LineRow) {
  const f = figuresOf(line)
  return { quantity: line.quantity, reserved: f.reserved, onUnsentOrder: f.onUnsentOrder }
}
const coverage = computed(() => orderCoverage(form.lines.map(coverageInput)).status)

// ── pickers ──
const productPickerOpen = ref(false)
const productPickerTarget = ref<number | null>(null)
/** FR-28.25: what the user had typed in the line's field when they asked for Details (F4, "Show all N results"). */
const productPickerText = ref('')
/** FR-28.28: the articles already on the order are marked in the dialog, not hidden from it. */
const existingProductIds = computed(() => form.lines.map((l) => String(l.productId || '')).filter(Boolean))
function openProductPicker(li: number, text = '') {
  productPickerTarget.value = li
  productPickerText.value = text
  productPickerOpen.value = true
}
/** FR-28.28: several articles at once, from the line the dialog was opened from. */
function onProductsPicked(ps: any[]) {
  if (productPickerTarget.value === null || !ps.length) return
  fillPickedLines(form.lines, productPickerTarget.value, ps, emptyLine, (line, p) => {
    setLineArticle(line, p._id)
    line.description = p.name
    onProductSelected(line, p)
  })
}

type ContactPickTarget = { kind: 'client' } | { kind: 'supplier' }
const contactPickerOpen = ref(false)
const contactPickerTarget = ref<ContactPickTarget | null>(null)
function openContactPicker(target: ContactPickTarget) {
  contactPickerTarget.value = target
  contactPickerOpen.value = true
}
function onContactPicked(c: any) {
  const supplier = contactPickerTarget.value?.kind === 'supplier'
  const id = adoptContact(c, supplier ? 'supplier' : 'client')
  if (id && !supplier) form.contactId = id
}
/** A supplier the shortage suggestions name, among the options so its name shows. */
function keepSupplier(entry: { _id: string; companyName: string }) {
  if (!supplierOptions.value.some((o) => o._id === entry._id)) supplierOptions.value = [entry, ...supplierOptions.value]
}

/** Owner, 2026-12-14: the article made from the line (New Product beside its search) goes on it, as a picked one does. */
function takeNewProduct(line: LineRow, p: any) { setLineArticle(line, p._id); line.description = p.name; onProductSelected(line, p) }
function onProductSelected(line: LineRow, product: any) {
  codeColumns.remember(product)
  line.unit = product.unit || line.unit
  line.sku = product.sku
  if (!line.expectedUnitPrice) line.expectedUnitPrice = product.sellingPrice || undefined
  if (!line.quantity) line.quantity = 1
  // FR-22.43: an article on the last line opens the next one, as on the receipt and the invoices;
  // the quantity is what the line needs next, so the cursor goes there.
  const idx = form.lines.indexOf(line)
  if (idx === form.lines.length - 1 && canAddLines.value) form.lines.push(emptyLine())
  focusLineQuantity(idx)
}

/** Lines can still be added and saved: a draft or a confirmed order. */
const canAddLines = computed(() => !readonly.value && ['draft', 'confirmed'].includes(orderStatus.value))

const linesRef = ref<HTMLElement>()
/** FR-28.27: the cursor goes to the picked line's quantity in the lines' tree (`shared.ts#focusQuantityAfterPick`). */
function focusLineQuantity(idx: number) {
  focusQuantityAfterPick(() => (form.lines[idx] ? customerLineNodeId(form.lines[idx], idx) : null), () => linesRef.value)
}

// FR-33.21: a code scanned on the lines, wherever the cursor stands, gives its line.
const { missed, clearMissed } = useLineScan({
  orgUrl,
  enabled: () => !fieldsLocked.value,
  lineOf: (el) => {
    const id = el.closest<HTMLElement>('[data-root-id]')?.dataset.rootId
    return form.lines.find((l, li) => customerLineNodeId(l, li) === id) ?? null
  },
  place: (product, from, here) => {
    const line = form.lines[lineForScan<LineRow>(form.lines, from, here, emptyLine, (l) => !l.productId && !l.description)]
    takeNewProduct(line, product)
    return line
  },
  focusQuantity: (line) => focusLineQuantityNow(customerLineNodeId(line, form.lines.indexOf(line)), linesRef.value),
})

// ── the lines as a tree (FR-28.44) ──
// What a row is and what a line adds up to is the node model's (`composables/order-tree/customer-order-tree.ts`), rebuilt
// from the form's lines, the reservations and what the server derives per saved line; what its cells say is
// `composables/order-form/customer-tree-view.ts`. Nothing here is staged: a reservation is made, changed and released
// AT ONCE, each with its own dialog.
const linesPanelRef = ref<any>(null)
const treeRef = ref<any>(null)
/** The cover and generate dialogs (`ShortageDialogs`). */
const shortages = ref<{ openCoverDialog(): void; openCoverFor(lineId: string, section: 'stock' | 'order'): void; openGenerateDialog(lineId?: string): Promise<void> } | null>(null)

const tree = computed(() => buildCustomerOrderTree(form.lines, reservations.value, {
  readonly: readonly.value,
  linesLocked: fieldsLocked.value,
  canReserve: canReserve.value,
  requestedDeliveryDate: form.requestedDeliveryDate,
  server: lineFigures.value,
}))
/** A closed order shows no blank line waiting for an article. */
const shownNodes = computed(() => fieldsLocked.value
  ? tree.value.nodes.filter((n) => { const l = form.lines[n.source.lineIndex!]; return !!(l?.productId || l?.description) })
  : tree.value.nodes)
function lineOf(node: TreeNode): LineRow { return form.lines[node.source.lineIndex!] }

// The article's codes, two columns off by default after the article (`tree-codes.ts`).
const codeColumns = useTreeCodeColumns({
  grid: 'internal_order', itemI18n: 'invoicing.tree.itemOrder', t,
  productIds: () => form.lines.map((l) => l.productId),
  productIdOf: (node) => lineOf(node)?.productId,
})
const treeColumns = computed(() => codeColumns.withCodes(customerTreeColumns(t, isEdit.value)))
const invoicedAndDelivered = (f: { invoiced: number; dispatched: number }) => invoicedAndDeliveredOf(t, f)
const statusChips = (node: TreeNode, open: boolean) => customerStatusChips(t, node, open)
const actionIcon = customerActionIcon
const actionColor = customerActionColor
const actionTitle = (type: TreeActionType) => customerActionTitle(t, type)

/** The reservation the way the server has it: the dialogs and the repeat call take that, not the row. */
function rawReservation(node: TreeNode) {
  return reservations.value.find((r) => String(r._id) === node.reservation?.resId)
}
function onAction(node: TreeNode, type: TreeActionType) {
  if (type === 'remove') { form.lines.splice(node.source.lineIndex!, 1); return }
  const raw = rawReservation(node)
  if (!raw) return
  if (type === 'editQuantity') openResEdit(raw)
  else if (type === 'release') openRelease(raw)
  else if (type === 'reserveAgain') reserveAgain(raw)
}
/** + Reserve on a line: where the goods come from. Each source opens the dialog that already made that reservation, for this line. */
function onReservePick(node: TreeNode, source: 'stock' | 'order' | 'generate') {
  const lineId = String(lineOf(node)?._id || '')
  if (!lineId) return
  void onStored(() => (source === 'generate' ? shortages.value?.openGenerateDialog(lineId) : shortages.value?.openCoverFor(lineId, source)))
}

// ── FR-28.46: a link can name the line ──
// `…/internal-orders/:id/edit?line=<lineId>` opens the card and the line, scrolls to it and marks it for a moment.
// An id that matches nothing opens the form as usual.
async function applyDeepLink() {
  const lineId = String(route.query.line || '')
  if (!lineId) return
  const node = tree.value.index.get(`l:${lineId}`)
  if (!node) return
  linesPanelRef.value?.setOpen(true)
  await nextTick()
  await treeRef.value?.reveal(node.id, { openSelf: true, highlight: true })
}
watch(() => route.query.line, () => { applyDeepLink() })

const totalOrdered = computed(() => tree.value.totals.ordered)
const totalReserved = computed(() => tree.value.totals.reserved)
const totalDelivered = computed(() => tree.value.totals.delivered)
/** FR-28.43: the lines card, folded — how many lines, how much is needed, how much is reserved. */
const linesSummary = computed(() => {
  const totals = tree.value.totals
  return [t('invoicing.panels.lines', totals.lines), t('invoicing.panels.needed', { n: totals.ordered }), t('invoicing.panels.reserved', { n: totals.reserved })].join(' · ')
})
const estimatedTotal = computed(() => form.lines.reduce((s, l) => s + (Number(l.quantity) || 0) * (Number(l.expectedUnitPrice) || 0), 0))

// ── status pipeline + actions ──
const statusDef = computed<StatusDef | undefined>(() =>
  orderStatusDef(['draft', 'confirmed', 'delivered', 'completed'], orderStatus.value === 'partially_delivered' ? 'confirmed' : orderStatus.value, orderStatus.value))

const { printingId, printOrder } = useCustomerOrderPrint()
const formActions = computed<FormAction[]>(() => [
  { label: t('common.save'), icon: 'mdi-content-save', handler: onSave, loading: saving.value, show: (!readonly.value && ['draft', 'confirmed'].includes(orderStatus.value)) || partyMoved.value, cap: isEdit.value ? ['orders.create', 'orders.edit'] : 'orders.create' },
  { label: t('invoicing.confirmOrder'), icon: 'mdi-check', color: 'success', handler: confirmOrder, show: isEdit.value && orderStatus.value === 'draft', cap: ['orders.create', 'orders.edit'] },
  { label: t('invoicing.convertToInvoice'), icon: 'mdi-swap-horizontal', color: 'info', handler: convertOrder, show: isEdit.value && ['confirmed', 'partially_delivered', 'delivered'].includes(orderStatus.value), cap: 'sales-docs.create' },
  { label: t('invoicing.completeOrder'), icon: 'mdi-check-all', variant: 'outlined', handler: completeOrder, show: isEdit.value && ['confirmed', 'partially_delivered', 'delivered'].includes(orderStatus.value), cap: ['orders.create', 'orders.edit'] },
  // The order's sheet for the client: any saved order, in any status, to whoever may export (the route's own gate).
  // After the order's own steps, as on a document; the one label given up where the bar would otherwise wrap.
  { key: 'print', label: t('common.print'), icon: 'mdi-printer', color: '', variant: 'outlined', handler: printSheet, loading: printingId.value !== '', show: isEdit.value, cap: 'sales-docs.export', testId: 'print-order', collapse: COLLAPSE.print },
  { label: t('invoicing.cancelOrder'), icon: 'mdi-cancel', color: 'error', variant: 'outlined', handler: cancelOrder, show: isEdit.value && ['draft', 'confirmed'].includes(orderStatus.value), cap: ['orders.create', 'orders.edit'] },
  { label: t('common.delete'), icon: 'mdi-delete', color: 'error', variant: 'text', handler: deleteOrder, show: isEdit.value && orderStatus.value === 'draft', cap: 'orders.delete' },
])

// ── pending changes ──
const { markSaved, markClean, tryRestore, unsaved, saveFirst, mayWrite, noteRead, snapshot: snapshotPending } = usePendingChanges({
  appId: 'orders',
  entityType: 'internal_order',
  icon: 'mdi-account-clock-outline',
  getFormData: () => JSON.parse(JSON.stringify(form)),
  getPreviewFields: () => [
    { label: t('invoicing.orderNumber'), value: orderNumber.value },
    { label: t('invoicing.client'), value: contactNames.value[form.contactId] || '' },
    { label: t('common.description'), value: firstLineText(form.lines) },
    { label: t('common.date'), value: form.issueDate || '' },
  ],
  setFormData: (data) => Object.assign(form, data),
  isEdit: () => isEdit.value,
  entityId: () => route.params.id as string,
  record: { load: () => loadOrder(), read: async () => (await getInternalOrder(route.params.id as string)).internalOrder }, // #1808
  locked: () => fieldsLocked.value && !partyMoved.value, // a closed order takes its client and nothing else
})

// ── persistence ──
/** „Запази": the order as the form shows it, then the client orders list (#1264, owner 2026-12-15; FR-22.16 kept it open). */
async function onSave() { if (await save()) await backToList() }

/**
 * True when the order is stored as the form shows it. `quiet`: a step of an action that follows and says its own words
 * (Confirm, Print, Convert): the form stays on what it saved. Otherwise it is „Запази", and the list follows.
 */
async function save(quiet = false): Promise<boolean> {
  if (partyOnly.value) return saveParty()
  const { valid } = formRef.value ? await checkForm(formRef.value) : { valid: true }
  if (!valid) return false
  if (!form.lines.some((l) => l.productId && (Number(l.quantity) || 0) > 0)) {
    refused(t('invoicing.linesRequired'))
    return false
  }
  saving.value = true
  try {
    if (isEdit.value) {
      if (!(await mayWrite())) return false
      await updateInternalOrder(route.params.id as string, customerOrderBody(form))
      succeeded()
      if (!quiet) showSuccess(t('common.savedSuccessfully'))
      markSaved()
      if (!quiet) return true
      await loadOrder()
      // It stays open on what it saved for the action that follows: an edit from here is unsaved again.
      markClean()
    } else {
      const payload = customerOrderBody(form)
      const { internalOrder } = await createAttempt.run(payload, headers => createInternalOrder(payload, headers))
      succeeded()
      if (!quiet) showSuccess(t('common.savedSuccessfully'))
      markSaved()
      if (!quiet) return true
      router.replace({ name: 'orders.customer.edit', params: { id: internalOrder._id } })
      orderNumber.value = internalOrder.orderNumber
      orderStatus.value = internalOrder.status
      await loadOrder(internalOrder._id)
      markClean()
    }
    return true
  } catch (e: any) {
    refused(reservationErrorMessage(e, t))
    return false
  } finally {
    saving.value = false
  }
}

const access = useAccess()
/** FR-27 `sales-docs.manual-price`: may this person TYPE a line's price (the invoice charges it, #695), or only pick one? */
const typesPrice = computed(() => access.can('sales-docs.manual-price'))
/** The order can still be saved, and by this person: the rule of the Save button (its status, and its capability). */
function canSaveOrder(): boolean {
  return canAddLines.value && access.can(isEdit.value ? ['orders.create', 'orders.edit'] : 'orders.create')
}

/**
 * What the form shows is what Confirm and Convert act on: an edit not saved yet (a price just chosen, a quantity) is
 * saved first, as Issue does on a document; so are figures brought back from Pending Changes (#1808). False when the save
 * was refused: the action then does not run. An order that this person may not edit has nothing to save: the action runs
 * on the stored order. A closed order's client is saved alone (`saveParty`); any other edit of one offers no action.
 */
async function saveIfNeeded(): Promise<boolean> {
  if (!canSaveOrder() && !partyMoved.value) return true
  return saveFirst(() => save(true))
}
/** An action on the stored order's lines (its reservations): what is on the screen is stored first (#1808). */
async function onStored(act: () => unknown) { if (await saveIfNeeded()) await act() }

/** „Потвърди" confirms what the form shows (an unsaved edit is saved first), then the client orders list (#1264). */
async function confirmOrder() {
  if (await saveIfNeeded() && await doAction('confirm', 'invoicing.orderConfirmed')) await backToList()
}

// ── „Печат": the order's sheet ──
/** The sheet prints what is stored, so an unsaved edit is saved first, as the documents' „Печат" does. */
async function printSheet() {
  if (!(await saveIfNeeded())) return
  await printOrder({ _id: route.params.id as string, number: orderNumber.value }, codeColumns.printKeys.value)
}

async function convertOrder() {
  if (!(await saveIfNeeded())) return
  loading.value = true
  try {
    const data = await convertInternalOrder(route.params.id as string)
    // The message says what stays reserved on supplier orders; it outlives the move.
    conversion.converted(data)
    // FR-22.35: the user lands on the new draft invoice, which issues and prints from its own form.
    await router.push({ name: 'invoicing.sales.edit', params: { id: data.invoice._id } })
  } catch (e: any) {
    conversion.failed(e)
  } finally {
    loading.value = false
  }
}

// ── reservations toolbox ──
const reserving = ref(false)
async function reserveAvailable() {
  if (!(await saveIfNeeded())) return
  reserving.value = true
  try {
    const data = await reserveAvailableOn(route.params.id as string, {})
    // FR-22.43: what stock could not cover is named, line by line — „no shortages" was the answer
    // even when nothing at all was free.
    const created = data.created.length
    const lines = data.short.map((s) => t('invoicing.shortLine', {
      name: form.lines.find((l) => String(l._id) === String(s.lineId))?.description || '—',
      missing: s.missing,
    })).join(', ')
    if (lines) showSnackbar(created ? t('invoicing.reservedFromStockShort', { count: created, lines }) : t('invoicing.nothingFreeFor', { lines }), 'warning', 8000)
    else if (created) showSuccess(t('invoicing.reservedFromStock', { count: created }))
    else showSuccess(t('invoicing.noShortages'))
    await refreshReservations()
  } catch (e: any) {
    showError(reservationErrorMessage(e, t))
  } finally {
    reserving.value = false
  }
}

// A release goes through the list's dialog — „Не" / „Освободи резервацията", all or part of it —
// never a browser confirm() whose „OK" / „Отказ" both read as cancelling.
const releaseDialog = ref(false)
const releasing = ref<any>(null)
function openRelease(res: any) {
  releasing.value = res
  releaseDialog.value = true
}

// ── loading ──
async function loadOrder(id?: string) {
  loadStarted()
  try {
    const data = await getInternalOrder(id || (route.params.id as string))
    const o = data.internalOrder
    noteRead(o)
    orderStatus.value = o.status
    orderNumber.value = o.orderNumber
    form.contactId = String(o.contactId || '')
    storedContactId.value = form.contactId
    form.issueDate = o.issueDate?.split('T')[0] || ''
    form.requestedDeliveryDate = o.requestedDeliveryDate?.split('T')[0] || ''
    form.priority = o.priority || 'normal'
    form.warehouseId = o.warehouseId ? String(o.warehouseId) : ''
    form.currency = o.currency || baseCurrency.value
    form.exchangeRate = o.exchangeRate || 1
    form.notes = o.notes || ''
    form.terms = o.terms || ''
    form.tags = o.tags || []
    form.lines = customerLinesFrom(o.lines)
    // FR-22.43: a blank line waits for the next article while lines can still be added.
    if (canAddLines.value) form.lines.push(emptyLine())
    lineFigures.value = figuresByLine(o.lines)
    takeReservations(data)
    if (form.contactId && contactNames.value[form.contactId] && !clientOptions.value.some((c: any) => c._id === form.contactId)) {
      clientOptions.value = [{ _id: form.contactId, companyName: contactNames.value[form.contactId] }, ...clientOptions.value]
    }
    // FR-22.13: what was just loaded is the clean state. The composable's own snapshot ran on a
    // 500 ms timer from mount (until FR-31.2), so a slower load counted as an edit, and so did every reload after
    // Confirm, Complete or Convert: leaving an untouched order asked to keep „Незапазени промени".
    snapshotPending()
  } catch (e) {
    loadFailed(e)
  }
}

onMounted(async () => {
  await Promise.all([fetchContacts('client'), fetchWarehouses()])
  if (isEdit.value) await loadOrder()
  if (tryRestore()) return
  if (isEdit.value) {
    await nextTick()
    await applyDeepLink()
  } else fetchPeekedNumber(form.issueDate)
})
// #1402: a new order dated into another year shows that year's next number, as the save will draw it.
watch(() => form.issueDate?.slice(0, 4), (year, before) => { if (!isEdit.value && year && before && year !== before) void fetchPeekedNumber(form.issueDate) })
</script>
