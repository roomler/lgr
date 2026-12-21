<template>
  <v-card v-if="orgs.length" class="mb-4" variant="flat" border data-testid="onprem-credentials">
    <v-card-title class="text-subtitle-1 font-weight-medium">{{ $t('account.onprem.title') }}</v-card-title>
    <v-card-text>
      <p class="text-body-2 text-medium-emphasis mb-4">{{ $t('account.onprem.description') }}</p>
      <v-alert v-if="done" type="success" variant="tonal" density="compact" class="mb-4">{{ done }}</v-alert>
      <v-alert v-if="cardError" type="error" variant="tonal" density="compact" class="mb-4">{{ cardError }}</v-alert>

      <div v-for="org in orgs" :key="org.orgId" class="mb-4" :data-testid="`onprem-org-${org.orgSlug}`">
        <div class="text-subtitle-2">{{ org.orgName }}</div>
        <div class="text-caption text-medium-emphasis mb-2">
          <span v-for="(s, i) in org.servers" :key="s.id">
            {{ i ? ', ' : '' }}{{ s.ready ? s.name : $t('account.onprem.serverWaiting', { name: s.name }) }}
          </span>
        </div>
        <v-list density="compact" class="py-0">
          <v-list-item
            v-for="kind in kindsOf(org)"
            :key="kind"
            :title="kind === 'password' ? $t('account.onprem.password') : $t('account.onprem.pin')"
            :data-testid="`onprem-${org.orgSlug}-${kind}`"
          >
            <template #subtitle>
              <span v-if="!org[kind]">{{ $t('account.onprem.notSet') }}</span>
              <span v-else-if="org[kind]!.live">{{ $t('account.onprem.setOn', { date: when(org[kind]!.setAt) }) }}</span>
              <span v-else class="text-warning">{{ $t('account.onprem.ended') }}</span>
            </template>
            <template #append>
              <v-btn size="small" variant="tonal" color="primary" @click="open(org, kind)">
                {{ org[kind]?.live ? $t('account.onprem.change') : $t('account.onprem.set') }}
              </v-btn>
            </template>
          </v-list-item>
        </v-list>
      </div>

      <!-- B39 mend 6 (ruling 2): one Remove per kind, not per org: a removal is the person's, on every server. -->
      <div v-if="removable.length" data-testid="onprem-remove-everywhere">
        <p class="text-body-2 text-medium-emphasis mb-2">{{ $t('account.onprem.removeEverywhere') }}</p>
        <v-btn
          v-for="r in removable"
          :key="r.kind"
          size="small"
          variant="text"
          color="error"
          class="mr-2"
          :loading="removing === r.kind"
          :data-testid="`onprem-remove-${r.kind}`"
          @click="remove(r.org, r.kind)"
        >
          {{ r.kind === 'password' ? $t('account.onprem.removePassword') : $t('account.onprem.removePin') }}
        </v-btn>
      </div>
    </v-card-text>

    <v-dialog v-model="dialog" max-width="460">
      <v-card v-if="editing">
        <v-card-title class="text-subtitle-1">
          {{ editing.kind === 'password'
            ? $t('account.onprem.dialogPassword', { org: editing.org.orgName })
            : $t('account.onprem.dialogPin', { org: editing.org.orgName }) }}
        </v-card-title>
        <v-card-text>
          <v-form ref="formRef" @submit.prevent="save">
            <v-text-field
              v-if="hasPassword"
              v-model="current"
              :label="$t('account.currentPassword')"
              type="password"
              autocomplete="current-password"
              :rules="[required]"
              class="mb-2"
            />
            <template v-else>
              <p class="text-body-2 mb-2">{{ $t('account.onprem.codeHint') }}</p>
              <div class="d-flex align-start ga-2 mb-2">
                <v-text-field
                  v-model="code"
                  :label="$t('account.onprem.code')"
                  autocomplete="one-time-code"
                  :rules="[required]"
                  data-testid="onprem-code"
                />
                <v-btn variant="tonal" class="mt-2" :loading="mailing" data-testid="onprem-ask-code" @click="askCode">
                  {{ $t('account.onprem.askCode') }}
                </v-btn>
              </div>
              <v-alert v-if="codeSent" type="info" variant="tonal" density="compact" class="mb-2">{{ codeSent }}</v-alert>
            </template>
            <v-text-field
              v-model="secret"
              :label="editing.kind === 'password' ? $t('account.onprem.newPassword') : $t('account.pin.newPin')"
              type="password"
              :inputmode="editing.kind === 'pin' ? 'numeric' : undefined"
              autocomplete="new-password"
              :hint="editing.kind === 'password' ? $t('account.onprem.passwordRule') : $t('account.pin.rule')"
              persistent-hint
              :rules="[required, shape]"
              class="mb-2"
            />
            <v-text-field
              v-model="confirm"
              :label="editing.kind === 'password' ? $t('account.onprem.confirmPassword') : $t('account.pin.confirmPin')"
              type="password"
              :inputmode="editing.kind === 'pin' ? 'numeric' : undefined"
              autocomplete="new-password"
              :rules="[required, matches]"
              class="mb-2"
            />
            <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-2">
              {{ error }}
              <div v-if="errorResetLink" class="mt-1">
                <router-link :to="{ name: 'auth.forgot-password' }">{{ $t('auth.forgotPassword') }}</router-link>
              </div>
            </v-alert>
          </v-form>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" :disabled="busy" @click="dialog = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn color="primary" :loading="busy" data-testid="onprem-save" @click="save">{{ $t('common.save') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-card>
</template>

<script setup lang="ts">
import { formatDate } from 'ui-shared/format'
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { refusalCode } from 'ui-shared/session/useOrgSession'
import { hasOrgSession } from 'ui-shared/session/session'
import { asksCurrentPassword, credentialRefusal, type CredentialRefusal } from '../invite/join-view'

/**
 * The person's local credentials for their orgs' on-prem servers (FR-20.40, plan step P2-4c): a
 * local password for when the shop's internet is down, and a till PIN for a membership with an
 * operator code. Set here, on lgrai.app, ahead of time; the server receives them sealed.
 *
 * Shown on lgrai.app only, and only for a person with an org that has a server: everywhere else
 * `/auth/onprem` answers 404 or nothing, and the card does not appear.
 *
 * B29: whether it asks for the current password comes from that answer, in a session in an org and
 * in none alike (`join-view.ts#asksCurrentPassword`), and so does what it says beside a refusal
 * (`#credentialRefusal`).
 *
 * #1444: a person with no password (one who signs in with Google only) proves it with a code mailed to their
 * proven address instead (`POST /auth/onprem/code`), never with the session alone.
 *
 * B39 mend 6 (ruling 2): a set is per org, a removal per PERSON. lgrai.app removes every row of the person and kind, of
 * every org, and every server drops it (`onprem-pin-register.ts#removeFromRegister`). So Remove is one button per kind,
 * below the orgs, and says before and after that it acts on every server: a Remove beside one org read as that org only.
 */

type Kind = 'password' | 'pin'
interface Cred { setAt: string; live: boolean }
interface OrgRow {
  orgId: string
  orgName: string
  orgSlug: string
  operatorCode: boolean
  servers: Array<{ id: string; name: string; ready: boolean }>
  password: Cred | null
  pin: Cred | null
}

const { t, locale } = useI18n()
const orgs = ref<OrgRow[]>([])
const hasPassword = ref(true)
const errorResetLink = ref(false)
const dialog = ref(false)
const editing = ref<{ org: OrgRow; kind: Kind } | null>(null)
const formRef = ref()
const current = ref('')
const code = ref('')
const mailing = ref(false)
const codeSent = ref('')
const secret = ref('')
const confirm = ref('')
const busy = ref(false)
const removing = ref('')
const error = ref('')
const cardError = ref('')
const done = ref('')

const kindsOf = (org: OrgRow): Kind[] => (org.operatorCode ? ['password', 'pin'] : ['password'])
/** Each kind the person holds a row of in any org, with an org to name in the request (lgrai.app removes every org's). */
const removable = computed(() => (['pin', 'password'] as Kind[]).flatMap(kind => {
  const org = orgs.value.find(o => o[kind])
  return org ? [{ kind, org }] : []
}))
const when = (iso: string) => formatDate(iso)
const required = (v: string) => !!v || t('validation.required')
const shape = (v: string) =>
  editing.value?.kind === 'pin'
    ? /^\d{6,12}$/.test(v ?? '') || t('account.pin.rule')
    : (v ?? '').length >= 12 || t('account.onprem.passwordRule')
const matches = (v: string) => v === secret.value || t('account.onprem.mismatch')

async function load() {
  try {
    const { data } = await httpClient.get('/auth/onprem')
    orgs.value = Array.isArray(data?.orgs) ? data.orgs : []
    hasPassword.value = asksCurrentPassword(data)
  } catch {
    orgs.value = []
  }
}

const refusal = (err: unknown): CredentialRefusal => credentialRefusal(refusalCode(err), hasOrgSession())

function open(org: OrgRow, kind: Kind) {
  editing.value = { org, kind }
  current.value = secret.value = confirm.value = code.value = codeSent.value = ''
  error.value = cardError.value = done.value = ''
  errorResetLink.value = false
  dialog.value = true
}

async function save() {
  if (!editing.value) return
  const { valid } = await formRef.value.validate()
  if (!valid) return
  busy.value = true
  error.value = ''
  errorResetLink.value = false
  try {
    const { org, kind } = editing.value
    await httpClient.put(`/auth/onprem/${org.orgId}/${kind}`, {
      secret: secret.value,
      ...(current.value ? { currentPassword: current.value } : {}),
      ...(code.value ? { code: code.value } : {}),
    })
    current.value = secret.value = confirm.value = code.value = codeSent.value = ''
    dialog.value = false
    done.value = t('account.onprem.saved')
    await load()
  } catch (err) {
    const said = refusal(err)
    error.value = t(said.textKey)
    errorResetLink.value = said.resetLink
  } finally {
    busy.value = false
  }
}

/** #1444: the code that proves it, mailed to the person's own address; the mail names the org and what it sets. */
async function askCode() {
  if (!editing.value) return
  mailing.value = true
  error.value = codeSent.value = ''
  errorResetLink.value = false
  try {
    const { data } = await httpClient.post('/auth/onprem/code', { org: editing.value.org.orgId, kind: editing.value.kind })
    codeSent.value = t('account.onprem.codeSent', { email: data?.sentTo ?? '' })
  } catch (err) {
    const said = refusal(err)
    error.value = t(said.textKey)
    errorResetLink.value = said.resetLink
  } finally {
    mailing.value = false
  }
}

/** Removes the person's credential of `kind` from every server: the route names an org, and lgrai.app removes every org's. */
async function remove(org: OrgRow, kind: Kind) {
  removing.value = kind
  cardError.value = done.value = ''
  try {
    await httpClient.delete(`/auth/onprem/${org.orgId}/${kind}`)
    done.value = kind === 'password' ? t('account.onprem.removedPassword') : t('account.onprem.removedPin')
    await load()
  } catch (err) {
    cardError.value = t(refusal(err).textKey)
  } finally {
    removing.value = ''
  }
}

onMounted(load)
defineExpose({ load })
</script>
