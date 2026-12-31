<template>
  <!--
    FR-29.17 (D-5): the journal entries this organization's documents still owe. A banner with the counts, shown only
    when there are any; "Show" lists them with the document each is for and "Try again". #1459: and the automatic
    postings held as drafts, each with why (its period closed, its sides not equal, corrected since and to be posted, it reverses an entry held
    itself, or made anew after a person deleted it, #1885), in the order they are posted, each with "Post": a reversal comes after its original.
  -->
  <div v-if="owed || failed || held" class="mb-4" data-testid="owed-postings">
    <v-alert
      :type="failed ? 'error' : 'warning'"
      variant="tonal"
      density="compact"
    >
      <div class="d-flex align-center flex-wrap ga-2">
        <div>
          <div v-if="failed">{{ $t('accounting.journalEntry.postings.failed', { count: failed }) }}</div>
          <div v-if="owed">{{ $t('accounting.journalEntry.postings.owed', { count: owed }) }}</div>
          <div v-if="held" data-testid="held-postings">
            <div v-for="code in heldCodes" :key="code">{{ $t(`accounting.journalEntry.postings.held.${code}`, { count: heldFor[code] }) }}</div>
          </div>
        </div>
        <v-spacer />
        <v-btn size="small" variant="text" data-testid="owed-postings-toggle" @click="open = !open">
          {{ open ? $t('accounting.journalEntry.postings.hide') : $t('accounting.journalEntry.postings.show') }}
        </v-btn>
      </div>
    </v-alert>
    <v-table v-if="open && postings.length" density="compact" class="mt-2">
      <thead>
        <tr>
          <th>{{ $t('accounting.journalEntry.postings.columns.document') }}</th>
          <th>{{ $t('accounting.journalEntry.postings.columns.event') }}</th>
          <th>{{ $t('accounting.journalEntry.postings.columns.state') }}</th>
          <th class="text-end">{{ $t('accounting.journalEntry.postings.columns.attempts') }}</th>
          <th>{{ $t('accounting.journalEntry.postings.columns.lastError') }}</th>
          <th>{{ $t('accounting.journalEntry.postings.columns.createdAt') }}</th>
          <th />
        </tr>
      </thead>
      <tbody>
        <tr v-for="p in postings" :key="p.id">
          <td>{{ p.document?.number || '—' }}</td>
          <td>{{ eventLabel(p.event) }}</td>
          <td>
            <v-chip size="x-small" :color="p.state === 'failed' ? 'error' : 'warning'">
              {{ $t(`accounting.journalEntry.postings.states.${p.state}`) }}
            </v-chip>
          </td>
          <td class="text-end">{{ p.attempts }}</td>
          <td class="text-medium-emphasis">{{ p.lastError || '' }}</td>
          <td>{{ formatDate(p.createdAt) }}</td>
          <td class="text-end">
            <v-btn
              v-cap="'journal.create'"
              size="x-small"
              variant="text"
              :loading="retrying === p.id"
              @click="retry(p)"
            >
              {{ $t('accounting.journalEntry.postings.retry') }}
            </v-btn>
          </td>
        </tr>
      </tbody>
    </v-table>
    <v-table v-if="open && heldEntries.length" density="compact" class="mt-2" data-testid="held-postings-list">
      <thead>
        <tr>
          <th>{{ $t('accounting.journalEntry.postings.columns.entry') }}</th>
          <th>{{ $t('accounting.journalEntry.postings.columns.date') }}</th>
          <th>{{ $t('accounting.journalEntry.postings.columns.description') }}</th>
          <th>{{ $t('accounting.journalEntry.postings.columns.reason') }}</th>
          <th />
        </tr>
      </thead>
      <tbody>
        <tr v-for="e in heldEntries" :key="e.id">
          <td>{{ e.entryNumber }}</td>
          <!-- The org's day, as every report reads the entry (#1452): never the UTC day of its moment. -->
          <td>{{ formatDate(e.day) }}</td>
          <td>{{ e.description }}</td>
          <td class="text-medium-emphasis">{{ reasonOf(e) }}</td>
          <td class="text-end">
            <v-btn
              v-cap="'journal.post'"
              size="x-small"
              variant="text"
              :loading="posting === e.id"
              :data-testid="`held-post-${e.id}`"
              @click="post(e)"
            >
              {{ $t('accounting.post') }}
            </v-btn>
          </td>
        </tr>
      </tbody>
    </v-table>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { formatCurrency } from 'ui-shared/composables/useCurrency'
import { formatDate, intlLocale } from 'ui-shared/format'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { useAppStore } from '../../store/app.store'

interface OwedPosting {
  id: string
  event: string
  state: 'queued' | 'failed'
  attempts: number
  lastError?: string
  createdAt?: string
  document?: { kind: string; id: string; number?: string }
}

interface HeldEntry {
  id: string
  entryNumber: string
  /** The entry's day in the org's zone. */
  day: string
  description: string
  code: string
  /** The server's words, in English: shown only for a reason this page does not know. */
  reason: string
  sums?: { debit: number; credit: number; currency: string; base: boolean }
  /** The number of the entry it reverses. */
  reverses?: string
}

const emit = defineEmits<{ posted: [] }>()
const { t, te } = useI18n()
const appStore = useAppStore()
const { showSuccess, showError } = useSnackbar()

const owed = ref(0)
const failed = ref(0)
const postings = ref<OwedPosting[]>([])
const held = ref(0)
const heldEntries = ref<HeldEntry[]>([])
const HELD_CODES = ['unbalanced', 'ready', 'period_closed', 'original_held', 'made_again'] as const
const heldFor = ref<Partial<Record<string, number>>>({})
const heldCodes = computed(() => HELD_CODES.filter(code => heldFor.value[code]))
const open = ref(false)
const retrying = ref<string | null>(null)
const posting = ref<string | null>(null)

const url = () => `/org/${appStore.currentOrg?.id}/accounting/journal/postings`

function eventLabel(event: string): string {
  // The keys spell the event with underscores: a dot in a key is a level of the catalogue.
  const key = `accounting.journalEntry.postings.events.${event.replace(/\./g, '_')}`
  return te(key) ? t(key) : event
}

/** Why an entry is held, in the person's language, from what the server says of it. */
function reasonOf(e: HeldEntry): string {
  const key = `accounting.journalEntry.postings.reasons.${e.code}`
  if (!te(key)) return e.reason
  const base = appStore.currentOrg?.baseCurrency || 'EUR'
  const money = (n: number) => formatCurrency(n, e.sums?.base ? base : e.sums?.currency || base, intlLocale(appStore.locale))
  const why = e.sums
    ? t(key, { debit: money(e.sums.debit), credit: money(e.sums.credit), difference: money(Math.abs(e.sums.debit - e.sums.credit)) })
    : t(key, { day: formatDate(e.day), entry: e.reverses ?? '' })
  if (e.code !== 'unbalanced') return why
  return `${why} ${e.reverses ? t('accounting.journalEntry.postings.reasons.voidOriginal', { entry: e.reverses }) : t('accounting.journalEntry.postings.reasons.correctLines')}`
}

async function load() {
  try {
    const { data } = await httpClient.get(url())
    owed.value = data.owed ?? 0
    failed.value = data.failed ?? 0
    postings.value = data.postings ?? []
    held.value = data.held ?? 0
    heldFor.value = data.heldFor ?? {}
    heldEntries.value = data.heldEntries ?? []
  } catch {
    // The banner is a hint beside the journal: a list that did not load leaves the page as it was.
    owed.value = 0
    failed.value = 0
    postings.value = []
    held.value = 0
    heldEntries.value = []
  }
}

async function retry(p: OwedPosting) {
  retrying.value = p.id
  try {
    const { data } = await httpClient.post(`${url()}/${p.id}/retry`)
    const key = `accounting.journalEntry.postings.outcomes.${data.outcome}`
    if (data.outcome === 'done') {
      showSuccess(t(key))
      emit('posted')
    } else {
      showError(te(key) ? t(key) : String(data.outcome))
    }
  } catch (e: any) {
    showError(e?.response?.data?.message || t('common.operationFailed'))
  } finally {
    retrying.value = null
    await load()
  }
}

/** A held entry posted from the banner: refused while its period is closed, or before its original, in our words. */
async function post(e: HeldEntry) {
  posting.value = e.id
  try {
    await httpClient.post(`/org/${appStore.currentOrg?.id}/accounting/journal/${e.id}/post`)
    showSuccess(t('accounting.journalEntry.postings.outcomes.done'))
    emit('posted')
  } catch (err: any) {
    const refusal = `accounting.journalEntry.errors.${err?.response?.data?.code}`
    showError(te(refusal) ? t(refusal) : err?.response?.data?.message || t('common.operationFailed'))
  } finally {
    posting.value = null
    await load()
  }
}

onMounted(load)
defineExpose({ load })
</script>
