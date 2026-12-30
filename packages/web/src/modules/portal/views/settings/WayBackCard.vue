<template>
  <v-card variant="outlined" data-test="server-way-back">
    <v-card-title class="text-subtitle-1">{{ $t('serverStatus.wayBack.title') }}</v-card-title>
    <v-card-text>
      <template v-if="says.now">
        <p class="text-body-2 mb-1" data-test="way-back-now">{{ says.now }}</p>
        <p v-if="says.nowBy" class="text-caption text-medium-emphasis mb-1">{{ says.nowBy }}</p>
        <p v-if="says.until" class="text-body-2 mb-2" data-test="way-back-until">{{ says.until }}</p>
        <v-btn v-if="says.takeBack" v-cap="'servers.manage'" size="small" variant="tonal" prepend-icon="mdi-close" :loading="takingBack" data-test="way-back-take-back" @click="takeBack(says.takeBack)">{{ $t('serverStatus.wayBack.takeBack') }}</v-btn>
      </template>
      <template v-else-if="says.can">
        <p class="text-body-2 mb-1" data-test="way-back-intro">{{ says.intro }}</p>
        <p v-if="says.confirmed" class="text-caption text-medium-emphasis mb-2">{{ says.confirmed }}</p>
        <v-btn v-cap="'servers.manage'" size="small" color="warning" variant="tonal" prepend-icon="mdi-undo" data-test="way-back-ask" @click="open">{{ $t('serverStatus.wayBack.action', { to: wayBack.to }) }}</v-btn>
      </template>
      <p v-else class="text-body-2 mb-1" data-test="way-back-why">{{ says.why }}</p>
      <v-alert v-if="says.came" :type="says.cameBad ? 'warning' : 'info'" variant="tonal" density="compact" class="mt-3" data-test="way-back-last">
        {{ says.came }}
        <div v-if="says.cameBy" class="text-caption">{{ says.cameBy }}</div>
      </v-alert>
    </v-card-text>

    <v-dialog v-model="dialog" max-width="600">
      <v-card data-test="way-back-dialog">
        <v-card-title>{{ $t('serverStatus.wayBack.dialogTitle', { from: told.from, to: told.to }) }}</v-card-title>
        <v-card-text>
          <p v-for="line in before" :key="line" class="text-body-2 mb-2">{{ line }}</p>
          <v-text-field v-model="reason" :label="$t('serverStatus.wayBack.reason')" density="compact" maxlength="200" autocomplete="off" class="mt-3" data-test="way-back-reason" />
          <v-alert v-if="error" type="error" variant="tonal" density="compact" data-test="way-back-error">{{ error }}</v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="dialog = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn v-cap="'servers.manage'" color="warning" variant="flat" :disabled="!reason.trim()" :loading="asking" data-test="way-back-confirm" @click="confirm">{{ $t('serverStatus.wayBack.confirm') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-card>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { wayBackBefore, wayBackSays, wayBackWhy, type WayBack } from './way-back-card'

/** FR-20.152 (B48): the way back to the version before, asked on the server's own page by an administrator. */
const props = defineProps<{ wayBack: WayBack; orgId: string }>()
const emit = defineEmits<{ asked: [] }>()

const { t } = useI18n()
const { showSnackbar } = useSnackbar()
const says = computed(() => wayBackSays(props.wayBack, t))

const dialog = ref(false)
const reason = ref('')
const error = ref('')
const asking = ref(false)
/** What the dialog told the person, kept as it was opened: the page is read again meanwhile, and the yes is to these words. */
const told = ref<WayBack>(props.wayBack)
const before = computed(() => wayBackBefore(told.value, t))

function open() {
  told.value = props.wayBack
  reason.value = ''
  error.value = ''
  dialog.value = true
}

const codeOf = (e: unknown) => (e as { response?: { data?: { code?: string } } } | null)?.response?.data?.code

const takingBack = ref(false)
async function takeBack(ask: string) {
  takingBack.value = true
  try {
    await httpClient.post(`/org/${props.orgId}/server/way-back/take-back`, { ask })
    showSnackbar(t('serverStatus.wayBack.takenBackNow'), 'success')
  } catch (e) {
    showSnackbar(wayBackWhy(codeOf(e), t), 'error')
  } finally {
    takingBack.value = false
    emit('asked')
  }
}

async function confirm() {
  asking.value = true
  error.value = ''
  try {
    await httpClient.post(`/org/${props.orgId}/server/way-back`, { from: told.value.from, to: told.value.to, reason: reason.value.trim() })
    dialog.value = false
    showSnackbar(t('serverStatus.wayBack.askedNow'), 'success')
    emit('asked')
  } catch (e) {
    error.value = wayBackWhy(codeOf(e), t)
  } finally {
    asking.value = false
  }
}
</script>
