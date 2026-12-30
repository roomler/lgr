<template>
  <div v-if="device" class="mt-2" data-testid="sale-number-device">
    <p>{{ $t('cashRegister.byHand.numberOf.itsDevice', { device: slipDevice({ deviceNumber: device.number, deviceName: device.name }) }) }} {{ slipDeviceNow(t, device) }}</p>
    <p v-if="printable" class="mt-1">{{ $t('cashRegister.byHand.numberOf.stillHere') }}</p>
    <p class="mt-1">{{ $t('cashRegister.byHand.numberOf.gone') }}</p>
  </div>
</template>

<script setup lang="ts">
/**
 * #1751: a sale with no receipt whose УНП is of a device that is out of use now, or stands in another warehouse: LGR prints its receipt on no
 * other. Where that device is, and what to do. `printable`: its session is open.
 */
import { useI18n } from 'vue-i18n'
import { slipDevice, slipDeviceNow, type SlipDevice } from '../../cash-register/slip-device'

defineProps<{ device?: SlipDevice; printable?: boolean }>()
const { t } = useI18n()
</script>
