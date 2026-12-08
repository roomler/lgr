<template>
  <!--
    #510: what became of an invitation. It used to be a snackbar ("Saved successfully"), and no
    email ever went out, so the person was never told. The link shows in every case: an admin can
    always send it themselves.
    FR-20 B29: on a linked server the page passes `outcome` instead (`resultView`): recorded, with the link only when
    the email did not go out, or waiting on this server, with the reason's words.
  -->
  <v-dialog :model-value="!!result || !!linked" max-width="520" @update:model-value="v => { if (!v) emit('close') }">
    <v-card v-if="result || linked">
      <v-card-title>{{ $t('settings.inviteResult.title') }}</v-card-title>
      <v-card-text>
        <v-alert :type="alertType" variant="tonal" density="compact" class="mb-4" data-testid="invite-result-status">
          {{ statusText }}
        </v-alert>
        <div v-if="linked?.reasonKey" class="text-body-2 mb-4" data-testid="invite-result-reason">{{ $t(linked.reasonKey) }}</div>
        <v-text-field
          v-if="link !== null"
          :model-value="link"
          :label="$t('settings.inviteResult.link')"
          readonly
          density="compact"
          variant="outlined"
          hide-details
          data-testid="invite-result-link"
        >
          <template #append-inner>
            <v-btn icon size="small" variant="text" :title="$t('settings.inviteResult.copy')" @click="copy">
              <v-icon>mdi-content-copy</v-icon>
            </v-btn>
          </template>
        </v-text-field>
        <div v-if="copied" class="text-caption text-success mt-1">{{ $t('settings.inviteResult.copied') }}</div>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn color="primary" @click="emit('close')">{{ $t('common.close') }}</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { resultView, type InviteOutcome } from './invite-admin-view'

/** `POST /org/:orgId/invite`'s answer: the link, and for an invite that names an address, the mail. */
export interface InviteResult {
  link: string
  targetEmail?: string | null
  email?: { sent: true; queued?: true } | { sent: false; reason: 'not_configured' | 'provider_error' }
}

const props = defineProps<{ result: InviteResult | null; outcome?: InviteOutcome | null }>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
const copied = ref(false)

watch(() => [props.result, props.outcome], () => { copied.value = false })

/** A linked server's invitation, recorded or waiting (a refusal stays in the dialog that sent it). */
const linked = computed(() => (props.outcome && props.outcome.kind !== 'refused' ? resultView(props.outcome) : null))
/** The link to show: always for a link invitation (#510), on a linked server only when the email did not go out. */
const link = computed(() => (linked.value ? linked.value.link : props.result?.link ?? null))

const alertType = computed(() => {
  if (linked.value) return linked.value.alert
  const r = props.result
  if (!r?.targetEmail) return 'info'
  return r.email?.sent ? 'success' : 'warning'
})

const statusText = computed(() => {
  if (linked.value) return t(linked.value.textKey, { email: linked.value.email })
  const r = props.result
  if (!r) return ''
  if (!r.targetEmail) return t('settings.inviteResult.shareLink')
  const email = r.targetEmail
  if (r.email?.sent) return t(r.email.queued ? 'settings.inviteResult.emailQueued' : 'settings.inviteResult.emailSent', { email })
  if (r.email?.reason === 'not_configured') return t('settings.inviteResult.emailNotConfigured', { email })
  return t('settings.inviteResult.emailFailed', { email })
})

async function copy() {
  if (!link.value) return
  try {
    await navigator.clipboard.writeText(link.value)
    copied.value = true
  } catch { /* the field is selectable; the admin copies it by hand */ }
}
</script>
