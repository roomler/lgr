<template>
  <v-dialog :model-value="modelValue" max-width="520" :persistent="saving" @update:model-value="emit('update:modelValue', $event)">
    <v-card data-testid="by-hand-dialog">
      <v-card-title class="text-wrap">{{ $t(own ? 'cashRegister.byHand.own.title' : numberOnly ? 'cashRegister.receipt.bringNumber' : 'cashRegister.byHand.title') }}</v-card-title>
      <v-card-text>
        <template v-if="!asking">
          <p class="text-body-2 mb-4">{{ $t(own ? 'cashRegister.byHand.own.intro' : numberOnly ? 'cashRegister.byHand.numberIntro' : 'cashRegister.byHand.intro') }}</p>
          <!-- What was counted before stays as it was. -->
          <p v-if="own && sessionClosed" class="text-body-2 mb-4" data-testid="own-receipt-closed">{{ $t('cashRegister.byHand.own.sessionClosed') }}</p>
          <!-- Which device's slip: a shop can have two, and a number of the other one would be cited on this one's. -->
          <p v-if="device && !asksWhich" class="text-body-2 font-weight-medium mb-4" data-testid="by-hand-device">{{ $t('cashRegister.byHand.device', { device }) }} {{ now }}</p>
          <!-- #1742: LGR cannot know which of them it was, and its storno prints on that one alone. #1751: one that left the warehouse says so in the list, and once more when it is chosen. -->
          <p v-if="asksWhich" class="text-body-2 mb-4" data-testid="by-hand-which-hint">{{ $t('cashRegister.byHand.whichDeviceHint') }}</p>
          <v-select
            v-if="asksWhich"
            v-model="chosen"
            :items="devices"
            :label="$t('cashRegister.byHand.whichDevice')"
            :item-props="d => ({ subtitle: d.now || undefined, class: 'by-hand-device-item' })"
            class="mb-3"
            data-testid="by-hand-which-device"
          />
          <v-alert v-if="asksWhich && now" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="by-hand-device-left">{{ now }} {{ $t('cashRegister.byHand.deviceNow.chosen', { number: chosen }) }}</v-alert>
          <v-text-field
            v-model="number"
            :label="$t('cashRegister.receipt.receiptNumber')"
            :hint="oneStep ? undefined : $t('cashRegister.byHand.numberHint')"
            :persistent-hint="!oneStep"
            inputmode="numeric"
            maxlength="10"
            class="mb-3"
            data-testid="by-hand-number"
          />
          <div v-if="oneStep || typed" class="d-flex flex-wrap ga-3">
            <DateField v-model="date" :label="$t('cashRegister.foreignReceipt.date')" class="flex-grow-1" data-testid="by-hand-date" />
            <v-text-field v-model="time" type="time" :label="$t('cashRegister.foreignReceipt.time')" class="flex-grow-1" data-testid="by-hand-time" />
          </div>
          <v-alert v-else type="info" variant="tonal" density="compact" data-testid="by-hand-no-number">{{ $t('cashRegister.byHand.noNumber') }}</v-alert>
        </template>
        <!-- Asked once more: LGR cannot check it, and a slip of the finger would leave the sale with no receipt at all. -->
        <div v-else data-testid="by-hand-sure">
          <p>{{ $t('cashRegister.byHand.sure', { number: row.number, total }) }}</p>
          <p v-if="device" class="mt-3" data-testid="by-hand-device">{{ $t('cashRegister.byHand.device', { device }) }} {{ now }}</p>
          <p class="mt-3 font-weight-medium">{{ typed ? $t('cashRegister.byHand.sureNumber', { receipt: typed, date, time }) : $t('cashRegister.byHand.noNumber') }}</p>
        </div>
        <!-- What the server refused, or the number that collides with one LGR knows, which only the slip can settle. -->
        <v-alert v-if="refusal" type="warning" variant="tonal" density="compact" class="mt-3" data-testid="by-hand-refusal">{{ refusal }}</v-alert>
      </v-card-text>
      <v-card-actions class="flex-wrap">
        <v-spacer />
        <v-btn v-if="asking" variant="text" :disabled="saving" data-testid="by-hand-back" @click="back">{{ $t('cashRegister.byHand.back') }}</v-btn>
        <v-btn v-else variant="text" :disabled="saving" @click="emit('update:modelValue', false)">{{ $t('common.cancel') }}</v-btn>
        <v-btn v-if="!oneStep && !asking" color="primary" variant="flat" :disabled="incomplete" data-testid="by-hand-next" @click="next">{{ $t('cashRegister.byHand.next') }}</v-btn>
        <v-btn v-else color="primary" variant="flat" :loading="saving" :disabled="incomplete || !armed" data-testid="by-hand-confirm" @click="save">
          {{ $t(collides ? 'cashRegister.receipt.slipSaysThisNumber' : own ? 'common.confirm' : numberOnly ? 'common.save' : 'cashRegister.byHand.yes') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
/**
 * #1583: LGR could not print a sale's receipt, and a person printed it on the fiscal device by hand. They say so here, on
 * the settle door's right, with what the slip shows: its number, its date and its time, which a storno cites. The number may
 * be left out and brought later (`numberOnly`), here too, because the date and the time come with it.
 * #1617 (`own`): or LGR's own receipt came out after the sale was settled as not printed. It is the sale's then, by the same three.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import DateField from '../DateField.vue'
import { dayInZone, timeInZone } from '../../format/format'
import { httpClient } from '../../composables/useHttpClient'
import { SHOP_TIME_ZONE, receiptRefusalMessage } from '../../cash-register/receipt-refusal'
import { slipDevice, slipDeviceNow, type SlipDevice } from '../../cash-register/slip-device'

const props = defineProps<{
  modelValue: boolean
  orgUrl: string
  /** The sale, as the journal's row. */
  row: { id: string; number: string; date: string; fiscal: { receiptNumber?: string; printedAt?: string; deviceNumber?: string; deviceName?: string; slipDevices?: SlipDevice[]; numberOf?: SlipDevice } }
  /** Its total as the page shows it. */
  total: string
  /** Its receipt is on record as printed by hand already: only the number, or its correction. */
  numberOnly?: boolean
  /** What was found is LGR's own receipt; `corrects`: the number on record that this one replaces. */
  own?: boolean
  corrects?: string
  /** Its session is not open: the report it keeps still counts the sale as not printed. */
  sessionClosed?: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [open: boolean]; saved: []; stale: [] }>()
const { t } = useI18n()

const number = ref('')
const date = ref('')
const time = ref('')
const asking = ref(false)
const saving = ref(false)
const refusal = ref('')
const collides = ref(false)
/** The sale is not what the page shows any more: said here, and the page reads it again as this closes. */
let stale = false
/** #1742: the devices it can be of, for a sale made with the printer away; the person says which where there is more than one. */
const devices = computed(() => (oneStep.value ? [] : props.row.fiscal.slipDevices ?? []).map(d => ({ value: d.number, title: slipDevice({ deviceNumber: d.number, deviceName: d.name }), now: slipDeviceNow(t, d) })))
/** #1751: a sale that names none was made with several there, so one alone is asked about too, and is not chosen for the person. */
const asksWhich = computed(() => devices.value.length > (props.row.fiscal.deviceNumber ? 1 : 0))
const chosen = ref<string | null>(null)
const picked = computed(() => devices.value.find(d => d.value === chosen.value))
const device = computed(() => (devices.value.length ? picked.value?.title ?? '' : slipDevice(props.row.fiscal)))
const now = computed(() => (oneStep.value ? '' : picked.value?.now ?? slipDeviceNow(t, props.row.fiscal.numberOf)))
/**
 * ⚠ Whether the last button takes a press. Not for half a second after it appears, or after it comes to say something else
 * (the number collides): the second click of a double click lands on it, and nobody has read it.
 */
const armed = ref(true)
const ARM_MS = 500
let arming: ReturnType<typeof setTimeout> | undefined
function arm() {
  armed.value = false
  clearTimeout(arming)
  arming = setTimeout(() => { armed.value = true }, ARM_MS)
}
onBeforeUnmount(() => clearTimeout(arming))
/** Nothing to ask once more: the number is what it is about, and it is needed. */
const oneStep = computed(() => !!props.numberOnly || !!props.own)
const typed = computed(() => number.value.trim())
const incomplete = computed(() => (devices.value.length && !chosen.value) || (typed.value || oneStep.value ? !/^\d{1,10}$/.test(typed.value) || !date.value || !time.value : false))

watch(() => props.modelValue, (open) => {
  if (!open) {
    if (stale) emit('stale')
    stale = false
    return
  }
  const { receiptNumber, printedAt } = props.row.fiscal
  const has = props.numberOnly && !props.own && receiptNumber && printedAt
  number.value = has ? receiptNumber : ''
  // The day of the sale is where the date starts; the time only the slip knows.
  date.value = dayInZone(has ? printedAt : props.row.date, SHOP_TIME_ZONE)
  time.value = has ? timeInZone(printedAt, SHOP_TIME_ZONE) : ''
  chosen.value = devices.value.length && !asksWhich.value ? devices.value[0].value : null
  asking.value = false
  refusal.value = ''
  // Here the button that writes is there from the start.
  if (oneStep.value) arm()
}, { immediate: true })
// A confirm speaks for the number it was asked about, and for no other.
watch([number, date, time, chosen], () => { refusal.value = ''; collides.value = false })

function next() {
  refusal.value = ''
  asking.value = true
  arm()
}
function back() {
  asking.value = false
  refusal.value = ''
  collides.value = false
}

async function save() {
  // A button that shows its work still takes a key press.
  if (!armed.value || saving.value) return
  saving.value = true
  refusal.value = ''
  try {
    await httpClient.post(`${props.orgUrl}/cash-register/documents/${props.row.id}/settle`, {
      printed: true,
      ...(props.own ? { ownReceipt: true, ...(props.corrects === undefined ? {} : { corrects: props.corrects }) } : props.numberOnly ? {} : { byHand: true, ...(chosen.value ? { deviceNumber: chosen.value } : {}) }),
      ...(typed.value ? { receiptNumber: typed.value, printedAt: `${date.value}T${time.value}` } : {}),
      ...(collides.value ? { confirmNumber: true } : {}),
    })
    emit('update:modelValue', false)
    emit('saved')
  } catch (e: any) {
    collides.value = ['receipt_number_taken', 'receipt_number_off_device'].includes(e?.response?.data?.code)
    if (collides.value) arm()
    stale = ['receipt_not_by_hand', 'own_receipt_answered', 'by_hand_which_device'].includes(e?.response?.data?.code)
    refusal.value = receiptRefusalMessage(t, e, t('common.operationFailed'))
  } finally {
    saving.value = false
  }
}
</script>

<style scoped>
/* Where the device is now is read whole, on a phone too: it is what tells the wrong one. */
:global(.by-hand-device-item .v-list-item-title), :global(.by-hand-device-item .v-list-item-subtitle) { white-space: normal; display: block; }
</style>
