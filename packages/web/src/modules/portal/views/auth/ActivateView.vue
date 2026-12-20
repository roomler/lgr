<template>
  <v-card elevation="8">
    <v-card-title v-if="titleKey" class="text-h5 text-center pt-6">{{ $t(titleKey) }}</v-card-title>
    <v-card-text class="px-6">
      <template v-if="state === 'choose'">
        <p class="text-body-2 mb-4">{{ $t('auth.activation.chooseBody') }}</p>
        <v-form ref="formRef" @submit.prevent="activate">
          <v-text-field
            v-model="password"
            :label="$t('account.newPassword')"
            :type="show ? 'text' : 'password'"
            :append-inner-icon="show ? 'mdi-eye-off' : 'mdi-eye'"
            autocomplete="new-password"
            :hint="$t('account.passwordRule')"
            persistent-hint
            :rules="[required, minLength, maxLength]"
            :maxlength="PASSWORD_MAX"
            prepend-inner-icon="mdi-lock"
            class="mb-2"
            @click:append-inner="show = !show"
          />
          <v-text-field
            v-model="confirm"
            :label="$t('account.confirmPassword')"
            :type="show ? 'text' : 'password'"
            autocomplete="new-password"
            :rules="[required, matches]"
            :maxlength="PASSWORD_MAX"
            prepend-inner-icon="mdi-lock-check"
            class="mb-2"
          />
          <v-alert v-if="activateError" type="error" variant="tonal" density="compact" class="mb-4" data-testid="activate-error">
            {{ activateError }}
          </v-alert>
          <v-btn type="submit" color="primary" block size="large" :loading="busy">
            {{ $t('auth.activation.submit') }}
          </v-btn>
        </v-form>
      </template>

      <template v-else-if="state === 'activated'">
        <v-alert type="success" variant="tonal" class="mb-4">{{ $t('auth.activation.activatedBody') }}</v-alert>
        <v-btn color="primary" block size="large" to="/auth/login">{{ $t('auth.login') }}</v-btn>
      </template>

      <template v-else>
        <v-alert v-if="state === 'invalid'" type="error" variant="tonal" density="compact" class="mb-4">
          {{ $t('auth.activation.invalidLink') }}
        </v-alert>
        <p class="text-body-2 mb-4">{{ $t('auth.activation.requestHint') }}</p>
        <v-form @submit.prevent="resend">
          <v-text-field
            v-model="email"
            :label="$t('auth.email')"
            type="email"
            prepend-inner-icon="mdi-email"
            class="mb-2"
          />
          <v-alert v-if="resent" type="success" variant="tonal" density="compact" class="mb-4">
            {{ $t('auth.activation.resent') }}
          </v-alert>
          <v-alert v-if="resendError" type="error" variant="tonal" density="compact" class="mb-4">{{ resendError }}</v-alert>
          <v-btn type="submit" color="primary" block :loading="busy" :disabled="!email">
            {{ $t('auth.activation.resend') }}
          </v-btn>
        </v-form>
      </template>
    </v-card-text>
    <v-card-actions v-if="state !== 'activated'" class="justify-center pb-6">
      <router-link to="/auth/login">{{ $t('auth.activation.backToLogin') }}</router-link>
    </v-card-actions>
  </v-card>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '../../store/app.store'
import { activationBody, readActivationLink } from '../invite/join-view'

/**
 * S-06 — where an activation email lands: `/auth/activate#userId=…&code=…` (or `#identityId=…&code=…`).
 *
 * ⚠ The code arrives in the URL **fragment**, never the query. A fragment is not sent to a server
 * and does not appear in an access log. It is also not called `token`: every SPA router treats
 * `?token=` as a session handoff (FR-14.24) and would strip it before this page could read it.
 * Same shape as `DesktopRedeemView`.
 *
 * ⚠ The fragment is cleared with `history.replaceState` before anything else, so it cannot survive
 * into a bookmark, a back-button entry or a screenshot of the address bar. The link is kept in memory.
 *
 * #1411: opening the link proves the mailbox, so its reader CHOOSES THE PASSWORD here (12 to 256
 * characters, as a reset), and it becomes the account's only credential: whatever password anyone set
 * before (whoever registered at this address, an administrator) and every earlier session end. The
 * answer signs this browser in where it can land, as a sign-in would.
 *
 * Opened with no fragment at all (the "Activation email didn't arrive?" link), it is just the
 * form that asks for a new link.
 */

type State = 'choose' | 'activated' | 'invalid' | 'request'

const appStore = useAppStore()
const router = useRouter()
const { t } = useI18n()
const state = ref<State>('request')
const email = ref('')
const busy = ref(false)
const resent = ref(false)
const resendError = ref('')
const formRef = ref()
const password = ref('')
const confirm = ref('')
const show = ref(false)
const activateError = ref('')
let body: ReturnType<typeof activationBody> = null

/** The server's cap (`POST /auth/activate`: 12 to 256 characters). */
const PASSWORD_MAX = 256
const required = (v: string) => !!v || t('validation.required')
const minLength = (v: string) => (v ?? '').length >= 12 || t('account.passwordRule')
const maxLength = (v: string) => (v ?? '').length <= PASSWORD_MAX || t('auth.activation.passwordLength')
const matches = (v: string) => v === password.value || t('account.mismatch')

const titleKey = computed(() => {
  if (state.value === 'activated') return 'auth.activation.activatedTitle'
  if (state.value === 'choose') return 'auth.activation.chooseTitle'
  return 'auth.activation.requestTitle'
})

onMounted(() => {
  // FR-20 B29: `#identityId=…&code=…` names the person (a registration through a server's invitation); the older
  // `#userId=…&code=…` names a membership.
  const link = readActivationLink(window.location.hash)

  // Clear FIRST: the code must not stay in the address bar, whatever happens next.
  if (window.location.hash) {
    try {
      window.history.replaceState(null, '', window.location.pathname)
    } catch {
      /* a browser that refuses replaceState still gets the form below */
    }
  }

  if (link.kind === 'none') return // the plain "send me a new link" form
  body = activationBody(link)
  state.value = body ? 'choose' : 'invalid'
})

async function activate() {
  const { valid } = await formRef.value.validate()
  if (!valid || !body) return
  busy.value = true
  activateError.value = ''
  try {
    const answer = await appStore.activate(body, password.value)
    body = null
    if (!answer?.token) {
      state.value = 'activated'
      return
    }
    // Signed in: an invitation waiting in this tab, the org picker, or the app (as after a sign-in).
    const invite = sessionStorage.getItem('lgr_invite_code')
    if (invite) router.push({ name: 'invite', params: { code: invite } })
    else if (answer.needsOrgChoice) router.push({ name: 'orgs' })
    else router.push('/dashboard')
  } catch (err: any) {
    // #1411 (mend 2): only the server's refusal of the LINK (400: one message for unknown, expired, used, deactivated)
    // drops it, and offers a new one. A refused password (422), too many tries (429), a network or server error leave
    // the link as good as it was: it stays in memory, and the person tries again.
    const status = err?.response?.status
    if (status === 400) {
      body = null
      state.value = 'invalid'
      return
    }
    activateError.value =
      status === 422 ? t('auth.activation.passwordLength') : status === 429 ? t('auth.activation.tooMany') : t('auth.activation.retry')
  } finally {
    busy.value = false
  }
}

async function resend() {
  busy.value = true
  resent.value = false
  resendError.value = ''
  try {
    await appStore.resendActivation(email.value.trim())
    resent.value = true
  } catch (err: any) {
    // #1411 (mend 4): the resend is limited per address and per IP, as a reset request is.
    resendError.value = err.response?.status === 429 ? t('auth.errors.too_many_attempts') : err.response?.data?.message || err.message || 'Could not send a new link'
  } finally {
    busy.value = false
  }
}
</script>
