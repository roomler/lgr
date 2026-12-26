<template>
  <!-- FR-31.22: find a document by its number, from any screen. A button in the top bar (Ctrl+K) opens the field. As the
       person types (owner, 2026-12-13), the documents whose number contains it list under the field, at most ten, with
       a word when more match; ↑/↓ choose a row, Enter or a click opens it, and Enter opens the one match. A match found
       while typing is never opened by itself. The bar has no room for an open field at 1366 px (FR-31.20), so the field
       opens under its button. -->
  <v-menu
    v-model="open"
    location="bottom end"
    :close-on-content-click="false"
    offset="4"
  >
    <template #activator="{ props: menuProps }">
      <v-btn
        v-bind="menuProps"
        icon="mdi-magnify"
        variant="text"
        size="small"
        :aria-label="$t('shell.jump.open')"
        :title="$t('shell.jump.open')"
        data-testid="shell-jump"
      />
    </template>

    <v-card min-width="320" max-width="440" data-testid="shell-jump-panel">
      <v-card-text class="pb-2">
        <!-- Enter stops here: the menu's own Enter moves on to the next control and, with none, closes the panel. -->
        <v-text-field
          ref="field"
          v-model="number"
          :label="$t('shell.jump.label')"
          :hint="$t('shell.jump.hint')"
          persistent-hint
          density="compact"
          variant="outlined"
          prepend-inner-icon="mdi-magnify"
          :loading="busy"
          autocomplete="off"
          spellcheck="false"
          role="combobox"
          aria-autocomplete="list"
          aria-controls="shell-jump-list"
          :aria-expanded="answer?.matches.length ? 'true' : 'false'"
          :aria-activedescendant="highlight >= 0 ? `shell-jump-row-${highlight}` : undefined"
          data-testid="shell-jump-field"
          @keydown.enter.prevent.stop="onEnter"
          @keydown.down.prevent="move(1)"
          @keydown.up.prevent="move(-1)"
        />
      </v-card-text>

      <v-card-text v-if="failure" class="pt-0 text-error" role="alert" data-testid="shell-jump-failed">{{ failure }}</v-card-text>

      <template v-else-if="answer">
        <v-card-text v-if="!answer.matches.length" class="pt-0" role="status" data-testid="shell-jump-none">
          {{ $t('shell.jump.none', { number: answer.number }) }}
        </v-card-text>
        <template v-else>
          <v-card-text v-if="answer.matches.length > 1" class="pt-0 pb-1 text-medium-emphasis" role="status">
            {{ answer.exact ? $t('shell.jump.several', { number: answer.number }) : $t('shell.jump.contains', { number: answer.number }) }}
          </v-card-text>
          <v-list
            id="shell-jump-list"
            role="listbox"
            density="compact"
            max-height="400"
            class="py-0 overflow-y-auto"
            data-testid="shell-jump-list"
          >
            <v-list-item
              v-for="(m, i) in answer.matches"
              :id="`shell-jump-row-${i}`"
              :key="`${m.family}:${m.id}`"
              role="option"
              :aria-selected="i === highlight ? 'true' : 'false'"
              :active="i === highlight"
              color="primary"
              :prepend-icon="documentIcon(m)"
              :title="m.number"
              :subtitle="subtitleOf(m)"
              :data-testid="`shell-jump-match-${m.number}`"
              @click="openMatch(m)"
            />
          </v-list>
          <v-card-text v-if="answer.more" class="pt-2 pb-3 text-caption" role="status" data-testid="shell-jump-more">
            <v-icon icon="mdi-information-outline" size="small" class="mr-1" />{{ $t('shell.jump.more', { n: answer.matches.length }) }}
          </v-card-text>
        </template>
      </template>
    </v-card>
  </v-menu>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAppStore } from 'ui-shared/stores/app.store'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { sessionViewer } from 'ui-shared/composables/useStorageIdentity'
import { readsDocuments } from 'ui-shared/nav/page-registry'
import { formatDate } from 'ui-shared/format'
import { lookupNumber, type LookupAnswer, type LookupMatch } from 'config/document-lookup'
import {
  JUMP_PAUSE_MS, documentIcon, documentKindKey, documentRoute, enterStep, isJumpShortcut, moveHighlight, searchesAsTyped,
} from '../document-route'

const { t } = useI18n()
const router = useRouter()
const appStore = useAppStore()

const open = ref(false)
const number = ref('')
const busy = ref(false)
const answer = ref<LookupAnswer | null>(null)
const failure = ref('')
/** The row ↑/↓ chose, -1 for none. */
const highlight = ref(-1)
const field = ref<{ focus?: () => void; select?: () => void } | null>(null)
/** Each question's number: an answer to an older one is dropped. */
let questions = 0
let pause: ReturnType<typeof setTimeout> | undefined
/** The question on its way, so Enter waits for it instead of asking again. */
let asking: { number: string; reply: Promise<LookupAnswer | null> } | null = null

function subtitleOf(m: LookupMatch): string {
  return [
    t(documentKindKey(m)),
    m.date ? formatDate(m.date) : '',
    m.contactName ?? '',
    m.draftNumber ? t('shell.jump.viaDraft', { number: m.draftNumber }) : '',
  ].filter(Boolean).join(' · ')
}

function openMatch(m: LookupMatch) {
  open.value = false
  number.value = ''
  answer.value = null
  void router.push(documentRoute(m, readsDocuments(sessionViewer())))
}

/** What the number names, asked of the server; it shows as the list. Resolves to null when a newer question replaced it. */
function ask(text: string): Promise<LookupAnswer | null> {
  if (asking?.number === text) return asking.reply
  const orgId = appStore.currentOrg?.id
  if (!text || !orgId) return Promise.resolve(null)
  const mine = ++questions
  busy.value = true
  failure.value = ''
  const reply = httpClient.get<LookupAnswer>(`/org/${orgId}/lookup/documents`, { params: { number: text } }).then(
    ({ data }) => {
      if (mine !== questions) return null
      answer.value = data
      // The one match is the row Enter opens: it shows as chosen.
      highlight.value = data.matches.length === 1 ? 0 : -1
      return data
    },
    (e: unknown) => {
      if (mine !== questions) return null
      answer.value = null
      const said = (e as { response?: { data?: { message?: unknown } } })?.response?.data?.message
      failure.value = typeof said === 'string' && said ? said : t('shell.jump.failed')
      return null
    },
  ).finally(() => {
    if (mine !== questions) return
    busy.value = false
    asking = null
  })
  asking = { number: text, reply }
  return reply
}

/** Enter: the chosen row, or the one match. Pressed before the pause ended, it asks at once and opens the one match. */
async function onEnter() {
  clearTimeout(pause)
  const step = enterStep(number.value, answer.value, highlight.value)
  if (step !== 'ask') {
    if (step) openMatch(step)
    return
  }
  const text = lookupNumber(number.value)
  const reply = await ask(text)
  // Opened only while it is still the number in the field.
  if (reply?.matches.length === 1 && lookupNumber(number.value) === text) openMatch(reply.matches[0]!)
}

function move(step: 1 | -1) {
  highlight.value = moveHighlight(highlight.value, answer.value?.matches.length ?? 0, step)
  // The chosen row stays in sight when the list scrolls.
  void nextTick(() => document.getElementById(`shell-jump-row-${highlight.value}`)?.scrollIntoView({ block: 'nearest' }))
}

// A new number is a new question: what the last one answered goes, and the new one is asked after a pause in typing.
// A space added at an end asks nothing new.
watch(number, (typed) => {
  clearTimeout(pause)
  const now = lookupNumber(typed)
  if (now && (answer.value?.number === now || asking?.number === now)) return
  questions++
  asking = null
  busy.value = false
  answer.value = null
  failure.value = ''
  highlight.value = -1
  if (searchesAsTyped(typed)) pause = setTimeout(() => void ask(now), JUMP_PAUSE_MS)
})

watch(open, (isOpen) => {
  if (!isOpen) return
  // The menu draws its content as it opens: the field is there a moment later.
  setTimeout(() => {
    field.value?.focus?.()
    field.value?.select?.()
  }, 50)
})

function onKeydown(e: KeyboardEvent) {
  if (!isJumpShortcut(e)) return
  // The browser's own Ctrl+K (its search box) never opens over the app.
  e.preventDefault()
  if (open.value) field.value?.focus?.()
  else open.value = true
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  clearTimeout(pause)
})
</script>
