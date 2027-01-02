<template>
  <EntityFormShell
    :title="isEdit ? $t(config.titleEditKey) : $t(config.titleNewKey)"
    :subtitle="isEdit ? invoiceNumber : ''"
    :status="statusDef"
    :actions="shownActions"
    :loading="loading"
    :back-to="config.backTo"
    :back-label="config.backLabelKey ? $t(config.backLabelKey) : undefined"
    :entity-id="isEdit ? (route.params.id as string) : undefined"
    :load-error="loadError"
    :refusal="refusal"
    @retry="loadDocument"
    @dismiss-refusal="dismissRefusal"
  >
    <!-- The same banner as DocumentForm (FR-28.32, D-14): the client picker and the number with its
         status. The organization's name and the title it used to repeat are gone. -->
    <template #document-header>
      <DocumentBanner :number="documentNumber" :status="statusDef ? $t(statusDef.current) : ''">
        <template #party>
          <v-defaults-provider :defaults="{
            VAutocomplete: { density: 'compact', variant: 'filled', hideDetails: 'auto', persistentPlaceholder: true },
            VTextField: { density: 'compact', variant: 'filled', persistentPlaceholder: true },
          }">
            <div class="d-flex align-center ga-1">
              <ContactAutocompleteWithCreate
                v-model="form.contactId"
                :contacts="contacts"
                :label="$t(config.partyLabelKey)"
                :org-url="orgUrl()"
                :required="config.partyRequired"
                :loading="loadingContacts"
                :disabled="readonly && !partyMovable"
                class="flex-grow-1"
                data-testid="cash-sale-party"
                @update:model-value="onContactChange"
                @update:search="onContactSearch"
                @contact-created="onContactCreated"
              />
              <v-btn
                icon="mdi-magnify-expand"
                size="small"
                variant="text"
                :disabled="readonly && !partyMovable"
                :title="$t('invoicing.searchContact')"
                :aria-label="$t('invoicing.searchContact')"
                @click="contactPickerOpen = true"
              />
              <v-btn
                v-if="form.contactId"
                icon="mdi-book-open-variant"
                size="small"
                variant="text"
                color="info"
                :title="$t('invoicing.contactLedger')"
                @click="ledgerDialog = true"
              />
            </div>
          </v-defaults-provider>
        </template>
      </DocumentBanner>
    </template>

    <div v-if="isEdit" class="d-flex justify-end align-center flex-wrap ga-2 mb-2">
      <!-- #171: the invoices issued for this sale. The link lives on them; this reads it back. -->
      <template v-if="invoicing?.invoices?.length">
        <span class="text-caption text-medium-emphasis">{{ $t('invoicing.cashSaleInvoice.existing') }}:</span>
        <v-chip
          v-for="inv in invoicing.invoices"
          :key="inv.id"
          size="small"
          variant="tonal"
          color="primary"
          prepend-icon="mdi-file-document-outline"
          :to="{ name: 'invoicing.sales.edit', params: { id: inv.id } }"
        >
          {{ inv.number }}
        </v-chip>
      </template>
      <v-btn
        v-if="invoicing?.canInvoice"
        variant="outlined"
        color="primary"
        prepend-icon="mdi-file-document-plus-outline"
        :disabled="isEdit && isDirtyNow"
        :title="isEdit && isDirtyNow ? $t('keptRecord.saveFirst') : undefined"
        @click="invoiceDialog = true"
      >
        {{ $t('invoicing.cashSaleInvoice.action') }}
      </v-btn>
      <v-btn variant="outlined" prepend-icon="mdi-printer" :loading="exportLoading" :disabled="isEdit && isDirtyNow" :title="isEdit && isDirtyNow ? $t('keptRecord.saveFirst') : undefined" @click="showExportDialog = true">
        {{ $t('common.print') }}
      </v-btn>
    </div>
    <CashSaleInvoiceDialog
      v-if="isEdit"
      v-model="invoiceDialog"
      :cash-sale-id="(route.params.id as string)"
      @issued="onInvoiceIssued"
    />
    <ExportDialog
      v-model="showExportDialog"
      :loading="exportLoading"
      default-mode="detailed"
      :title="$t('common.print')"
      icon="mdi-printer"
      :companion-docs="companionDocs"
      :line-choice="lineChoice"
      collapsible-columns
      @confirm="onExportSingle"
    />

    <v-form ref="formRef" @submit.prevent="afterScans(onSave)">
      <v-defaults-provider :defaults="{
        VTextField: { density: 'compact', variant: 'outlined' },
        VSelect: { density: 'compact', variant: 'outlined' },
        VAutocomplete: { density: 'compact', variant: 'outlined' },
        VTextarea: { density: 'compact', variant: 'outlined' },
      }">
        <!-- Doc meta strip: date · payment · warehouse (+pin) · currency -->
        <v-row dense class="mb-1">
          <v-col cols="6" sm="3" md="2">
            <DateField v-model="form.issueDate" :label="$t('invoicing.issueDate')" :rules="[rules.required]" :disabled="readonly" />
          </v-col>
          <v-col cols="6" sm="3" md="2">
            <v-select
              v-model="form.paymentMethod"
              :label="$t('invoicing.paymentMethod')"
              :items="paymentMethods"
              item-title="text"
              item-value="value"
              :disabled="readonly"
            />
          </v-col>
          <v-col cols="9" sm="4" md="3">
            <v-autocomplete
              :model-value="docWarehouseId"
              :items="warehouses"
              item-title="name"
              item-value="_id"
              :label="$t('warehouse.warehouse')"
              :disabled="readonly"
              clearable
              @update:model-value="onDocWarehouseChange"
            />
          </v-col>
          <v-col cols="3" sm="2" md="1" class="d-flex align-center">
            <v-btn
              :icon="isPinnedDefaultWarehouse ? 'mdi-pin' : 'mdi-pin-outline'"
              size="small"
              variant="text"
              :title="$t('invoicing.saveDefaultWarehouse')"
              @click="pinDefaultWarehouse"
            />
          </v-col>
          <v-col cols="6" sm="4" md="2">
            <v-select v-model="form.currency" :label="$t('common.currency')" :items="currencies" :disabled="readonly" />
          </v-col>
        </v-row>

        <!-- FR-21.29: the catalog, the cart and the totals are the till's own RegisterTerminal; this
             form hands in its customer-aware price, its notes and tags, the receipt and Save. -->
        <RegisterTerminal
          ref="terminal"
          :org-url="orgUrl()"
          :currency="form.currency"
          :warehouse-id="docWarehouseId"
          :lines="cartRows"
          :totals="registerTotals"
          :line-gross="lineGross"
          :show-discount="showDiscount"
          :readonly="readonly"
          :search-label="$t('common.search')"
          :contact-id="form.contactId || undefined"
          @add="addToCart"
          @quantity="onCartQuantity"
          @remove="(i: number) => removeLine(cartLines[i].idx)"
          @price="(i: number, opt: any) => onLinePriceSelected(cartLines[i].idx, opt)"
        >
          <template #line-price="{ line, idx: i }">
            <span class="text-caption">×</span>
            <!-- The same price dropdown as an invoice line, but listing EVERY named price (`all`),
                 the „Цена N" slots included: at the till the cashier picks the price from the list
                 rather than typing it. A typed value works for a role that may type a price
                 (FR-27 `sales-docs.manual-price`). -->
            <PriceCombobox
              :model-value="line.unitPrice"
              :product-id="line.productId"
              :contact-id="form.contactId || undefined"
              :quantity="line.quantity"
              :org-url="orgUrl()"
              :currency="form.currency"
              :resolved-price="line.resolvedPrice"
              :price-explanation="line.priceExplanation"
              :auto-apply-resolved="!line.loaded && !line.pricePinned"
              :given="linePriceGivenTimes(line)"
              :came="linePriceCameTimes(line)"
              :typed="typesPrice"
              all
              style="max-width: 160px"
              @update:model-value="onLinePriceChange(cartLines[i].idx, $event)"
              @update:price-explanation="line.priceExplanation = $event"
              @chosen="onLinePriceGiven(line)"
              @resolved="onLinePriceCame(line)"
            />
            <PriceSelectButton
              :product-id="line.productId"
              :contact-id="form.contactId || undefined"
              :quantity="line.quantity"
              :org-url="orgUrl()"
              :currency="form.currency"
              @select="onLinePriceSelected(cartLines[i].idx, $event)"
            />
            <!-- The line's discount, while its column is on: the invoice's own cell (owner, 2026-12-13). -->
            <DecimalField
              v-if="isColActive('discount')"
              v-model="line.discount"
              :decimals="2"
              :min-decimals="0"
              min="0"
              max="100"
              suffix="%"
              density="compact"
              hide-details
              variant="underlined"
              :label="$t('invoicing.discount')"
              style="max-width: 90px"
              data-testid="cart-discount"
            />
            <!-- #1485: a line at 0 holds the sale back, said on its line until it is fixed or removed. -->
            <div v-if="lineRefusalOf(line)" class="w-100 text-caption text-error" role="alert" data-testid="line-refusal">
              <v-icon icon="mdi-alert-circle-outline" size="x-small" class="mr-1" />{{ lineRefusalOf(line) }}
            </div>
          </template>
          <!-- The line columns, as an invoice's: the one choice the print edits too. Its Discount turns the
               lines' discount on and off (owner, 2026-12-13). -->
          <template #cart-title>
            <v-btn variant="outlined" size="small" icon="mdi-cog" :title="$t('invoicing.linePicker.title')" :aria-label="$t('invoicing.linePicker.title')" data-testid="line-columns-button" @click="columnPickerOpen = true" />
          </template>
          <template #cart-actions>
            <v-textarea v-model="notesModel" :label="$t(config.notesFieldLabelKey)" rows="2" auto-grow />
            <!-- Fills the "Допълнителна информация" block of the companion documents. A saved
                 cash sale is read-only, so the box is only worth showing while it can still be
                 typed — or afterwards, when it actually carries something. It sat in the banner
                 under the number (FR-28.34): beside the sale's other notes is where it belongs. -->
            <v-textarea
              v-if="!readonly || companionNote"
              v-model="companionNote"
              data-testid="companion-note"
              :readonly="readonly"
              :label="$t('invoicing.companionNote')"
              :hint="$t('invoicing.companionNoteHint')"
              :counter="readonly ? undefined : COMPANION_NOTE_MAX"
              :maxlength="COMPANION_NOTE_MAX"
              persistent-hint
              rows="2"
              auto-grow
            />
            <TagInput v-model="form.tags" type="invoice" :org-url="orgUrl()" class="mt-1" />
            <!-- FR-21.31 (D-13): the author's open session takes this sale. Where LGR prints, it prints on
                 that session's device, and the device says how, so there is nothing to choose. -->
            <p v-if="!readonly && openSession && printsHere" class="text-body-2 text-medium-emphasis mt-2" data-testid="cash-sale-prints">
              {{ $t('pos.joinSession.hint', { session: openSession.sessionNumber }) }} {{ $t('pos.joinSession.prints') }}
            </p>
            <v-select
              v-else-if="!readonly && openSession"
              v-model="receipt"
              :items="receiptOptions"
              item-title="title"
              item-value="value"
              :label="$t('pos.joinSession.receipt')"
              :hint="$t('pos.joinSession.hint', { session: openSession.sessionNumber })"
              persistent-hint
              class="mt-2"
              data-testid="cash-sale-receipt"
            />
            <!-- #492: where LGR prints, a sale with no open session is refused; say so before Save, not after. -->
            <v-alert
              v-else-if="!readonly && sessionChecked && printsHere"
              type="warning"
              variant="tonal"
              density="compact"
              class="mt-2"
              data-testid="cash-sale-no-session"
            >
              {{ $t('pos.joinSession.noSession') }}
            </v-alert>
            <v-btn
              v-if="!readonly"
              color="primary"
              variant="flat"
              block
              size="large"
              prepend-icon="mdi-cash-register"
              class="mt-3"
              :loading="loading || !!held"
              :disabled="!cartLines.length"
              @click="afterScans(onSave)"
            >
              {{ $t('common.save') }}
            </v-btn>
          </template>
        </RegisterTerminal>

        <LineColumnPickerDialog
          v-if="columnPickerOpen"
          v-model="columnPickerOpen"
          :entries="lineColumnEntries"
          @toggle="toggleCol"
          @reorder="reorderCol"
          @move="moveCol"
          @select-all="selectAllCols"
          @select-none="selectNoCols"
          @reset-defaults="resetColDefaults"
        />

        <v-divider class="my-4" />
        <BankInfoRow :org="appStore.currentOrg" />
        <SignatureFooter
          v-if="config.showSignatureFooter"
          :prepared-by="shownPreparedBy"
          :place="form.placeOfTransaction"
          :org-place="appStore.currentOrg?.placeOfIssue"
        />
      </v-defaults-provider>
    </v-form>

    <template #sidebar>
      <EntityNotesPanel :org-url="orgUrl()" :entity-type="config.notesEntityType" :entity-id="isEdit ? (route.params.id as string) : undefined" />
    </template>

    <ContactLedgerDialog v-model="ledgerDialog" :contact-id="form.contactId || ''" :org-url="orgUrl()" :selectable="!readonly" @add-lines="onAddLedgerLines" />
    <ContactPickerDialog v-model="contactPickerOpen" :org-url="orgUrl()" :keep-ids="[form.contactId]" @select="onContactPicked" />

    <!-- Escape hatch for the wrapper's StockTransferDialog — same contract as DocumentForm. -->
    <slot name="dialogs" :submitCreate="submitCreate" :form="form" :orgUrl="orgUrl" :loading="loading" :config="config" />
  </EntityFormShell>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, defineAsyncComponent } from 'vue'
import DecimalField from 'ui-shared/components/DecimalField.vue'
import EntityFormShell from 'ui-shared/components/EntityFormShell.vue'
import type { FormAction } from 'ui-shared/components/EntityFormShell.vue'
import EntityNotesPanel from 'ui-shared/components/EntityNotesPanel.vue'
import ExportDialog from 'ui-shared/components/ExportDialog'
import TagInput from 'ui-shared/components/TagInput.vue'
import ContactLedgerDialog from 'ui-shared/components/ContactLedgerDialog.vue'
import ContactPickerDialog from 'ui-shared/components/ContactPickerDialog'
import DateField from 'ui-shared/components/DateField.vue'
import PriceSelectButton from 'ui-shared/components/PriceSelectButton.vue'
import PriceCombobox from 'ui-shared/components/PriceCombobox.vue'
import RegisterTerminal, { type RegisterCatalogProduct } from 'ui-shared/components/cash-register/RegisterTerminal.vue'
import { getCashSaleInvoicing, type InvoiceDocument } from '../../api/documents'
import { listPosSessions } from '../../api/pos'
import { jwtUserId } from 'ui-shared/composables/useStorageIdentity'
import { useAccess } from 'ui-shared/access/useAccess'
import { useAfterScans } from 'ui-shared/composables/useAfterScans'
import { computePosTotals } from 'config/pos-totals'
import { documentSigners } from 'config/document-signers'
import { useI18n } from 'vue-i18n'
import BankInfoRow from '../BankInfoRow.vue'
import SignatureFooter from '../SignatureFooter.vue'
import ContactAutocompleteWithCreate from 'ui-shared/components/ContactAutocompleteWithCreate.vue'
import DocumentBanner from './DocumentBanner.vue'
import CashSaleInvoiceDialog from '../CashSaleInvoiceDialog.vue'
import { joinedSaleReceipt } from '../../composables/document-issue'
import { useRouter } from 'vue-router'
import { useDocumentForm, type UseDocumentFormOptions } from '../../composables/document-form/useDocumentForm'
import { cashSalePartyMovable, storedPartyId } from '../../composables/document-form/contact-change'
import { cashSaleHoldOfForm } from 'ui-shared/cash-register/till-word'
import { useTillWordHold } from 'ui-shared/cash-register/use-till-word-hold'
import type { DocumentTypeConfig } from '../../composables/document-form/types'

// FR-30.23: the drag library comes with the picker, when it opens, and not with the screen.
const LineColumnPickerDialog = defineAsyncComponent(() => import('ui-shared/components/LineColumnPickerDialog.vue'))

/**
 * FR-03: POS-terminal layout for cash sales — product cards left, cart right.
 * `useDocumentForm` stays the engine (payload/pricing/save/stock-check contract is frozen:
 * the import-cash-register-sales skill posts the exact same POST /invoices body), so this
 * component is purely a different skin over the same state as DocumentForm.
 *
 * FR-21.29: the catalog, the cart and the totals are `ui-shared`'s RegisterTerminal, the one the till
 * sells through. This form keeps its document header, its customer-aware prices and its Save.
 *
 * `/cash-sales/:id/edit` mounts it, and `/cash-sales/draft` for a draft of a new sale reopened from
 * Pending changes. ⚠ So what serves a sale that does not exist yet is live: a new sale is rung up on
 * the till (`/cash-sales/new`), and those drafts are saved through here.
 */
const props = defineProps<{
  config: DocumentTypeConfig
  onBeforeCreate?: UseDocumentFormOptions['onBeforeCreate']
}>()

const doc = useDocumentForm(props.config, {
  onBeforeCreate: props.onBeforeCreate,
  extraPayload: () => joinedSaleReceipt({ sessionOpen: !!openSession.value, prints: printsHere.value, chosen: receipt.value }),
})
const {
  config, isEdit, route, invoiceNumber, documentNumber, statusDef, formActions,
  formRef, loading, form, contacts, loadingContacts, rules,
  onContactChange, onContactCreated, onContactSearch, contactPickerOpen, onContactPicked,
  notesModel, isDirtyNow, appStore, ledgerDialog, showExportDialog, exportLoading, onExportSingle, companionNote, lineChoice,
  onSave, onSaveParty, submitCreate, onAddLedgerLines, orgUrl, warehouses,
  docWarehouseId, onDocWarehouseChange, pinDefaultWarehouse, isPinnedDefaultWarehouse,
  paymentMethods, fmtCurrency, subtotal, discountTotal, taxTotal, documentTotal, uniformTaxRate,
  roundsLines, computeLineTotal, removeLine, addLine, resolvePriceForLine,
  onLinePriceGiven, linePriceGivenTimes, onLinePriceCame, linePriceCameTimes, onLinePriceChange, onLinePriceSelected, lineRefusalOf,
  loadError, refusal, dismissRefusal, loadDocument,
  columnPickerOpen, lineColumnEntries, isColActive, toggleCol, moveCol, reorderCol, selectAllCols, selectNoCols, resetColDefaults,
} = doc

/** Cash sales are issued (paid) the moment they are saved — existing ones are read-only. */
const readonly = computed(() => isEdit.value)

/**
 * #1391 (owner, 2026-12-19): a saved sale, a till's too, still changes its customer, and nothing else: the field stays
 * open, the lines and the total keep what was sold (`contact-change#repricesOnContactChange`), and Save sends the party
 * alone (`onSaveParty`). A storno or a payment receipt opened here stays read-only.
 */
const partyMovable = computed(() => isEdit.value && cashSalePartyMovable(doc.invoiceData.value))
const partySave = computed<FormAction>(() => ({
  key: 'save', label: t('common.save'), color: 'primary', handler: onSaveParty, loading: loading.value, save: true, testId: 'cash-sale-party-save',
  disabled: !form.contactId || form.contactId === storedPartyId(doc.invoiceData.value?.contactId),
}))
const shownActions = computed<FormAction[]>(() => (partyMovable.value ? [partySave.value, ...formActions.value] : formActions.value))

/** FR-27 `sales-docs.manual-price`: a price TYPED on a line is the role's to give; the others pick one. */
const typesPrice = computed(() => useAccess().can('sales-docs.manual-price'))

// ── #171: „Издай фактура" — an invoice for this cash sale ──
const router = useRouter()
const invoiceDialog = ref(false)
const invoicing = ref<any>(null)
async function loadInvoicing() {
  if (!isEdit.value) return
  try {
    invoicing.value = (await getCashSaleInvoicing(route.params.id as string)).invoicing
  } catch {
    invoicing.value = null
  }
}
// The cart's own Save, as the one of the bar: after a scan or a price that waits, and over no text that is no figure (#1882).
const { held, afterScans } = useAfterScans()
function onInvoiceIssued(invoice: InvoiceDocument) {
  router.push({ name: 'invoicing.sales.edit', params: { id: invoice._id } })
}
onMounted(loadInvoicing)

const currencies = ['EUR', 'USD', 'GBP', 'CHF', 'MKD', 'BGN', 'RSD']
/** Matches `companionNote`'s maxlength on the Invoice model. */
const COMPANION_NOTE_MAX = 300
/**
 * Съставил in the signature footer, as the printed form says it (`config/document-signers`, owner 2026-12-07): the
 * sale's creator by the name they carry now, or the name an import carried in; a sale not saved yet, whoever rings it.
 */
const shownPreparedBy = computed(() => documentSigners(
  { direction: 'outgoing', preparedBy: doc.form.preparedBy },
  doc.isEdit.value ? doc.invoiceData.value?.createdByName : appStore.fullName,
).preparedBy)
// Each with the number it was given at its first print, which every reprint keeps.
const companionDocs = computed(() => [
  { key: 'certificate', i18n: 'export.certificate', label: 'Declaration of Conformity', number: doc.companionNumbers.value.certificate },
  { key: 'ppprotocol', i18n: 'export.ppProtocol', label: 'Acceptance & Handover Protocol', number: doc.companionNumbers.value.ppprotocol },
])

/** Cart = the form's filled lines, with their REAL index so every line-op maps 1:1. */
const cartLines = computed(() =>
  form.lines.map((line: any, idx: number) => ({ line, idx })).filter((x: any) => x.line.productId),
)
/** What RegisterTerminal shows; its events name a cart position, mapped back through `cartLines`. */
const cartRows = computed(() => cartLines.value.map((x: any) => x.line))

// FR-21.30: the form's totals are `computePosTotals` for a cash sale (`computeTotals`), the till's.
const registerTotals = computed(() => ({
  subtotal: subtotal.value, discountTotal: discountTotal.value, taxTotal: taxTotal.value, total: documentTotal.value,
}))
// Owner, 2026-12-13: a line's discount comes off its gross, as `computePosTotals` takes it off the total.
const lineGross = (l: any) => computePosTotals([{
  quantity: Number(l.quantity) || 0, unitPrice: Number(l.unitPrice) || 0, taxRate: Number(l.taxRate) || 0,
  discount: config.line.hasDiscount ? Number(l.discount) || 0 : 0,
}], roundsLines.value).total
// The invoice's test (`DocumentTotalsCard`): while the Discount column is on, or whenever a line has a discount, so a
// subtotal and VAT never stand above a total they do not add up to.
const showDiscount = computed(() => config.totals.showDiscountRow && (isColActive('discount') || discountTotal.value > 0))

/** A quantity RegisterTerminal settled (zero removes the line there). */
function onCartQuantity(i: number, quantity: number) {
  const idx = cartLines.value[i]?.idx
  if (idx === undefined) return
  const line = form.lines[idx]
  line.quantity = quantity
  // Quantity can move the resolved tier (minQuantity prices) — re-resolve unless the price was
  // manually overridden, by the same figure too (#1892).
  if (!line.pricePinned && line.resolvedPrice !== undefined && line.unitPrice === line.resolvedPrice) resolvePriceForLine(line)
}

/** A card or a scan: increment an existing cart line or fill/append a new one. */
async function addToCart(p: RegisterCatalogProduct) {
  if (readonly.value) return
  const lines = form.lines as any[]
  const existing = lines.findIndex((l) => l.productId === p.productId)
  if (existing >= 0) {
    const i = cartLines.value.findIndex((x: any) => x.idx === existing)
    onCartQuantity(i, Number(lines[existing].quantity || 0) + 1)
    return
  }
  let idx = lines.findIndex((l) => !l.productId)
  if (idx < 0) {
    addLine()
    idx = lines.length - 1
  }
  const line = lines[idx]
  line.productId = p.productId
  line.description = p.productName
  line.quantity = 1
  line.unit = p.unit || line.unit || 'pcs'
  line.unitPrice = p.unitPrice ?? 0
  line.taxRate = p.taxRate ?? line.taxRate
  line.warehouseId = docWarehouseId.value || line.warehouseId
  // Contact-aware resolution (tag/tier prices) + audit-trail explanation.
  await resolvePriceForLine(line)
}

// ── FR-21.31 (D-13): the author's open session, which this sale joins ──
const { t } = useI18n()
const openSession = ref<{ _id: string; sessionNumber: string } | null>(null)
/** Whether the session lookup has answered, so the no-session warning does not flash while it runs. */
const sessionChecked = ref(false)
/** Where LGR prints nothing there is something to choose: whether this sale prints on the session's device anyway. */
const printsHere = computed(() => (appStore.currentOrg as any)?.settings?.cashRegister?.requireConnectedDevice !== false)
const receipt = ref<'' | 'fiscal'>('')
const receiptOptions = computed(() => [
  { title: t('pos.joinSession.noReceipt'), value: '' },
  { title: t('pos.joinSession.fiscal'), value: 'fiscal' },
])
async function loadOpenSession() {
  if (readonly.value) return
  try {
    const cashierId = (appStore.user as any)?.id || jwtUserId()
    openSession.value = (await listPosSessions({ status: 'open', size: 1, ...(cashierId ? { cashierId } : {}) })).sessions[0] || null
  } catch {
    openSession.value = null // no till access: the sale stays sessionless, as the server decides too
  } finally {
    sessionChecked.value = true
  }
}
onMounted(loadOpenSession)

/**
 * #1286: a new sale's cart, open in a till's window, holds that till as the sale page's does, through the same wiring
 * (`ui-shared/cash-register/till-word.ts#cashSaleHoldOfForm`): an update installed over it would close the window and
 * lose its lines. It names the open session the sale joins, whose device prints it. A saved sale holds nothing.
 */
useTillWordHold(() => cashSaleHoldOfForm({ readonly: readonly.value, lines: form.lines, loading: loading.value, openSession: openSession.value }))


defineExpose({ submitCreate, doc })
</script>

