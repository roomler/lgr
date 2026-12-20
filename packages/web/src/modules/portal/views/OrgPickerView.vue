<template>
  <v-card elevation="8">
    <v-card-title class="text-h5 text-center pt-6">{{ $t('orgPicker.title') }}</v-card-title>
    <v-card-subtitle class="text-center pb-2">{{ $t('orgPicker.subtitle') }}</v-card-subtitle>
    <v-card-text class="px-6">
      <div v-if="loading" class="d-flex justify-center py-6">
        <v-progress-circular indeterminate color="primary" />
      </div>

      <template v-else>
        <v-list v-if="pickerShows(orgs) === 'list'" lines="two" class="py-0" data-testid="org-picker-list">
          <!-- FR-20 B29: a membership its server keeps is shown, never entered: the person signs in at that server. -->
          <v-list-item
            v-for="o in orgs"
            :key="o.orgId"
            :active="o.current"
            color="primary"
            rounded="lg"
            class="mb-1"
            :disabled="!!busy"
            :link="!keptOnServer(o)"
            :data-kept="keptOnServer(o) || undefined"
            data-testid="org-picker-org"
            @click="choose(o)"
          >
            <template #prepend>
              <span class="org-initials mr-4">{{ initials(o.name) }}</span>
            </template>
            <v-list-item-title class="font-weight-medium">
              {{ o.name }}
              <EnvBadge :environment="o.environment" class="ml-2" />
            </v-list-item-title>
            <v-list-item-subtitle v-if="keptOnServer(o)">{{ o.slug }} · {{ $t('orgPicker.keptOnServer') }}</v-list-item-subtitle>
            <v-list-item-subtitle v-else>{{ o.slug }} · {{ roleLabel(o.role) }}</v-list-item-subtitle>
            <template #append>
              <v-btn
                v-if="keptOnServer(o)"
                size="small"
                variant="tonal"
                :to="{ name: 'account' }"
                data-testid="org-picker-local-credentials"
                @click.stop
              >
                {{ $t('orgPicker.localCredentials') }}
              </v-btn>
              <v-progress-circular v-else-if="busy === o.orgId" indeterminate size="20" width="2" />
              <v-chip v-else-if="o.current" size="small" color="primary" variant="tonal">{{ $t('orgPicker.current') }}</v-chip>
              <v-icon v-else>mdi-chevron-right</v-icon>
            </template>
          </v-list-item>
        </v-list>
        <v-alert v-else type="info" variant="tonal" density="compact" class="mb-2">{{ $t('orgPicker.none') }}</v-alert>

        <template v-if="invitations.length">
          <div class="text-overline mt-4">{{ $t('orgSwitcher.invitations') }}</div>
          <v-list lines="two" class="py-0">
            <v-list-item v-for="i in invitations" :key="invitationKey(i)" rounded="lg" :disabled="!!busy && busy !== invitationKey(i)">
              <template #prepend>
                <span class="org-initials org-initials--invite mr-4">
                  <v-icon v-if="i.confirmAddress" size="small">mdi-email-outline</v-icon>
                  <template v-else>{{ initials(i.name ?? '') }}</template>
                </span>
              </template>
              <!-- #1411 (mend 5, N3): to an address nothing proved, only that an invitation waits; its mail names the org and role. -->
              <v-list-item-title v-if="i.confirmAddress" class="font-weight-medium" data-testid="org-picker-waiting-invite">{{ $t('orgSwitcher.inviteWaiting') }}</v-list-item-title>
              <v-list-item-title v-else class="font-weight-medium">{{ i.name }}</v-list-item-title>
              <v-list-item-subtitle v-if="!i.confirmAddress">{{ roleLabel(i.role ?? '') }}</v-list-item-subtitle>
              <!-- #1411 (mend 3): the address is not proven yet; the invitation page mails a code to it before it accepts.
                   Mend 4: listed without its code, so it is opened from the mail to the address, mailed again on request. -->
              <v-list-item-subtitle v-if="i.confirmAddress" class="text-warning" data-testid="org-picker-confirm-address">
                {{ $t(mailed.has(invitationKey(i)) ? 'orgSwitcher.inviteMailed' : 'orgSwitcher.confirmAddress') }}
              </v-list-item-subtitle>
              <template #append>
                <v-btn
                  v-if="i.confirmAddress"
                  color="primary"
                  variant="tonal"
                  size="small"
                  :loading="busy === invitationKey(i)"
                  :disabled="mailed.has(invitationKey(i))"
                  data-testid="org-picker-mail-invite"
                  @click="mailIt(i)"
                >
                  {{ $t('orgSwitcher.mailInvite') }}
                </v-btn>
                <v-btn v-else color="primary" variant="tonal" size="small" :loading="busy === invitationKey(i)" @click="join(i)">
                  {{ $t('orgSwitcher.join') }}
                </v-btn>
              </template>
            </v-list-item>
          </v-list>
        </template>

        <v-alert v-if="accepted" type="info" density="compact" variant="tonal" class="mt-4" data-testid="org-picker-accepted">
          <div class="font-weight-medium">{{ $t('invite.join.acceptedTitle') }}: {{ accepted }}</div>
          {{ $t('invite.join.accepted') }}
        </v-alert>
        <v-alert v-if="error" type="error" density="compact" variant="tonal" class="mt-4">
          {{ error }}
          <div v-if="errorCode === 'own_password_required' && canOpenAccount" class="mt-1">
            <router-link :to="{ name: 'account' }">{{ $t('identity.toAccount') }}</router-link>
          </div>
          <div v-else-if="errorCode === 'own_password_required'" class="mt-1">
            <router-link :to="{ name: 'auth.forgot-password' }">{{ $t('auth.forgotPassword') }}</router-link>
          </div>
        </v-alert>
      </template>
    </v-card-text>

    <v-divider class="mx-6" />
    <v-card-actions class="px-6 py-4">
      <v-btn variant="text" prepend-icon="mdi-plus" :disabled="!!busy || loading" @click="newOrgOpen = true">
        {{ $t('orgSwitcher.newOrg') }}
      </v-btn>
      <v-spacer />
      <v-btn variant="text" prepend-icon="mdi-logout" :disabled="!!busy" @click="signOut">{{ $t('auth.logout') }}</v-btn>
    </v-card-actions>

    <NewOrgDialog v-model="newOrgOpen" @entered="enterApps()" />
  </v-card>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import NewOrgDialog from 'ui-shell/components/NewOrgDialog'
import EnvBadge from 'ui-shell/components/EnvBadge'
import {
  acceptInvite,
  fetchMyOrgs,
  invitationKey,
  isPendingJoin,
  mailInvitation,
  refusalCode,
  switchOrg,
  type Invitation,
  type OrgChoice,
} from 'ui-shared/session/useOrgSession'
import { hasOrgSession } from 'ui-shared/session/session'
import { safeReturnPath } from 'ui-shared/nav/return-path'
import { useAppStore } from '../store/app.store'
import { keptOnServer, pickerShows } from './invite/join-view'

/**
 * The person's orgs (multi-org sign-in, Phase 3): where a sign-in lands when there is no org to
 * enter yet, and the org menu's "All organizations". Choosing one enters it in THIS tab.
 */

const router = useRouter()
const route = useRoute()
const appStore = useAppStore()
const { t, te } = useI18n()
/**
 * FR-22.53: the page the sign-in was asked to return to. Choosing an org goes there; joining or
 * founding one does not, because that page belongs to an org the person was already in.
 */
const next = safeReturnPath(route.query.next)

const loading = ref(true)
const orgs = ref<OrgChoice[]>([])
const invitations = ref<Invitation[]>([])
const busy = ref('')
const error = ref('')
const errorCode = ref('')
/** The organisation whose server invitation was just accepted: its server adds the person later. */
const accepted = ref('')
const newOrgOpen = ref(false)
/** The account page needs an org session; a person in no org yet resets the password instead. */
const canOpenAccount = computed(() => hasOrgSession())

onMounted(async () => {
  try {
    const mine = await fetchMyOrgs()
    orgs.value = mine.orgs
    invitations.value = mine.invitations
  } catch {
    error.value = t('orgSwitcher.loadFailed')
  } finally {
    loading.value = false
  }
})

function initials(name: string): string {
  const letters = name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]!.toUpperCase())
  return letters.join('') || '?'
}

function roleLabel(role: string): string {
  return te(`settings.roles.${role}`) ? t(`settings.roles.${role}`) : role
}

function fail(err: unknown) {
  const code = refusalCode(err)
  errorCode.value = code
  error.value = code && te(`identity.errors.${code}`)
    ? t(`identity.errors.${code}`)
    : (err as any)?.response?.data?.message || t('orgSwitcher.failed')
  busy.value = ''
}

/** A full load, so every store in the portal starts from the new session. */
function enterApps(to = '/apps') {
  sessionStorage.removeItem('lgr_invite_code')
  window.location.href = to
}

async function choose(o: OrgChoice) {
  if (keptOnServer(o)) return
  if (o.current) return enterApps(next ?? '/apps')
  busy.value = o.orgId
  error.value = ''
  try {
    await switchOrg(o.orgId)
    enterApps(next ?? '/apps')
  } catch (err) {
    fail(err)
  }
}

/** #1411 (mend 4): the invitations mailed again from this page: each says so, and is not mailed twice from here. */
const mailed = ref(new Set<string>())

/** #1411 (mend 4): an invitation listed without its code: mail it to the address again, to be opened from there. */
async function mailIt(i: Invitation) {
  if (!i.inviteId) return
  busy.value = invitationKey(i)
  error.value = ''
  try {
    await mailInvitation(i.inviteId)
    mailed.value = new Set([...mailed.value, invitationKey(i)])
  } catch (err) {
    fail(err)
  } finally {
    busy.value = ''
  }
}

async function join(i: Invitation) {
  if (!i.code) return
  busy.value = i.code
  error.value = ''
  try {
    const answer = await acceptInvite(i.code)
    if (isPendingJoin(answer)) {
      // FR-20 B29: a server's invitation. Nothing to enter until its server adds the person.
      invitations.value = invitations.value.filter(x => x.code !== i.code)
      accepted.value = answer.org?.name || i.name || ''
      busy.value = ''
      return
    }
    enterApps()
  } catch (err) {
    fail(err)
  }
}

async function signOut() {
  await appStore.logout()
  router.push({ name: 'auth.login' })
}
</script>

<style scoped>
.org-initials {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: 10px;
  font-size: 0.85rem;
  font-weight: 600;
  background: rgba(var(--v-theme-primary), 0.12);
  color: rgb(var(--v-theme-primary));
}
.org-initials--invite {
  background: rgba(var(--v-theme-secondary), 0.12);
  color: rgb(var(--v-theme-secondary));
}
</style>
