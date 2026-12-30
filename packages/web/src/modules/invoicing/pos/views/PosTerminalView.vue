<template>
  <v-container fluid>
    <!-- FR-20.135: sales with no answer yet that are not the basket here. -->
    <KeptSales :mine="keptMine" :others="keptOthers" :busy="finishing" :money="fmt" :unsure="unsure" :silent="tillSilent" :not-cleared="notCleared" :cancels="canCancel" @finish="finishKept" @cancel="cancelKept" @looked="haveLooked" />

    <!-- Session Bar -->
    <v-card class="mb-4" v-if="!activeSession">
      <v-card-text class="d-flex align-center justify-space-between">
        <div>
          <h1 class="text-h5">{{ $t('nav.csTerminal') }}</h1>
          <p class="text-body-2 text-medium-emphasis">{{ $t('pos.noActiveSession') }}</p>
        </div>
        <v-btn color="primary" @click="openSessionDialog = true">{{ $t('pos.openSession') }}</v-btn>
      </v-card-text>
    </v-card>

    <!-- Active POS Terminal -->
    <template v-if="activeSession">
      <!-- Wraps on a phone, where the printer and session controls do not fit beside the title. -->
      <div class="d-flex align-center justify-space-between flex-wrap ga-2 mb-4">
        <div>
          <h1 class="text-h5">{{ $t('nav.csTerminal') }}</h1>
          <span class="text-caption text-medium-emphasis">
            {{ $t('pos.session') }}: {{ activeSession.sessionNumber }} | {{ formatDate(activeSession.openedAt) }}
          </span>
        </div>
        <div class="d-flex align-center flex-wrap ga-3">
          <!-- The device decides, and what it says must be seen: every receipt here is text. -->
          <v-chip v-if="printsText" color="warning" size="small" prepend-icon="mdi-receipt-text-outline" data-testid="terminal-prints-text">
            {{ $t('pos.bridge.printsText') }}
          </v-chip>
          <!-- Fiscal Bridge Status -->
          <template v-if="fiscalBridge.isSupported">
            <v-chip v-if="fiscalBridge.status.value === 'connected'" color="success" size="small" prepend-icon="mdi-printer-check">
              {{ fiscalBridge.deviceNumber.value }}
            </v-chip>
            <v-chip v-else-if="fiscalBridge.status.value === 'connecting'" color="warning" size="small" prepend-icon="mdi-printer-search">
              {{ $t('common.connecting') }}...
            </v-chip>
            <v-chip v-else-if="fiscalBridge.status.value === 'reconnecting'" color="warning" size="small" prepend-icon="mdi-printer-search">
              {{ $t('common.reconnecting') }}...
            </v-chip>
            <!-- Held by another tab: sales here print through it, so there is nothing to connect. -->
            <v-tooltip v-else-if="connectedElsewhere" :text="$t('pos.bridge.connectedElsewhereHint')" location="bottom">
              <template #activator="{ props }">
                <v-chip v-bind="props" color="success" variant="tonal" size="small" prepend-icon="mdi-printer-check">
                  {{ $t('pos.bridge.connectedElsewhere', { device: connectedElsewhere.deviceNumber }) }}
                </v-chip>
              </template>
            </v-tooltip>
            <v-chip v-else-if="fiscalBridge.status.value === 'error'" color="error" size="small" prepend-icon="mdi-printer-alert" @click="connectFiscalPrinter">
              {{ $t('pos.printerError') }}
            </v-chip>
            <template v-else>
              <v-chip color="grey" size="small" prepend-icon="mdi-printer-off">
                {{ $t('pos.printerDisconnected') }}
              </v-chip>
              <v-select v-model="fiscalBridge.selectedBaudRate.value" :items="fiscalBridge.baudRateOptions" density="compact" variant="outlined" hide-details style="max-width: 120px" />
              <v-btn variant="outlined" size="small" prepend-icon="mdi-printer" @click="connectFiscalPrinter">
                {{ $t('pos.connectPrinter') }}
              </v-btn>
            </template>
          </template>
          <v-btn color="error" variant="outlined" :disabled="answerLost" @click="closeSessionDialog = true">{{ $t('pos.closeSession') }}</v-btn>
        </div>
      </div>

      <!-- #1553: what a reload lost: a sale of this session nothing was sent of. It holds nothing under it. With the
           basket still here its own button prints it, so it is not said twice. -->
      <template v-if="!answerLost">
        <UnsentSales :sales="unsent" :org-url="orgUrl()" text="cashRegister.receipt.unsentAtTill" @done="lookUnsent" />
        <v-alert v-for="s in unsentRunning" :key="s.id" type="info" variant="tonal" density="compact" class="mb-3" data-testid="unsent-running">
          {{ $t('cashRegister.receipt.unsentRunning', { total: fmt(s.total), time: timeInZone(s.at) }) }}
        </v-alert>
      </template>

      <!-- FR-21.29: the catalog, the cart and the totals are the one RegisterTerminal the back
           office sells through too; the till hands in its last sale and its payment. -->
      <RegisterTerminal
        ref="terminal"
        :org-url="orgUrl()"
        :currency="currency"
        :warehouse-id="activeSession.warehouseId"
        :active="!!activeSession"
        :readonly="answerLost"
        :lines="cart"
        :totals="totals"
        :line-gross="lineGross"
        :show-discount="showDiscount"
        :discount-field="discountOn"
        :filters="{ type: true, tags: true }"
        @add="addToCart"
        @missed="(code: string, takeOut: () => void) => { if (basketFrozen) { articleMissed(code, code); takeOut() } }"
        @quantity="(idx: number, q: number) => { if (!basketFrozen) cart[idx].quantity = q }"
        @remove="(idx: number) => { if (!basketFrozen) cart.splice(idx, 1) }"
        @price="onLinePriceSelected"
        @discount="(idx: number, d: number) => { if (!basketFrozen) cart[idx].discount = d }"
      >
        <!-- The line columns, as an invoice's and the cash-sale form's: one choice per person. Its Discount turns the
             lines' discount on and off (owner, 2026-12-13). -->
        <template #cart-title>
          <v-btn variant="outlined" size="small" icon="mdi-cog" :title="$t('invoicing.linePicker.title')" :aria-label="$t('invoicing.linePicker.title')" data-testid="line-columns-button" @click="columnPickerOpen = true" />
        </template>
        <template #cart-top>
              <!-- FR-20.129: it stays until it is closed, or until the next sale is done: the scan after a lost one
                   does go into the cart, and must not take the word about the lost one away. -->
              <v-alert v-if="scansMissed" type="warning" variant="tonal" density="compact" closable class="mb-3" data-testid="scans-missed" @click:close="scansMissed = false; terminal?.focusSearch()">
                {{ $t('pos.scansMissed') }}
              </v-alert>
              <!-- #1897: scanned while a sale was recorded. It stays with the sale's result, until it is closed or the next sale is done. -->
              <v-alert v-if="articlesMissed.size" type="warning" variant="tonal" density="compact" closable class="mb-3" data-testid="articles-missed" @click:close="articlesMissed.clear(); terminal?.focusSearch()">
                {{ $t('pos.articlesMissed', { articles: [...articlesMissed.values()].map(m => m.name).join(', ') }) }}
              </v-alert>
              <!-- FR-22.54: the sale just made stays on screen until the next article goes into
                   the cart: its number, what was paid, and what printed — or that nothing did. -->
              <v-alert
                v-if="lastSale"
                :type="lastSale.tone"
                variant="tonal"
                density="compact"
                data-testid="last-sale"
              >
                <div class="d-flex align-baseline justify-space-between flex-wrap ga-2">
                  <span class="font-weight-bold" data-testid="last-sale-number">{{ lastSale.number ? $t('pos.lastSale.title', { number: lastSale.number }) : $t('pos.lastSale.noNumber') }}</span>
                  <span class="text-subtitle-1 font-weight-bold" data-testid="last-sale-total">{{ fmt(lastSale.total) }}</span>
                </div>
                <div class="text-body-2">
                  {{ lastSale.paidBy }}<template v-if="lastSale.change > 0"> · {{ $t('pos.lastSale.change', { amount: fmt(lastSale.change) }) }}</template>
                </div>
                <div v-if="lastSale.receipt" class="text-body-2" data-testid="last-sale-receipt">{{ lastSale.receipt }}</div>
                <div v-for="w in lastSale.warnings" :key="w" class="text-body-2 font-weight-medium">{{ w }}</div>
              </v-alert>
              <div v-else-if="!cart.length" class="text-center text-disabled pa-8">{{ $t('pos.emptyCart') }}</div>
        </template>
        <template #cart-actions>
              <!-- #145: one price for the whole document — the named price every line switches
                   to (and every line added after). A product without that price keeps its own. -->
              <v-select
                v-model="docPriceName"
                :label="$t('pos.priceForAll')"
                :items="docPriceItems"
                item-title="title"
                item-value="value"
                :loading="docPriceLoading"
                :disabled="basketFrozen || (cart.length === 0 && !docPriceName)"
                hide-details
                clearable
                class="mb-4"
                data-testid="doc-price"
                @update:menu="(open: boolean) => open && loadDocPriceNames()"
                @update:model-value="applyDocPrice"
              />
              <v-select v-model="paymentMethod" :label="$t('pos.paymentMethod')" :items="paymentMethods" item-title="title" item-value="value" hide-details class="mb-4" :disabled="basketFrozen" />
              <v-alert v-if="answerLost" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="sale-unknown">
                {{ $t(receiptWaits || 'pos.saleOutcomeUnknown') }}
                <div v-if="broughtBack" class="mt-1" data-testid="kept-here">{{ $t('pos.kept.here', { time: `${formatDate(broughtBack)} ${timeInZone(broughtBack)}` }) }}</div>
                <div v-if="serverSilent" class="mt-1">{{ $t('common.shopServerSilent') }}</div>
              </v-alert>
              <v-alert v-if="saleBlocked" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="printer-required">
                {{ warehouseHasDevice === false ? $t('pos.printerRequired.notConfigured') : $t('pos.printerRequired.notConnected') }}
              </v-alert>
              <v-btn color="success" size="large" block :disabled="cart.length === 0 || saleStopped" :loading="loading || (!!saleWaits && !answerLost)" data-testid="complete-sale" @click="pressSale">
                {{ $t('pos.completeSale') }}
              </v-btn>
              <v-btn v-if="answerLost && keptHere && canCancel" variant="outlined" block class="mt-3" :disabled="loading" :loading="!!finishing" data-testid="cancel-lost-sale" @click="cancelKept(keptHere)">
                {{ $t('pos.kept.cancel') }}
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
    </template>

    <!-- Open Session Dialog -->
    <v-dialog v-model="openSessionDialog" max-width="450">
      <v-card>
        <v-card-title>{{ $t('pos.openSession') }}</v-card-title>
        <v-card-text>
          <v-select v-model="sessionWarehouseId" :items="warehouses" item-title="name" item-value="id" :label="$t('warehouse.warehouse')" class="mb-2" />
          <v-text-field v-model.number="openingBalance" :label="$t('pos.openingBalance')" type="number" />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="openSessionDialog = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn color="primary" :loading="loading" :disabled="!sessionWarehouseId" @click="doOpenSession">{{ $t('pos.openSession') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- More than one browser device is set up: the port the cashier just picked cannot tell
         us which record it is, so ask (a wrong pick would run the wrong protocol driver). -->
    <v-dialog v-model="deviceChooserOpen" max-width="480" persistent>
      <v-card>
        <v-card-title>{{ $t('pos.chooseFiscalDevice') }}</v-card-title>
        <v-card-text>
          <p class="text-body-2 text-medium-emphasis mb-2">{{ $t('pos.chooseFiscalDeviceHint') }}</p>
          <v-list density="compact">
            <v-list-item
              v-for="dev in deviceCandidates"
              :key="dev._id"
              :title="dev.name"
              :subtitle="`${dev.deviceNumber} · ${dev.manufacturer}`"
              prepend-icon="mdi-printer-pos"
              @click="chooseDevice(dev)"
            />
          </v-list>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="cancelDeviceChoice">{{ $t('common.cancel') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- The menu, ★, „+ Нов" and Back are a click from here, and the cart lives in this view. -->
    <v-dialog :model-value="leaveAsked" max-width="440" persistent data-testid="leave-cart-dialog">
      <v-card>
        <v-card-title class="text-wrap">{{ leaveWords.title }}</v-card-title>
        <v-card-text>{{ leaveWords.body }}</v-card-text>
        <!-- Wraps on a phone, where the two do not fit side by side. -->
        <v-card-actions class="flex-wrap justify-end">
          <v-btn v-if="!selling" data-testid="leave-cart-go" @click="answerLeave(true)">{{ $t('pos.leaveCart.leave') }}</v-btn>
          <v-btn color="primary" variant="flat" data-testid="leave-cart-stay" @click="answerLeave(false)">{{ $t('pos.leaveCart.stay') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- FR-20.129: the page is being loaded in the build served. Nothing is rung up into a page that goes. -->
    <v-overlay :model-value="takingBuild" persistent class="align-center justify-center" data-testid="taking-build">
      <v-card class="d-flex align-center ga-4 pa-6">
        <v-progress-circular indeterminate color="primary" />
        <span>{{ $t('pos.takingBuild') }}</span>
      </v-card>
    </v-overlay>

    <!-- FR-09 (#18): the real end-of-day close — expected vs counted per method, then the
         fiscal Z-report. Replaces a single-number dialog that never touched the device. -->
    <CloseSessionDialog
      v-if="activeSession"
      v-model="closeSessionDialog"
      :session-id="activeSession._id"
      :currency="activeSession.currency"
      :can-skip-fiscal="canSkipFiscal"
      @closed="onSessionClosed"
    />
  </v-container>
</template>

<script setup lang="ts">
import { formatDate, formatMoney, timeInZone } from 'ui-shared/format'
import { ref, computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, reactive, toRaw, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useFigures } from 'ui-shared/composables/typed-figures'
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router'
import { computePosTotals, tillTotals } from 'config/pos-totals'
import { lineRoundingOf } from 'config/line-rounding'
import { useInvoiceLineColumns } from 'ui-shared/composables/useInvoiceLineColumns'
import { tillSaleBody, type TillCartLine } from '../till-sale'
import { useAppStore } from '../../store/app.store'
import { listPosSessions, openPosSession, ringUpSale, type PosSaleAnswer, type PosSaleBody, type UnsentSale } from '../../api/pos'
import { listFiscalDevices } from '../../api/fiscal-devices'
import { listWarehouses } from '../../api/warehouses'
import { createIdempotentAction, onlyAnEarlierTryIsUnknown } from 'ui-shared/composables/idempotency'
import { isAbort } from 'ui-shared/composables/latest-only'
import { SHOP_SERVER_SILENT } from 'ui-shared/composables/refusal-words'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { useFiscalBridge } from 'ui-shared/composables/useFiscalBridge'
import { paymentMethodKey } from 'ui-shared/composables/usePaymentMethods'
import { registerSwitchGuard, registerUnsavedCheck } from 'ui-shared/session/switch-guards'
import { getOrg } from 'ui-shared/session/session'
import { jwtUserId } from 'ui-shared/composables/useStorageIdentity'
import { useAccess } from 'ui-shared/access/useAccess'
import RegisterTerminal from 'ui-shared/components/cash-register/RegisterTerminal.vue'
import { priceAsked } from 'ui-shared/composables/price-lookups'
import { useAfterScans } from 'ui-shared/composables/useAfterScans'
import { fetchPriceOptions, priceOptionLabel, type PriceOption } from 'ui-shared/composables/usePriceOptions'
import CloseSessionDialog from '../components/CloseSessionDialog.vue'
import UnsentSales from '../components/UnsentSales.vue'
import KeptSales from '../components/KeptSales.vue'
import { useKeptSale } from '../use-kept-sale'
import { cartOf, type KeptSale } from '../kept-sales'
import { useTakeBuild } from '../use-take-build'
import { createDeviceReads, READ_DEADLINE_MS, type DeviceSeen } from '../device-reads'
import { receiptRefusalKey, receiptRefusalMessage, saleReceiptMessage } from 'ui-shared/cash-register/receipt-refusal'
import { saleHoldOfPage } from 'ui-shared/cash-register/till-word'
import { useTillWordHold } from 'ui-shared/cash-register/use-till-word-hold'

// FR-30.23: the drag library comes with the picker, when it opens, and not with the screen.
const LineColumnPickerDialog = defineAsyncComponent(() => import('ui-shared/components/LineColumnPickerDialog.vue'))

type CartItem = TillCartLine
/** FR-22.54: the sale just completed, as the cart area shows it until the next article goes in. */
interface LastSale { number: string; total: number; change: number; paidBy: string; receipt: string; warnings: string[]; tone: 'success' | 'warning' }
interface CatalogProduct { productId: string; productName: string; unitPrice: number; taxRate: number; stockAvailable: number | null; type?: string; category?: string }
interface Session { _id: string; sessionNumber: string; warehouseId: string; openedAt: string; status: string; currency: string; totalSales: number }
interface Warehouse { id: string; name: string }

const { t, locale } = useI18n()
const { figuresRead } = useFigures()
const appStore = useAppStore()
const { showSuccess, showError, showSnackbar } = useSnackbar()
const fiscalBridge = useFiscalBridge()

const currency = computed(() => appStore.currentOrg?.baseCurrency || 'EUR')
const loading = ref(false)
/** A sale on its way to the server, and through it to the printer. */
const selling = ref(false)
/** The answer to a sale never came (`isOutcomeUnknown`): the sale may exist. Only an answer about its key ends this. */
const answerLost = ref(false)
/** #1553: the server did answer: the sale is recorded and its receipt is still to be sent, which the same press does. What it says, by its key. */
const receiptWaits = ref('')
/** #1701: it was the shop's server that did not answer, by LGR Desktop's word: the notice says what brings it back. */
const serverSilent = ref(false)
/**
 * A sale's basket holds still until its answer is in. A retry is the same sale only with the same
 * body (`createIdempotentAction`): any other body is a new key, and so a second sale. That is what
 * makes „Complete Sale will not ring it up twice" true of everything this screen then lets a cashier
 * do. So the cart and the method stay as they were sent, and with the answer lost the catalog goes too. The session stays as well: the key is good for that session only.
 */
const basketFrozen = computed(() => selling.value || answerLost.value)
/** FR-21.29: the catalog, the cart and the totals (`ui-shared`), which the back office sells through too. */
const terminal = ref<{ reset: () => Promise<void>; refresh: () => Promise<void>; focusSearch: () => void } | null>(null)
const cart = ref<CartItem[]>([])
const paymentMethod = ref('cash')
const lastSale = ref<LastSale | null>(null)
const openSessionDialog = ref(false)
const closeSessionDialog = ref(false)
const openingBalance = ref(0)
// FR-9.6: bypassing a configured fiscal device is a privileged decision. The server
// enforces it too; this only decides whether to offer the checkbox.
// The server's own rule for closing without the Z (`pos.controller`, `till.manage-sessions`), on the session's grant:
// in an org on `roles` the role's, live, as POS Sessions asks it.
const access = useAccess()
const canSkipFiscal = computed(() => access.can('till.manage-sessions'))
const warehouses = ref<Warehouse[]>([])
const sessionWarehouseId = ref('')
const sessions = ref<Session[]>([])
// ⚠ Only said here, never written on the device's row (#1598): the server records it by itself. A bridge that registers is
// `online`, one that goes is `offline`, and a print that fails is `error`. This page wrote it on the organisation's first
// device, whichever this till had, and a cashier's write was refused at every load.
watch(() => fiscalBridge.status.value, (val) => {
  if (val === 'error' && fiscalBridge.errorMessage.value) showError(fiscalBridge.errorMessage.value)
  if (val === 'connected' && fiscalBridge.deviceNumber.value) showSuccess(t('pos.printerConnected'))
})
// #145: mobile and voucher are no longer offered at the till; the server still accepts them, so
// transactions recorded with them before stay readable and reportable. Cash on delivery tenders
// exactly the total, which is what a sale sends for every method, and gives no change.
const paymentMethods = [
  { title: t('pos.cash'), value: 'cash' },
  { title: t('pos.card'), value: 'card' },
  { title: t('pos.cashOnDelivery'), value: 'cash_on_delivery' },
]

function orgUrl() { return `/org/${appStore.currentOrg?.id}` }
function fmt(n: number, decimals = 2) { return formatMoney(n, currency.value, { decimals }) }

const activeSession = computed<Session | null>(() => sessions.value.find(s => s.status === 'open') || null)

// The server validates with this same function and the receipt prints its numbers. Rounding
// VAT per line here once asked for 21.48 while the receipt said 21.47 with 0.01 change. The VAT
// and net are what the sale will store, its device's (#554).
const roundsLines = computed(() => lineRoundingOf(appStore.currentOrg)) // #1537
const totals = computed(() => tillTotals(cart.value, roundsLines.value))
/** A line's gross, as the device prints it (FR-21.30), its discount off. */
const lineGross = (l: { quantity: number; unitPrice: number; taxRate?: number; discount?: number }) => computePosTotals([l], roundsLines.value).total

// ── A line discount, as on an invoice (owner, 2026-12-13) ─────────────────────────────────
//
// The cash sale's line columns (`useInvoiceLineColumns('cash_sale')`): one choice per person and org, the cash-sale
// form's and its print's too. Its Discount column (off by default) puts a discount field on each line; „Discount
// Total" shows while it is on or a line has a discount, the invoice's test. Whoever sells here gives one: no right
// of its own, as on an invoice.
const columnPickerOpen = ref(false)
const {
  selected: selectedCols, entries: lineColumnEntries, toggle: toggleCol, move: moveCol, reorder: reorderCol,
  selectAll: selectAllCols, selectNone: selectNoCols, resetDefaults: resetColDefaults,
} = useInvoiceLineColumns('cash_sale', { userId: jwtUserId, orgId: () => appStore.currentOrg?.id })
const discountOn = computed(() => selectedCols.value.includes('discount'))
const showDiscount = computed(() => discountOn.value || totals.value.discountTotal > 0)

/** #1897: the articles that came while a sale was recorded: in no cart, so the page names them. `sale`: how many were done by then. */
const articlesMissed = reactive(new Map<string, { name: string; sale: number }>())
let salesDone = 0
function articleMissed(id: string, name: string) { articlesMissed.set(id, { name, sale: salesDone }) }

function addToCart(p: CatalogProduct) {
  if (takingBuild.value) return scanMissed() // an answer that came as the page goes
  if (basketFrozen.value) return articleMissed(p.productId, p.productName)
  // The next customer's first article: the last sale's result has been seen.
  lastSale.value = null
  const existing = cart.value.find(c => c.productId === p.productId)
  if (existing) { existing.quantity++ } else {
    cart.value.push({ productId: p.productId, name: p.productName, quantity: 1, unitPrice: p.unitPrice, taxRate: p.taxRate })
    // A document-wide price applies to lines added after it was chosen, too.
    if (docPriceName.value) void applyNamedPrice(cart.value[cart.value.length - 1], docPriceName.value)
  }
}

// ── #145: choosing a price, per line or for the whole document ────────────────────────────
//
// The options are the product's own named prices (`/pricing/options?all=true`: the selling price
// and every „Цена N" tier). POS prices are NET, like those prices, so a chosen price drops
// straight into `unitPrice`; the fiscal receipt adds VAT as it does for any line.

/** The selling price is the one option with no name of its own; tiers match by name. */
const BASE_PRICE = '__base__'
const priceCache = new Map<string, PriceOption[]>()
async function optionsFor(productId: string): Promise<PriceOption[]> {
  if (!priceCache.has(productId)) {
    const res = await fetchPriceOptions(orgUrl(), productId, undefined, 1, true)
    if (res.failed) throw new Error('no answer') // never kept as "no such price"
    priceCache.set(productId, res.options || [])
  }
  return priceCache.get(productId)!
}
function optionValue(o: PriceOption) { return o.type === 'base' ? BASE_PRICE : o.name }

function onLinePriceSelected(idx: number, opt: PriceOption) {
  const line = cart.value[idx]
  if (!line || basketFrozen.value) return
  pricePicks.set(toRaw(line), (pricePicks.get(toRaw(line)) ?? 0) + 1)
  putPrice(line, opt)
}
/** How often the cashier picked a line's own price: a price for the whole document asked for before leaves it (#1892). */
const pricePicks = new WeakMap<object, number>()
function putPrice(line: CartItem, opt: PriceOption) {
  line.unitPrice = opt.price
  line.priceName = opt.type === 'base' ? undefined : opt.name
}

const docPriceName = ref<string | null>(null)
const docPriceLoading = ref(false)
const docPriceItems = ref<{ title: string; value: string }[]>([])

/** Every price name any line in the cart has — the choices for the whole document. */
async function loadDocPriceNames() {
  docPriceLoading.value = true
  try {
    const seen = new Map<string, string>()
    for (const line of cart.value) {
      for (const o of await optionsFor(line.productId).catch(() => [])) {
        const v = optionValue(o)
        if (!seen.has(v)) seen.set(v, priceOptionLabel(o, t, locale.value))
      }
    }
    docPriceItems.value = [...seen].map(([value, title]) => ({ value, title }))
  } finally {
    docPriceLoading.value = false
  }
}

/**
 * Put a line on the price called `name`. Returns false when the product has no such price. ⚠ The line itself, never its
 * place: a line removed while the prices loaded put this one's price on the article under it (#1892). A line that is
 * gone, sold or given its own price meanwhile is left, and so is every line once another price was chosen. "Complete sale"
 * waits for it (#1897); undefined when no answer came.
 */
function applyNamedPrice(line: CartItem, name: string): Promise<boolean | undefined> {
  const picks = pricePicks.get(toRaw(line))
  const wanted = () => docPriceName.value === name && cart.value.includes(line) && pricePicks.get(toRaw(line)) === picks
  return priceAsked(async () => {
    const opt = (await optionsFor(line.productId)).find(o => optionValue(o) === name)
    if (basketFrozen.value || !wanted()) return true
    if (!opt) return false
    putPrice(line, opt)
    return true
  }, wanted)
}

async function applyDocPrice(name: string | null) {
  if (!name) return // cleared: lines keep the prices they have
  // All asked for at once: asked in turn, a sale pressed between two of them would not know of the second.
  const missing = (await Promise.all(cart.value.map(line => applyNamedPrice(line, name)))).filter(had => had === false).length
  // ⚠ Say so rather than leave a mixed basket looking uniform.
  if (missing) showSnackbar(t('pos.priceForAllMissing', { count: missing }), 'warning')
}

const deviceChooserOpen = ref(false)
const deviceCandidates = ref<any[]>([])

/**
 * The session warehouse's printer, when a bridge in ANOTHER tab (or on another computer)
 * holds it. Web Serial gives a port to one tab at a time, so this tab cannot connect. It
 * does not need to: the server prints every sale through whichever bridge holds the device.
 * Without this, the tab offered CONNECT PRINTER, and that could only fail with Chrome's bare
 * "Failed to open serial port".
 */
const connectedElsewhere = ref<{ deviceNumber: string; name: string } | null>(null)
/** What a device this tab does not hold said of itself. The pod that answers may have heard nothing, so the last word stands. */
const fiscalizedElsewhere = ref<boolean | undefined>()
const printsText = computed(() => (fiscalBridge.status.value === 'connected' ? fiscalBridge.deviceInfo.value?.fiscalized : fiscalizedElsewhere.value) === false)
/** Whether the session's warehouse has a device set up at all (null until asked). */
const warehouseHasDevice = ref<boolean | null>(null)

/** One read. A failure is thrown, and what was known stays. */
async function readPrinter(quiet: boolean, givenUp: AbortSignal): Promise<DeviceSeen> {
  if (!activeSession.value || fiscalBridge.status.value === 'connected') {
    connectedElsewhere.value = null
    return activeSession.value ? 'here' : 'none'
  }
  if (document.hidden) return 'not asked'
  const devices = (await listFiscalDevices({ isActive: 'true', size: 0, warehouseId: activeSession.value.warehouseId }, givenUp, quiet)).fiscalDevices
  warehouseHasDevice.value = devices.length > 0
  const dev = devices.find((d) => d.connected)
  connectedElsewhere.value = dev ? { deviceNumber: dev.deviceNumber, name: dev.name } : null
  if (!dev) fiscalizedElsewhere.value = undefined
  else if (dev.fiscalized !== undefined) fiscalizedElsewhere.value = dev.fiscalized
  return dev ? 'here' : devices.length ? 'away' : 'none'
}

/**
 * No sale without a connected printer (2026-10-31), unless the org turned the rule off for having
 * no device. The device is this tab's, or held by another tab or the till's desktop, which the
 * server prints through — a text receipt needs it as much as a fiscal one. The server refuses the
 * sale regardless; this says so before the cart is filled.
 * ⚠ Not the press that asks again for a sale whose answer is awaited (`answerLost`, #1646): it sells nothing new, and it is the
 * only one that ends the waiting of a sale whose printer does not come back, with the basket and the session's close locked till then.
 */
const printerRequired = computed(() => (appStore.currentOrg as any)?.settings?.cashRegister?.requireConnectedDevice !== false)
const saleBlocked = computed(() => printerRequired.value && fiscalBridge.status.value !== 'connected' && !connectedElsewhere.value)

// The other tab can close, or the printer can go off, at any time: re-check periodically (FR-20.134: sooner for a minute
// after it went away), and at once when this tab comes back into view or its own bridge changes state.
const printerReads = createDeviceReads({
  now: () => performance.now(),
  after: (ms, go) => setTimeout(go, ms),
  cancel: timer => clearTimeout(timer),
  read: readPrinter,
})
function onVisibilityChange() { if (!document.hidden) void printerReads.look() }
watch(() => [fiscalBridge.status.value, activeSession.value?._id], () => void printerReads.look())

/**
 * The port picker must run first, straight from the click (Web Serial needs the user
 * gesture). Then work out which device record that port is: the session warehouse's browser
 * devices first, all of them otherwise — and ask when there is more than one, instead of
 * taking whichever sorts first (with a Tremol and an Eltrade both set up, that bound the
 * Eltrade's port to the Tremol driver).
 */
async function connectFiscalPrinter() {
  const ok = await fiscalBridge.requestPort()
  if (!ok) {
    if (fiscalBridge.errorCode.value === 'port_in_use') {
      await printerReads.look()
      showSnackbar(connectedElsewhere.value
        ? t('pos.bridge.inUseConnectedElsewhere', { device: connectedElsewhere.value.deviceNumber })
        : t('pos.bridge.portInUse'), 'warning', 15000)
    }
    return
  }
  try {
    const browserDevices = (await listFiscalDevices({ isActive: 'true', size: 0 }, AbortSignal.timeout(READ_DEADLINE_MS))).fiscalDevices.filter((d) => d.connectionType === 'browser')
    const warehouseId = activeSession.value?.warehouseId
    const onWarehouse = warehouseId ? browserDevices.filter((d) => String(d.warehouseId) === String(warehouseId)) : []
    const candidates = onWarehouse.length ? onWarehouse : browserDevices
    if (!candidates.length) {
      await fiscalBridge.disconnect()
      showError(t('pos.noFiscalDevice'))
    } else if (candidates.length === 1) {
      await attachBridge(candidates[0])
    } else {
      deviceCandidates.value = candidates
      deviceChooserOpen.value = true
    }
  } catch (e: any) {
    await fiscalBridge.disconnect() // release the port, or the next attempt finds it "already open"
    showError((!isAbort(e) && e.message) || t('common.operationFailed'))
  }
}

async function attachBridge(dev: any) {
  const connected = await fiscalBridge.connect(appStore.currentOrg!.id, dev.deviceNumber, dev.warehouseId)
  if (connected) {
    showSuccess(t('pos.printerConnected'))
  } else {
    const reason = fiscalBridge.errorMessage.value
    await fiscalBridge.disconnect() // release the port so a retry can open it again
    showError(t('pos.connectFailed', { reason }))
  }
}

async function chooseDevice(dev: any) {
  deviceChooserOpen.value = false
  await attachBridge(dev)
}

async function cancelDeviceChoice() {
  deviceChooserOpen.value = false
  await fiscalBridge.disconnect() // release the port that was opened for it
}

/**
 * FR-21 R5 (owner, 2026-10-27): the terminal rings into the signed-in user's OWN session. It used to
 * take the first open session in the org, so cashier B sold into cashier A's drawer; the server now
 * refuses that (`session_not_yours`).
 */
async function fetchSessions() {
  try {
    const cashierId = appStore.user?.id || jwtUserId()
    const found = await listPosSessions({ size: 10, sortBy: 'openedAt', sortOrder: 'desc', unsent: 'true', ...(cashierId ? { cashierId } : {}) })
    sessions.value = found.sessions
    takeUnsent(found.unsentSales)
    canCancel.value = found.cancelsSales === true
  } catch { sessions.value = [] }
}

// #1553: the sales of the open session nothing was sent of to the printer. They come with the sessions, so the page asks
// nothing more. A sale younger than its lease may still be running: only then does the page look again, until it is known.
const unsent = ref<UnsentSale[]>([])
const unsentRunning = computed(() => (selling.value ? [] : unsent.value.filter(s => s.running)))
let unsentTimer: ReturnType<typeof setTimeout> | undefined
/** The page is gone: an answer that lands after it sets no timer. */
let left = false
function takeUnsent(found: UnsentSale[] | undefined) {
  unsent.value = found ?? []
  clearTimeout(unsentTimer)
  if (!left && unsent.value.some(s => s.running)) unsentTimer = setTimeout(lookUnsent, 10_000)
}
async function lookUnsent() {
  const cashierId = appStore.user?.id || jwtUserId()
  try {
    takeUnsent((await listPosSessions({ status: 'open', size: 10, unsent: 'true', ...(cashierId ? { cashierId } : {}) })).unsentSales)
  } catch { takeUnsent(unsent.value) }
}

async function fetchWarehouses() {
  try {
    warehouses.value = (await listWarehouses({ size: 0 })).warehouses.filter((w) => w.isActive !== false).map((w) => ({ id: w._id, name: w.name }))
  } catch { warehouses.value = [] }
}

// #155: a retry of an attempt whose answer never arrived must not open a second session or
// ring the sale up twice. Each keeps its key until the server gives a definitive answer.
const openAttempt = createIdempotentAction()
const saleAttempt = createIdempotentAction()

// FR-20.135: a sale whose answer has not come outlives this page (`kept-sales.ts`).
/** When the sale on the page was pressed, for one that an earlier page sent. */
const broughtBack = ref('')
const { held: keptHere, stays: saleStays, mine: keptMine, others: keptOthers, finishing, look: lookKept, keep: keepSale, answered: saleAnswered, finish: finishSale, cancel: cancelLost, unsure, silent: tillSilent, notCleared, haveLooked } = useKeptSale({
  till: () => ({ orgId: appStore.currentOrg?.id, cashierId: appStore.user?.id || jwtUserId(), sessionId: activeSession.value?._id }),
  free: () => cart.value.length === 0 && !selling.value,
  selling: () => selling.value,
  take(sale) {
    cart.value = cartOf(sale)
    paymentMethod.value = sale.body.payments[0]?.method ?? 'cash'
    lastSale.value = null
    saleAttempt.resume(sale.body, sale.key)
    broughtBack.value = new Date(sale.at).toISOString()
    answerLost.value = true
  },
  answeredElsewhere() {
    letBasketGo()
    showSnackbar(t('pos.kept.answeredElsewhere'), 'info', 15000)
    void fetchSessions()
  },
})

/** The basket of a sale whose end is known by another way than its own press. */
function letBasketGo() {
  saleAttempt.settle()
  answerLost.value = false
  receiptWaits.value = ''
  serverSilent.value = false
  broughtBack.value = ''
  cart.value = []
  docPriceName.value = null
  paymentMethod.value = 'cash'
}

/** Whether this server says what became of a sale whose customer left. An older one does not know the question. */
const canCancel = ref(false)
/**
 * "The customer left: cancel this sale", of the basket held here or of a sale said above it. ⚠ Nothing is let go before the server
 * has said that it was made, and then it is shown, or that it never will be (`services/biz/cash-register/cancel-sale.ts`).
 */
async function cancelKept(sale: KeptSale) {
  const afterAll = (made: PosSaleAnswer) => t('pos.kept.madeAfterAll', { number: made.transaction.transactionNumber || t('cashRegister.receipt.noNumber') })
  const here = keptHere.value?.key === sale.key
  try {
    const made = await cancelLost(sale)
    if (here) {
      letBasketGo()
      await nextTick()
      void terminal.value?.reset()
    }
    if (!made) showSuccess(t('pos.kept.cancelled'))
    else if (cart.value.length) showSnackbar(afterAll(made), 'warning', 15000)
    else showSold(made, sale.body, [afterAll(made)])
  } catch (e: any) {
    if (e?.response?.status === 404) canCancel.value = false // a server from before the question took over
    const said = e?.response?.data?.code === 'session_not_yours' ? t('pos.kept.notYours') : e?.response?.data?.code === 'idempotency_in_progress' ? t('pos.kept.stillAtWork') : t('pos.kept.cancelNoAnswer')
    showSnackbar(said, 'warning', 15000)
    return
  }
  await fetchSessions()
  await lookKept()
}

/** One of this cashier's that belongs to another session, or that no session could be read for. It says how it ended. */
async function finishKept(sale: KeptSale) {
  const { data, error, unknown } = await finishSale(sale)
  const done = [t('pos.saleCompleted'), data?.transaction.transactionNumber].filter(Boolean).join(' ')
  if (data) showSnackbar(done, data.receiptError || data.stockError ? 'warning' : 'success', 15000)
  else if (unknown) {
    const said = error?.response?.data
    showSnackbar(said?.reason === 'receipt_not_sent' ? receiptRefusalMessage(t, error, t('pos.kept.noAnswer')) : t(said?.code === 'idempotency_in_progress' ? 'pos.kept.stillAtWork' : 'pos.kept.noAnswer'), 'warning', 15000)
  }
  else showError(t('pos.kept.notMade', { reason: receiptRefusalMessage(t, error, t('common.operationFailed')) }))
  await fetchSessions()
  await lookKept()
}

async function doOpenSession() {
  if (!sessionWarehouseId.value) return
  loading.value = true
  const body = {
    warehouseId: sessionWarehouseId.value,
    openingBalance: openingBalance.value,
    currency: currency.value,
  }
  try {
    const data = await openPosSession(body, openAttempt.headers(body))
    openAttempt.settle()
    sessions.value.unshift(data.session)
    openSessionDialog.value = false
    // #473: the device was away or busy, so the slip prints with the next receipt, and that should not surprise anyone.
    if (data.session.deviceFloat?.state === 'pending') showSnackbar(t('pos.floatPending'), 'warning', 15000)
    else showSuccess(t('common.savedSuccessfully'))
    // The terminal appears with the session and loads its catalog itself.
  } catch (e: any) {
    openAttempt.settle(e)
    // #454: an earlier session still being closed, or one whose close died and is open again: said in the
    // org's language, and a reopened one is loaded so the terminal shows it.
    showError(receiptRefusalMessage(t, e, t('common.operationFailed')))
    // #1349 (ninth review): one that carries LGR's Z is told `z_not_recorded`, and is loaded the same way.
    // #1349 (nineteenth review): one whose close died before its Z was sent is open again (`session_put_back`): the same.
    if (['close_interrupted', 'z_not_recorded', 'session_put_back'].includes(e?.response?.data?.code)) {
      openSessionDialog.value = false
      await fetchSessions()
    }
  }
  finally { loading.value = false }
}

/**
 * FR-09: the close itself now lives in CloseSessionDialog (it owns the preview, the
 * per-method entry and the three fiscal outcomes). This only refreshes the session list
 * once the day is actually closed — a fiscal failure leaves the session open and never
 * reaches here.
 */
async function onSessionClosed() {
  lastSale.value = null
  await fetchSessions()
  showSuccess(t('pos.close.done'))
}

/**
 * What printed for a sale, in the words the cashier needs: the fiscal receipt and its УНП, a
 * non-fiscal text receipt, or plainly nothing (no fiscal device is connected to this till, as in
 * an org without one). No text when the receipt failed: the warning beside it says so and why.
 */
function receiptOutcome(txn: any, receiptError?: string): { text: string; printed: boolean } {
  if (receiptError) return { text: '', printed: false }
  if (txn?.fiscal?.state === 'printed' && txn.fiscal.mode === 'text') return { text: t('pos.lastSale.textReceipt'), printed: true }
  const fiscal = [
    txn?.fiscalReceiptNumber && t('pos.lastSale.fiscalReceipt', { number: txn.fiscalReceiptNumber }),
    txn?.unpNumber && t('pos.lastSale.unp', { unp: txn.unpNumber }),
  ].filter(Boolean)
  return fiscal.length ? { text: fiscal.join(' · '), printed: true } : { text: t('pos.lastSale.notPrinted'), printed: false }
}

/** The sale as the server answered it, in the cart area until the next article. Its warnings: `also`, and what went wrong with it. */
function showSold(data: PosSaleAnswer, body: PosSaleBody, also: string[] = []): string[] {
  const txn = data.transaction
  // One whose request died: nothing of it was sent, or nobody knows. Not "no device is connected".
  const open = txn.fiscal?.state === 'pending'
  // The sale is recorded either way; a receipt that did not print, or stock that did not
  // move, must not look like success.
  const warnings = [
    ...also,
    open && t('pos.kept.receiptOpen', { journal: t('nav.crSales') }),
    data.receiptError && saleReceiptMessage(t, { state: txn.fiscal?.state, isFiscal: txn.isFiscal, code: data.receiptCode }, data.receiptError),
    data.stockError && t('pos.stockNotMoved', { reason: data.stockError }),
  ].filter(Boolean) as string[]
  if (data.receiptError) void lookUnsent()
  lastSale.value = {
    number: txn.transactionNumber || '',
    total: txn.total ?? body.total,
    change: txn.changeDue ?? 0,
    paidBy: (txn.payments ?? body.payments).map((p: any) => t(paymentMethodKey(p.method))).join(' + '),
    receipt: open ? '' : receiptOutcome(txn, data.receiptError).text,
    warnings,
    // Nothing printed with no word why is a till with no device, in an org that lets it sell: a clean sale there.
    tone: warnings.length ? 'warning' : 'success',
  }
  return warnings
}

/** What holds the pay button besides an empty cart. */
const saleStopped = computed(() => !!finishing.value || ((saleBlocked.value || !!unsure.value) && !answerLost.value))
const { held: saleWaits, afterScans } = useAfterScans('pos.scanNotRun')

/**
 * #1897: the pay button. A new sale waits for a code still looked up and a price asked for. ⚠ Never the press that asks again for
 * a sale whose answer is awaited: it sends what was sent. The button's own `loading` stops the mouse only, not a scanner's Enter.
 */
function pressSale() {
  if (loading.value) return
  if (answerLost.value) return void completeSale()
  // The page may have changed during the wait: another basket, or a question open whose words say that nothing is sold.
  afterScans(() => { if (!answerLost.value && !saleStopped.value && !leaveAsked.value && !closeSessionDialog.value) void completeSale() })
  // The next scan goes to the search, where its article is known, and not into this button.
  if (selling.value || saleWaits.value) terminal.value?.focusSearch()
}

async function completeSale() {
  if (!figuresRead()) return
  if (cart.value.length === 0 || !activeSession.value || (unsure.value && !answerLost.value)) return
  loading.value = true
  selling.value = true
  try {
    // Each line's terms, its discount among them, and the totals on screen (`till-sale.ts`).
    // ⚠ One whose answer was lost goes again as it was sent: summed anew it could be another sale (the org's rounding changed).
    const body: PosSaleBody = (answerLost.value && keptHere.value?.body) || tillSaleBody(cart.value, paymentMethod.value, roundsLines.value)
    const headers = saleAttempt.headers(body)
    await keepSale(headers['Idempotency-Key'], activeSession.value._id, body)
    let data: PosSaleAnswer
    try {
      data = await ringUpSale(activeSession.value._id, body, headers)
      saleAttempt.settle()
      answerLost.value = false
      broughtBack.value = ''
      void saleAnswered()
    } catch (e: any) {
      const earlier = onlyAnEarlierTryIsUnknown(e)
      // The answer never came: the sale may have happened. Pressing Complete again sends the
      // same key and gets that sale back, rather than ringing the basket up a second time.
      // ⚠ An answer that says only that this press did not run leaves it so (FR-20.134).
      answerLost.value = saleAttempt.settle(e)
      if (!answerLost.value) {
        broughtBack.value = ''
        void saleAnswered()
      }
      // ⚠ Only what says that the sale is recorded: a lost answer says nothing of it, whatever code came in its place (#1566).
      const said = e?.response?.data
      if (!earlier) receiptWaits.value = (said?.reason === 'receipt_not_sent' && receiptRefusalKey(said)) || (said?.code === 'idempotency_in_progress' ? 'pos.kept.stillAtWork' : '')
      serverSilent.value = said?.code === SHOP_SERVER_SILENT
      if (answerLost.value) throw Object.assign(e, { outcomeUnknown: true })
      throw e
    }
    cart.value = []
    scansMissed.value = false
    for (const [id, m] of articlesMissed) if (m.sale < salesDone) articlesMissed.delete(id)
    salesDone++
    // The next customer starts on each product's own price, not the last basket's choice.
    docPriceName.value = null
    // FR-22.54 (B-18): and on cash, with the cursor in an empty search — the method used to stay
    // on „card", so the next cash customer was booked as card, and the scanner typed into nowhere.
    paymentMethod.value = 'cash'
    // An empty search, the cursor in it, and the catalog's stock figures after the sale. After a
    // lost answer the catalog comes back first: it left with the answer.
    await nextTick()
    void terminal.value?.reset()
    const warnings = showSold(data, body)
    if (warnings.length) showSnackbar(warnings.join(' · '), 'warning', 15000)
    else {
      showSuccess(t('pos.saleCompleted'))
      saleDone()
    }
  } catch (e: any) {
    // The notice over the button says it (`sale-unknown`) and goes with the answer. An error toast would stay after it.
    if (e?.outcomeUnknown) return
    const refused = e?.response?.data
    // FR-20.49 — Прил. 29 т. 8: in the till's own language, saying what to check.
    if (refused?.code === 'fiscal_device_unreached') showError(t('pos.fiscalDeviceUnreached', { device: refused.deviceName || '' }))
    // Refused before anything was written: the basket is still there, for another method.
    else if (refused?.code === 'cod_not_supported') showError(t('pos.codNotSupported'))
    else if (refused?.code === 'fiscal_device_not_connected') {
      // The printer went away since the button was enabled: nothing was sold or numbered.
      warehouseHasDevice.value = !!refused.deviceConfigured
      showError(t(refused.deviceConfigured ? 'pos.printerRequired.notConnected' : 'pos.printerRequired.notConfigured'))
      void printerReads.refused()
    }
    else showError(receiptRefusalMessage(t, e, t('common.operationFailed')))
  }
  finally {
    loading.value = false
    selling.value = false
  }
}

/** A cart with something in it, or a sale on its way to the server. */
const saleInHand = () => cart.value.length > 0 || loading.value

// FR-20.129: between two sales this page takes the build served. The last sale stays on screen across the load (FR-22.54).
const LAST_SALE_KEY = 'lgr_last_sale'
const { takingBuild, saleDone, scansMissed, takesScans, scanMissed } = useTakeBuild({
  inHand: () => saleInHand() || !!finishing.value || answerLost.value || openSessionDialog.value || closeSessionDialog.value || deviceChooserOpen.value || articlesMissed.size > 0,
  leaving: () => {
    if (lastSale.value) sessionStorage.setItem(LAST_SALE_KEY, JSON.stringify({ sessionId: activeSession.value?._id, at: Date.now(), sale: lastSale.value }))
  },
})
function bringLastSaleBack() {
  try {
    const kept = JSON.parse(sessionStorage.getItem(LAST_SALE_KEY) || 'null')
    sessionStorage.removeItem(LAST_SALE_KEY)
    if (kept?.sale && kept.sessionId === activeSession.value?._id && Date.now() - kept.at < 60_000 && !cart.value.length) lastSale.value = kept.sale
  } catch { /* no storage, or not ours: the card stays empty, as at any load */ }
}

// Nobody loses a cart without being asked, and whoever means to leave can, except from a sale on
// its way: that stays until it has answered, and the person sees how it ended.
const leaveAsked = ref(false)
let settleLeave: ((leave: boolean) => void) | null = null

/** What the question says. „Not sold yet" is true of a cart only until its sale is sent. */
const leaveWords = computed(() => {
  if (selling.value) return { title: t('pos.leaveCart.printingTitle'), body: t('pos.leaveCart.printingBody') }
  // #1553: the server said so: it is recorded. Whoever leaves loses the button that prints it, so this says where else.
  if (answerLost.value && receiptWaits.value) return { title: t('pos.leaveCart.unsentTitle'), body: t('pos.leaveCart.unsentBody', { journal: t('nav.crSales') }) }
  if (answerLost.value) return { title: t('pos.leaveCart.unknownTitle'), body: t(saleStays.value && keptHere.value ? 'pos.leaveCart.keptBody' : 'pos.leaveCart.unknownBody', { journal: t('nav.crSales') }) }
  return { title: t('pos.leaveCart.title'), body: t('pos.leaveCart.body', { n: cart.value.length }) }
})

function answerLeave(leave: boolean) {
  leaveAsked.value = false
  settleLeave?.(leave)
  settleLeave = null
  // The next scan lands in the search, as after a sale (FR-22.54).
  if (!leave) void nextTick(() => terminal.value?.focusSearch())
}

// The sale has answered, so the refusal has nothing left to say.
watch(selling, (now) => { if (!now && !settleLeave) leaveAsked.value = false })

function askBeforeLeaving() {
  if (selling.value) {
    leaveAsked.value = true
    return false
  }
  if (cart.value.length === 0) return true
  settleLeave?.(false) // a second move while the first is asked about replaces it
  leaveAsked.value = true
  return new Promise<boolean>((resolve) => { settleLeave = resolve })
}

onBeforeRouteLeave(askBeforeLeaving)
// This page under another address: nothing leaves it, but `openPage` remounts the view.
onBeforeRouteUpdate(askBeforeLeaving)

/** The org this cart is rung up in. The tab's session can leave it: a switch, a sign-out, a dead token. */
const ringingIn = getOrg()?.id

/**
 * F5, the tab closed, an address typed: the ways off this page only the browser can ask about, in
 * its own words. A sale on its way or with its answer lost still has its lines in the cart, so it is
 * asked about too.
 *
 * ⚠ The app's own page loads do not meet this question. A failed move (`web/src/stale.ts`) and an
 * org switch both refuse a cart that holds lines (`registerUnsavedCheck`, `registerSwitchGuard`, below).
 * The one way past them is a line added while a switch is on its way, and by then the tab's session
 * is in the other org: „stay" would keep a page whose every call is refused. So once the session has
 * left `ringingIn` nothing is asked. That also covers a sign-out and a session that died.
 */
function askBeforeUnload(e: BeforeUnloadEvent) {
  if (cart.value.length === 0 || getOrg()?.id !== ringingIn) return
  e.preventDefault()
  e.returnValue = '' // what Chromium before 119 reads, and a webview can lag it
}

let unregisterSwitchGuard: (() => void) | null = null
let unregisterUnsaved: (() => void) | null = null

/**
 * #1286: the hub knows whether this till sells. The app says at its load that the page holds nothing (`main.ts`),
 * and this page holds its till while a cart has lines, a payment is under way or its answer was lost
 * (`ui-shared/cash-register/till-word.ts#saleHoldOfPage`): an update installed over it would close the window and lose
 * the lines. Its cart goes with the view, and so does its hold; the word itself goes on for the page's load.
 */
useTillWordHold(() => saleHoldOfPage({ cart: cart.value, selling: selling.value, answerLost: answerLost.value, activeSession: activeSession.value }))
// FR-20.135: and while a sale of another session is asked about from its notice.
useTillWordHold(() => saleHoldOfPage({ cart: [], selling: !!finishing.value, answerLost: false, activeSession: activeSession.value }))

onMounted(async () => {
  // A sale in progress would be lost (or, mid-completion, half-done) if the org menu reloaded
  // this tab into another org.
  unregisterSwitchGuard = registerSwitchGuard(() => (saleInHand() ? 'orgSwitcher.blockedSale' : null))
  // The same goes for the page load a new build asks for (`web/src/stale.ts`).
  unregisterUnsaved = registerUnsavedCheck(saleInHand)
  window.addEventListener('beforeunload', askBeforeUnload)
  document.addEventListener('visibilitychange', onVisibilityChange)
  printerReads.start()
  await Promise.all([fetchSessions(), fetchWarehouses()])
  bringLastSaleBack()
  await lookKept()
  // The terminal is there from the next tick on, the cursor in its search.
  await nextTick()
  takesScans()
})

onUnmounted(() => {
  unregisterSwitchGuard?.()
  unregisterUnsaved?.()
  window.removeEventListener('beforeunload', askBeforeUnload)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  printerReads.stop()
  left = true
  clearTimeout(unsentTimer)
})
</script>
