<template>
  <!-- FR-20.128: nothing at all where no version is kept to go back to. -->
  <v-card v-if="back && back.state !== 'none'" variant="flat" border class="mt-4" data-card="go-back" :data-state="back.state">
    <v-card-item>
      <v-card-title class="text-subtitle-1">{{ $t('shell.goBack.title') }}</v-card-title>
    </v-card-item>
    <v-card-text class="pt-0">
      <div data-text="go-back">{{ words }}</div>
      <v-alert v-if="back.failed" type="warning" variant="tonal" density="comfortable" class="mt-3" data-alert="go-back-failed">
        {{ failedWords }}
      </v-alert>
    </v-card-text>
    <v-card-actions v-if="back.state === 'offered' || back.state === 'ordered' || back.state === 'alone' || back.mayCallOff" class="px-4 pb-4 pt-0 ga-2">
      <v-btn v-if="back.state === 'offered' || back.state === 'ordered'" size="small" variant="outlined" data-action="go-back" @click="asking = 'cost'">
        {{ $t('shell.goBack.button', { to: back.to }) }}
      </v-btn>
      <v-btn v-if="back.state === 'alone'" size="small" variant="flat" color="warning" data-action="go-back-alone" @click="asking = 'alone'">
        {{ $t('shell.goBack.aloneButton') }}
      </v-btn>
      <v-btn v-if="back.mayCallOff" size="small" variant="text" data-action="go-back-call-off" @click="run(goBackCallOff)">
        {{ $t('shell.goBack.callOff') }}
      </v-btn>
    </v-card-actions>

    <v-dialog :model-value="!!asking" max-width="520" data-dialog="go-back" @update:model-value="asking = null">
      <v-card v-if="asking">
        <v-card-title class="text-wrap">{{ $t(asking === 'alone' ? 'shell.goBack.aloneTitle' : 'shell.goBack.costTitle', names) }}</v-card-title>
        <v-card-text>{{ $t(asking === 'alone' ? 'shell.goBack.aloneCost' : 'shell.goBack.cost', names) }}</v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" data-action="go-back-no" @click="asking = null">{{ $t('shell.goBack.no') }}</v-btn>
          <v-btn variant="flat" color="warning" data-action="go-back-yes" @click="yes">
            {{ $t(asking === 'alone' ? 'shell.goBack.aloneYes' : 'shell.goBack.yes', names) }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-card>
</template>

<script setup lang="ts">
/**
 * FR-20.128: the till goes back to the version before because a person at it says so. What it costs is said
 * before the yes, and what it waits for after it. ⚠ Alone only where the server gave no answer, by a second
 * yes in other words: the shell refuses that yes once an answer came.
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { goBack, goBackAlone, goBackCallOff, onWayBack, wayBack, type WayBackView } from '../shell'

const { t, te } = useI18n()
const back = ref<WayBackView | null>(null)
const asking = ref<'cost' | 'alone' | null>(null)
const names = computed(() => ({ from: back.value?.from ?? '', to: back.value?.to ?? '' }))

const words = computed(() => {
  const b = back.value
  if (!b) return ''
  if (b.state !== 'waits') return t(`shell.goBack.state.${b.state}`, names.value)
  const key = `shell.goBack.waits.${b.reason}`
  return t(te(key) ? key : 'shell.goBack.waits.other', names.value)
})
const failedWords = computed(() => {
  const key = `shell.goBack.failed.${back.value?.failed}`
  return t(te(key) ? key : 'shell.goBack.failed.other', names.value)
})

async function load() {
  try {
    back.value = await wayBack()
  } catch {
    back.value = null
  }
  if (back.value?.ask && back.value.state === 'offered') asking.value = 'cost'
  if (asking.value === 'alone' && back.value?.state !== 'alone') asking.value = null
}

async function run(act: () => Promise<unknown>) {
  try {
    await act()
  } catch {
    /* the card says what there is now */
  }
  await load()
}

function yes() {
  const [what, to] = [asking.value, back.value?.to]
  asking.value = null
  if (what === 'alone') void run(goBackAlone)
  else if (to) void run(() => goBack(to))
}

let poll: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  void load()
  onWayBack(() => { void load() })
  poll = setInterval(() => { void load() }, 3000)
})
onUnmounted(() => clearInterval(poll))
</script>
