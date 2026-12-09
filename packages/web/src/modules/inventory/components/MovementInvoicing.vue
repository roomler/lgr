<template>
  <!-- FR-22.31a: a receipt that names no supplier is billed once someone says whose goods they were. -->
  <v-dialog v-model="billSupplierDialog" max-width="520">
    <v-card data-testid="bill-supplier-dialog">
      <v-card-title>{{ $t('warehouse.billSupplier.title') }}</v-card-title>
      <v-card-text>
        <div class="text-body-2 text-medium-emphasis mb-3">{{ $t('warehouse.billSupplier.hint') }}</div>
        <v-defaults-provider :defaults="{ VAutocomplete: { density: 'compact' } }">
          <ContactAutocompleteWithCreate
            v-model="billSupplierId"
            :contacts="billSuppliers.contacts.value"
            :loading="billSuppliers.loading.value"
            :label="$t('invoicing.supplier')"
            :org-url="appStore.orgUrl()"
            new-contact-type="supplier"
            data-testid="bill-supplier"
            @update:search="billSuppliers.onSearch"
            @contact-created="billSuppliers.add"
          />
        </v-defaults-provider>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" @click="billSupplierDialog = false">{{ $t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!billSupplierId" :loading="billing" data-testid="bill-supplier-confirm" @click="createBill(billSupplierId)">
          {{ $t('warehouse.billSupplier.confirm') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>

  <!-- FR-22.61a: a dispatch that names no customer is invoiced once someone says whose goods they were. -->
  <v-dialog v-model="invoiceCustomerDialog" max-width="520">
    <v-card data-testid="invoice-customer-dialog">
      <v-card-title>{{ $t('warehouse.invoiceCustomer.title') }}</v-card-title>
      <v-card-text>
        <div class="text-body-2 text-medium-emphasis mb-3">{{ $t('warehouse.invoiceCustomer.hint') }}</div>
        <v-defaults-provider :defaults="{ VAutocomplete: { density: 'compact' } }">
          <ContactAutocompleteWithCreate
            v-model="invoiceCustomerId"
            :contacts="invoiceCustomers.contacts.value"
            :loading="invoiceCustomers.loading.value"
            :label="$t('invoicing.customer')"
            :org-url="appStore.orgUrl()"
            new-contact-type="customer"
            data-testid="invoice-customer"
            @update:search="invoiceCustomers.onSearch"
            @contact-created="invoiceCustomers.add"
          />
        </v-defaults-provider>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" @click="invoiceCustomerDialog = false">{{ $t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!invoiceCustomerId" :loading="invoicing" data-testid="invoice-customer-confirm" @click="createInvoice(invoiceCustomerId)">
          {{ $t('warehouse.invoiceCustomer.confirm') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { stockRefusalMessage } from 'ui-shared/composables/stock-refusals'
import { useContactSearch } from 'ui-shared/composables/useContactSearch'
import { goTo } from 'ui-shared/nav/navigate'
import ContactAutocompleteWithCreate from 'ui-shared/components/ContactAutocompleteWithCreate.vue'
import { useAppStore } from '../store/app.store'
import { billFromReceipt, saleFromDispatch } from '../api/invoicing'
import { billHref, saleHref } from '../composables/movement-links'

/**
 * The documents a completed movement is made into, from its page and from its row in the movements list (owner,
 * 2026-12-09): a receipt's supplier bill (FR-22.31, #168) and a dispatch's customer invoice (FR-22.61, #725). The
 * server makes each, a draft linked to the movement so it moves no stock, and the person continues on it in invoicing.
 * A movement that names no supplier or customer asks for one first (FR-22.31a, FR-22.61a).
 */
const { t } = useI18n()
const appStore = useAppStore()
const { showError } = useSnackbar()

/** The bill or the invoice is being made. The page goes to it once it is, so this stays on until then. */
const billing = ref(false)
const invoicing = ref(false)
/** The movement asked for. */
let movementId = ''

/**
 * FR-22.31 (#168): the supplier's bill for the receipt. The user continues on it in invoicing: the supplier's invoice
 * number, then „Запази и получи". `contactId` is the supplier of a receipt that names none.
 */
async function createBill(contactId?: string) {
  billing.value = true
  try {
    const { invoice } = await billFromReceipt({ movementIds: [movementId], ...(contactId ? { contactId } : {}) })
    goTo(billHref(invoice.id))
  } catch (e: any) {
    const res = e?.response?.data
    // Billed meanwhile (a second click, another tab): go to that bill rather than refuse.
    if (res?.code === 'receipt_already_billed' && res.invoiceId) {
      goTo(billHref(res.invoiceId))
      return
    }
    billing.value = false
    // Its bill was voided in another tab, and took its supplier with it.
    if (res?.code === 'receipt_without_supplier') {
      askBillSupplier()
      return
    }
    showError(stockRefusalMessage(e, t))
  }
}

// ── FR-22.31a: the supplier of a receipt that names none ──
const billSupplierDialog = ref(false)
const billSupplierId = ref<string | undefined>(undefined)
const billSuppliers = useContactSearch({
  orgUrl: () => appStore.orgUrl(),
  type: () => 'supplier',
  selected: () => [billSupplierId.value],
})

function askBillSupplier() {
  billSupplierId.value = undefined
  billSupplierDialog.value = true
  void billSuppliers.search()
}

/**
 * FR-22.61 (#725): the customer's invoice for the dispatch, each line at that customer's price; the user reads the
 * prices there and issues it. `contactId` is the customer of a dispatch that names none.
 */
async function createInvoice(contactId?: string) {
  invoicing.value = true
  try {
    const { invoice } = await saleFromDispatch({
      movementIds: [movementId],
      // „Словом" is written in the language the person works in, as the invoice form writes it.
      locale: appStore.locale,
      ...(contactId ? { contactId } : {}),
    })
    goTo(saleHref(invoice.id))
  } catch (e: any) {
    const res = e?.response?.data
    // Invoiced meanwhile (a second click, another tab): go to that invoice rather than refuse.
    if (res?.code === 'dispatch_already_invoiced' && res.invoiceId) {
      goTo(saleHref(res.invoiceId))
      return
    }
    invoicing.value = false
    // Its invoice was voided in another tab, and took its customer with it.
    if (res?.code === 'dispatch_without_customer') {
      askInvoiceCustomer()
      return
    }
    showError(stockRefusalMessage(e, t))
  }
}

// ── FR-22.61a: the customer of a dispatch that names none ──
const invoiceCustomerDialog = ref(false)
const invoiceCustomerId = ref<string | undefined>(undefined)
const invoiceCustomers = useContactSearch({
  orgUrl: () => appStore.orgUrl(),
  type: () => 'customer',
  selected: () => [invoiceCustomerId.value],
})

function askInvoiceCustomer() {
  invoiceCustomerId.value = undefined
  invoiceCustomerDialog.value = true
  void invoiceCustomers.search()
}

/** „Входяща фактура": a completed receipt no bill holds. One that names no supplier asks for it first. */
function incomingInvoice(m: { id: string; needsSupplier?: boolean }) {
  movementId = m.id
  if (m.needsSupplier) askBillSupplier()
  else void createBill()
}

/** „Фактура": a completed dispatch no document holds. One that names no customer asks for it first. */
function salesInvoice(m: { id: string; needsCustomer?: boolean }) {
  movementId = m.id
  if (m.needsCustomer) askInvoiceCustomer()
  else void createInvoice()
}

defineExpose({ incomingInvoice, salesInvoice, billing, invoicing })
</script>
