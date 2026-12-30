<template>
  <v-container fluid>
    <h1 class="text-h4 mb-1">{{ $t('backup.title') }}</h1>
    <!-- Empty until the server has said who is asking: an operator must not read the org admin's line first. -->
    <div class="text-caption text-medium-emphasis mb-4" style="min-height: 1.25rem" data-testid="backup-subtitle">
      <!-- FR-13.26 P2: a role-holder's restore is bounded to the org's data, and the line says what is theirs. -->
      <template v-if="accessKnown">{{ store.canRestore ? $t(store.sysAdmin ? 'backup.subtitle' : 'backup.subtitleRestorer') : $t('backup.subtitleOrgAdmin') }}</template>
    </div>

    <!--
      ⚠ Presentation only. A signed-in user who types this URL gets the screen; the server is
      what refuses the calls. The org's own administrator makes and downloads its backups;
      restoring one takes the server's allow-list, and this banner says so rather than leaving a
      wall of 403s to explain itself.
    -->
    <template v-if="accessKnown && !store.canRestore">
      <v-alert v-if="store.canCreate" type="info" variant="tonal" class="mb-4" density="comfortable" data-testid="backup-org-admin-note">
        <div class="font-weight-medium">{{ $t('backup.orgAdminTitle') }}</div>
        <div v-if="store.createPerDay" class="text-caption mt-1">{{ $t('backup.orgAdminHint', { n: store.createPerDay }) }}</div>
        <div class="text-caption mt-1">
          {{ $t('backup.notSysAdmin') }}
          {{ store.configured ? $t('backup.notListed') : $t('backup.notConfigured') }}
        </div>
      </v-alert>
      <v-alert v-else type="info" variant="tonal" class="mb-4" density="comfortable" data-testid="backup-admin-only">
        {{ $t('backup.adminOnly') }}
      </v-alert>
    </template>

    <v-alert v-if="store.error" type="error" variant="tonal" class="mb-4" closable data-testid="backup-error" @click:close="store.error = ''">
      {{ errorText }}
    </v-alert>

    <!-- #1790: the room for the backups on the shop's own disk, said while there still is some. -->
    <v-alert v-if="room" :type="room.none ? 'error' : 'warning'" variant="tonal" class="mb-4" density="comfortable" data-testid="backup-room">
      <div class="font-weight-medium">{{ room.title }}</div>
      <div class="text-caption mt-1">{{ room.hint }}</div>
    </v-alert>

    <!-- ── Create (FR-13.29) ─────────────────────────────────────────────── -->
    <v-card class="mb-4">
      <v-card-title class="text-subtitle-1">{{ $t('backup.createTitle') }}</v-card-title>
      <v-card-text>
        <v-row dense align="center">
          <!-- What goes in the bundle is a system administrator's choice: an org admin's holds the records. -->
          <v-col v-if="store.sysAdmin" cols="12" sm="4">
            <v-select
              v-model="variant"
              :items="variantItems"
              :label="$t('backup.variant')"
              density="compact"
              hide-details
            />
          </v-col>
          <v-col cols="12" :sm="store.sysAdmin ? 5 : 9" class="text-caption text-medium-emphasis">
            {{ variant === 'full' ? $t('backup.variantFullHint') : $t('backup.variantDataHint') }}
          </v-col>
          <v-col cols="12" sm="3" class="text-sm-right">
            <v-btn color="primary" :loading="creating" :disabled="!store.canCreate" data-testid="backup-create" @click="create">
              {{ $t('backup.createNow') }}
            </v-btn>
          </v-col>
        </v-row>
        <v-progress-linear v-if="creating" :model-value="taskProgress" height="6" class="mt-3" color="primary" />
        <div v-if="taskMessage" class="text-caption mt-1">{{ taskMessage }}</div>
      </v-card-text>
    </v-card>

    <!-- ── History ──────────────────────────────────────────────────────── -->
    <v-card class="mb-4">
      <v-card-title class="text-subtitle-1">{{ $t('backup.runsTitle') }}</v-card-title>
      <v-card-text>
        <v-data-table
          :headers="runHeaders"
          :items="store.runs"
          :loading="store.loading"
          item-value="_id"
          density="compact"
          hover
        >
          <template #item.startedAt="{ item }">
            <span class="text-caption">{{ formatDateTime(item.startedAt) }}</span>
          </template>
          <template #item.status="{ item }">
            <v-chip :color="item.status === 'completed' ? 'success' : item.status === 'failed' ? 'error' : 'warning'" size="x-small" label>
              {{ named('backup.status', item.status) }}
            </v-chip>
            <div v-if="failureText(item, t)" class="text-caption" style="overflow-wrap: anywhere" data-testid="backup-failed-why">{{ failureText(item, t) }}</div>
          </template>
          <template #item.variant="{ item }">
            <v-chip size="x-small" variant="outlined">{{ named('backup.variantName', item.variant || 'data') }}</v-chip>
          </template>
          <template #item.bytes="{ item }">{{ item.bytes ? sizeText(item.bytes + (item.filesBytes || 0)) : '—' }}</template>
          <template #item.destinations="{ item }">
            <!--
              ⚠ An empty list is a POSITIVE statement — this bundle went nowhere and sits on
              the same node-local volume as the live database. It must never render as blank.
            -->
            <template v-if="reached(item).length">
              <v-chip v-for="d in reached(item)" :key="d" color="success" size="x-small" label class="mr-1">{{ d }}</v-chip>
            </template>
            <v-chip v-else-if="item.status === 'completed'" color="warning" size="x-small" label>
              {{ $t('backup.noOffsite') }}
            </v-chip>
          </template>
          <template #item.actions="{ item }">
            <v-btn
              icon="mdi-download" size="x-small" variant="text"
              :disabled="item.artifactPruned || !item.filename"
              @click="store.download(item._id)"
              :title="$t('backup.download')"
            />
            <!-- #1744: a backup with its files is two files, and a restore elsewhere takes both. -->
            <v-btn
              v-if="store.canCreate && store.canRestore && item.filesFilename"
              icon="mdi-folder-download" size="x-small" variant="text"
              :disabled="item.artifactPruned"
              :title="$t('backup.downloadFiles')"
              data-testid="backup-download-files"
              @click="store.download(item._id, true)"
            />
            <v-btn
              icon="mdi-shield-check" size="x-small" variant="text"
              :disabled="item.artifactPruned || !item.filename"
              :title="$t('backup.verify')"
              @click="verify(item)"
            />
            <v-btn
              v-if="store.canRestore"
              icon="mdi-database-import" size="x-small" variant="text"
              :disabled="item.artifactPruned || !item.filename"
              :title="$t('backup.useForRestore')"
              @click="pickRun(item)"
            />
          </template>
        </v-data-table>
      </v-card-text>
    </v-card>

    <!-- ── Restore (FR-13.30–13.36) ─────────────────────────────────────── -->
    <v-card v-if="store.canRestore" class="mb-4" variant="outlined">
      <v-card-title class="text-subtitle-1 d-flex align-center">
        <v-icon icon="mdi-restore-alert" color="error" class="mr-2" />
        {{ $t('backup.restoreTitle') }}
      </v-card-title>
      <v-card-text>
        <v-alert type="warning" variant="tonal" density="compact" class="mb-4">
          {{ $t('backup.restoreWarning') }}
        </v-alert>

        <!-- 1. Source -->
        <div class="text-subtitle-2 mb-2">{{ $t('backup.step1') }}</div>
        <v-row dense align="start">
          <v-col cols="12" sm="6">
            <v-text-field
              :model-value="sourceLabel"
              :label="$t('backup.source')"
              density="compact"
              readonly
              hide-details
            />
          </v-col>
          <v-col cols="12" sm="6">
            <v-file-input
              v-if="store.canUpload"
              v-model="uploadFile"
              :label="$t('backup.uploadBundle')"
              :hint="$t('backup.uploadPairHint')"
              persistent-hint
              density="compact"
              prepend-icon="mdi-upload"
              accept=".zst"
              @update:model-value="onUpload"
            />
            <div v-else class="text-body-2 text-medium-emphasis" data-testid="backup-upload-by-admin">{{ $t('backup.errors.backup_upload_by_admin') }}</div>
          </v-col>
        </v-row>
        <!-- #1812: the way back from an earlier restore: the same steps and warnings as for any backup. -->
        <v-select
          v-if="safetyItems.length"
          v-model="safetyPicked"
          :items="safetyItems"
          :label="$t('backup.safetyPick')"
          :hint="$t('backup.safetyPickHint')"
          persistent-hint
          density="compact"
          class="mt-4"
          data-testid="backup-safety-pick"
          @update:model-value="pickSafety"
        />
        <template v-if="store.uploadPercent !== null">
          <v-progress-linear :model-value="store.uploadPercent" height="6" class="mt-3" color="primary" />
          <div class="text-caption mt-1" data-testid="backup-uploading">{{ $t('backup.uploading', { n: store.uploadPercent }) }}</div>
        </template>
        <v-alert v-if="filesUploaded" type="info" variant="tonal" density="compact" class="mt-3" data-testid="backup-files-uploaded">{{ $t('backup.filesUploaded', { file: filesUploaded }) }}</v-alert>

        <!-- 2. Inspect -->
        <div class="text-subtitle-2 mt-5 mb-2">{{ $t('backup.step2') }}</div>
        <v-btn color="primary" variant="tonal" :loading="store.busy" :disabled="!source" @click="inspect">
          {{ $t('backup.inspect') }}
        </v-btn>
        <span class="text-caption text-medium-emphasis ml-3">{{ $t('backup.inspectHint') }}</span>

        <template v-if="store.inspection">
          <v-alert
            v-for="(w, i) in store.inspection.warnings"
            :key="i" type="warning" variant="tonal" density="compact" class="mt-3"
          >{{ w }}</v-alert>
          <!-- #1411 (mend 4): the people a bundle this server did not make adds; their addresses reach the operator only. -->
          <v-alert
            v-if="store.inspection.admits?.addresses?.length"
            type="warning" variant="tonal" density="compact" class="mt-3" data-testid="restore-admits"
          >{{ $t('backup.admitsPeople', { n: store.inspection.admits.addresses.length }) }}: {{ store.inspection.admits.addresses.join(', ') }}</v-alert>
          <!-- #1411 (mend 5, N6): the live roles a bundle this server did not make holds otherwise: a replace rewrites them. -->
          <v-alert
            v-if="store.inspection.admits?.changedRoles?.length"
            type="warning" variant="tonal" density="compact" class="mt-3" data-testid="restore-changed-roles"
          >{{ $t('backup.admitsChangedRoles', { n: store.inspection.admits.changedRoles.length }) }}: {{ store.inspection.admits.changedRoles.map((r: any) => r.name || r.id).join(', ') }}</v-alert>

          <v-table density="compact" class="mt-3">
            <thead>
              <tr>
                <th>{{ $t('backup.collection') }}</th>
                <th class="text-right">{{ $t('backup.inBundle') }}</th>
                <th class="text-right">{{ $t('backup.inLive') }}</th>
                <th class="text-right">{{ $t('backup.missing') }}</th>
                <th class="text-right">{{ $t('backup.differing') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in store.inspection.collections" :key="c.name">
                <td>{{ c.name }}</td>
                <td class="text-right">{{ c.inBundle }}</td>
                <td class="text-right">{{ c.inLive }}</td>
                <td class="text-right" :class="c.missing ? 'text-warning font-weight-bold' : ''">{{ c.missing }}</td>
                <td class="text-right">{{ c.differing }}</td>
              </tr>
            </tbody>
          </v-table>

          <!-- 3. Mode -->
          <div class="text-subtitle-2 mt-5 mb-2">{{ $t('backup.step3') }}</div>
          <v-radio-group v-model="mode" density="compact" hide-details>
            <v-radio value="merge">
              <template #label>
                <div>
                  <div class="font-weight-medium">{{ $t('backup.modeMerge') }}</div>
                  <div class="text-caption text-medium-emphasis">{{ $t('backup.modeMergeHint') }}</div>
                </div>
              </template>
            </v-radio>
            <v-radio value="replace">
              <template #label>
                <div>
                  <div class="font-weight-medium text-error">{{ $t('backup.modeReplace') }}</div>
                  <div class="text-caption text-medium-emphasis">{{ $t('backup.modeReplaceHint') }}</div>
                </div>
              </template>
            </v-radio>
          </v-radio-group>

          <v-checkbox
            v-if="crossOrg && store.sysAdmin"
            v-model="remap"
            :label="$t('backup.remap')"
            density="compact"
            hide-details
            class="mt-2"
          />
          <div v-if="crossOrg && store.sysAdmin" class="text-caption text-medium-emphasis ml-8">{{ $t('backup.remapHint') }}</div>
          <!-- FR-13.26 P2: a role-holder restores this organization's own backups only; the server refuses the rest. -->
          <v-alert v-if="crossOrg && !store.sysAdmin" type="warning" variant="tonal" density="compact" class="mt-2" data-testid="backup-cross-org-operator">
            {{ $t('backup.crossOrgOperatorOnly') }}
          </v-alert>

          <v-checkbox
            v-model="restoreFiles"
            :label="$t('backup.restoreFiles')"
            density="compact"
            hide-details
            class="mt-2"
          />
          <div class="text-caption text-medium-emphasis ml-8">{{ $t('backup.restoreFilesHint') }}</div>

          <!-- #1773: a backup made before 2026-12-29 holds no cost of an imported sale, and a replace takes it from the live one. -->
          <v-alert
            v-if="mode === 'replace' && store.inspection.costsLacking"
            type="warning" variant="tonal" density="compact" class="mt-3" data-testid="restore-costs-lacking"
          >{{ $t('backup.costsLacking', { n: store.inspection.costsLacking }) }}</v-alert>

          <v-text-field
            v-if="mode === 'replace'"
            v-model="confirmSlug"
            :label="$t('backup.confirmSlug')"
            :placeholder="orgSlug"
            density="compact"
            class="mt-3"
            style="max-width:420px"
            hide-details
          />

          <!-- #1744: a restore stops nobody, and takes what they write meanwhile. -->
          <v-alert type="warning" variant="tonal" density="compact" class="mt-4" data-testid="restore-nobody-works">{{ $t('backup.nobodyWorks') }}</v-alert>

          <div class="mt-4">
            <v-btn
              :color="mode === 'replace' ? 'error' : 'primary'"
              :loading="store.busy"
              :disabled="mode === 'replace' && confirmSlug !== orgSlug"
              @click="apply"
            >
              {{ mode === 'replace' ? $t('backup.applyReplace') : $t('backup.applyMerge') }}
            </v-btn>
            <span class="text-caption text-medium-emphasis ml-3">{{ $t('backup.safetyNote') }}</span>
          </div>
        </template>

        <!-- #1729: a long inspection or restore says that it goes on, and that a cut connection did not end it. Under the button that began it. -->
        <v-alert v-if="store.working" type="info" variant="tonal" class="mt-4" density="comfortable" data-testid="backup-working">
          <div class="font-weight-medium">{{ $t(store.working === 'inspect' ? 'backup.workingInspect' : 'backup.workingRestore') }}</div>
          <div v-if="store.ahead" data-testid="backup-working-ahead">{{ $t('backup.workingAhead', { n: store.ahead }, store.ahead) }}</div>
          <div class="text-caption mt-1">
            {{ !store.cutOff ? $t('backup.workingHint') : store.cutOff.startedAt ? $t('backup.cutOffSince', { at: formatDateTime(store.cutOff.startedAt) }) : $t('backup.cutOff') }}
          </div>
          <v-progress-linear indeterminate height="4" class="mt-2" color="primary" />
        </v-alert>
      </v-card-text>
    </v-card>

    <!-- ── The report of the last restore ───────────────────────────────── -->
    <v-card v-if="store.lastRestore" class="mb-4">
      <v-card-title class="text-subtitle-1">{{ $t('backup.reportTitle') }}</v-card-title>
      <v-card-text>
        <div class="mb-2">
          <v-chip :color="store.lastRestore.status === 'completed' ? 'success' : 'error'" size="small" label>
            {{ store.lastRestore.mode }} · {{ named('backup.status', store.lastRestore.status) }}
          </v-chip>
          <span class="ml-3">{{ $t('backup.inserted') }}: {{ store.lastRestore.documentsInserted }}</span>
          <span class="ml-3">{{ $t('backup.deleted') }}: {{ store.lastRestore.documentsDeleted }}</span>
        </div>

        <!-- FR-13.35: every clamp, and by how much — a fiscal defect that did not happen. -->
        <v-alert v-if="store.lastRestore.sequenceClamps?.length" type="info" variant="tonal" density="compact" class="mb-2">
          <div class="font-weight-medium">{{ $t('backup.clampsTitle') }}</div>
          <div v-for="c in store.lastRestore.sequenceClamps" :key="`${c.prefix}-${c.year}`" class="text-caption">
            {{ c.prefix }} {{ c.year }}: {{ $t('backup.clampLine', { live: c.live, bundle: c.bundle, kept: c.kept }) }}
          </div>
        </v-alert>

        <!-- FR-13.37: say plainly that a data-only restore did not bring the documents back. -->
        <v-alert v-if="store.lastRestore.danglingFileCount" type="warning" variant="tonal" density="compact" class="mb-2">
          {{ $t('backup.dangling', { n: store.lastRestore.danglingFileCount }) }}
          <div class="text-caption mt-1">{{ (store.lastRestore.danglingFiles || []).slice(0, 10).join(', ') }}</div>
        </v-alert>

        <v-alert v-if="store.lastRestore.filesCut != null" type="error" variant="tonal" density="compact" class="mb-2" data-testid="restore-files-cut">
          {{ $t('backup.filesCut', { n: store.lastRestore.filesCut }) }}
        </v-alert>

        <!-- #1812: the rows are the backup's by now, and a document whose file did not come opens what was here before. -->
        <v-alert v-if="store.lastRestore.filesStopped" type="error" variant="tonal" density="compact" class="mb-2" data-testid="restore-files-stopped">
          {{ store.lastRestore.filesStopped.done ? $t('backup.filesStopped', { done: store.lastRestore.filesStopped.done, of: store.lastRestore.filesStopped.of ?? '?' }) : $t('backup.filesNone') }}
        </v-alert>
        <v-alert v-if="store.lastRestore.filesDamaged" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="restore-files-damaged">
          {{ $t('backup.filesDamaged', { n: store.lastRestore.filesDamaged }) }}
          <div class="text-caption mt-1" style="overflow-wrap: anywhere">{{ (store.lastRestore.filesDamagedNames || []).slice(0, 10).join(', ') }}</div>
        </v-alert>

        <!-- #1804: what stayed, what has another name now, and what a replace took and keeps. -->
        <template v-for="told in (['filesLeft', 'filesOwnName', 'filesReplaced'] as const)" :key="told">
          <v-alert v-if="store.lastRestore[told]" type="info" variant="tonal" density="compact" class="mb-2" :data-testid="`restore-${told}`">
            {{ $t(`backup.${told}`, { n: store.lastRestore[told] }) }}
          </v-alert>
        </template>

        <v-alert v-for="(w, i) in store.lastRestore.warnings" :key="i" type="warning" variant="tonal" density="compact" class="mb-2">
          {{ w }}
        </v-alert>

        <div v-if="store.lastRestore.safetyFilename" class="text-caption text-medium-emphasis">
          {{ $t('backup.safetyTaken') }}: {{ store.lastRestore.safetyFilename }}
        </div>
      </v-card-text>
    </v-card>

    <!-- ── Restore history ──────────────────────────────────────────────── -->
    <v-card v-if="store.canRestore">
      <v-card-title class="text-subtitle-1">{{ $t('backup.restoresTitle') }}</v-card-title>
      <v-card-text>
        <v-data-table
          :headers="restoreHeaders"
          :items="store.restores"
          item-value="_id"
          density="compact"
          hover
        >
          <template #item.startedAt="{ item }">
            <span class="text-caption">{{ formatDateTime(item.startedAt) }}</span>
          </template>
          <template #item.mode="{ item }">
            <v-chip :color="item.mode === 'replace' ? 'error' : item.mode === 'merge' ? 'warning' : 'default'" size="x-small" label>
              {{ item.mode }}
            </v-chip>
          </template>
          <template #item.status="{ item }">
            <v-chip :color="statusColor(item.status)" size="x-small" label>{{ named('backup.status', item.status) }}</v-chip>
            <!-- #1729: what to do about a half-written one, said here too: the page that followed it may be gone. -->
            <div v-if="adviceInHistory(item, store.restores)" class="text-caption" style="overflow-wrap: anywhere">
              {{ $t(`backup.errors.${adviceInHistory(item, store.restores)}`, { file: item.safetyFilename }) }}
            </div>
          </template>
        </v-data-table>
      </v-card-text>
    </v-card>
  </v-container>
</template>

<script setup lang="ts">
import { formatDateTime as dateTime } from 'ui-shared/format'
/**
 * FR-13.27 (#24) — `admin/backup`, beside `admin/audit-log` and deliberately NOT under
 * `settings/`: that group is the org owner's self-service area, and restoring is not
 * self-service.
 *
 * The screen is one flow, top to bottom, because the FR's ordering is a safety property and
 * not a layout preference: pick a source → Inspect (which writes nothing) → read the diff →
 * only then choose a writing mode. The apply button does not exist until an Inspect result
 * does, and Replace stays disabled until the org's slug has been typed.
 *
 * Two readers. The org's own administrator makes a backup, sees the list, verifies and
 * downloads; a system administrator also picks what goes in one, and restores.
 */
import { ref, computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useBackupStore } from '../../store/backup.store'
import { adviceInHistory } from '../../store/restore-follow'
import { useAppStore } from '../../store/app.store'
import { backupTaskMessage } from './backup-task-message'
import { failureText, roomLine, roomNumbers, sizeText } from './backup-room-line'

const store = useBackupStore()
const appStore = useAppStore()
const { t, te } = useI18n()

/** False until `/access` has answered: nothing about WHO is reading shows before then. */
const accessKnown = ref(false)

/** A server word (a status, a variant) in the reader's language, or the word itself where there is none. */
const named = (group: string, word: string) => (te(`${group}.${word}`) ? t(`${group}.${word}`) : word)

/** #1790: what there is to say of the room for the backups on the shop's own disk. */
const room = computed(() => (store.room ? roomLine(store.room, t) : null))

/** A refusal the server gave a `code` reads in the reader's language; any other is the server's own sentence. */
const errorText = computed(() => {
  const key = `backup.errors.${store.errorCode}`
  if (!store.errorCode || !te(key)) return store.error
  return t(key, { n: store.errorCode === 'backup_upload_too_large' ? sizeText(store.uploadMaxBytes) : store.createPerDay ?? '', ...roomNumbers(store.errorRoom), file: store.stopped?.safetyFilename ?? '' })
})

const variant = ref<'data' | 'full'>('data')
const creating = ref(false)
const taskProgress = ref(0)
const taskMessage = ref('')

const source = ref<{ type: string; runId?: string; path?: string } | null>(null)
const sourceLabel = ref('')
const uploadFile = ref<any>(null)
/** #1744: the files bundle uploaded beside a backup: it is no backup to choose, the server finds it by its name. */
const filesUploaded = ref('')
const safetyPicked = ref<string | null>(null)
const mode = ref<'merge' | 'replace'>('merge')
const remap = ref(false)
const restoreFiles = ref(false)
const confirmSlug = ref('')

const orgSlug = computed(() => (appStore.currentOrg as any)?.slug || '')
const crossOrg = computed(() =>
  !!store.inspection && String(store.inspection.manifestOrgId || '') !== String(appStore.currentOrg?.id || ''))

const variantItems = computed(() => [
  { title: named('backup.variantName', 'data'), value: 'data' },
  { title: named('backup.variantName', 'full'), value: 'full' },
])

const safetyItems = computed(() => store.safetyCopies.map(c => ({
  title: t(c.files ? 'backup.safetyItemFiles' : 'backup.safetyItem', { at: formatDateTime(c.at), mode: t(c.mode === 'replace' ? 'backup.modeReplace' : 'backup.modeMerge') }),
  value: c.filename,
})))

const runHeaders = computed(() => [
  { title: t('backup.col.started'), key: 'startedAt' },
  { title: t('backup.col.date'), key: 'date' },
  { title: t('backup.col.status'), key: 'status' },
  { title: t('backup.col.variant'), key: 'variant' },
  { title: t('backup.col.documents'), key: 'documentCount', align: 'end' as const },
  { title: t('backup.col.size'), key: 'bytes', align: 'end' as const },
  { title: t('backup.col.offsite'), key: 'destinations', sortable: false },
  { title: '', key: 'actions', sortable: false },
])

const restoreHeaders = computed(() => [
  { title: t('backup.col.started'), key: 'startedAt' },
  { title: t('backup.col.mode'), key: 'mode' },
  { title: t('backup.col.status'), key: 'status' },
  { title: t('backup.col.by'), key: 'actorEmail' },
  { title: t('backup.col.bundle'), key: 'bundleDate' },
  { title: t('backup.inserted'), key: 'documentsInserted', align: 'end' as const },
  { title: t('backup.deleted'), key: 'documentsDeleted', align: 'end' as const },
])

const reached = (run: any) =>
  (run.destinations || []).filter((d: any) => d.status === 'reached').map((d: any) => d.name)

const statusColor = (s: string) =>
  s === 'completed' ? 'success' : s === 'rolled_back' || s === 'incomplete' ? 'warning' : s === 'failed' || s === 'stopped' ? 'error' : 'info'

function formatDateTime(v: string): string {
  if (!v) return ''
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? String(v) : dateTime(d)
}

/**
 * Poll the `BackgroundTask` a create dispatched (FR-13.29).
 *
 * ⚠ The request returns a task id, never the bundle: at year-10 volumes the build outlives
 * the ingress proxy timeout, which is the lesson the Files app's OCR sidecar already paid for.
 *
 * The line under the bar is the task's stage in this page's language (`backupTaskMessage`,
 * #772): the task's log lines are the server's own English.
 */
async function create() {
  creating.value = true
  taskProgress.value = 0
  taskMessage.value = ''
  const started = await store.createArchive(variant.value)
  if (!started?.taskId) { creating.value = false; return }

  const poll = async () => {
    try {
      const task = await store.taskStatus(started.taskId)
      taskProgress.value = task.progress || 0
      taskMessage.value = backupTaskMessage(task, t, te)
      if (task.status === 'completed' || task.status === 'failed') {
        creating.value = false
        await store.listArchives()
        if (task.status === 'failed') {
          // The run says why in the reader's language where it can (#1790).
          const run = store.runs[0]
          store.error = (run?.reasonCode && failureText(run, t)) || task.error || t('backup.createFailed')
        }
        return
      }
    } catch {
      creating.value = false
      return
    }
    setTimeout(poll, 1500)
  }
  setTimeout(poll, 1000)
}

async function verify(run: any) {
  const res = await store.verifyArchive(run._id)
  if (res) {
    // The problems are the server's own sentences about the bundle; the page's words are the catalogue's.
    taskMessage.value = res.ok
      ? t('backup.verifyOk', { file: run.filename, n: res.documentCount })
      : `${run.filename}: ${res.problems.join('; ')}`
  }
}

function pickRun(run: any) {
  source.value = { type: 'run', runId: run._id }
  sourceLabel.value = run.filename
  safetyPicked.value = null
  store.inspection = null
}

/** Its files are half of what it is for, so they are chosen with it, where it has some. */
function pickSafety(filename: string) {
  const copy = store.safetyCopies.find(c => c.filename === filename)
  if (!copy) return
  source.value = { type: 'path', path: copy.path }
  sourceLabel.value = copy.filename
  restoreFiles.value = copy.files
  store.inspection = null
}

async function onUpload(f: any) {
  const file = Array.isArray(f) ? f[0] : f
  if (!file) return
  const res = await store.uploadBundle(file)
  if (res?.path && /\.files\.ndjson\.zst$/.test(res.filename)) {
    filesUploaded.value = res.filename
    restoreFiles.value = true
  } else if (res?.path) {
    source.value = { type: 'upload', path: res.path }
    sourceLabel.value = res.filename
    safetyPicked.value = null
    store.inspection = null
  }
}

async function inspect() {
  if (source.value) await store.inspect(source.value)
}

async function apply() {
  if (!source.value) return
  await store.restoreArchive({
    source: source.value,
    mode: mode.value,
    remap: remap.value,
    confirmSlug: confirmSlug.value,
    restoreFiles: restoreFiles.value,
  })
  confirmSlug.value = ''
}

onMounted(async () => {
  await store.checkAccess()
  accessKnown.value = true
  await store.listArchives()
  await store.listRestores()
  await store.listSafetyCopies()
})
</script>
