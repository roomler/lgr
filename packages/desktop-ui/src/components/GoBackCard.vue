<template>
  <!-- FR-20.128: nothing at all where no version is kept to go back to. -->
  <v-card v-if="back && back.state !== 'none'" variant="flat" border class="mt-4" data-card="go-back" :data-state="back.state">
    <v-card-item>
      <v-card-title class="text-subtitle-1">{{ $t('shell.goBack.title') }}</v-card-title>
    </v-card-item>
    <v-card-text class="pt-0">
      <div v-for="line in words" :key="line" data-text="go-back">{{ line }}</div>
      <v-alert v-if="closesWindow && back.window" :type="unheard ? 'warning' : 'info'" variant="tonal" density="comfortable" class="mt-3" data-alert="go-back-window">
        {{ $t(unheard ? 'shell.goBack.closeLoses' : 'shell.goBack.closeAsking') }}
      </v-alert>
      <v-alert v-if="back.failed" type="warning" variant="tonal" density="comfortable" class="mt-3" data-alert="go-back-failed">
        {{ failedWords }}
      </v-alert>
    </v-card-text>
    <v-card-actions v-if="mayPress || closesWindow || back.state === 'alone' || back.mayCallOff" class="px-4 pb-4 pt-0 ga-2">
      <v-btn v-if="mayPress" size="small" variant="outlined" data-action="go-back" @click="asking = 'cost'">
        {{ $t('shell.goBack.button', { to: back.to }) }}
      </v-btn>
      <v-btn v-if="back.state === 'alone'" size="small" variant="flat" color="warning" data-action="go-back-alone" @click="asking = 'alone'">
        {{ $t('shell.goBack.aloneButton') }}
      </v-btn>
      <v-btn v-if="closesWindow" size="small" variant="flat" :color="unheard ? 'warning' : 'primary'" data-action="go-back-close-window" @click="run(() => goBackCloseWindow(unheard))">
        {{ $t(unheard ? 'shell.goBack.closeAnyway' : 'shell.goBack.closeWindow') }}
      </v-btn>
      <v-btn v-if="back.mayCallOff" size="small" variant="text" data-action="go-back-call-off" @click="run(goBackCallOff)">
        {{ $t('shell.goBack.callOff') }}
      </v-btn>
    </v-card-actions>

    <v-dialog :model-value="!!asking" max-width="520" data-dialog="go-back" @update:model-value="asking = null">
      <v-card v-if="asking">
        <v-card-title class="text-wrap">{{ $t(asking === 'alone' ? 'shell.goBack.aloneTitle' : 'shell.goBack.costTitle', names) }}</v-card-title>
        <v-card-text>
          <template v-if="asking === 'alone'">{{ alone('aloneWhy') }} {{ $t('shell.goBack.aloneCost', names) }}</template>
          <template v-else>{{ $t('shell.goBack.cost', names) }}</template>
        </v-card-text>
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
 * before the yes, and what it waits for after it. ⚠ Alone only where the server gave no order, for the reason
 * it says, by a second yes in words that are true for that reason: the server is asked once more first.
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { goBack, goBackAlone, goBackCallOff, goBackCloseWindow, onWayBack, wayBack, type WayBackView } from '../shell'

const { t, te } = useI18n()
const back = ref<WayBackView | null>(null)
const asking = ref<'cost' | 'alone' | null>(null)
const names = computed(() => ({ from: back.value?.from ?? '', to: back.value?.to ?? '' }))

/** A question left over from a press before a restart has nobody behind it: the button is there again. */
const mayPress = computed(() => ['offered', 'ordered'].includes(back.value?.state ?? '') || (back.value?.state === 'asking' && !back.value.mayCallOff))
/** The cloud counts the till as selling while its window is open. */
const closesWindow = computed(() => ['waits', 'ordered'].includes(back.value?.state ?? '') && back.value?.reason === 'cloud_window_open')
/** Its page did not ask in time: closed from here it loses what is not finished in it, which is said before that press. */
const unheard = computed(() => back.value?.window === 'no_answer')

function known(group: string, code: string | null | undefined) {
  const key = `shell.goBack.${group}.${code}`
  return t(te(key) ? key : `shell.goBack.${group}.other`, names.value)
}
/** Why the server gave no order: `aloneState` on the card, `aloneWhy` in the question. */
const alone = (group: 'aloneState' | 'aloneWhy') => {
  const key = `shell.goBack.${group}.${back.value?.reason}`
  return t(te(key) ? key : `shell.goBack.${group}.no_answer`, names.value)
}

const words = computed(() => {
  const b = back.value
  if (!b || b.state === 'failed') return []
  if (b.state === 'alone') return [alone('aloneState')]
  if (b.state === 'waits') return [known('waits', b.reason)]
  if (b.state === 'stuck' && b.reason === 'turn_not_kept') return [t('shell.goBack.state.stuckDisk', names.value)]
  const state = t(`shell.goBack.state.${b.state}`, names.value)
  return b.state === 'ordered' && b.reason ? [state, known('waits', b.reason)] : [state]
})
const failedWords = computed(() => known('failed', back.value?.failed))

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
