<template>
  <!--
    FR-20 B29: the invitation dialog of a LINKED server, which the Users page and the Invitations page both open. The
    people of its organisations are lgrai.app's: an invitation names one address, is used once, and is accepted on
    lgrai.app, which the dialog says first. What it sends and what it says are decided in `invite-admin-view.ts`.
  -->
  <v-dialog :model-value="modelValue" max-width="480" persistent @update:model-value="close">
    <v-card>
      <v-card-title>{{ $t('settings.inviteUser') }}</v-card-title>
      <v-card-text>
        <v-alert type="info" variant="tonal" density="compact" class="mb-4" data-testid="invite-via-cloud">
          {{ $t('settings.inviteResult.viaCloud') }}
        </v-alert>
        <v-text-field
          v-model="form.targetEmail"
          :label="$t('common.email')"
          type="email"
          variant="outlined"
          density="compact"
          class="mb-2"
          data-testid="invite-email"
        />
        <v-select
          v-model="form.assignRoleId"
          :label="$t('access.ui.role')"
          :items="roles.map(r => ({ title: r.name, value: r.id }))"
          item-title="title"
          item-value="value"
          variant="outlined"
          density="compact"
          class="mb-2"
          data-testid="invite-role-select"
        />
        <!-- Whole hours; emptied is lgrai.app's default (`cleared`), not 0. -->
        <DecimalField
          v-model="form.expiresInHours"
          :decimals="0"
          :label="$t('settings.inviteResult.expiresIn')"
          :rules="[(v: unknown) => hoursAllowed(v) || $t('settings.inviteErrors.invalid_expiry')]"
          variant="outlined"
          density="compact"
          class="mb-2"
          data-testid="invite-hours"
          @cleared="form.expiresInHours = null"
        />
        <v-alert v-if="refusal" type="error" variant="tonal" density="compact" data-testid="invite-refused">{{ refusal }}</v-alert>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn @click="close">{{ $t('common.cancel') }}</v-btn>
        <v-btn color="primary" :loading="sending" :disabled="!body" data-testid="invite-send" @click="send">
          {{ $t('settings.sendInvite') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useFigures } from 'ui-shared/composables/typed-figures'
import DecimalField from 'ui-shared/components/DecimalField.vue'
import { useInviteStore } from '../../store/invite.store'
import { hoursAllowed, linkedInviteBody, outcomeOfAnswer, outcomeOfRefusal, type InviteOutcome } from './invite-admin-view'

const props = defineProps<{ modelValue: boolean; roles: Array<{ id: string; name: string }>; defaultRoleId: string }>()
const emit = defineEmits<{ 'update:modelValue': [open: boolean]; done: [outcome: InviteOutcome] }>()
const { t } = useI18n()
const { figuresRead } = useFigures()
const inviteStore = useInviteStore()
const sending = ref(false)
const refusal = ref('')
/** The hours: a number, or null when none is given (lgrai.app's default). */
const form = reactive<{ targetEmail: string; assignRoleId: string; expiresInHours: number | null }>({ targetEmail: '', assignRoleId: '', expiresInHours: null })
const body = computed(() => linkedInviteBody(form))

// A fresh form each time it opens, on the organisation's default role.
watch(() => props.modelValue, open => {
  if (!open) return
  Object.assign(form, { targetEmail: '', assignRoleId: props.defaultRoleId, expiresInHours: null })
  refusal.value = ''
})

function close() {
  emit('update:modelValue', false)
}

/** Recorded or waiting: closed, and the page shows the result. Refused: open, with its words, to change and send again. */
async function send() {
  if (!figuresRead()) return
  const request = body.value
  if (!request) return
  sending.value = true
  refusal.value = ''
  try {
    const answer = await inviteStore.createInvite(request)
    close()
    emit('done', outcomeOfAnswer(answer))
  } catch (e) {
    refusal.value = t(outcomeOfRefusal(e).textKey)
  } finally {
    sending.value = false
  }
}
</script>
