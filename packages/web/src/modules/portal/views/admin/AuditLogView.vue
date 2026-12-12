<template>
  <v-container fluid>
    <h1 class="text-h4 mb-4">{{ $t('admin.auditLog') }}</h1>

    <!-- Filters -->
    <v-card class="mb-4">
      <v-card-text>
        <v-row dense>
          <v-col cols="12" sm="6" md="2">
            <v-select v-model="filters.modules" :label="$t('admin.module')" :items="moduleItems" multiple chips closable-chips density="compact" clearable hide-details />
          </v-col>
          <v-col cols="12" sm="6" md="2">
            <!-- Every kind of object, by app (`audit-type-items.ts`): a document's kind and its draft, with the org's prefix. -->
            <v-autocomplete
              v-model="filters.entityTypes"
              :label="$t('admin.entityType')"
              :items="entityTypeItems"
              multiple
              chips
              closable-chips
              density="compact"
              clearable
              hide-details
              data-testid="audit-entity-types"
            />
          </v-col>
          <v-col cols="12" sm="6" md="2">
            <v-select v-model="filters.actions" :label="$t('admin.action')" :items="actionItems" multiple chips closable-chips density="compact" clearable hide-details />
          </v-col>
          <v-col cols="12" sm="6" md="3">
            <!-- Searched on the server: no second filter here over what it found (an e-mail finds a person whose
                 label is their name), and a chip is the picked person itself, kept while another search runs. -->
            <v-autocomplete
              v-model="filters.users"
              :label="$t('admin.user')"
              :items="userItems"
              item-title="label"
              item-value="id"
              return-object
              no-filter
              multiple
              chips
              closable-chips
              density="compact"
              clearable
              hide-details
              :loading="searchingUsers"
              @update:search="onUserSearch"
            />
          </v-col>
          <v-col cols="12" sm="6" md="3">
            <v-autocomplete
              v-model="filters.entities"
              :label="$t('admin.audit.searchObjects')"
              :items="entityItems"
              item-title="label"
              item-value="id"
              return-object
              no-filter
              multiple
              chips
              closable-chips
              density="compact"
              clearable
              :loading="searchingEntities"
              :disabled="!entitySearchable"
              :hint="entitySearchable ? '' : $t('admin.audit.pickOneType')"
              persistent-hint
              @update:search="onEntitySearch"
            />
          </v-col>
        </v-row>
        <v-row dense class="mt-1">
          <!-- Whole days: From from its 00:00:00.000, To to its 23:59:59.999, in the person's zone. -->
          <v-col cols="12" sm="3" md="2">
            <v-text-field v-model="filters.dateFrom" :label="$t('common.from')" type="date" density="compact" hide-details clearable />
          </v-col>
          <v-col cols="12" sm="3" md="2">
            <v-text-field v-model="filters.dateTo" :label="$t('common.to')" type="date" density="compact" hide-details clearable />
          </v-col>
          <v-col cols="12" sm="6" md="5">
            <v-textarea
              v-model="filters.numbers"
              :label="$t('admin.audit.numbers')"
              :hint="$t('admin.audit.numbersHint')"
              :error-messages="numbersError"
              :counter="AUDIT_SEARCH_MAX_TERMS"
              :counter-value="countTerms"
              rows="1"
              max-rows="6"
              auto-grow
              density="compact"
              clearable
              persistent-hint
              spellcheck="false"
              data-testid="audit-numbers"
              @click:clear="filters.numbers = ''"
            />
          </v-col>
          <v-col cols="12" md="3" class="d-flex align-center justify-end ga-2">
            <v-btn variant="outlined" size="small" @click="resetFilters">{{ $t('common.reset') }}</v-btn>
            <v-btn color="primary" size="small" :disabled="numbersError.length > 0" @click="applyFilters">{{ $t('common.filter') }}</v-btn>
          </v-col>
        </v-row>
      </v-card-text>
    </v-card>

    <!-- Audit Log Table -->
    <v-card>
      <v-card-text>
        <v-data-table-server
          v-model:page="page"
          v-model:items-per-page="itemsPerPage"
          :headers="headers"
          :items="store.auditLogs"
          :items-length="store.total"
          :items-per-page-options="pageSizeOptions"
          :loading="store.loading"
          item-value="_id"
          hover
          show-expand
          @update:options="onUpdateOptions"
        >
          <template #item.timestamp="{ item }">
            <span class="text-caption">{{ formatDateTime(item.timestamp) }}</span>
          </template>
          <!-- FR-29.20: the system's entry (a job, an event) says "System" where a person's name would be. -->
          <template #item.userName="{ item }">
            <span :title="item.system ? item.systemName : undefined">{{ item.system ? $t('admin.systemActor') : item.userName }}</span>
          </template>
          <template #item.action="{ item }">
            <v-chip :color="actionColor(item.action)" size="x-small" label :title="item.action">{{ label('action', item.action) }}</v-chip>
          </template>
          <template #item.module="{ item }">
            <v-chip size="x-small" variant="outlined" :title="item.module">{{ label('module', item.module) }}</v-chip>
          </template>
          <template #item.entityType="{ item }">
            <span class="text-caption" :title="item.entityType">{{ label('entityType', item.entityType) }}</span>
          </template>
          <template #item.entityName="{ item }">
            <router-link v-if="linkOf(item)" :to="linkOf(item)!" class="text-primary text-decoration-none font-weight-medium" @click.stop>
              {{ item.entityName || item.entityId }}
            </router-link>
            <span v-else>{{ item.entityName || item.entityId }}</span>
          </template>
          <template #expanded-row="{ columns, item }">
            <tr>
              <td :colspan="columns.length" class="pa-4">
                <!-- A create: the values the record was made with, Field | Value. -->
                <div v-if="item.action === 'create' && shown(item.changes).length" class="mb-2" data-testid="audit-created-values">
                  <div class="text-subtitle-2 mb-2">{{ $t('admin.audit.createdWith') }}</div>
                  <v-table density="compact">
                    <thead>
                      <tr>
                        <th>{{ $t('admin.field') }}</th>
                        <th>{{ $t('common.value') }}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="(change, i) in shown(item.changes)" :key="i">
                        <td class="font-weight-medium" :title="change.field">{{ label('field', change.field) }}</td>
                        <td class="text-caption" style="max-width:600px;overflow:hidden;text-overflow:ellipsis">{{ formatValue(item, change, change.newValue) }}</td>
                      </tr>
                    </tbody>
                  </v-table>
                </div>
                <div v-else-if="shown(item.changes).length" class="mb-2">
                  <div class="text-subtitle-2 mb-2">{{ $t('admin.changeDetails') }}</div>
                  <v-table density="compact">
                    <thead>
                      <tr>
                        <th>{{ $t('admin.field') }}</th>
                        <th>{{ $t('admin.oldValue') }}</th>
                        <th>{{ $t('admin.newValue') }}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="(change, i) in shown(item.changes)" :key="i">
                        <td class="font-weight-medium" :title="change.field">{{ label('field', change.field) }}</td>
                        <td class="text-error text-caption" style="max-width:300px;overflow:hidden;text-overflow:ellipsis">{{ formatValue(item, change, change.oldValue) }}</td>
                        <td class="text-success text-caption" style="max-width:300px;overflow:hidden;text-overflow:ellipsis">{{ formatValue(item, change, change.newValue) }}</td>
                      </tr>
                    </tbody>
                  </v-table>
                </div>
                <div v-else class="text-medium-emphasis">{{ $t('admin.noChanges') }}</div>
                <!-- Correlated entries (bulk operations) -->
                <div v-if="item.correlationId" class="mt-3">
                  <div class="d-flex align-center mb-2">
                    <span class="text-subtitle-2">{{ $t('admin.audit.relatedEntries') }}</span>
                    <v-btn v-if="!correlatedCache[item.correlationId]" size="x-small" variant="text" color="primary" class="ml-2" :loading="loadingCorrelated[item.correlationId]" @click="fetchCorrelated(item.correlationId)">{{ $t('admin.audit.load') }}</v-btn>
                  </div>
                  <v-table v-if="correlatedCache[item.correlationId]?.length" density="compact">
                    <thead>
                      <tr>
                        <th>{{ $t('common.name') }}</th>
                        <th>{{ $t('admin.action') }}</th>
                        <th>{{ $t('admin.audit.changes') }}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="ce in correlatedCache[item.correlationId]" :key="ce._id">
                        <td>
                          <router-link v-if="linkOf(ce)" :to="linkOf(ce)!" class="text-primary text-decoration-none font-weight-medium">{{ ce.entityName || ce.entityId }}</router-link>
                          <span v-else>{{ ce.entityName || ce.entityId }}</span>
                        </td>
                        <td><v-chip :color="actionColor(ce.action)" size="x-small" label>{{ label('action', ce.action) }}</v-chip></td>
                        <td>
                          <span v-for="(c, ci) in shown(ce.changes).slice(0, 3)" :key="ci" class="text-caption">
                            {{ label('field', c.field) }}: <template v-if="ce.action !== 'create'">{{ formatValue(ce, c, c.oldValue) }} → </template>{{ formatValue(ce, c, c.newValue) }}<br>
                          </span>
                          <span v-if="shown(ce.changes).length > 3" class="text-caption text-medium-emphasis">{{ $t('admin.audit.more', { n: shown(ce.changes).length - 3 }) }}</span>
                        </td>
                      </tr>
                    </tbody>
                  </v-table>
                </div>

                <div class="mt-2 text-caption text-medium-emphasis">
                  {{ $t('admin.entityId') }}: {{ item.entityId }}
                  <span v-if="item.ipAddress"> | IP: {{ item.ipAddress }}</span>
                  <span v-if="item.via" data-test="audit-via"> | {{ t('admin.via.label') }}: {{ viaText(item) }}</span>
                </div>
              </td>
            </tr>
          </template>
        </v-data-table-server>
      </v-card-text>
    </v-card>
  </v-container>
</template>

<script setup lang="ts">
import { formatDateTime as dateTime } from 'ui-shared/format'
import { ref, reactive, computed, onMounted, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAdminStore } from '../../store/admin.store'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { reportError } from 'ui-shared/composables/report-error'
import { sessionViewer } from 'ui-shared/composables/useStorageIdentity'
import { readsDocuments } from 'ui-shared/nav/page-registry'
import { AUDIT_SEARCH_MAX_TERMS, auditSearchTerms } from 'config/audit-search'
import { shownChanges } from 'config/audit-changes'
import { useAppStore } from '../../store/app.store'
import { auditItems, auditLabel, type AuditI18n, type AuditLabelKind } from 'ui-shared/audit/audit-labels'
import { auditValue } from 'ui-shared/audit/audit-values'
import { auditEntryRoute, type AuditEntryRoute, type LinkedEntry } from './audit-links'
import { AUDIT_PAGE_SIZES, auditListQuery, browserTimeZone, copyAuditFilters, emptyAuditFilters, type PickedItem } from './audit-query'
import { auditTypeItems } from './audit-type-items'
import type { AuditTypeOption } from 'config/audit-kinds'

const { t, te } = useI18n()
const router = useRouter()
const store = useAdminStore()
const appStore = useAppStore()

/** The table's page (from 1) and size; the server counts pages from 0 (`auditListQuery`). */
const page = ref(1)
const itemsPerPage = ref(25)
const pageSizeOptions = [...AUDIT_PAGE_SIZES]
const correlatedCache = ref<Record<string, any[]>>({})
const loadingCorrelated = ref<Record<string, boolean>>({})

const filterOptions = reactive({ modules: [] as string[], actions: [] as string[], types: [] as AuditTypeOption[], searchableEntityTypes: [] as string[] })
const filters = reactive(emptyAuditFilters())
/** What Filter last applied: the list keeps showing it while the fields are edited, page after page. */
let applied = emptyAuditFilters()

/** FR-29.22: the object search is offered for one entity type, and only for a type the server can search. */
const entitySearchable = computed(() => filters.entityTypes.length === 1 && filterOptions.searchableEntityTypes.includes(filters.entityTypes[0]!))
const userResults = ref<PickedItem[]>([])
const entityResults = ref<PickedItem[]>([])
const searchingUsers = ref(false)
const searchingEntities = ref(false)

/** What a search found, with what is already picked first: a chip keeps its label while another search runs. */
function withPicked(picked: PickedItem[], found: PickedItem[]): PickedItem[] {
  return [...picked, ...found.filter(f => !picked.some(p => p.id === f.id))]
}
const userItems = computed(() => withPicked(filters.users, userResults.value))
const entityItems = computed(() => withPicked(filters.entities, entityResults.value))
// Records picked for one type are not records of another, and a disabled field's chips cannot be removed: they go.
watch(() => filters.entityTypes.join(','), () => {
  filters.entities = []
  entityResults.value = []
})

/** The trail's raw values in the person's language (`ui-shared/audit/audit-labels`). */
const i18n: AuditI18n = { t: key => t(key), te: key => te(key) }
function label(kind: AuditLabelKind, value: unknown): string {
  return auditLabel(i18n, kind, value)
}
/** One stored change, as the trail sends it. */
interface AuditChangeRow { field: string; oldValue?: unknown; newValue?: unknown }
/** The changes shown: never a row with no field nor a search mirror (`config/audit-changes`), whatever the action. */
function shown(changes: readonly AuditChangeRow[] | null | undefined): AuditChangeRow[] {
  return shownChanges(changes)
}
const moduleItems = computed(() => auditItems(i18n, 'module', filterOptions.modules))
/** Every kind and type the server offers this org, under a header per app. */
const entityTypeItems = computed(() => auditTypeItems(i18n, filterOptions.types))
const actionItems = computed(() => auditItems(i18n, 'action', filterOptions.actions))

const countTerms = (value: unknown) => auditSearchTerms(value).length
const numbersError = computed<string[]>(() => {
  const n = countTerms(filters.numbers)
  return n > AUDIT_SEARCH_MAX_TERMS ? [t('admin.audit.tooManyNumbers', { max: AUDIT_SEARCH_MAX_TERMS, n })] : []
})

// The server orders the trail newest first and sorts by nothing else: no column offers a sort it would not do.
const headers = computed(() => [
  { title: t('admin.timestamp'), key: 'timestamp', width: 160, sortable: false },
  { title: t('admin.user'), key: 'userName', width: 140, sortable: false },
  { title: t('admin.module'), key: 'module', width: 100, sortable: false },
  { title: t('admin.entity'), key: 'entityType', width: 120, sortable: false },
  { title: t('common.name'), key: 'entityName', sortable: false },
  { title: t('admin.action'), key: 'action', width: 120, sortable: false },
])

function orgUrl() { return `/org/${appStore.currentOrg?.id}` }

let userDebounce: ReturnType<typeof setTimeout> | null = null
function onUserSearch(q: string) {
  if (userDebounce) clearTimeout(userDebounce)
  if (!q || q.length < 2) return
  userDebounce = setTimeout(async () => {
    searchingUsers.value = true
    try {
      const { data } = await httpClient.get(`${orgUrl()}/audit-logs/search-users`, { params: { q } })
      userResults.value = data.results || []
    } catch { /* A search helper: the filter stays empty, and the HTTP client says a network failure or a 5xx. */ } finally { searchingUsers.value = false }
  }, 300)
}

let entityDebounce: ReturnType<typeof setTimeout> | null = null
function onEntitySearch(q: string) {
  if (entityDebounce) clearTimeout(entityDebounce)
  if (!q || q.length < 2 || filters.entityTypes.length !== 1) return
  entityDebounce = setTimeout(async () => {
    searchingEntities.value = true
    try {
      const { data } = await httpClient.get(`${orgUrl()}/audit-logs/search-entities`, { params: { entityType: filters.entityTypes[0], q } })
      entityResults.value = data.results || []
    } catch { /* A search helper: the filter stays empty, and the HTTP client says a network failure or a 5xx. */ } finally { searchingEntities.value = false }
  }, 300)
}

/**
 * The page of the trail the table shows. Every page asks the server with the filters applied: until now each asked for
 * the first page, whatever the table showed, so the table never left page 1. The same question twice is asked once.
 */
let lastQuery = ''
function load(force = false) {
  if (!appStore.currentOrg?.id) return
  const query = auditListQuery(applied, page.value, itemsPerPage.value, browserTimeZone())
  const key = JSON.stringify(query)
  if (!force && key === lastQuery) return
  lastQuery = key
  void store.fetchAuditLogs(query)
}

/** The table moved to another page, or shows another number of entries: the same filters. */
function onUpdateOptions(opts: { page: number; itemsPerPage: number }) {
  page.value = opts.page
  itemsPerPage.value = opts.itemsPerPage > 0 ? opts.itemsPerPage : 25
  load()
}

/** Filter: the fields as they are now, from the first page. */
function applyFilters() {
  if (numbersError.value.length) return
  applied = copyAuditFilters(filters)
  page.value = 1
  load(true)
}

function resetFilters() {
  Object.assign(filters, emptyAuditFilters())
  applied = emptyAuditFilters()
  page.value = 1
  load(true)
}

function formatDateTime(date: string) {
  return date ? dateTime(date) : ''
}

/** FR-20.48: where an entry made on the org's own server came from. */
function viaText(item: any): string {
  const via = String(item.via ?? '')
  if (via === 'tunnel') return t('admin.via.tunnel')
  if (via === 'loopback') return t('admin.via.loopback')
  if (via.startsWith('lan:')) return t('admin.via.desktop', { name: item.viaDesktop || via.slice(4) })
  if (via === 'lan') return t('admin.via.lan')
  return via
}

/** A change's value in the person's language: yes/no, a date, a status by its name (`ui-shared/audit/audit-values`). */
function formatValue(entry: { entityType?: string }, change: AuditChangeRow, val: unknown) {
  return auditValue(i18n, val, { entityType: entry.entityType, field: change.field })
}

function actionColor(action: string) {
  const colors: Record<string, string> = {
    create: 'success', update: 'info', delete: 'error',
    send: 'primary', void: 'orange', approve: 'green', reject: 'red',
    post: 'purple', confirm: 'teal', execute: 'indigo',
    record_payment: 'blue', bulk_price_adjust: 'amber',
    calculate: 'cyan', close: 'brown', convert: 'lime',
    complete: 'green', cancel: 'grey', revoke: 'red',
    stage_change: 'blue-grey',
  }
  return colors[action] || 'grey'
}

async function fetchFilterOptions() {
  try {
    const { data } = await httpClient.get(`${orgUrl()}/audit-logs/filters`)
    filterOptions.modules = data.modules || []
    filterOptions.actions = data.actions || []
    filterOptions.types = data.types || []
    filterOptions.searchableEntityTypes = data.searchableEntityTypes || []
  } catch { /* The filters offer nothing; the log itself still loads, and the HTTP client says a network failure or a 5xx. */ }
}

/** Whoever reads the documents opens a back-office cash sale in its form; anyone else on its journal page. */
const viewerReadsDocuments = readsDocuments(sessionViewer())

/** Where an entry's name opens (`audit-links.ts`), or nothing when no page of this app shows it. */
function linkOf(entry: LinkedEntry): AuditEntryRoute | null {
  const to = auditEntryRoute(entry, { orgId: appStore.currentOrg?.id, readsDocuments: viewerReadsDocuments })
  return to && router.hasRoute(to.name) ? to : null
}

async function fetchCorrelated(correlationId: string) {
  if (correlatedCache.value[correlationId]) return
  loadingCorrelated.value[correlationId] = true
  try {
    const { data } = await httpClient.get(`${orgUrl()}/audit-logs/correlation/${correlationId}`)
    correlatedCache.value[correlationId] = (data.entries || []).filter((e: any) => e.action !== 'bulk_price_adjust')
  } catch (e) { reportError(e) } finally {
    loadingCorrelated.value[correlationId] = false
  }
}

onMounted(async () => {
  // The table asks for its first page as it mounts (`update:options`); asking again here is the same question, once.
  load()
  await fetchFilterOptions()
})
</script>
