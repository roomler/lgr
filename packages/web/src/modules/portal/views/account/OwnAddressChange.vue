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

      <!-- Step 2: the code from the new mailbox (and, the current address proven, the one from it), with the password the
           person chooses. -->
      <v-form v-else ref="confirmRef" @submit.prevent="confirm">
        <v-alert type="info" density="compact" variant="tonal" class="mb-3" data-testid="account-email-sent">
          {{ $t('account.email.codeSent', { email: sentTo }) }}
          <template v-if="alsoSentTo">
            <div class="mt-2">{{ $t('account.email.oldCodeSent', { email: alsoSentTo }) }}</div>
            <div class="mt-2 text-medium-emphasis">{{ $t('account.email.oldMailboxLost', { email: alsoSentTo }) }}</div>
          </template>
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
          v-if="alsoSentTo"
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
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { refusalCode } from 'ui-shared/session/useOrgSession'
import { useAppStore } from '../../store/app.store'

/**
 * #1426: the person changes their own address. Step 1 (`POST /auth/email`) proves their password and mails a code to the
 * new address; the answer is the same whether the address is free or someone else's (that mail says so). Step 2
 * (`POST /auth/email/confirm`) gives the code back with a new password: the address changes and is proven, every other
 * session, linked sign-in and server password ends, and this tab gets a fresh session. #1430 (mend 1, F4): while the
 * current address is proven, a second code goes to it, and the confirmation needs both (`alsoSentTo`).
 */

defineProps<{ hasPassword: boolean }>()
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
  step.value = 'ask'
}

function close() {
  step.value = 'closed'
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
    error.value = message(err)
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
    const body = { code: code.value.trim(), newPassword: newPassword.value, ...(alsoSentTo.value ? { oldCode: oldCode.value.trim() } : {}) }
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
</script>
