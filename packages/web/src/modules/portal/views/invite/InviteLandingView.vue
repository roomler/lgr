<template>
  <v-container class="fill-height" fluid>
    <v-row justify="center">
      <v-col cols="12" sm="8" md="5">
        <!-- Loading -->
        <v-card v-if="loading" elevation="8" class="pa-8 text-center">
          <v-progress-circular indeterminate color="primary" size="48" />
          <div class="mt-4 text-body-1">{{ $t('invite.loading') }}</div>
        </v-card>

        <!-- Error -->
        <v-card v-else-if="error" elevation="8" class="pa-6">
          <v-card-title class="text-center">
            <v-icon color="error" size="48">mdi-alert-circle-outline</v-icon>
          </v-card-title>
          <v-card-text class="text-center text-h6">{{ $t('invite.notFound') }}</v-card-text>
          <v-card-text class="text-center text-body-2">{{ error }}</v-card-text>
          <v-card-actions class="justify-center">
            <v-btn color="primary" to="/auth/login">{{ $t('invite.goToLogin') }}</v-btn>
          </v-card-actions>
        </v-card>

        <!-- FR-20 B40 (mend 4): a member's invitation waits for the code mailed to the invited address. -->
        <v-card v-else-if="confirming && inviteInfo" elevation="8" class="pa-6" data-testid="invite-confirm">
          <v-card-title class="text-center">
            <v-icon color="info" size="48">mdi-email-outline</v-icon>
          </v-card-title>
          <v-card-text class="text-center text-h6">{{ $t('invite.confirm.title') }}</v-card-text>
          <v-card-text>
            <div class="text-body-2 mb-2" :data-confirms="confirms">{{ $t(confirms === 'address' ? 'invite.confirm.whyAddress' : 'invite.confirm.why', { org: inviteInfo.orgName, email: signedInAs }) }}</div>
            <div class="text-body-2 mb-4">{{ $t('invite.confirm.expires') }}</div>
            <v-text-field
              v-model="confirmation"
              :label="$t('invite.confirm.code')"
              autocomplete="one-time-code"
              maxlength="16"
              data-testid="invite-confirm-code"
              @keyup.enter="confirm"
            />
            <!-- Mend 6: confirming takes the account over, so it sets the account's new password in the same step. -->
            <div class="text-body-2 mb-2">{{ $t('invite.confirm.newPasswordWhy') }}</div>
            <v-text-field
              v-model="newPassword"
              :label="$t('invite.confirm.newPassword')"
              type="password"
              autocomplete="new-password"
              :hint="$t('invite.confirm.newPasswordHint')"
              persistent-hint
              data-testid="invite-confirm-password"
            />
            <v-text-field
              v-model="newPasswordAgain"
              :label="$t('invite.confirm.newPasswordAgain')"
              type="password"
              autocomplete="new-password"
              :error-messages="passwordsDiffer ? [$t('invite.confirm.passwordsDiffer')] : []"
              data-testid="invite-confirm-password-again"
              @keyup.enter="confirm"
            />
            <v-btn color="primary" block size="large" :loading="confirmingBusy" :disabled="!canConfirm" data-testid="invite-confirm-submit" @click="confirm">
              {{ $t('invite.confirm.submit') }}
            </v-btn>
            <v-btn variant="text" block class="mt-2" :loading="joining" data-testid="invite-confirm-resend" @click="join">
              {{ $t('invite.confirm.resend') }}
            </v-btn>
            <v-alert v-if="joinError" type="error" variant="tonal" density="compact" class="mt-4 text-left">{{ joinError }}</v-alert>
          </v-card-text>
        </v-card>

        <!-- Invalid invite -->
        <v-card v-else-if="unavailable" elevation="8" class="pa-6">
          <v-card-title class="text-center">
            <v-icon color="warning" size="48">mdi-link-off</v-icon>
          </v-card-title>
          <v-card-text class="text-center text-h6">{{ $t('invite.unavailable') }}</v-card-text>
          <v-card-text class="text-center">
            <v-chip :color="statusColor(unavailable.status)" variant="tonal" class="mb-2">
              {{ unavailable.status }}
            </v-chip>
            <div class="text-body-2">{{ $t('invite.noLongerValid') }}</div>
          </v-card-text>
          <v-card-actions class="justify-center">
            <v-btn color="primary" to="/auth/login">{{ $t('invite.goToLogin') }}</v-btn>
          </v-card-actions>
        </v-card>

        <!-- FR-20 B29: a server's invitation once accepted, where its join stands. -->
        <v-card v-else-if="joinCard && inviteInfo" elevation="8" class="pa-6" data-testid="invite-join-state">
          <v-card-title class="text-center">
            <v-icon :color="STATE_LOOK[joinCard.kind].color" size="48">{{ STATE_LOOK[joinCard.kind].icon }}</v-icon>
          </v-card-title>
          <v-card-text class="text-center text-h6">{{ $t(`invite.join.${joinCard.kind}Title`) }}</v-card-text>
          <v-card-text class="text-center">
            <div class="text-subtitle-1 mb-2">{{ inviteInfo.orgName }}</div>
            <div class="text-body-2" :data-state="joinCard.kind">
              {{ 'reasonKey' in joinCard ? $t(joinCard.reasonKey) : $t(`invite.join.${joinCard.kind}`) }}
            </div>
            <div v-if="joinCard.kind === 'ended'" class="text-body-2 mt-2">{{ $t('invite.join.inviteAgain') }}</div>
          </v-card-text>
          <v-card-actions v-if="joinCard.kind === 'joined'" class="justify-center">
            <v-btn color="primary" variant="tonal" :to="{ name: 'account' }">{{ $t('identity.toAccount') }}</v-btn>
          </v-card-actions>
        </v-card>

        <!-- Valid invite -->
        <v-card v-else-if="offer && inviteInfo" elevation="8" class="pa-6">
          <v-card-title class="text-center text-h5">{{ $t('invite.title') }}</v-card-title>
          <v-card-text class="text-center">
            <div class="text-h6 mb-2">{{ inviteInfo.orgName }}</div>
            <div class="text-body-2 mb-4">
              <v-icon size="small" class="mr-1">mdi-account-outline</v-icon>
              {{ $t('invite.invitedBy', { name: inviteInfo.inviterName }) }}
            </div>
            <template v-if="offer.onServer">
              <div v-if="offer.roleLabel" class="text-body-2 mb-2">{{ $t('invite.roleLabel', { role: offer.roleLabel }) }}</div>
              <v-alert type="info" variant="tonal" density="compact" class="mb-4 text-left" data-testid="invite-on-server">
                {{ $t('invite.onServer') }}
              </v-alert>
            </template>

            <!-- Not signed in -->
            <template v-if="!isAuth">
              <div class="text-body-2 mb-4">{{ $t('invite.signInOrRegister') }}</div>
              <v-btn color="primary" block size="large" class="mb-2" :to="'/auth/login?invite=' + code">
                {{ $t('invite.loginAndJoin') }}
              </v-btn>
              <v-btn variant="outlined" block :to="'/auth/register?invite=' + code">
                {{ $t('invite.registerToJoin') }}
              </v-btn>
            </template>

            <!-- Signed in, but as an account not yet linked to a person: it can only sign in again. -->
            <template v-else-if="!signedInAs">
              <v-alert type="info" variant="tonal" class="mb-4 text-left">{{ $t('invite.signInAgain') }}</v-alert>
              <v-btn color="primary" variant="outlined" block @click="signOutAndLogin">{{ $t('invite.signOutAndLogin') }}</v-btn>
            </template>

            <!-- Signed in as a person: joining is one click, in this tab. -->
            <template v-else>
              <v-btn color="primary" block size="large" :loading="joining" data-testid="invite-join" @click="join">
                {{ $t('invite.joinAs', { org: inviteInfo.orgName, email: signedInAs }) }}
              </v-btn>
              <v-alert v-if="joinError" type="error" variant="tonal" density="compact" class="mt-4 text-left">
                {{ joinError }}
                <!-- Only an action that can work for this refusal (join-view.ts#refusalAction). -->
                <div v-if="joinAction === 'account'" class="mt-1">
                  <router-link :to="{ name: 'account' }">{{ $t('identity.toAccount') }}</router-link>
                </div>
                <div v-else-if="joinAction === 'forgotPassword'" class="mt-1">
                  <router-link :to="{ name: 'auth.forgot-password' }">{{ $t('auth.forgotPassword') }}</router-link>
                </div>
                <div v-else-if="joinAction === 'openOrg'" class="mt-2">
                  <v-btn size="small" color="primary" variant="tonal" @click="openOrg">{{ $t('invite.openOrg', { org: inviteInfo.orgName }) }}</v-btn>
                </div>
                <div v-else-if="joinAction === 'signOut'" class="mt-2">
                  <v-btn size="small" variant="tonal" @click="signOutAndLogin">{{ $t('invite.signOutAndLogin') }}</v-btn>
                </div>
              </v-alert>
            </template>
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<script setup lang="ts">
import { goTo } from 'ui-shared/nav/navigate'
import { ref, computed, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useInviteStore } from '../../store/invite.store'
import { useAppStore } from '../../store/app.store'
import { claims, hasOrgSession } from 'ui-shared/session/session'
import { acceptInvite, confirmInvite, fetchMyOrgs, isConfirmationMailed, isPendingJoin, refusalCode, switchOrg } from 'ui-shared/session/useOrgSession'
import { keptOnServer, landingCard, refusalAction } from './join-view'

/**
 * An invitation to an org. Signed out: sign in (or register) and come back here. Signed in as a
 * person (multi-org sign-in, Phase 4): join it with one click, as yourself; the server checks the
 * invitation is for your address and that your password is your own (rule 3).
 *
 * FR-20 B29: an invitation that an organisation's own server proposed enters nothing when it is
 * accepted. The cloud records the join, the server adds the person on its next connection, and this
 * page says where the join stands. Which card shows is `join-view.ts#landingCard`'s decision.
 */

/** How each state of a join looks. Only names the icon subset holds (`unit/icon-subset.test.ts`). */
const STATE_LOOK = {
  accepted: { icon: 'mdi-clock-outline', color: 'info' },
  joined: { icon: 'mdi-check-circle-outline', color: 'success' },
  refused: { icon: 'mdi-close-circle-outline', color: 'error' },
  ended: { icon: 'mdi-alert-circle-outline', color: 'warning' },
} as const

const route = useRoute()
const router = useRouter()
const { t, te } = useI18n()
const inviteStore = useInviteStore()
const appStore = useAppStore()

const code = computed(() => route.params.code as string)
const loading = ref(true)
const error = ref('')
const inviteInfo = computed(() => inviteStore.inviteInfo)
const isAuth = computed(() => appStore.isAuth)
/** The address the person signed in with, when the session names a person (a linked account). */
const signedInAs = computed(() => {
  const c = claims()
  return c?.iid && typeof c.email === 'string' ? c.email : ''
})
const joining = ref(false)
const joinError = ref('')
const joinCode = ref('')
/** This tab's acceptance of a server's invitation was answered: the join is recorded. */
const acceptedNow = ref(false)
/** FR-20 B40 (mend 4): a member's invitation was accepted, and its one-time code went to the invited address. */
const confirming = ref(false)
/** #1411 (mend 3): what the mailed code proves: a member's membership (B40), or that the invited address is the person's. */
const confirms = ref<'member' | 'address'>('member')
const confirmation = ref('')
const confirmingBusy = ref(false)
/** Mend 6: the account's new password, set with the code (S-09: at least 12 characters). */
const newPassword = ref('')
const newPasswordAgain = ref('')
const passwordsDiffer = computed(() => !!newPasswordAgain.value && newPassword.value !== newPasswordAgain.value)
const canConfirm = computed(() => !!confirmation.value.trim() && newPassword.value.length >= 12 && newPassword.value === newPasswordAgain.value)
const card = computed(() => (inviteInfo.value ? landingCard(inviteInfo.value, acceptedNow.value) : null))
const unavailable = computed(() => (card.value?.kind === 'unavailable' ? card.value : null))
const offer = computed(() => (card.value?.kind === 'offer' ? card.value : null))
const joinCard = computed(() => (card.value && card.value.kind !== 'offer' && card.value.kind !== 'unavailable' ? card.value : null))
const joinAction = computed(() => refusalAction(joinCode.value, { onServer: !!offer.value?.onServer, hasOrgSession: hasOrgSession() }))

function statusColor(status: string) {
  const map: Record<string, string> = { active: 'success', revoked: 'error', exhausted: 'warning', expired: 'grey' }
  return map[status] || 'grey'
}

/** A full load, so every store in the portal starts from the session in the org just entered. */
function enterApps() {
  sessionStorage.removeItem('lgr_invite_code')
  goTo('/apps')
}

async function join() {
  joining.value = true
  joinError.value = ''
  joinCode.value = ''
  try {
    const answer = await acceptInvite(code.value)
    if (isConfirmationMailed(answer)) {
      // Nothing is recorded until the code mailed to the invited address comes back (`confirm`).
      confirms.value = answer.confirms === 'address' ? 'address' : 'member'
      confirming.value = true
      confirmation.value = ''
      joining.value = false
      return
    }
    if (isPendingJoin(answer)) {
      // Nothing to enter yet: the tab keeps its session, and this page says what happens next.
      sessionStorage.removeItem('lgr_invite_code')
      acceptedNow.value = true
      joining.value = false
      return
    }
    enterApps()
  } catch (err) {
    joinCode.value = refusalCode(err)
    joinError.value = refusalText(err, t('invite.joinFailed'))
    joining.value = false
    // A join that no longer waits (accepted elsewhere, refused, ended): read it again, and its card says where it stands.
    if (joinAction.value === 'reload') {
      void inviteStore.fetchInviteInfo(code.value).catch(() => {
        /* The card stays as it was: the refusal's text above already says the invitation no longer waits. */
      })
    }
  }
}

/**
 * FR-20 B40 (mend 4): the code from the mail. The join is recorded then, and this page says where it stands.
 * Mend 6: with the account's new password, which ends every other credential and session of it.
 */
async function confirm() {
  if (!canConfirm.value || confirmingBusy.value) return
  confirmingBusy.value = true
  joinError.value = ''
  joinCode.value = ''
  try {
    const answer = await confirmInvite(code.value, confirmation.value.trim(), newPassword.value)
    newPassword.value = newPasswordAgain.value = ''
    // #1411 (mend 3): an invitation of an org whose home is here was accepted with the code: the tab is in that org now.
    if (!isPendingJoin(answer)) {
      enterApps()
      return
    }
    // Every session of the account ended with the confirmation, this tab's too: it goes on with the fresh one.
    if (answer.token) appStore.replaceToken(answer.token)
    sessionStorage.removeItem('lgr_invite_code')
    confirming.value = false
    acceptedNow.value = true
  } catch (err) {
    joinCode.value = refusalCode(err)
    joinError.value = refusalText(err, t('invite.joinFailed'))
  } finally {
    confirmingBusy.value = false
  }
}

/** A refusal's text by its code (`identity.errors.<code>`), else the server's message. */
function refusalText(err: unknown, fallback: string): string {
  const refusal = refusalCode(err)
  if (refusal && te(`identity.errors.${refusal}`)) return t(`identity.errors.${refusal}`)
  return (err as { response?: { data?: { message?: string } } })?.response?.data?.message || fallback
}

/** Already a member: enter that org instead of joining it again. */
async function openOrg() {
  try {
    const { orgs } = await fetchMyOrgs()
    const target = orgs.find(o => o.slug === inviteInfo.value?.orgSlug)
    if (!target) return
    // Its server keeps that membership: it is not entered here (the switch would answer `kept_on_server`).
    if (keptOnServer(target)) {
      joinError.value = t('identity.errors.kept_on_server')
      return
    }
    if (!target.current) await switchOrg(target.orgId)
    enterApps()
  } catch (err) {
    joinError.value = refusalText(err, t('orgSwitcher.failed'))
  }
}

async function signOutAndLogin() {
  sessionStorage.setItem('lgr_invite_code', code.value)
  await appStore.logout()
  router.push(`/auth/login?invite=${code.value}`)
}

onMounted(async () => {
  sessionStorage.setItem('lgr_invite_code', code.value)
  try {
    await inviteStore.fetchInviteInfo(code.value)
  } catch {
    error.value = t('invite.notFound')
  } finally {
    loading.value = false
  }
})
</script>
