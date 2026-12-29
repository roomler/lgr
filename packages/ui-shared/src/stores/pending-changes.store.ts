import { ref, computed } from 'vue'
import { defineStore } from 'pinia'
import type { PendingChangeEntry } from './pending-changes.types'

/** How many entries the panel holds (#1801). The person is asked before the oldest goes to make room (`usePendingChanges`). */
export const MAX_ENTRIES = 50

type NewEntry = Omit<PendingChangeEntry, 'id' | 'capturedAt' | 'orgId' | 'userId'>

/** What the leave dialog says beside its usual words (#1801). */
export interface LeaveNotice {
  /** The entries that go to make room for this one, the oldest first, when the panel is full. */
  going: PendingChangeEntry[]
  /** The browser stores no more and nothing is left to give way: leaving loses what was typed. */
  lost: boolean
}

function storageKey(orgId: string, userId: string) {
  return `lgr_pending_changes_${orgId}_${userId}`
}

// Leave-dialog decisions: 'cancel' = stay on page; 'ok' = leave (dialog persists);
// 'ack' = leave AND don't show this dialog again (persisted to localStorage).
export type LeaveDecision = 'cancel' | 'ok' | 'ack'

function dialogAckKey(userId: string) {
  return `lgr:pending-changes:dialog-ack:${userId}`
}

export const usePendingChangesStore = defineStore('pendingChanges', () => {
  const entries = ref<PendingChangeEntry[]>([])
  const currentOrgId = ref('')
  const currentUserId = ref('')
  // Guards persist() against captures that happen before load() ran (unknown storage key).
  // Deliberately NOT keyed on userId being non-empty: an empty-but-loaded userId still
  // yields a stable key, so data must never be silently dropped for it.
  const loaded = ref(false)

  // Singleton leave-dialog state. Activated by usePendingChanges() composable; rendered
  // by AppShell. We keep the resolver here (not in the dialog component) so the
  // composable can await it across navigation events.
  const leaveDialogOpen = ref(false)
  const leaveNotice = ref<LeaveNotice>({ going: [], lost: false })
  let leaveDialogResolver: ((d: LeaveDecision) => void) | null = null

  const count = computed(() => entries.value.length)

  function load(orgId: string, userId: string) {
    currentOrgId.value = orgId
    currentUserId.value = userId
    loaded.value = true
    try {
      const raw = localStorage.getItem(storageKey(orgId, userId))
      entries.value = raw ? JSON.parse(raw) : []
    } catch {
      entries.value = []
    }
  }

  /** Writes the list down; false when the browser refuses (its storage is full), and then what is stored stays as it was. */
  function persist(list: PendingChangeEntry[] = entries.value): boolean {
    if (!loaded.value || !currentOrgId.value) return true
    try {
      localStorage.setItem(storageKey(currentOrgId.value, currentUserId.value), JSON.stringify(list))
      return true
    } catch {
      return false
    }
  }

  /**
   * #1808: the list as the browser holds it now. Each tab writes the whole list, and hears of another tab's only after the
   * event has reached it: two tabs closed at once wrote each their own, and one of the two entries was gone.
   */
  function readAgain() {
    if (!loaded.value || !currentOrgId.value) return
    try {
      const raw = localStorage.getItem(storageKey(currentOrgId.value, currentUserId.value))
      if (raw !== JSON.stringify(entries.value)) entries.value = raw ? JSON.parse(raw) : []
    } catch { /* What cannot be read is not taken: this tab keeps its own list. */ }
  }

  /**
   * Keep what a form holds: the new entry's id, or null when there is no room for it, and then nothing changed.
   *
   * #1801: it stands beside every other entry, of its kind and of its record too. Only `from`, the entry the form was
   * opened from or has already kept, gives its place to it (`beside`, the entry the move opens, never does), and the
   * entries the person agreed to give up (`giveUp`). It used to take the place of any other new one of its kind, whose
   * lines were gone without a word. `over`: beyond `MAX_ENTRIES`, where the person cannot be asked (a tab that closes).
   */
  function capture(
    entry: NewEntry,
    { from, beside, giveUp = [], over = false }: { from?: string | null; beside?: string; giveUp?: string[]; over?: boolean } = {},
  ): string | null {
    readAgain()
    const rest = entries.value.filter(e => !(e.id === from && from !== beside) && !giveUp.includes(e.id))
    if (!over && rest.length >= MAX_ENTRIES) return null
    const full: PendingChangeEntry = {
      // A copy: the form's own lines are not the entry's, and an edit after this must not change what is kept.
      ...(JSON.parse(JSON.stringify(entry)) as NewEntry),
      id: crypto.randomUUID(),
      orgId: currentOrgId.value,
      userId: currentUserId.value,
      capturedAt: new Date().toISOString(),
    }
    const next = [full, ...rest]
    if (!persist(next)) return null
    entries.value = next
    return full.id
  }

  const but = (ids: readonly (string | null)[]) => entries.value.filter(e => !ids.includes(e.id))
  /** Whether one more entry has no room though those named were gone. */
  function isFull(without: readonly (string | null)[] = []): boolean {
    return but(without).length >= MAX_ENTRIES
  }

  /** The oldest entry but those named: the next to go when room is made. */
  function oldestBut(ids: readonly (string | null)[]): PendingChangeEntry | undefined {
    return but(ids).at(-1)
  }

  function remove(id: string) {
    readAgain()
    entries.value = entries.value.filter(e => e.id !== id)
    persist()
  }

  function removeAll() {
    entries.value = []
    persist()
  }

  function getById(id: string) {
    return entries.value.find(e => e.id === id)
  }

  // Cross-tab sync
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (e) => {
      if (e.key?.startsWith('lgr_pending_changes_') && currentOrgId.value && currentUserId.value) {
        if (e.key === storageKey(currentOrgId.value, currentUserId.value)) {
          try {
            entries.value = e.newValue ? JSON.parse(e.newValue) : []
          } catch { /* Another tab wrote what this one cannot read: this tab keeps its own list. */ }
        }
      }
    })
  }

  function isDialogAcknowledged(): boolean {
    if (!currentUserId.value) return false
    try {
      return localStorage.getItem(dialogAckKey(currentUserId.value)) === 'true'
    } catch { return false }
  }

  function acknowledgeDialog() {
    if (!currentUserId.value) return
    try { localStorage.setItem(dialogAckKey(currentUserId.value), 'true') } catch { /* Storage refused (quota, private browsing): the dialog shows again next time, which is all it costs. */ }
  }

  function requestLeaveDecision(notice: LeaveNotice = { going: [], lost: false }): Promise<LeaveDecision> {
    return new Promise<LeaveDecision>(resolve => {
      leaveNotice.value = notice
      leaveDialogResolver = resolve
      leaveDialogOpen.value = true
    })
  }

  function resolveLeaveDecision(decision: LeaveDecision) {
    leaveDialogOpen.value = false
    if (leaveDialogResolver) {
      const r = leaveDialogResolver
      leaveDialogResolver = null
      r(decision)
    }
  }

  return {
    entries,
    count,
    currentOrgId,
    currentUserId,
    leaveDialogOpen,
    leaveNotice,
    load,
    capture,
    isFull,
    oldestBut,
    remove,
    removeAll,
    getById,
    isDialogAcknowledged,
    acknowledgeDialog,
    requestLeaveDecision,
    resolveLeaveDecision,
  }
})
