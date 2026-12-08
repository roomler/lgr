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
          data-testid="invite-role-select"
        />
        <v-alert v-if="refusal" type="error" variant="tonal" density="compact" data-testid="invite-refused">{{ refusal }}</v-alert>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn @click="close">{{ $t('common.cancel') }}</v-btn>
        <v-btn color="primary" :loading="sending" :disabled="!form.targetEmail.trim()" data-testid="invite-send" @click="send">
          {{ $t('settings.sendInvite') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useInviteStore } from '../../store/invite.store'
import { inviteErrorText } from './invite-errors'

const props = defineProps<{ modelValue: boolean; roles: Array<{ id: string; name: string }>; defaultRoleId: string }>()
const emit = defineEmits<{ 'update:modelValue': [open: boolean]; done: [answer: unknown] }>()
const { t } = useI18n()
const inviteStore = useInviteStore()
const sending = ref(false)
const refusal = ref('')
const form = reactive({ targetEmail: '', assignRoleId: '' })

// A fresh form each time it opens, on the organisation's default role.
watch(() => props.modelValue, open => {
  if (!open) return
  Object.assign(form, { targetEmail: '', assignRoleId: props.defaultRoleId })
  refusal.value = ''
})

function close() {
  emit('update:modelValue', false)
}

async function send() {
  sending.value = true
  refusal.value = ''
  try {
    const answer = await inviteStore.createInvite({ targetEmail: form.targetEmail.trim(), ...(form.assignRoleId ? { assignRoleId: form.assignRoleId } : {}) })
    close()
    emit('done', answer)
  } catch (e) {
    // The dialog stays open with the refusal's words: the address or the role can be changed and sent again.
    refusal.value = inviteErrorText(e, t)
  } finally {
    sending.value = false
  }
}
</script>
