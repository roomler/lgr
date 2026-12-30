<template>
  <v-container>
    <HubPageHeader
      :title="$t('files.upload.title')"
      :subtitle="$t('files.upload.subtitle')"
      :back-label="$t('files.backToHub')"
    >
      <template #actions>
        <v-btn variant="text" prepend-icon="mdi-file-document-multiple" @click="router.push({ name: 'files.documents' })">
          {{ $t('files.documents.title') }}
        </v-btn>
      </template>
    </HubPageHeader>

    <v-card variant="outlined" class="mb-4">
      <v-card-text>
        <v-file-input
          v-model="files"
          :label="$t('files.upload.pick')"
          prepend-icon="mdi-paperclip"
          multiple
          chips
          counter
          show-size
          accept=".pdf,.xlsx"
          :disabled="uploading"
        />
        <v-text-field
          v-model="docDate"
          type="date"
          :label="$t('files.upload.docDate')"
          :hint="$t('files.upload.docDateHint')"
          persistent-hint
          density="compact"
          variant="outlined"
          style="max-width:260px"
          class="mb-3"
          clearable
        />
        <LongWait :busy="uploading" takes-turn />
        <div class="d-flex align-center">
          <span class="text-caption text-grey">{{ $t('files.upload.hint') }}</span>
          <v-spacer />
          <v-btn v-cap="'files.manage'" color="primary" :loading="uploading" :disabled="!files.length" prepend-icon="mdi-cloud-upload" @click="doUpload">
            {{ $t('files.upload.action') }}
          </v-btn>
        </div>
      </v-card-text>
    </v-card>

    <!-- Batch work happens on the Documents console: select a day, run it in the canonical order,
         review every line, then commit. Hand the freshly uploaded day straight over. -->
    <v-alert v-if="results.length" type="info" variant="tonal" class="mb-4" density="comfortable">
      <div class="d-flex flex-wrap align-center ga-3">
        <span>{{ $t('files.upload.nextStep', { n: results.length }) }}</span>
        <v-spacer />
        <v-btn color="primary" size="small" prepend-icon="mdi-play-circle"
               @click="router.push({ name: 'files.documents', query: lastDate ? { docDate: lastDate } : {} })">
          {{ $t('files.batch.process') }}
        </v-btn>
      </div>
    </v-alert>

    <v-card v-if="results.length" variant="outlined">
      <v-card-title class="text-subtitle-1">{{ $t('files.upload.results') }}</v-card-title>
      <v-data-table
        :headers="headers"
        :items="results"
        density="compact"
        :items-per-page="-1"
        hide-default-footer
      >
        <template #item.docType="{ item }"><v-chip size="x-small" label>{{ kindText(item.docType, t) }}</v-chip></template>
        <template #item.docDate="{ item }">{{ item.docDate || $t('files.upload.inbox') }}</template>
        <template #item.outcome="{ item }">
          <v-chip size="x-small" :color="outcomeColor(item.outcome)" label>{{ item.outcome }}</v-chip>
          <!-- Booked from different bytes than the ones just uploaded: a correction, not a duplicate. -->
          <v-chip v-if="item.staleBooking" size="x-small" color="deep-purple" label class="ml-1" prepend-icon="mdi-sync-alert">{{ $t('files.reconcile.stale') }}</v-chip>
        </template>
        <template #item.act="{ item }">
          <div class="d-flex ga-1 flex-wrap align-center">
            <span v-if="item.compare?.error" class="text-caption text-wrap" data-testid="not-compared">{{ notComparedText(item.compare, $t) }}</span>
            <template v-else-if="item.compare">
              <v-chip size="x-small" color="warning" label>{{ $t('files.compare.qty') }}: {{ item.compare.qtyMismatches }}</v-chip>
              <v-chip size="x-small" color="info" label>{{ $t('files.compare.price') }}: {{ item.compare.priceMismatches }}</v-chip>
              <v-chip size="x-small" color="error" label>{{ $t('files.compare.missing') }}: {{ item.compare.missingFromLgr }}</v-chip>
            </template>
            <template v-else>
              <v-chip v-if="item.status === 'committed'" size="x-small" color="success" label prepend-icon="mdi-check">{{ $t('files.status.committed') }}</v-chip>
              <v-btn v-if="canOcr(item)" v-cap="'files.manage'" size="x-small" variant="tonal" :loading="item._ocr" prepend-icon="mdi-text-recognition" @click="ocr(item)">{{ $t('files.ocrAction') }}</v-btn>
              <v-btn v-if="canAnalyze(item)" size="x-small" variant="tonal" color="primary" :loading="item._busy" prepend-icon="mdi-magnify-scan" @click="analyze(item)">{{ $t('files.analyze') }}</v-btn>
              <v-btn v-if="canReconcile(item)" v-cap="'files.manage'" size="x-small" variant="tonal" color="deep-purple" :loading="item._busy" prepend-icon="mdi-sync-alert" @click="reconcile(item)">{{ $t('files.reconcile.action') }}</v-btn>
            </template>
          </div>
        </template>
      </v-data-table>
    </v-card>

    <!-- Analysis → Commit dialog -->
    <v-dialog v-model="analysisDialog" max-width="820">
      <v-card v-if="current">
        <v-card-title class="d-flex flex-wrap align-center">
          <span class="text-subtitle-1 text-wrap" style="overflow-wrap: anywhere">{{ $t('files.analyze') }} — {{ current.name }}</span>
          <v-spacer />
          <v-chip size="small" label class="mr-1">{{ kindText(current._analysis?.target, t) }}</v-chip>
          <v-chip size="small" label>{{ kindText(current._analysis?.docKind, t) }}</v-chip>
        </v-card-title>
        <v-card-text>
          <!-- "Already in the system" is only the whole story when the content also matches. If the
               bytes changed, this is a correction to reconcile, not a duplicate to dismiss. -->
          <v-alert v-if="current._analysis?.staleBooking" type="info" density="compact" variant="tonal" class="mb-2">
            {{ $t('files.reconcile.staleHint') }}
          </v-alert>
          <v-alert v-else-if="current._analysis?.duplicate && !questionOf(current._analysis)" type="warning" density="compact" variant="tonal" class="mb-2">
            {{ $t('files.reconcile.duplicate') }}
          </v-alert>
          <!-- #1764: what the import would ask is said here, not only after „Commit". -->
          <v-alert v-if="questionOf(current._analysis)" type="warning" density="compact" variant="tonal" class="mb-1" data-testid="analysis-question">
            {{ warningText(questionOf(current._analysis)!, t) }}
            <!-- What answers it is not on this page: „Allow duplicates" is on Documents. A delivery entered by hand is answered under this. -->
            <div v-if="!current._analysis.duplicate.hand?.length"><router-link :to="{ name: 'files.documents' }" class="font-weight-medium">{{ $t('files.toAllowDuplicates') }}</router-link></div>
          </v-alert>
          <HandDeliveries :hand="current._analysis?.duplicate?.hand" :paper="paperQuantity(current._analysis?.mapped)" :answers="current._hand" :disabled="current._busy" @answer="current._hand = $event" />
          <v-alert v-if="current._analysis?.readFrom === 'scan' || current._analysis?.readFrom === 'unknown'" type="warning" density="compact" variant="tonal" class="mb-1">
            <DocReadFrom :from="current._analysis.readFrom" :prices="showsPrices" class="mr-1" />
            {{ $t(readFromHint(current._analysis.readFrom, showsPrices)) }}
          </v-alert>
          <v-alert :type="current._analysis?.arithmetic?.length ? 'error' : 'warning'" v-if="current._analysis?.arithmetic?.length || scanWithoutTotal(current._analysis)" density="compact" variant="tonal" class="mb-1">
            <DocArithmetic :mismatches="current._analysis.arithmetic" :stock="isStockDocument(current._analysis)" :no-total="scanWithoutTotal(current._analysis)" />
          </v-alert>
          <v-alert v-for="(w, i) in shownWarnings(current._analysis?.warnings, current._analysis?.arithmetic)" :key="i" type="warning" density="compact" variant="tonal" class="mb-1">{{ warningText(w, t) }}</v-alert>
          <v-alert v-if="current._analysis?.error" type="error" density="compact" variant="tonal" class="mb-2">{{ warningText(current._analysis.error, t) }}</v-alert>

          <v-table density="compact" class="mt-2" :class="{ 'phone-lines': xs }">
            <thead><tr>
              <th v-if="!xs">#</th><th>{{ $t('files.reconcile.source') }}</th><th :style="xs ? 'width:78px' : ''">{{ $t('files.reconcile.matched') }}</th><th class="text-right" :style="xs ? 'width:46px' : ''">{{ $t(xs ? 'files.col.qty' : 'files.reconcile.qty') }}</th><th class="text-right" :style="xs ? 'width:70px' : ''">{{ $t('files.col.price') }}</th>
            </tr></thead>
            <tbody>
              <tr v-for="(l, i) in analysisLines" :key="i">
                <td v-if="!xs">{{ i + 1 }}</td>
                <td class="text-caption">{{ l.source }}</td>
                <td>
                  <v-icon v-if="l.matched" color="success" size="small">mdi-check</v-icon>
                  <v-icon v-else color="error" size="small">mdi-alert</v-icon>
                  <span class="text-caption ml-1">{{ l.product }}</span>
                </td>
                <td class="text-right">{{ l.qty }}</td>
                <td class="text-right"><DocLinePrice :price="l.price" :stored="l.stored" /></td>
              </tr>
            </tbody>
          </v-table>
          <p v-if="unmatchedCount" class="text-caption text-error mt-2">{{ $t('files.reconcile.unmatchedWarn', { n: unmatchedCount }) }}</p>
          <v-checkbox
            v-if="statedCosts(current._analysis)"
            v-model="current._takeStatedCosts" :label="$t('docImport.takeStatedCosts', { n: statedCosts(current._analysis) }, statedCosts(current._analysis))"
            density="compact" hide-details data-testid="take-stated-costs"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="analysisDialog = false">{{ $t('common.close') }}</v-btn>
          <v-btn v-if="current._analysis?.staleBooking" v-cap="'files.manage'" color="deep-purple" :loading="current._busy" prepend-icon="mdi-sync-alert" @click="reconcileInstead(current)">{{ $t('files.reconcile.action') }}</v-btn>
          <v-btn v-else v-cap="'files.manage'" color="primary" :loading="current._busy" :disabled="!handAnswered(current._analysis?.duplicate?.hand, current._hand)" prepend-icon="mdi-database-check" @click="commit(current)">{{ $t('files.commit') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Reconcile dialog (dry-run preview → execute) -->
    <v-dialog v-model="reconcileDialog" max-width="860" scrollable>
      <v-card v-if="current">
        <v-card-title class="text-subtitle-1 text-wrap">{{ $t('files.reconcile.title') }} — {{ current.name }} (v{{ current._reconcile?.version }})</v-card-title>
        <v-card-text>
          <div class="d-flex flex-wrap ga-2 mb-3">
            <v-chip size="small" color="success" label>{{ $t('files.reconcile.creates') }}: {{ current._reconcile?.creates || 0 }}</v-chip>
            <v-chip size="small" color="info" label>{{ $t('files.reconcile.updates') }}: {{ current._reconcile?.updates || 0 }}</v-chip>
            <v-chip size="small" color="error" label>{{ $t('files.reconcile.deletes') }}: {{ current._reconcile?.deletes || 0 }}</v-chip>
          </div>
          <reconcile-others :others="current._reconcile?.others" :unrecorded="current._reconcile?.unrecorded" :executed="current._reconcile?.executed" :disabled="current._busy" @answer="reconcile(current, false, !!current._reconcileTake, $event)" />
          <v-alert v-if="current._reconcile?.otherStore" type="error" density="compact" variant="tonal" data-testid="reconcile-other-store">
            {{ reconcileRefusedText(current._reconcile, t) }}
          </v-alert>
          <p v-else-if="!current._reconcile?.deltas?.length" class="text-body-2 text-grey">{{ $t('files.reconcile.noChange') }}</p>
          <!-- A phone: the article's number stands over its name, what changes under it, and the figures stay on the screen. -->
          <v-table v-else density="compact" :class="{ 'phone-lines': xs }">
            <thead><tr>
              <th v-if="!xs">{{ $t('files.reconcile.change') }}</th><th v-if="!xs">{{ $t('files.col.sku') }}</th><th>{{ $t('docImport.product') }}</th>
              <th class="text-right" :style="xs ? 'width:92px;font-size:11px;letter-spacing:0' : ''">{{ $t('files.reconcile.booked') }}</th><th class="text-right" :style="xs ? 'width:50px' : ''">{{ $t('files.reconcile.new') }}</th><th class="text-right" :style="xs ? 'width:52px' : ''">{{ $t('files.reconcile.delta') }}</th>
            </tr></thead>
            <tbody>
              <tr v-for="(d, i) in current._reconcile.deltas" :key="i">
                <td v-if="!xs"><v-chip size="x-small" :color="changeColor(d.change)" label>{{ $t(`files.reconcile.${d.change}Change`) }}</v-chip></td>
                <td v-if="!xs" class="text-caption">{{ d.sku }}</td>
                <td class="text-caption"><div v-if="xs" class="text-grey">{{ d.sku }}</div>{{ d.name }}
                  <div v-if="xs"><v-chip size="x-small" :color="changeColor(d.change)" label>{{ $t(`files.reconcile.${d.change}Change`) }}</v-chip></div>
                </td>
                <td class="text-right">{{ d.bookedNet }}</td>
                <td class="text-right">{{ d.newNet }}</td>
                <td class="text-right" :class="d.delta > 0 ? 'text-success' : 'text-error'">{{ d.delta > 0 ? '+' : '' }}{{ d.delta }}</td>
              </tr>
            </tbody>
          </v-table>
          <v-alert v-if="current._reconcile?.executed && !current._reconcile?.verified" type="error" density="compact" variant="tonal" class="mt-2">
            {{ $t('files.reconcile.unverified') }}
          </v-alert>
          <v-alert v-else-if="current._reconcile?.executed" type="success" density="compact" variant="tonal" class="mt-2">
            {{ current._reconcile.bookedNow?.length ? `${$t('files.reconcile.booked')}: ${current._reconcile.bookedNow.join(', ')}` : $t('files.reconcile.settled') }}
          </v-alert>
          <v-alert v-if="current._reconcile?.warnings?.length" type="warning" density="compact" variant="tonal" class="mt-2">
            <div v-for="(w, i) in current._reconcile.warnings" :key="i">{{ warningText(w, t) }}</div>
          </v-alert>
          <v-checkbox
            v-if="current._reconcile?.statedCosts && !current._reconcile.executed"
            :model-value="!!current._reconcileTake" :label="$t('files.reconcile.takeCosts', { n: current._reconcile.statedCosts }, current._reconcile.statedCosts)" :disabled="current._busy"
            density="compact" hide-details class="mb-3" data-testid="reconcile-take-costs" @update:model-value="reconcile(current, false, !!$event, current._reconcile.others)"
          />
        </v-card-text>
        <v-card-actions class="flex-wrap">
          <v-spacer />
          <v-btn variant="text" @click="reconcileDialog = false">{{ $t('common.close') }}</v-btn>
          <v-btn
            v-if="!current._reconcile?.executed && bookable(current._reconcile)"
            v-cap="'files.manage'" :disabled="unanswered(current._reconcile)"
            color="deep-purple" :loading="current._busy" prepend-icon="mdi-database-sync"
            @click="reconcile(current, true, !!current._reconcileTake, current._reconcile.others)"
          >{{ $t(current._reconcile?.deltas?.length ? 'files.reconcile.execute' : 'files.reconcile.settle') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <BookedNotices v-model="noticesOpen" :headline="noticesHeadline" :rows="notices" />
  </v-container>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { useDisplay } from 'vuetify'
import { askedBelowZero } from 'ui-shared/composables/price-below-zero'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { useAccess } from 'ui-shared/access/useAccess'
import LongWait from 'ui-shared/components/LongWait.vue'
import DocArithmetic from 'ui-shared/components/doc-import/DocArithmetic.vue'
import DocLinePrice from 'ui-shared/components/doc-import/DocLinePrice.vue'
import DocReadFrom from 'ui-shared/components/doc-import/DocReadFrom.vue'
import { documentPrice, isStockDocument, readFromHint, scanWithoutTotal, shownWarnings, statedCosts, storedPrice } from 'ui-shared/composables/useDocImport'
import ReconcileOthers from '../components/ReconcileOthers.vue'
import HandDeliveries from '../components/HandDeliveries.vue'
import { handAnswered, handBody, paperQuantity } from '../hand-deliveries'
import { bookable, othersQuery, reconcileDone, unanswered, type OtherMovement } from '../reconcile-others'
import { kindText, notComparedText, questionOf, reconcileRefusedText, refusedText, warningText } from 'ui-shared/composables/docWarningText'
import HubPageHeader from 'ui-shell/components/HubPageHeader'
import BookedNotices, { type BookedNotice } from '../components/BookedNotices.vue'
import { useBatchDay } from '../batch-day'
import { useAppStore } from '../store/app.store'

const { t } = useI18n()
const router = useRouter()
const appStore = useAppStore()
const { showError, showSuccess } = useSnackbar()

const files = ref<File[]>([])
const uploading = ref(false)
const results = ref<any[]>([])
const current = ref<any>(null)
const analysisDialog = ref(false)
const reconcileDialog = ref(false)
const noticesOpen = ref(false)
const noticesHeadline = ref('')
const notices = ref<BookedNotice[]>([])

const headers = [
  { title: t('files.col.name'), key: 'name' },
  { title: t('files.col.type'), key: 'docType' },
  { title: t('files.col.number'), key: 'docNumber' },
  { title: t('files.col.date'), key: 'docDate' },
  { title: t('files.col.version'), key: 'version' },
  { title: t('files.col.outcome'), key: 'outcome' },
  { title: '', key: 'act', sortable: false },
]

const PDF_TYPES = new Set(['invoice', 'goods_receipt', 'correction', 'transfer_note', 'issue_note', 'unknown'])
const MOVEMENT_TYPES = new Set(['goods_receipt', 'correction', 'transfer_note', 'issue_note', 'store_operations'])
const ANALYZABLE = new Set([...MOVEMENT_TYPES, 'invoice', 'cash_register'])

function canOcr(item: any) {
  return PDF_TYPES.has(item.docType) && item.status !== 'extracted' && item.status !== 'committed' && item.status !== 'analyzed'
}
function canAnalyze(item: any) {
  return ANALYZABLE.has(item.docType) && item.status !== 'committed'
}
// A re-uploaded movement doc (its prior version may already be booked) → reconcile the delta.
function canReconcile(item: any) {
  // Either this upload replaced a booked version, or the server says the booking is already stale
  // (a change uploaded earlier that was never applied — which is how 3000619311 went unnoticed).
  return MOVEMENT_TYPES.has(item.docType) && (item.staleBooking || String(item.outcome || '').startsWith('overwrote'))
}

const { xs } = useDisplay()
/** A stock document's price is a cost: shown to a role that sees costs (FR-27.11.D). */
const seesCosts = computed(() => useAccess().can('products.costs'))

/** A line of the analysed document, as the review table shows it. */
interface AnalysisLine { source: string; matched: boolean; product: string; qty: number; price: number | null; stored: number | null }
const analysisLines = computed((): AnalysisLine[] => {
  const a = current.value?._analysis
  if (!a?.mapped?.lines) return []
  const per = a.lines || []
  // Both halves of a split document: a correction books its outgoing lines as a second movement.
  const lines = [...a.mapped.lines, ...(a.extraMovements || []).flatMap((m: any) => m?.lines || [])]
  return lines.map((l: any, i: number) => ({
    source: l.sourceText || per[i]?.sourceText || l.productName,
    matched: per[i]?.matched ?? !!l.productId,
    product: l.productName || (per[i]?.candidateNew?.name ? `${t('files.reconcile.willCreate')}: ${per[i].candidateNew.name}` : '—'),
    qty: l.quantity,
    price: documentPrice(l, seesCosts.value),
    stored: storedPrice(l.unitPrice, documentPrice(l, seesCosts.value)),
  }))
})
const showsPrices = computed(() => analysisLines.value.some(l => l.price != null))
const unmatchedCount = computed(() => analysisLines.value.filter((l: any) => !l.matched).length)

function outcomeColor(o: string) {
  if (o === 'created' || o === 'restored') return 'success'
  if (o === 'duplicate') return 'grey'
  return 'warning' // overwrote vN
}
function changeColor(c: string) {
  return c === 'create' ? 'success' : c === 'delete' ? 'error' : 'info'
}

async function ocr(item: any) {
  item._ocr = true
  try {
    const { data } = await httpClient.post(`${appStore.orgUrl()}/files/${item.docFileId}/ocr`)
    item.docType = data.docType
    item.docDate = data.docDate
    item.status = data.status
    showSuccess(t('files.ocrDone', { n: data.chars }))
  } catch (e: any) {
    showError(e?.response?.data?.message || t('common.operationFailed'))
  } finally { item._ocr = false }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// analyze/commit/reconcile are background jobs (the OCR sidecar draft can take ~50s, past the
// proxy read timeout). Fire → poll the task until completed/failed → return its result.
async function runJob(url: string, body?: Record<string, unknown>): Promise<any> {
  const { data: started } = await httpClient.post(url, body)
  const taskId = started.taskId
  if (!taskId) return started // (defensive) a synchronous result
  for (let i = 0; i < 90; i++) { // up to ~3 min
    await sleep(2000)
    const { data: task } = await httpClient.get(`${appStore.orgUrl()}/files/task/${taskId}`)
    if (task.status === 'completed') return task.result
    if (task.status === 'failed') throw new Error(task.error || t('common.operationFailed'))
  }
  throw new Error(t('common.operationFailed'))
}

async function analyze(item: any) {
  item._busy = true
  try {
    const data = await runJob(`${appStore.orgUrl()}/files/${item.docFileId}/analyze`)
    item._analysis = data
    item._takeStatedCosts = false
    item._hand = {}
    item.status = 'analyzed'
    current.value = item
    analysisDialog.value = true
  } catch (e: any) {
    showError(e?.response?.data?.message || e?.message || t('common.operationFailed'))
  } finally { item._busy = false }
}

async function reconcileInstead(item: any) { analysisDialog.value = false; await reconcile(item) }
/** The person's word goes along: the costs that are not certain, and whether a delivery entered by hand is this one (#1763). */
function commitBody(item: any): Record<string, unknown> | undefined {
  const body = { ...(item._takeStatedCosts ? { takeStatedCosts: true } : {}), ...handBody(item._hand) }
  return Object.keys(body).length ? body : undefined
}

async function commit(item: any) {
  item._busy = true
  try {
    const book = (take?: object) => runJob(`${appStore.orgUrl()}/files/${item.docFileId}/commit`, take ? { ...commitBody(item), ...take } : commitBody(item))
    const [data] = await askedBelowZero([await book()], () => item.docFileId, async () => [await book({ takeBelowZero: true })])
    if (data && data.ok === false) { showError(refusedText(data, t) || t('common.operationFailed')); return }
    item.status = 'committed'
    analysisDialog.value = false
    if (data.kept) {
      showSuccess(t(data.differs ? 'files.hand.keptDiffers' : 'files.hand.kept', { number: data.number }, 1))
      if (data.differs) await reconcile(item)
      return
    }
    const done = t('files.committed', { n: data.issuedNumber || data.number || data.id })
    // #1602: booked, and to be seen: goods at a cost far from their average. It stays until it is closed.
    if (data.warnings?.length) {
      notices.value = [{ number: item.docNumber || item.name, warnings: data.warnings.map((w: string) => warningText(w, t)) }]
      noticesHeadline.value = done
      noticesOpen.value = true
    } else showSuccess(done)
  } catch (e: any) {
    showError(warningText(e?.response?.data?.message || e?.message || t('common.operationFailed'), t))
  } finally { item._busy = false }
}

async function reconcile(item: any, execute = false, take = false, others?: OtherMovement[]) {
  item._busy = true
  try {
    const data = await runJob(`${appStore.orgUrl()}/files/${item.docFileId}/reconcile?execute=${execute}${take ? '&takeStatedCosts=true' : ''}${othersQuery(others)}`)
    item._reconcileTake = take
    item._reconcile = data
    current.value = item
    reconcileDialog.value = true
    if (execute) {
      const notBooked = reconcileRefusedText(data, t)
      if (notBooked) showError(notBooked)
      else if (data.verified === false) showError(t('files.reconcile.unverified'))
      else showSuccess(reconcileDone(data, t))
    }
  } catch (e: any) {
    showError(warningText(e?.response?.data?.message || e?.message || t('common.operationFailed'), t))
  } finally { item._busy = false }
}

const docDate = useBatchDay(files)
const lastDate = ref('')

async function doUpload() {
  if (!files.value.length) return
  uploading.value = true
  try {
    const fd = new FormData()
    for (const f of files.value) fd.append('files', f)
    // The uploader knows which day these belong to; a PDF filename does not carry it, so without
    // this every PDF sits in "inbox" until OCR reads a date out of the page.
    if (docDate.value) fd.append('docDate', docDate.value)
    const { data } = await httpClient.post(`${appStore.orgUrl()}/files/upload`, fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
    results.value = data.results
    showSuccess(t('files.upload.done', { n: data.results.length }))
    lastDate.value = docDate.value || (data.results.find((r: any) => r.docDate && r.docDate !== 'inbox')?.docDate ?? '')
    files.value = []
  } catch (e: any) {
    showError(e?.response?.data?.message || t('common.operationFailed'))
  } finally {
    uploading.value = false
  }
}
</script>

<style scoped>
/* The table is the width of the phone: a name breaks, and what the commit stores goes under the price. */
.phone-lines :deep(table) {
  table-layout: fixed;
  overflow-wrap: anywhere;
}
.phone-lines :deep(th) {
  font-size: 12px;
}
.phone-lines :deep(.stored) {
  white-space: normal;
}
.phone-lines :deep(td),
.phone-lines :deep(th) {
  padding-inline: 4px !important;
}
</style>
