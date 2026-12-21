<template>
  <div class="mt-6" data-testid="account-email-change">
    <v-alert v-if="done" type="success" density="compact" variant="tonal" class="mb-3" data-testid="account-email-changed">
      {{ $t('account.email.changed', { email: done }) }}
    </v-alert>

    <v-btn v-if="step === 'closed'" variant="tonal" color="primary" data-testid="account-email-open" @click="open">
      {{ $t('account.email.change') }}
    </v-btn>

    <template v-else>
      <p class="text-body-2 text-medium-emphasis mb-3">{{ $t('account.email.why') }}</p>

      <!-- A person who signs in with a provider only sets a password first (the card below mails the link). -->
      <v-alert v-if="!hasPassword" type="info" density="compact" variant="tonal" class="mb-3" data-testid="account-email-needs-password">
        {{ $t('account.email.needsPassword') }}
      </v-alert>

      <!-- #1430 mend 2: an unproven current address, or a password the person did not choose, moves nothing from here.
           The way on is the reset link to the current address: it proves the address and makes the password theirs. -->
      <template v-else-if="blocked">
        <v-alert type="warning" density="compact" variant="tonal" class="mb-3" data-testid="account-email-blocked">
          {{ blockedText }}
        </v-alert>
        <v-alert v-if="proofSent" type="success" density="compact" variant="tonal" class="mb-3" data-testid="account-email-proof-sent">
          {{ $t('account.email.proofSent', { email }) }}
        </v-alert>
        <v-alert v-if="error" type="error" density="compact" variant="tonal" class="mb-3">{{ error }}</v-alert>
        <v-btn v-if="!proofSent" color="primary" variant="tonal" :loading="busy" class="mr-2" data-testid="account-email-send-proof" @click="sendProof">
          {{ $t('account.email.sendProof', { email }) }}
        </v-btn>
        <v-btn variant="text" @click="close">{{ $t('common.cancel') }}</v-btn>
      </template>

      <!-- Step 1: the new address, with the current password; a code goes to the new address. -->
      <v-form v-else-if="step === 'ask'" ref="askRef" @submit.prevent="ask">
        <v-text-field
          v-model="newEmail"
          :label="$t('account.email.newEmail')"
          type="email"
          autocomplete="email"
          maxlength="254"
          :rules="[required]"
          class="mb-2"
          data-testid="account-email-new"
        />
        <v-text-field
          v-model="currentPassword"
          :label="$t('account.email.currentPassword')"
          type="password"
          autocomplete="current-password"
          maxlength="256"
          :rules="[required]"
          class="mb-2"
          data-testid="account-email-password"
        />
        <v-alert v-if="error" type="error" density="compact" variant="tonal" class="mb-3">{{ error }}</v-alert>
        <v-btn type="submit" color="primary" :loading="busy" class="mr-2" data-testid="account-email-send">{{ $t('account.email.sendCode') }}</v-btn>
        <v-btn variant="text" @click="close">{{ $t('common.cancel') }}</v-btn>
      </v-form>

      <!-- Step 2: the code from the new mailbox and the one from the current mailbox, with the password the person
           chooses. -->
      <v-form v-else ref="confirmRef" @submit.prevent="confirm">
        <v-alert type="info" density="compact" variant="tonal" class="mb-3" data-testid="account-email-sent">
          {{ $t('account.email.codeSent', { email: sentTo }) }}
          <div class="mt-2">{{ $t('account.email.oldCodeSent', { email: alsoSentTo }) }}</div>
          <div class="mt-2 text-medium-emphasis">{{ $t('account.email.oldMailboxLost', { email: alsoSentTo }) }}</div>
        </v-alert>
        <v-text-field
          v-model="code"
          :label="$t('account.email.code')"
          autocomplete="one-time-code"
          maxlength="32"
          :rules="[required]"
          class="mb-2"
          data-testid="account-email-code"
        />
        <v-text-field
          v-model="oldCode"
          :label="$t('account.email.oldCode', { email: alsoSentTo })"
          autocomplete="off"
          maxlength="32"
          :rules="[required]"
          class="mb-2"
          data-testid="account-email-old-code"
        />
        <v-text-field
          v-model="newPassword"
          :label="$t('account.newPassword')"
          :type="show ? 'text' : 'password'"
          :append-inner-icon="show ? 'mdi-eye-off' : 'mdi-eye'"
          autocomplete="new-password"
          maxlength="256"
          :hint="$t('account.passwordRule')"
          persistent-hint
          :rules="[required, minLength]"
          class="mb-2"
          @click:append-inner="show = !show"
        />
        <v-text-field
          v-model="repeat"
          :label="$t('account.confirmPassword')"
          :type="show ? 'text' : 'password'"
          autocomplete="new-password"
          maxlength="256"
          :rules="[required, matches]"
          class="mb-2"
        />
        <v-alert v-if="error" type="error" density="compact" variant="tonal" class="mb-3">{{ error }}</v-alert>
        <v-btn type="submit" color="primary" :loading="busy" class="mr-2" data-testid="account-email-confirm">{{ $t('account.email.confirm') }}</v-btn>
        <v-btn variant="text" class="mr-2" @click="step = 'ask'">{{ $t('account.email.sendCode') }}</v-btn>
        <v-btn variant="text" @click="close">{{ $t('common.cancel') }}</v-btn>
      </v-form>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { fetchMyOrgs, refusalCode } from 'ui-shared/session/useOrgSession'
import { useAppStore } from '../../store/app.store'

/**
 * #1426: the person changes their own address. Step 1 (`POST /auth/email`) proves their password and mails a code to the
 * new address; the answer is the same whether the address is free or someone else's (that mail says so). Step 2
 * (`POST /auth/email/confirm`) gives the code back with a new password: the address changes and is proven, every other
 * session, linked sign-in and server password ends, and this tab gets a fresh session. #1430 (mend 1, F4): a second code
 * goes to the current address, and the confirmation needs both (`alsoSentTo`). #1430 (mend 2): so only a proven current
 * address and a password of the person's own may ask; otherwise the card says why and offers the reset link to the
 * current address (`POST /auth/password/forgot`, as the account page's own "Email me a link"), which proves it and
 * makes the password theirs. The server refuses the same (`confirm_current_address`, `own_password_required`).
 */

const props = defineProps<{ hasPassword: boolean; email: string; emailVerified: boolean; passwordSetBy: string | null }>()
const emit = defineEmits<{ changed: [] }>()

const appStore = useAppStore()
const router = useRouter()
const { t, te } = useI18n()

const step = ref<'closed' | 'ask' | 'confirm'>('closed')
const askRef = ref()
const confirmRef = ref()
const newEmail = ref('')
const currentPassword = ref('')
const sentTo = ref('')
/** #1430 F4: the current address, proven, got a code too; the confirmation needs both. */
const alsoSentTo = ref('')
const oldCode = ref('')
const code = ref('')
const newPassword = ref('')
const repeat = ref('')
const show = ref(false)
const busy = ref(false)
const error = ref('')
/** The address the account moved to, once it did. */
const done = ref('')
/** #1430 mend 2: why this person cannot move their address from here yet, if they cannot. */
type Blocked = '' | 'confirm_current_address' | 'own_password_required'
const blocked = ref<Blocked>('')
const proofSent = ref(false)
/**
 * #1430 mend 3 (F-4): how many orgs the person works in, for who can change an unconfirmed address for them: their org's
 * administrator while they work in ONE, LGR support for two or more (and while it is not known). From the server's
 * refusal (`details.orgs`), or from the person's own org list when the card is blocked on opening.
 */
const orgCount = ref<number | null>(null)
const blockedText = computed(() => {
  if (blocked.value === 'own_password_required') return t('account.email.ownPasswordFirst', { email: props.email })
  const who = orgCount.value === 1 ? t('account.email.askAdministrator') : t('account.email.askSupport')
  return `${t('account.email.confirmFirst', { email: props.email })} ${who}`
})

/** What the server would refuse, read from the person as the page has them. */
function blockedNow(): Blocked {
  if (!props.hasPassword) return ''
  if (props.emailVerified !== true) return 'confirm_current_address'
  if (props.passwordSetBy !== 'self') return 'own_password_required'
  return ''
}

const required = (v: string) => !!v || t('validation.required')
const minLength = (v: string) => (v ?? '').length >= 12 || t('account.passwordRule')
const matches = (v: string) => v === newPassword.value || t('account.mismatch')

/** The refusal's words: this card's own first (a code's), then the account's, else the server's sentence. */
function message(err: unknown): string {
  const c = refusalCode(err)
  if (c && te(`account.email.errors.${c}`)) return t(`account.email.errors.${c}`)
  if (c && te(`identity.errors.${c}`)) return t(`identity.errors.${c}`)
  const said = (err as { response?: { data?: { message?: unknown } } } | null)?.response?.data?.message
  return typeof said === 'string' && said ? said : t('account.email.failed')
}

function open() {
  done.value = ''
  error.value = ''
  proofSent.value = false
  blocked.value = blockedNow()
  step.value = 'ask'
  if (blocked.value === 'confirm_current_address') void countOrgs()
}

/** The person's own orgs (`GET /auth/orgs`, as the org picker reads them); unknown on a failure. */
async function countOrgs() {
  orgCount.value = null
  try {
    orgCount.value = (await fetchMyOrgs()).orgs.length
  } catch {
    orgCount.value = null
  }
}

function close() {
  step.value = 'closed'
  blocked.value = ''
  proofSent.value = false
  newEmail.value = currentPassword.value = code.value = oldCode.value = newPassword.value = repeat.value = alsoSentTo.value = ''
  error.value = ''
}

async function ask() {
  const { valid } = await askRef.value.validate()
  if (!valid) return
  busy.value = true
  error.value = ''
  try {
    const { data } = await httpClient.post('/auth/email', { email: newEmail.value.trim(), currentPassword: currentPassword.value })
    sentTo.value = data.sentTo
    alsoSentTo.value = data.alsoSentTo ?? ''
    oldCode.value = ''
    currentPassword.value = ''
    step.value = 'confirm'
  } catch (err) {
    const c = refusalCode(err)
    if (c === 'confirm_current_address' || c === 'own_password_required') {
      const orgs = (err as { response?: { data?: { details?: { orgs?: unknown } } } })?.response?.data?.details?.orgs
      orgCount.value = typeof orgs === 'number' ? orgs : null
      blocked.value = c
    } else error.value = message(err)
  } finally {
    busy.value = false
  }
}

async function confirm() {
  const { valid } = await confirmRef.value.validate()
  if (!valid) return
  busy.value = true
  error.value = ''
  try {
    const body = { code: code.value.trim(), oldCode: oldCode.value.trim(), newPassword: newPassword.value }
    const { data } = await httpClient.post('/auth/email/confirm', body)
    // #1430 F8: the address changed, but this tab could not be given a session: it signs in again with the new address.
    if (data.signInAgain || !data.token) {
      await appStore.logout()
      await router.push('/auth/login')
      return
    }
    appStore.replaceToken(data.token)
    const moved = sentTo.value
    close()
    done.value = moved
    emit('changed')
  } catch (err) {
    error.value = message(err)
  } finally {
    busy.value = false
  }
}

/** The reset link to the current address: opening it proves the address and makes the password the person's own. */
async function sendProof() {
  busy.value = true
  error.value = ''
  try {
    await httpClient.post('/auth/password/forgot', { email: props.email })
    proofSent.value = true
  } catch (err) {
    error.value = message(err)
  } finally {
    busy.value = false
  }
}
</script>
