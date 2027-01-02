<template>
  <v-container fluid>
    <div class="d-flex align-center mb-4">
      <h1 class="text-h5">{{ $t('nav.crSessions') }}</h1>
    </div>

    <!-- #450: a device whose clock the scheduled sync left for a person, for whoever sets it (its page does). -->
    <v-alert v-if="clockDevices.length" type="warning" variant="tonal" density="compact" class="mb-4" data-testid="sessions-clock-held">
      {{ t('pos.device.clock.sessionsBanner') }}
      <template v-for="(d, i) in clockDevices" :key="d.id">
        <router-link :to="{ name: 'pos.devices.detail', params: { id: d.id } }">{{ d.name }}</router-link><span v-if="i < clockDevices.length - 1">, </span>
      </template>
    </v-alert>

    <!-- Filters -->
    <v-card class="mb-4">
      <v-card-text class="pb-4">
        <v-row>
          <v-col cols="12" md="2">
            <v-select
              v-model="statusFilter"
              :label="$t('common.status')"
              :items="statusOptions"
              clearable
              hide-details
              density="compact"
            />
          </v-col>
          <v-col cols="12" md="2">
            <v-text-field v-model="dateFrom" :label="$t('invoicing.dateFrom')" type="date" clearable hide-details density="compact" />
          </v-col>
          <v-col cols="12" md="2">
            <v-text-field v-model="dateTo" :label="$t('invoicing.dateTo')" type="date" clearable hide-details density="compact" />
          </v-col>
        </v-row>
      </v-card-text>
    </v-card>

    <!-- Summary Charts -->
    <v-row v-if="items.length > 0" class="mb-4">
      <v-col cols="12" md="6">
        <v-card>
          <v-card-title class="text-subtitle-1">{{ $t('pos.sessions.paymentDistribution') }}</v-card-title>
          <v-card-text>
            <ChartView type="pie" :data="paymentPieData" :height="250" />
          </v-card-text>
        </v-card>
      </v-col>
      <v-col cols="12" md="6">
        <v-card>
          <v-card-title class="text-subtitle-1">{{ $t('pos.sessions.sales') }}</v-card-title>
          <v-card-text>
            <ChartView type="bar" :data="salesBarData" :height="250" />
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>

    <!-- Data Table -->
    <v-card>
      <v-card-text>
        <v-data-table-server
          :headers="headers"
          :items="items"
          :items-length="pagination.total"
          :loading="loading"
          :page="pagination.page + 1"
          :items-per-page="pagination.size"
          @update:options="onUpdateOptions"
          item-value="_id"
          hover
        >
          <template #item.status="{ item }">
            <StatusPipeline :steps="[$t('pos.sessions.states.open'), $t('pos.sessions.states.closed')]" :current="$t(`pos.sessions.states.${item.status}`)" />
            <!-- FR-9.11/9.12 (#1349): what a manager sees the next morning: closed by itself, nobody counted, and a Z still owed. -->
            <div v-if="item.autoClosedAt || item.fiscalStatus === 'owed' || (item.status === 'open' && (item.autoCloseLeft || item.closeNotRecorded))" class="d-flex flex-wrap ga-1 mt-1">
              <v-chip
                v-if="item.autoClosedAt"
                size="x-small"
                color="info"
                variant="tonal"
                prepend-icon="mdi-clock-outline"
                :title="$t('pos.sessions.autoClosedTitle', { at: formatDateTime(item.autoClosedAt) })"
                data-testid="session-auto-closed"
              >
                {{ $t('pos.sessions.autoClosed') }}
              </v-chip>
              <v-chip
                v-if="item.fiscalStatus === 'owed'"
                size="x-small"
                color="warning"
                variant="tonal"
                prepend-icon="mdi-printer-alert"
                :title="item.zOwed?.state === 'unknown' ? $t('pos.sessions.zOwedUnknownTitle') : $t('pos.sessions.zOwedTitle', { error: item.zOwed?.error || '-' })"
                data-testid="session-z-owed"
              >
                {{ $t('pos.sessions.zOwed') }}
              </v-chip>
              <!-- #1646: closed by itself on the device of its sales; another one has a storno of it and no Z since. -->
              <v-chip
                v-for="d in item.otherDevices"
                :key="d.deviceNumber ?? d.name"
                size="x-small"
                color="warning"
                variant="tonal"
                prepend-icon="mdi-printer-alert"
                :title="d.gone || d.sessionOpen ? otherDevicesOwing(t, [d])[0] : $t('pos.sessions.otherDeviceZTitle', { device: d.deviceNumber ? `${d.name} (${d.deviceNumber})` : d.name })"
                data-testid="session-other-device-z"
              >
                {{ $t('pos.sessions.otherDeviceZ', { device: d.name }) }}
              </v-chip>
              <!-- #1349 (fourth, fifth review): the automatic close left it open for a person: the device refused its Z (device_refused), or it never ran on a device that is online (z_not_run). #1646: or its sales are not on one device (device_ambiguous). -->
              <v-chip
                v-if="item.status === 'open' && item.autoCloseLeft"
                size="x-small"
                color="warning"
                variant="tonal"
                prepend-icon="mdi-printer-alert"
                :title="$t(AUTO_CLOSE_LEFT[item.autoCloseLeft.reason] ?? 'pos.sessions.autoCloseLeftTitle', { error: item.autoCloseLeft.error || '-' })"
                data-testid="session-auto-close-left"
              >
                {{ $t('pos.sessions.autoCloseLeft') }}
              </v-chip>
              <!-- #1349 (seventh to ninth reviews): a close could not be recorded: the session is open, a person's (the automatic close leaves it). Its title says what happened and how to close again: a Z LGR printed (on the first failure too), a manager's close without a fiscal report, the Z by hand with the printer gate off (its cashier closes again), or no device. No raw error. -->
              <v-chip
                v-if="item.status === 'open' && item.closeNotRecorded"
                size="x-small"
                color="warning"
                variant="tonal"
                prepend-icon="mdi-alert-circle-outline"
                :title="$t(item.closeNotRecorded.zPrinted ? 'pos.sessions.closeNotRecordedZPrintedTitle' : item.closeNotRecorded.withoutFiscal ? 'pos.sessions.closeNotRecordedWithoutFiscalTitle' : item.closeNotRecorded.zOnDevice ? 'pos.sessions.closeNotRecordedZOnDeviceTitle' : 'pos.sessions.closeNotRecordedTitle')"
                data-testid="session-close-not-recorded"
              >
                {{ $t('pos.sessions.closeNotRecorded') }}
              </v-chip>
            </div>
          </template>
          <template #item.openingBalance="{ item }">
            {{ fmtCurrency(item.openingBalance) }}
          </template>
          <template #item.totalSales="{ item }">
            {{ fmtCurrency(item.totalSales) }}
          </template>
          <template #item.totalReturns="{ item }">
            {{ fmtCurrency(item.totalReturns) }}
          </template>
          <!-- The session's own cash-register documents: the journal, filtered to this session. -->
          <template #item.transactionCount="{ item }">
            <entity-link
              :label="String(item.transactionCount ?? 0)"
              :to="{ name: 'invoicing.cash-sales', query: { session: item._id } }"
              :aria-label="$t('pos.sessionDocuments', { number: item.sessionNumber })"
              data-testid="session-documents"
            />
          </template>
          <template #item.openedAt="{ item }">
            {{ formatDateTime(item.openedAt) }}
          </template>
          <template #item.closedAt="{ item }">
            {{ item.closedAt ? formatDateTime(item.closedAt) : '-' }}
          </template>
          <!-- The session's report: what its close printed after the Z-report, and a reprint. -->
          <template #item.actions="{ item }">
            <div class="d-flex justify-end">
              <v-btn
                icon="mdi-file-chart-outline"
                size="small"
                variant="text"
                :title="$t('pos.sessionReport.view')"
                :aria-label="$t('pos.sessionReport.view')"
                data-testid="session-report-open"
                @click="openReport(item)"
              />
              <!-- FR-23: a close that died in its Z leaves the session here, and the terminal offers only an
                   open one: this is the way back to it. -->
              <v-btn
                v-if="closeDied(item)"
                icon="mdi-cash-register"
                size="small"
                variant="text"
                color="warning"
                :title="$t('pos.close.closeAgain')"
                :aria-label="$t('pos.close.closeAgain')"
                data-testid="session-close-again"
                @click="closeAgain(item)"
              />
              <!-- FR-9.12: the Z a session closed by itself owes its device, printed by a manager, in case the device came
                   back while nobody sells, or recorded as printed on the device by hand (its device gone too). One that
                   may have printed asks the manager's word instead. -->
              <v-btn
                v-if="item.fiscalStatus === 'owed' && canSkipFiscal"
                icon="mdi-printer-check"
                size="small"
                variant="text"
                color="warning"
                :loading="owedPrinting === item._id"
                :title="$t('pos.sessions.printOwedZ')"
                :aria-label="$t('pos.sessions.printOwedZ')"
                data-testid="session-print-owed-z"
                @click="onPrintOwedZ(item)"
              />
              <!-- The device's own reports, for whoever runs the devices. No Z: it runs only through
                   a session's close, and one printed here would make that close print zeros. -->
              <v-menu v-if="runsDevices" @update:model-value="(open: boolean) => open && loadReportDevice(item)">
                <template #activator="{ props: menu }">
                  <v-btn
                    v-bind="menu"
                    icon="mdi-printer-pos-outline"
                    size="small"
                    variant="text"
                    :title="$t('pos.deviceReport.menu')"
                    :aria-label="$t('pos.deviceReport.menu')"
                    data-testid="session-device-report"
                  />
                </template>
                <v-list density="compact" min-width="280" max-width="380" data-testid="session-device-report-menu">
                  <v-list-item v-if="deviceLoading"><v-progress-linear indeterminate /></v-list-item>
                  <v-list-item v-else-if="!reportDevice" disabled :title="$t('pos.deviceReport.noDevice')" data-testid="device-report-none" />
                  <template v-else>
                    <v-list-subheader>
                      {{ reportDevice.connected ? reportDevice.name : $t('pos.deviceReport.notConnected', { name: reportDevice.name }) }}
                    </v-list-subheader>
                    <!-- A page of zeros from a device not yet fiscalized is no failure: say so before it prints. -->
                    <v-list-item v-if="notOnDeviceText" data-testid="device-report-not-on-device">
                      <v-alert type="info" variant="tonal" density="compact" class="text-body-2">{{ notOnDeviceText }}</v-alert>
                    </v-list-item>
                    <v-list-item
                      v-for="choice in reportChoices(item)"
                      :key="choice.kind"
                      :title="$t(choice.label)"
                      :data-testid="`device-report-${choice.kind}`"
                      @click="chooseReport(choice.kind, item)"
                    />
                  </template>
                </v-list>
              </v-menu>
            </div>
          </template>
        </v-data-table-server>
      </v-card-text>
    </v-card>

    <!-- FR-9.12: the owed Z. Printed now, or the manager's word: an attempt that may have printed did or did not, or
         the Z was printed on the device by hand (or the device is gone). Only a person looking at the device can say. -->
    <v-dialog :model-value="!!owedAsk" max-width="480" @update:model-value="(v: boolean) => { if (!v) owedAsk = null }">
      <v-card v-if="owedAsk" data-testid="owed-z-ask">
        <v-card-title>{{ $t('pos.sessions.printOwedZ') }}</v-card-title>
        <v-card-text>{{ $t(owedAsk.zOwed?.state === 'unknown' ? 'pos.sessions.zOwedUnknownAsk' : 'pos.sessions.zOwedAsk', { number: owedAsk.sessionNumber }) }}</v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="owedAsk = null">{{ $t('common.cancel') }}</v-btn>
          <v-btn variant="text" data-testid="owed-z-not-printed" @click="onPrintOwedZ(owedAsk, owedAsk.zOwed?.state === 'unknown' ? false : undefined)">
            {{ $t(owedAsk.zOwed?.state === 'unknown' ? 'pos.sessions.zOwedNotPrinted' : 'pos.sessions.zOwedPrintNow') }}
          </v-btn>
          <v-btn color="primary" variant="flat" data-testid="owed-z-printed" @click="onPrintOwedZ(owedAsk, true)">
            {{ $t(owedAsk.zOwed?.state === 'unknown' ? 'pos.sessions.zOwedWasPrinted' : 'pos.sessions.zOwedSettleByHand') }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog v-model="reportOpen" max-width="520">
      <v-card>
        <v-card-title>{{ $t('pos.sessionReport.title') }}</v-card-title>
        <v-card-text>
          <v-progress-linear v-if="reportLoading" indeterminate class="mb-2" />
          <v-alert v-if="reportError" type="warning" variant="tonal" density="compact" class="mb-2">
            {{ reportError }}
          </v-alert>
          <!-- #1646: another device this session printed on, whose Z its close did not print. -->
          <v-alert v-for="line in otherDevicesOwing(t, reportOtherDevices)" :key="line" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="session-other-device">
            {{ line }}
          </v-alert>
          <SessionReportCard v-if="report" :report="report" />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn v-if="report && canPrintReport" variant="outlined" prepend-icon="mdi-printer" :loading="reportPrinting" @click="printReport">
            {{ $t('pos.sessionReport.print') }}
          </v-btn>
          <v-btn variant="text" @click="reportOpen = false">{{ $t('common.close') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <CloseSessionDialog
      v-if="closing"
      v-model="closeOpen"
      :session-id="closing._id"
      :currency="closing.currency"
      :can-skip-fiscal="canSkipFiscal"
      @closed="onClosedAgain"
    />

    <!-- What a report reads, prefilled from the session. An X reads nothing and prints at once. -->
    <v-dialog v-model="paramsOpen" max-width="420">
      <v-card v-if="paramsKind" data-testid="device-report-params">
        <v-card-title>{{ $t(REPORT_LABEL[paramsKind]) }}</v-card-title>
        <v-card-text>
          <v-alert v-if="notOnDeviceText" type="info" variant="tonal" density="compact" class="mb-3 text-body-2" data-testid="device-report-params-not-on-device">
            {{ notOnDeviceText }}
          </v-alert>
          <template v-if="paramsKind === 'fm_date' || paramsKind === 'ej'">
            <v-text-field v-model="params.startDate" :label="$t('invoicing.dateFrom')" type="date" density="compact" data-testid="device-report-from" />
            <v-text-field v-model="params.endDate" :label="$t('invoicing.dateTo')" type="date" density="compact" data-testid="device-report-to" />
          </template>
          <template v-if="paramsKind === 'fm_number'">
            <DecimalField v-model="params.startNumber" :label="$t('pos.deviceReport.numberFrom')" blank min="1" density="compact" data-testid="device-report-from" />
            <DecimalField v-model="params.endNumber" :label="$t('pos.deviceReport.numberTo')" blank min="1" density="compact" data-testid="device-report-to" />
          </template>
          <v-switch
            v-if="paramsKind === 'fm_date' || paramsKind === 'fm_number'"
            v-model="params.detailed"
            :label="$t('pos.deviceReport.detailed')"
            color="primary"
            density="compact"
            hide-details
          />
          <v-select
            v-if="paramsKind === 'operator'"
            v-model="params.operatorNumber"
            :items="operatorOptions"
            :label="$t('pos.deviceReport.operatorNumber')"
            density="compact"
            hide-details
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="paramsOpen = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn color="primary" variant="flat" prepend-icon="mdi-printer" :loading="deviceReportPrinting" data-testid="device-report-print" @click="printDeviceReport">
            {{ $t('pos.deviceReport.print') }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<script setup lang="ts">
import { dayInZone, formatDateTime as dateTime, intlLocale } from 'ui-shared/format'
import { ref, computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { receiptRefusalMessage, sessionReportError, zOwedMessage } from 'ui-shared/cash-register/receipt-refusal'
import { otherDevicesOwing, type OtherDevice } from 'ui-shared/cash-register/other-devices'
import { useAppStore } from '../../store/app.store'
import { useCurrency } from 'ui-shared/composables/useCurrency'
import { usePaginatedTable } from 'ui-shared/composables/usePaginatedTable'
import { useListQueryState } from 'ui-shared/composables/useListQueryState'
import ChartView from 'ui-shared/components/ChartView.vue'
import EntityLink from 'ui-shared/components/EntityLink'
import {
  getSessionDeviceReport, getSessionReport, printOwedZ, printSessionDeviceReport, printSessionReport, type SessionDeviceReportBody,
} from '../../api/pos'
import { listFiscalDevices } from '../../api/fiscal-devices'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { sessionViewer } from 'ui-shared/composables/useStorageIdentity'
import { canOpenPage, grantOfViewer, pageById, runsDevices as runsDevicesFor } from 'ui-shared/nav/page-registry'
import { can } from 'config/access'
import StatusPipeline from 'ui-shell/components/StatusPipeline'
import SessionReportCard, { type SessionReportData } from '../components/SessionReportCard.vue'
import CloseSessionDialog from '../components/CloseSessionDialog.vue'
import DecimalField from 'ui-shared/components/DecimalField.vue'
import { useFigures } from 'ui-shared/composables/typed-figures'

const { t } = useI18n()
const { figuresRead } = useFigures()
const appStore = useAppStore()
const { formatCurrency } = useCurrency()
const { showSuccess, showError } = useSnackbar()
const baseCurrency = computed(() => appStore.currentOrg?.baseCurrency || 'EUR')
const localeCode = computed(() => intlLocale(appStore.locale))

const statusFilter = ref<string | null>(null)
const dateFrom = ref<string | null>(null)
const dateTo = ref<string | null>(null)

const statusOptions = computed(() => ['open', 'closed'].map(value => ({ title: t(`pos.sessions.states.${value}`), value })))

/** What the chip of a session the automatic close left says, by its reason; else the device refused its Z. */
const AUTO_CLOSE_LEFT: Record<string, string> = {
  z_not_run: 'pos.sessions.autoCloseLeftNotRunTitle',
  device_ambiguous: 'pos.sessions.autoCloseLeftDeviceTitle',
}

// A session whose close died in its Z: the dialog asks the server, which puts it back and says what to do.
const closing = ref<any>(null)
const closeOpen = ref(false)
// FR-27: what the server asks to close without the Z (`till.manage-sessions`, pos.controller).
const canSkipFiscal = computed(() => can(grantOfViewer(sessionViewer()), 'till.manage-sessions'))
/** Its lease lapsed, or it has none, from before there was one: the server has the last word on that. */
const closeDied = (item: any) => item.status === 'closing_control' && (!item.closeLeaseUntil || new Date(item.closeLeaseUntil).getTime() < Date.now())
function closeAgain(item: any) {
  closing.value = item
  closeOpen.value = true
}
// FR-9.12: the owed Z by hand. An attempt that may have printed: the manager looked at the device, and says.
const owedPrinting = ref('')
const owedAsk = ref<any>(null)
async function onPrintOwedZ(item: any, printed?: boolean) {
  // The button asks first; the dialog's answer comes back here with the item it asked about.
  if (owedAsk.value !== item) {
    owedAsk.value = item
    return
  }
  owedAsk.value = null
  owedPrinting.value = item._id
  try {
    const { found } = await printOwedZ(item._id, printed)
    showSuccess(found
      ? t('pos.device.reports.zOwedFound', { sessions: item.sessionNumber })
      : t(printed ? 'pos.sessions.owedZSettled' : 'pos.sessions.owedZPrinted'))
    void fetchItems()
  } catch (e: any) {
    showError(receiptRefusalMessage(t, e, t('common.operationFailed')))
  } finally {
    owedPrinting.value = ''
  }
}
function onClosedAgain() {
  closing.value = null
  void fetchItems()
}

const filters = computed(() => {
  const f: Record<string, any> = {}
  if (statusFilter.value) f.status = statusFilter.value
  if (dateFrom.value) f.dateFrom = dateFrom.value
  if (dateTo.value) f.dateTo = dateTo.value
  return f
})

// FR-31.18: the list's place (status, period, page, size, sort) in the address; declared before usePaginatedTable.
useListQueryState([
  { key: 'status', ref: statusFilter, sanitize: (v: string) => (v === 'open' || v === 'closed' ? v : undefined) },
  { key: 'from', ref: dateFrom, codec: 'date' },
  { key: 'to', ref: dateTo, codec: 'date' },
])

const { items, loading, pagination, fetchItems, onUpdateOptions } = usePaginatedTable({
  url: computed(() => `${appStore.orgUrl()}/trade/pos/session`),
  entityKey: 'sessions',
  filters,
  urlSync: true,
})

const headers = computed(() => [
  { title: t('pos.sessions.number'), key: 'sessionNumber', sortable: true },
  { title: t('common.status'), key: 'status', sortable: true },
  { title: t('pos.openingBalance'), key: 'openingBalance', align: 'end' as const, sortable: true },
  { title: t('pos.totalSales'), key: 'totalSales', align: 'end' as const, sortable: true },
  { title: t('pos.sessions.totalReturns'), key: 'totalReturns', align: 'end' as const, sortable: true },
  { title: t('pos.sessions.transactions'), key: 'transactionCount', align: 'end' as const, sortable: true },
  { title: t('pos.sessions.openedAt'), key: 'openedAt', sortable: true },
  { title: t('pos.sessions.closedAt'), key: 'closedAt', sortable: true },
  { title: '', key: 'actions', sortable: false, align: 'end' as const },
])

// ── The session's report ──
const reportOpen = ref(false)
const reportLoading = ref(false)
const reportPrinting = ref(false)
const report = ref<SessionReportData | null>(null)
const reportError = ref('')
const reportSessionId = ref('')
const reportOtherDevices = ref<OtherDevice[] | undefined>()

async function openReport(item: any) {
  reportSessionId.value = item._id
  report.value = null
  reportError.value = ''
  reportOtherDevices.value = undefined
  reportOpen.value = true
  reportLoading.value = true
  try {
    const data = await getSessionReport(reportSessionId.value)
    report.value = data.report
    reportOtherDevices.value = data.otherDevices
    reportError.value = sessionReportError(t, data.error, data.errorCode, data.errorRef) ?? ''
  } catch (e: any) {
    showError(e?.response?.data?.message || t('common.operationFailed'))
  } finally {
    reportLoading.value = false
  }
}

async function printReport() {
  reportPrinting.value = true
  try {
    await printSessionReport(reportSessionId.value)
    reportError.value = ''
    showSuccess(t('pos.sessionReport.printed'))
  } catch (e: any) {
    showError(zOwedMessage(t, e) ?? receiptRefusalMessage(t, e, t('common.operationFailed')))
  } finally {
    reportPrinting.value = false
  }
}

// ── The device's own reports ──
type ReportKind = 'x' | 'fm_date' | 'fm_number' | 'ej' | 'operator'
interface ReportDevice { name: string; connected: boolean; capabilities: { features: Record<string, boolean>; maxOperators: number } }

/** A reprint writes to the till, as a sale does: `pos.read` reads the report and prints nothing. The server refuses it too. */
const canPrintReport = canOpenPage(pageById('/invoicing/cash-sales/new')!, sessionViewer())

/** The roles of the device page's report routes: not a cashier. The server refuses them too. */
const runsDevices = computed(() => runsDevicesFor(sessionViewer()))

const REPORT_LABEL: Record<ReportKind, string> = {
  x: 'pos.deviceReport.x',
  fm_date: 'pos.deviceReport.fmByDate',
  fm_number: 'pos.deviceReport.fmByNumber',
  ej: 'pos.deviceReport.ej',
  operator: 'pos.deviceReport.operator',
}

const reportDevice = ref<ReportDevice | null>(null)
/** The session's text receipts, which the device's reports leave out: they move none of its counters. */
const reportNotOnDevice = ref<{ receipts: number; amount: number | null; currency?: string } | null>(null)
const notOnDeviceText = computed(() => {
  const left = reportNotOnDevice.value
  if (!left) return ''
  return left.amount === null
    ? t('pos.deviceReport.notOnDeviceCount', { receipts: left.receipts })
    : t('pos.deviceReport.notOnDevice', { receipts: left.receipts, amount: fmtCurrency(left.amount, left.currency) })
})
const deviceLoading = ref(false)
const deviceReportPrinting = ref(false)
const reportSession = ref<any>(null)

const paramsOpen = ref(false)
const paramsKind = ref<ReportKind | null>(null)
const params = ref<Record<string, any>>({})
const operatorOptions = computed(() => [
  { title: t('pos.deviceReport.allOperators'), value: 0 },
  ...Array.from({ length: reportDevice.value?.capabilities.maxOperators || 0 }, (_, i) => ({ title: String(i + 1), value: i + 1 })),
])

/** The row whose menu was opened last: an answer for another row, landing after it, is dropped. */
let reportFor = ''

/** The device this session's reports print on, as the server resolves it, asked when the menu opens. */
async function loadReportDevice(item: any) {
  const id = String(item._id)
  reportFor = id
  reportDevice.value = null
  reportNotOnDevice.value = null
  deviceLoading.value = true
  try {
    const data = await getSessionDeviceReport(id)
    if (reportFor !== id) return
    reportDevice.value = data.device
    reportNotOnDevice.value = data.notOnDevice
  } catch (e: any) {
    if (reportFor === id) showError(e?.response?.data?.message || t('common.operationFailed'))
  } finally {
    if (reportFor === id) deviceLoading.value = false
  }
}

/** What this row offers: what the device can do, and an X only while its day is the session's. */
function reportChoices(item: any): { kind: ReportKind; label: string }[] {
  const has = (feature: string) => !!reportDevice.value?.capabilities.features[feature]
  const offered: [ReportKind, boolean][] = [
    ['x', item.status === 'open' && has('xReport')],
    ['fm_date', has('fmReportByDate')],
    ['fm_number', has('fmReportByNumber')],
    ['ej', has('electronicJournal')],
    ['operator', has('operatorReport')],
  ]
  return offered.filter(([, on]) => on).map(([kind]) => ({ kind, label: REPORT_LABEL[kind] }))
}

/** The calendar day of an instant on the org's clock, else this browser's, as a date field holds it. */
function orgDay(at: string | Date): string {
  try {
    return dayInZone(at, (appStore.currentOrg as any)?.settings?.timezone || undefined)
  } catch {
    return dayInZone(at) // a zone the browser does not know
  }
}

/** Prefilled from the session: its days, its Z-report. */
function chooseReport(kind: ReportKind, item: any) {
  reportSession.value = item
  paramsKind.value = kind
  if (kind === 'x') {
    params.value = {}
    void printDeviceReport()
    return
  }
  const z = Number(item.zReportNumber) || null
  params.value = {
    startDate: orgDay(item.openedAt),
    endDate: orgDay(item.closedAt || new Date()),
    startNumber: z,
    endNumber: z,
    detailed: false,
    operatorNumber: 0,
  }
  paramsOpen.value = true
}

async function printDeviceReport() {
  if (!figuresRead()) return
  deviceReportPrinting.value = true
  try {
    // The kind chosen in the menu, and the fields its dialog holds (an X has none).
    const body = { kind: paramsKind.value, ...params.value } as SessionDeviceReportBody
    await printSessionDeviceReport(reportSession.value._id, body)
    paramsOpen.value = false
    showSuccess(t('pos.deviceReport.printed'))
  } catch (e: any) {
    showError(zOwedMessage(t, e) ?? (e?.response?.data?.message || t('common.operationFailed')))
  } finally {
    deviceReportPrinting.value = false
  }
}

function fmtCurrency(amount: number, currency?: string) {
  return formatCurrency(amount, currency || baseCurrency.value, localeCode.value)
}

function formatDateTime(dateStr: string) {
  if (!dateStr) return '-'
  const d = new Date(dateStr)
  return dateTime(d)
}

function statusColor(s: string) {
  const map: Record<string, string> = {
    open: 'success',
    closed: 'grey',
  }
  return map[s] || 'grey'
}

/** #450: the devices whose clock the scheduled sync left for a person, for whoever may set a clock. */
const clockDevices = ref<{ id: string; name: string }[]>([])
async function loadClockDevices() {
  if (!can(grantOfViewer(sessionViewer()), 'devices.sync-time')) return
  try {
    clockDevices.value = (await listFiscalDevices({ size: 100 })).fiscalDevices
      .filter((d) => d.clockHeld && d.isActive !== false)
      .map((d) => ({ id: d._id, name: d.name }))
  } catch {
    clockDevices.value = []
  }
}

onMounted(() => {
  void loadClockDevices()
  fetchItems()
})

// Chart data computeds
const paymentPieData = computed(() => {
  const totalCash = items.value.reduce((s: number, i: any) => s + (i.totalCash || 0), 0)
  const totalCard = items.value.reduce((s: number, i: any) => s + (i.totalCard || 0), 0)
  const other = items.value.reduce((s: number, i: any) => s + (i.totalSales || 0), 0) - totalCash - totalCard
  return {
    labels: ['Cash', 'Card', 'Other'],
    datasets: [{
      data: [Math.max(0, totalCash), Math.max(0, totalCard), Math.max(0, other)],
      backgroundColor: ['rgba(76,175,80,0.7)', 'rgba(33,150,243,0.7)', 'rgba(255,152,0,0.7)'],
    }],
  }
})

const salesBarData = computed(() => {
  const last10 = items.value.slice(0, 10).reverse()
  return {
    labels: last10.map((s: any) => s.sessionNumber || `#${s.id?.slice(-4)}`),
    datasets: [{
      label: t('pos.sessions.salesSeries'),
      data: last10.map((s: any) => s.totalSales || 0),
      backgroundColor: 'rgba(33,150,243,0.6)',
    }],
  }
})
</script>
