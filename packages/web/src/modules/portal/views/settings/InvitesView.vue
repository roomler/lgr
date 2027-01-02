<template>
  <v-container>
    <v-row>
      <v-col>
        <div class="d-flex align-center mb-4">
          <h1 class="text-h5">Invites</h1>
          <v-spacer />
          <v-btn color="primary" @click="openCreate">
            <v-icon start>mdi-plus</v-icon>
            Create Invite
          </v-btn>
        </div>

        <v-data-table-server
          :headers="headers"
          :items="rows"
          :items-length="pagination.total"
          :loading="loading"
          :page="pagination.page + 1"
          :items-per-page="pagination.size"
          @update:options="onUpdateOptions"
          :item-value="viaCloud ? 'id' : '_id'"
          density="comfortable"
        >
          <!-- FR-20 B29: a linked server's rows (`rowView`): the role, who asked, and the state with its lines. -->
          <template #item.role="{ item }">{{ item.view.role }}</template>
          <template #item.invitedBy="{ item }">{{ item.view.by }}</template>
          <template #item.state="{ item }">
            <v-chip :color="item.view.color" size="small" variant="tonal" data-testid="invite-state">{{ $t(item.view.stateKey) }}</v-chip>
            <div v-for="line in item.view.details" :key="line.key" class="text-caption">{{ $t(line.key, line.params ?? {}) }}</div>
            <v-btn
              v-if="item.view.link"
              size="x-small"
              variant="text"
              prepend-icon="mdi-content-copy"
              :title="item.view.link"
              data-testid="invite-copy-link"
              @click="copyText(item.view.link)"
            >
              {{ $t('settings.inviteResult.copy') }}
            </v-btn>
          </template>
          <template #item.code="{ item }">
            <code>{{ item.code }}</code>
            <v-btn icon size="x-small" variant="text" @click="copyLink(item.code)">
              <v-icon size="small">mdi-content-copy</v-icon>
            </v-btn>
          </template>
          <template #item.status="{ item }">
            <v-chip :color="statusColor(item.status)" size="small" variant="tonal">
              {{ item.status }}
            </v-chip>
          </template>
          <template #item.target="{ item }">
            {{ item.targetEmail || 'Anyone' }}
          </template>
          <template #item.usage="{ item }">
            {{ item.useCount }} / {{ item.maxUses || '∞' }}
          </template>
          <template #item.createdAt="{ item }">
            {{ formatDate(item.createdAt) }}
          </template>
          <template #item.actions="{ item }">
            <!-- FR-20 B29: a linked server's invitation is withdrawn after asking (`canWithdraw`). -->
            <v-btn
              v-if="viaCloud && canWithdraw(item)"
              icon
              size="small"
              variant="text"
              color="error"
              :title="$t('settings.inviteResult.withdraw')"
              data-testid="invite-withdraw"
              @click="withdraw(item)"
            >
              <v-icon>mdi-close-circle-outline</v-icon>
            </v-btn>
            <v-btn
              v-else-if="!viaCloud && item.status === 'active'"
              icon
              size="small"
              variant="text"
              color="error"
              @click="handleRevoke(item._id)"
            >
              <v-icon>mdi-close-circle-outline</v-icon>
            </v-btn>
          </template>
        </v-data-table-server>
      </v-col>
    </v-row>

    <!-- Create Dialog -->
    <v-dialog v-model="showCreateDialog" max-width="480">
      <v-card>
        <v-card-title>Create Invite</v-card-title>
        <v-card-text>
          <v-radio-group v-model="createMode" inline class="mb-4">
            <v-radio label="Shareable Link" value="link" />
            <v-radio label="Email Invite" value="email" />
          </v-radio-group>

          <template v-if="createMode === 'email'">
            <v-text-field
              v-model="createForm.targetEmail"
              label="Target Email"
              type="email"
              variant="outlined"
              density="compact"
            />
          </template>
          <template v-else>
            <DecimalField
              v-model="createForm.maxUses"
              label="Max Uses (empty = unlimited)"
              blank
              variant="outlined"
              density="compact"
              class="mb-2"
            />
          </template>

          <DecimalField
            v-model="createForm.expiresInHours"
            label="Expires In (hours, empty = never)"
            blank
            variant="outlined"
            density="compact"
            class="mb-2"
          />
          <!-- FR-27 P3-3 (#529): a role of the org, the org's default first. The legacy role list is gone: the API refuses it. -->
          <v-select
            v-model="createForm.assignRoleId"
            :label="$t('access.ui.role')"
            :items="orgRoles.map(r => ({ title: r.name, value: r.id }))"
            item-title="title"
            item-value="value"
            variant="outlined"
            density="compact"
            data-testid="invite-role-select"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="showCreateDialog = false">Cancel</v-btn>
          <v-btn
            color="primary"
            :loading="creating"
            :disabled="createMode === 'email' && !createForm.targetEmail.trim()"
            @click="handleCreate"
          >
            Create
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- FR-20 B29: a linked server's invitation names one address, is used once and is accepted on lgrai.app. -->
    <LinkedInviteDialog v-model="linkedInvite" :roles="orgRoles" :default-role-id="defaultRoleId" @done="onLinkedInvite" />

    <InviteResultDialog :result="inviteResult" :outcome="inviteOutcome" @close="inviteResult = null; inviteOutcome = null" />

    <v-snackbar v-model="copySnackbar" :timeout="2000" color="success">
      {{ viaCloud ? $t('settings.inviteResult.copied') : 'Invite link copied to clipboard!' }}
    </v-snackbar>
  </v-container>
</template>

<script setup lang="ts">
import { formatDate } from 'ui-shared/format'
import { ref, reactive, computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useInviteStore } from '../../store/invite.store'
import { useAppStore } from '../../store/app.store'
import { usePaginatedTable } from 'ui-shared/composables/usePaginatedTable'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import InviteResultDialog, { type InviteResult } from './InviteResultDialog.vue'
import LinkedInviteDialog from './LinkedInviteDialog.vue'
import { inviteErrorText } from './invite-errors'
import { askConfirm } from 'ui-shared/composables/confirm'
import DecimalField from 'ui-shared/components/DecimalField.vue'
import { useFigures } from 'ui-shared/composables/typed-figures'
import {
  canWithdraw, inviteDialogOf, LINKED_COLUMNS, rowView, viaCloudOf, withdrawQuestion, withdrawRefusalKey, withRow,
  type InviteOutcome, type ListedInvite,
} from './invite-admin-view'

const inviteStore = useInviteStore()
const appStore = useAppStore()
const { t } = useI18n()
const { figuresRead } = useFigures()
const { showError } = useSnackbar()
const creating = ref(false)
/** #510: what became of the invitation just made: its link, and whether the email went out. */
const inviteResult = ref<InviteResult | null>(null)
/** FR-20 B29: what became of one a linked server sent: recorded, or waiting on this server. */
const inviteOutcome = ref<InviteOutcome | null>(null)

/** FR-20 B29: the list says that people of this organisation come through lgrai.app (a linked server). */
const viaCloud = ref(false)
const { items, loading, pagination, fetchItems, onUpdateOptions } = usePaginatedTable({
  url: computed(() => `${appStore.orgUrl()}/invite`),
  entityKey: 'invites',
  // FR-31.18: the page, its size and the sort in the address.
  urlSync: true,
  onAnswer: data => { viaCloud.value = viaCloudOf(data) },
})
const showCreateDialog = ref(false)
const linkedInvite = ref(false)
function openCreate() {
  if (inviteDialogOf(viaCloud.value) === 'linkedInvite') linkedInvite.value = true
  else showCreateDialog.value = true
}
async function onLinkedInvite(outcome: InviteOutcome) {
  inviteOutcome.value = outcome
  await fetchItems()
}
const copySnackbar = ref(false)
const createMode = ref('link')

const createForm = reactive({
  targetEmail: '',
  maxUses: null as number | null,
  expiresInHours: null as number | null,
  assignRoleId: '',
})

/** FR-27.4: the org's roles. None (no right to read them): the invite takes the org's default role. */
const orgRoles = ref<any[]>([])
const defaultRoleId = ref('')
async function fetchRoles() {
  try {
    const { data } = await httpClient.get(`${appStore.orgUrl()}/roles`)
    orgRoles.value = data.roles || []
    defaultRoleId.value = data.defaultRoleId || orgRoles.value.find(r => r.templateKey === 'member')?.id || ''
    createForm.assignRoleId = defaultRoleId.value
  } catch {
    orgRoles.value = []
  }
}
onMounted(fetchRoles)

const linkHeaders = [
  { title: 'Code', key: 'code', sortable: false },
  { title: 'Status', key: 'status' },
  { title: 'Target', key: 'target', sortable: false },
  { title: 'Usage', key: 'usage', sortable: false },
  { title: 'Created', key: 'createdAt' },
  { title: '', key: 'actions', sortable: false, width: 50 },
]
/** FR-20 B29: a linked server's columns, else the page's own. */
const headers = computed(() => (viaCloud.value
  ? LINKED_COLUMNS.map(c => ({ title: c.titleKey ? t(c.titleKey) : '', key: c.key, sortable: false }))
  : linkHeaders))
/** A linked server's rows carry what the list shows of them (`view`); the page's own rows are as they come. */
const rows = computed(() => (viaCloud.value ? items.value.map(item => ({ ...item, view: rowView(item, formatDate) })) : items.value))

function statusColor(status: string) {
  const map: Record<string, string> = { active: 'success', revoked: 'error', exhausted: 'warning', expired: 'grey' }
  return map[status] || 'grey'
}

function copyLink(code: string) {
  const url = `${window.location.origin}/invite/${code}`
  navigator.clipboard.writeText(url)
  copySnackbar.value = true
}

/** A linked server's link is lgrai.app's, whole. */
async function copyText(url: string) {
  try {
    await navigator.clipboard.writeText(url)
    copySnackbar.value = true
  } catch { /* the button's title shows the link; the administrator copies it by hand */ }
}

async function handleCreate() {
  if (!figuresRead()) return
  // FR-27 P3-3 (#529): the role by its id only. None chosen is the org's default role, the server's to choose.
  const params: any = createForm.assignRoleId ? { assignRoleId: createForm.assignRoleId } : {}
  if (createMode.value === 'email') {
    params.targetEmail = createForm.targetEmail.trim()
  } else if (createForm.maxUses) {
    params.maxUses = createForm.maxUses
  }
  if (createForm.expiresInHours) {
    params.expiresInHours = createForm.expiresInHours
  }
  creating.value = true
  try {
    const data = await inviteStore.createInvite(params)
    showCreateDialog.value = false
    createForm.targetEmail = ''
    createForm.maxUses = null
    createForm.expiresInHours = null
    createForm.assignRoleId = defaultRoleId.value
    inviteResult.value = { link: data.link, targetEmail: data.invite?.targetEmail, email: data.email }
    await fetchItems()
  } catch (e: any) {
    // #510: a refused invitation used to leave the dialog open with no word of why.
    showError(inviteErrorText(e, t))
  } finally {
    creating.value = false
  }
}

async function handleRevoke(id: string) {
  await inviteStore.revokeInvite(id)
  await fetchItems()
}

/**
 * FR-20 B29: withdraw a linked server's invitation, after asking. 200: the row shows its new state from the answer.
 * Refused: nothing was changed; its words, and the list read again, since the invitation may have moved on meanwhile.
 */
async function withdraw(row: ListedInvite) {
  const q = withdrawQuestion(row)
  if (!(await askConfirm({ text: t(q.textKey, q.params), confirm: t(q.confirmKey), danger: true }))) return
  try {
    const data = await inviteStore.revokeInvite(row.id)
    items.value = withRow(items.value, data)
  } catch (e) {
    showError(t(withdrawRefusalKey(e)))
    await fetchItems()
  }
}
</script>
