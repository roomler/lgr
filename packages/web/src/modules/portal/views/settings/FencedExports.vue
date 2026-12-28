<template>
  <div>
    <!-- FR-20.84 (P3-6e): what a replaced server did after the cutoff, as it reached lgrai.app, for review. -->
    <v-card v-for="ex in fencedExports" :key="ex.id" variant="outlined" class="mb-3" data-test="fenced-export">
      <v-card-title class="text-subtitle-1 text-wrap">{{ $t('servers.fenced.title', { name: nameOf(ex) }) }}</v-card-title>
      <v-card-text>
        <p class="text-body-2 mb-2" :data-test="ex.tooLarge ? 'fenced-too-large' : 'fenced-intro'">{{ $t(introOf(ex)) }}</p>
        <v-chip size="small" :color="ex.state === 'received' ? 'success' : ex.state === 'refused' ? 'error' : 'info'" variant="tonal" class="mb-2" data-test="fenced-state">
          <template v-if="ex.state === 'received'">{{ $t('servers.fenced.state.received', { when: fmtDate(ex.receivedAt) }) }}</template>
          <template v-else-if="ex.tooLarge">{{ $t('servers.fenced.state.tooLarge', { size: sizeWords(ex.size, formatNumber) }) }}</template>
          <template v-else-if="ex.state === 'refused'">{{ $t('servers.fenced.state.refused') }}</template>
          <template v-else>{{ $t('servers.fenced.state.receiving', { pct: Math.floor((100 * ex.received) / Math.max(1, ex.size)) }) }}</template>
        </v-chip>
        <v-alert v-if="ex.state === 'receiving' && ex.noRoom" type="warning" variant="tonal" density="compact" class="mb-2" data-test="fenced-arrival-no-room">{{ $t('servers.fenced.arrivalNoRoom') }}</v-alert>
        <div v-if="ex.error && !ex.tooLarge" class="text-caption text-error mb-2">{{ ex.error }}</div>
        <template v-if="ex.summary">
          <div class="text-body-2">{{ $t('servers.fenced.counts', { documents: formatNumber(ex.summary.documents), deleted: formatNumber(ex.summary.deleted), files: formatNumber(ex.summary.files) }) }}</div>
          <div v-if="ex.summary.missingFiles" class="text-caption text-warning">{{ $t('servers.fenced.missingFiles', { n: ex.summary.missingFiles }) }}</div>
          <v-alert v-if="ex.summary.leftOut" type="warning" variant="tonal" density="compact" class="my-2" data-test="fenced-left-out">
            <p>{{ $t('servers.fenced.leftOut', { n: formatNumber(ex.summary.leftOut.files), size: sizeWords(ex.summary.leftOut.bytes, formatNumber) }) }}</p>
            <p class="my-1">{{ $t('servers.fenced.leftOutHow') }}</p>
            <LeftOutList :url="`${base()}/fenced-exports/${ex.id}/left-out`" />
          </v-alert>
          <v-alert v-if="ex.everything" type="warning" variant="tonal" density="compact" class="my-2" data-test="fenced-everything">{{ $t('servers.fenced.everything') }}</v-alert>
          <v-alert v-if="ex.collisions" type="warning" variant="tonal" density="compact" class="my-2" data-test="fenced-collisions">
            {{ $t('servers.fenced.collisions', { n: ex.collisions }) }}
          </v-alert>
          <!-- The audited import, asked for here, run by lgrai.app. -->
          <div class="d-flex align-center flex-wrap ga-2 my-2" data-test="fenced-import">
            <template v-if="!ex.import">
              <v-btn v-if="ex.state === 'received'" v-cap="'servers.manage'" color="primary" variant="tonal" size="small" data-test="fenced-import-start" @click="importOpen = ex">{{ $t('servers.fenced.import.action') }}</v-btn>
            </template>
            <v-chip v-else-if="ex.import.state !== 'done'" size="small" color="info" variant="tonal" data-test="fenced-import-running">{{ $t('servers.fenced.import.running') }}</v-chip>
            <template v-else>
              <v-chip size="small" color="success" variant="tonal" data-test="fenced-import-done">{{ $t('servers.fenced.import.done', { when: fmtDate(ex.import.doneAt) }) }}</v-chip>
              <!-- #1694: the four numbers apart, and what needs nobody. -->
              <div data-test="fenced-tally">
                <div v-for="(line, i) in tallyLines(ex.import.tally, $t, formatNumber)" :key="i" :class="i ? 'text-caption text-medium-emphasis' : 'text-body-2'">{{ line }}</div>
              </div>
            </template>
            <div v-if="ex.import && ex.import.state !== 'done'" class="text-body-2" data-test="fenced-import-progress">
              <div v-for="line in progressLines(ex.import.progress, $t, formatNumber)" :key="line">{{ line }}</div>
            </div>
            <span v-if="ex.import?.error" class="text-caption text-error" data-test="fenced-import-error">{{ ex.import.error === 'no_room' ? $t('servers.fenced.import.noRoom') : ex.import.error }}</span>
          </div>

          <div class="text-subtitle-2 mt-3">{{ $t('servers.fenced.legalTitle') }}</div>
          <div v-if="!ex.legal.length" class="text-body-2 text-medium-emphasis">{{ $t('servers.fenced.noLegal') }}</div>
          <template v-else>
            <v-btn-toggle v-if="forPerson(ex).length" :model-value="shownOf(ex)" mandatory density="compact" color="primary" variant="outlined" class="my-1" data-test="fenced-filter" @update:model-value="v => (shown[ex.id] = v)">
              <v-btn value="person" size="small" data-test="fenced-filter-person">{{ $t('servers.fenced.show.person', { n: formatNumber(forPerson(ex).length) }) }}</v-btn>
              <v-btn value="all" size="small" data-test="fenced-filter-all">{{ $t('servers.fenced.show.all', { n: formatNumber(ex.legal.length) }) }}</v-btn>
            </v-btn-toggle>
            <v-data-table :headers="headersOf(ex)" :items="shownOf(ex) === 'person' ? forPerson(ex) : ex.legal" :items-per-page="25" item-value="id" density="compact" class="mt-1" data-test="fenced-legal">
              <template #item.number="{ item }"><span :data-test="'fenced-' + item.onGlobal">{{ item.number || '—' }}</span></template>
              <template #item.type="{ item }">{{ docTypeLabel(item.type) }}</template>
              <template #item.issueDate="{ item }">{{ fmtDate(item.issueDate, true) }}</template>
              <template #item.total="{ item }">{{ item.total === undefined ? '' : formatMoney(item.total, item.currency) }}</template>
              <template #item.onGlobal="{ item }">
                <v-chip size="x-small" :color="{ collision: 'error', deleted_here: 'warning', same_id: 'info', same: undefined, absent: 'success' }[item.onGlobal]" variant="tonal">
                  {{ $t(`servers.fenced.onGlobal.${item.onGlobal}`, { number: item.collidesWith?.number ?? '' }) }}
                </v-chip>
              </template>
              <template #item.imported="{ item }">
                <div v-if="outcomeOf(item)" class="py-1" :data-test="'fenced-outcome-' + item.imported?.outcome">
                  <v-chip size="x-small" :color="outcomeOf(item)!.color" variant="tonal">{{ $t(`servers.fenced.outcome.${outcomeOf(item)!.key}`) }}</v-chip>
                  <div v-if="saysWhy(item)" class="text-caption text-medium-emphasis">{{ reasonWords(item.imported?.reason, $t, $te) }}</div>
                </div>
              </template>
            </v-data-table>
          </template>
          <div v-if="ex.summary.legalTruncated" class="text-caption text-medium-emphasis mt-1">{{ $t('servers.fenced.truncated', { total: formatNumber(ex.summary.byColl?.invoices) }) }}</div>

          <!-- #1691, #1694: the other kinds, by kind and reason, with the first names of each. -->
          <template v-if="ex.others?.length">
            <div class="text-subtitle-2 mt-3">{{ $t('servers.fenced.othersTitle') }}</div>
            <v-table density="compact" class="mt-1" data-test="fenced-others">
              <thead>
                <tr>
                  <th>{{ $t('servers.fenced.kindLabel') }}</th>
                  <th class="text-end">{{ $t('servers.fenced.howMany') }}</th>
                  <th>{{ $t('servers.fenced.why') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="o in ex.others" :key="`${o.coll}|${o.outcome}|${o.reason}`" :data-test="`fenced-other-${o.coll}-${o.reason}`">
                  <td>{{ kindWords(o.coll, $t, $te) }}</td>
                  <td class="text-end">{{ formatNumber(o.n) }}</td>
                  <td class="py-1">
                    {{ reasonWords(o.reason, $t, $te) }}
                    <div v-if="o.names.length" class="text-caption text-medium-emphasis">{{ o.names.join(', ') }}{{ o.n > o.names.length ? ', …' : '' }}</div>
                  </td>
                </tr>
              </tbody>
            </v-table>
          </template>
        </template>
      </v-card-text>
    </v-card>

    <!-- ── Bring a fenced export into the books ───────────────────────────────────── -->
    <v-dialog :model-value="!!importOpen" max-width="560" @update:model-value="v => { if (!v) importOpen = null }">
      <v-card v-if="importOpen">
        <v-card-title class="text-wrap">{{ $t('servers.fenced.import.title', { name: nameOf(importOpen) }) }}</v-card-title>
        <v-card-text>
          <p class="text-body-2 mb-2">{{ $t('servers.fenced.import.intro') }}</p>
          <ul class="text-body-2 ps-4">
            <li>{{ $t('servers.fenced.import.kept') }}</li>
            <li>{{ $t('servers.fenced.import.booked') }}</li>
            <li>{{ $t('servers.fenced.import.left') }}</li>
          </ul>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="importOpen = null">{{ $t('common.cancel') }}</v-btn>
          <v-btn color="primary" :loading="importBusy" data-test="fenced-import-confirm" @click="startImport">{{ $t('servers.fenced.import.confirm') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { formatDate, formatDateTime, formatMoney, formatNumber } from 'ui-shared/format'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { useAppStore } from '../../store/app.store'
import LeftOutList from './LeftOutList.vue'
import { introOf, kindWords, outcomeOf, progressLines, reasonWords, saysWhy, sizeWords, tallyLines, type FencedExportRow } from './fenced-exports'

const props = defineProps<{ nodeName: (id: string) => string }>()
const { t, te } = useI18n()
const appStore = useAppStore()
const { showSnackbar } = useSnackbar()
const base = () => `${appStore.orgUrl()}/moves`

const fencedExports = ref<FencedExportRow[]>([])
const nameOf = (ex: FencedExportRow) => ex.nodeName || props.nodeName(ex.nodeId)
const fmtDate = (v?: string | null, day = false) => (v ? (day ? formatDate(v) : formatDateTime(v)) : '—')
const docTypeLabel = (type?: string) => (type && te(`invoicing.docType.${type}`) ? t(`invoicing.docType.${type}`) : (type ?? ''))

/** Which sales each card shows: those that need a person, when there are any, until somebody chooses. */
const shown = reactive<Record<string, 'person' | 'all'>>({})
const forPerson = (ex: FencedExportRow) => ex.legal.filter(l => l.needsPerson)
const shownOf = (ex: FencedExportRow) => (forPerson(ex).length ? (shown[ex.id] ?? 'person') : 'all')
const headersOf = (ex: FencedExportRow) => [
  { title: t('servers.fenced.number'), key: 'number' },
  { title: t('servers.fenced.type'), key: 'type' },
  { title: t('servers.fenced.date'), key: 'issueDate' },
  { title: t('servers.fenced.total'), key: 'total', align: 'end' as const },
  { title: t('servers.fenced.onGlobalLabel'), key: 'onGlobal' },
  ...(ex.import ? [{ title: t('servers.fenced.import.label'), key: 'imported', sortable: false }] : []),
]

let timer: ReturnType<typeof setTimeout> | null = null
async function load() {
  try {
    fencedExports.value = (await httpClient.get(`${base()}/fenced-exports`)).data.exports ?? []
  } catch {
    fencedExports.value = []
  }
  // While an import runs, its outcomes come in: look again until it is done.
  if (timer) clearTimeout(timer)
  timer = fencedExports.value.some(e => e.import && e.import.state !== 'done') ? setTimeout(load, 4000) : null
}
onMounted(load)
// The page reads again after what it did.
defineExpose({ load })
onUnmounted(() => {
  if (timer) clearTimeout(timer)
})

const importOpen = ref<FencedExportRow | null>(null)
const importBusy = ref(false)
async function startImport() {
  if (!importOpen.value) return
  importBusy.value = true
  try {
    fencedExports.value = (await httpClient.post(`${base()}/fenced-exports/${importOpen.value.id}/import`, {})).data.exports ?? fencedExports.value
    importOpen.value = null
    showSnackbar(t('servers.fenced.import.started'), 'success')
    void load()
  } catch (e: any) {
    showSnackbar(e?.response?.data?.message ?? t('common.operationFailed'), 'error')
  } finally {
    importBusy.value = false
  }
}
</script>
