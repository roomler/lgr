import { defineStore } from 'pinia'
import { ref } from 'vue'
import { httpClient, quietly, saysLost } from 'ui-shared/composables/useHttpClient'
import { isOutcomeUnknown } from 'ui-shared/composables/idempotency'
import { downloadAsSession } from 'ui-shared/composables/useSessionDownload'
import { useAppStore } from './app.store'
import type { RoomTold } from '../views/admin/backup-room-line'
import { adviceFor, followRestore, type RestoreAsk } from './restore-follow'

/**
 * FR-13.27–13.37 (#24) — the state behind `admin/backup`.
 *
 * ⚠ Nothing here is a security control. Portal routes carry no client-side role gating, so a
 * signed-in user can type `/admin/backup` and this store will happily call every endpoint;
 * `sysAdmin` and `canCreate` below only decide what is worth SHOWING. The server decides: the
 * org's own admin makes, lists, verifies and downloads its backups, and `requireSysAdmin`'s
 * allow-list is the whole of the authorisation for restoring. Every method here expects to be
 * refused.
 *
 * Method names mirror the desktop shell's Tauri commands (`archive.rs`: `create_archive`,
 * `restore_archive`, `list_archives`, …) per FR-13.28, so `desktop-ui` can later be pointed at
 * this same view rather than growing a second, divergent one.
 */
export const useBackupStore = defineStore('backup', () => {
  const appStore = useAppStore()

  const runs = ref<any[]>([])
  const restores = ref<any[]>([])
  /** #1812: the safety copies that can be restored, the newest first. */
  const safetyCopies = ref<Array<{ filename: string; path: string; at: string; mode: string; files: boolean }>>([])
  /** Whether the server would let this caller use §5.7 at all. Presentation only. */
  const sysAdmin = ref(false)
  /** False when `BACKUP_SYS_ADMINS` is unset on the server — nobody can, not just this user. */
  const configured = ref(false)
  /** Whether "Create backup now" is this caller's to press: the org's own admin. Presentation only. */
  const canCreate = ref(false)
  /** How many an org admin may make in 24 hours, for the screen to say; null for an operator, who has no limit. */
  const createPerDay = ref<number | null>(null)
  /**
   * Whether §5.7 (restore, upload, the restore history) answers this caller: an operator, or since FR-13.26 P2 a role
   * the org's owner gave `backup.restore`. Presentation only.
   */
  const canRestore = ref(false)
  /** Whether that caller may also restore a file of their own: on lgrai.app only an operator. Presentation only. */
  const canUpload = ref(false)
  const loading = ref(false)
  const busy = ref(false)
  const error = ref('')
  /** The refusal's `code`, when the server gave one: the screen says those in the reader's language. */
  const errorCode = ref('')
  /** #1790: the numbers of a refusal for want of room on the disk. */
  const errorRoom = ref<Partial<RoomTold> | null>(null)
  /** #1790: what the server says of the room for its backups; null where there is nothing to say. */
  const room = ref<RoomTold | null>(null)
  /** The largest bundle the server takes, in bytes; 0 while it has not said. */
  const uploadMaxBytes = ref(0)
  /** How much of an upload has been sent, in percent; null when none is on its way. */
  const uploadPercent = ref<number | null>(null)
  /** What works at the server now, for the screen to say that it goes on. */
  const working = ref<RestoreAsk['mode'] | null>(null)
  /** #1729: its connection was cut and the server works on: the run as the server last told of it, or true before it has. */
  const cutOff = ref<any>(null)
  /** #1729: the run that stopped, or whose way back failed: a half-written restore's names its safety copy. */
  const stopped = ref<any>(null)
  /** How many inspections and restores the server does before the one this page waits for. */
  const ahead = ref(0)
  /** The last Inspect, which is what authorises an apply (FR-13.33). */
  const inspection = ref<any>(null)
  const lastRestore = ref<any>(null)

  const orgId = () => appStore.currentOrg?.id
  const base = () => `/org/${orgId()}/backup`

  /** An error the screen says in the reader's language, by its code. */
  const coded = (code: string) => Object.assign(new Error(code), { response: { data: { code, message: code } } })

  /** Every call funnels through here so a 403 renders as a message rather than a broken screen. */
  async function guarded<T>(fn: () => Promise<T>): Promise<T | null> {
    error.value = ''
    errorCode.value = ''
    errorRoom.value = null
    stopped.value = null
    busy.value = true
    try {
      return await fn()
    } catch (e: any) {
      const d = e?.response?.data
      error.value = [d?.message, d?.detail].filter(Boolean).join(' — ') || e?.message || 'Request failed'
      errorCode.value = typeof d?.code === 'string' ? d.code : ''
      errorRoom.value = d?.room ?? null
      if (d?.safetyFilename) stopped.value = d
      return null
    } finally {
      busy.value = false
    }
  }

  async function checkAccess() {
    if (!orgId()) return
    try {
      const { data } = await httpClient.get(`${base()}/access`)
      sysAdmin.value = !!data.sysAdmin
      configured.value = !!data.configured
      canCreate.value = !!(data.create ?? data.sysAdmin)
      createPerDay.value = Number(data.createPerDay) || null
      canRestore.value = !!(data.restore ?? data.sysAdmin)
      uploadMaxBytes.value = Number(data.uploadMaxBytes) || 0
      canUpload.value = !!(data.upload ?? canRestore.value)
    } catch {
      sysAdmin.value = false
      configured.value = false
      canCreate.value = false
      createPerDay.value = null
      canRestore.value = false
      canUpload.value = false
    }
  }

  async function listArchives() {
    if (!orgId()) return
    loading.value = true
    try {
      const { data } = await httpClient.get(`${base()}/runs`, { params: { size: 50 } })
      runs.value = data.runs || []
      room.value = data.room ?? null
    } catch {
      runs.value = []
      room.value = null
    } finally {
      loading.value = false
    }
  }

  async function listRestores() {
    if (!orgId() || !canRestore.value) return
    try {
      const { data } = await httpClient.get(`${base()}/restores`, { params: { size: 20 } })
      restores.value = data.runs || []
    } catch {
      restores.value = []
    }
  }

  async function listSafetyCopies() {
    if (!orgId() || !canRestore.value) return
    try {
      const { data } = await httpClient.get(`${base()}/safety-copies`)
      safetyCopies.value = data.copies || []
    } catch {
      safetyCopies.value = []
    }
  }

  /** FR-13.29 — dispatches a `BackgroundTask` and returns its id; it never blocks. */
  async function createArchive(variant: 'data' | 'full') {
    return guarded(async () => {
      const { data } = await httpClient.post(`${base()}/create`, { variant })
      return data
    })
  }

  async function taskStatus(taskId: string) {
    const { data } = await httpClient.get(`${base()}/task/${taskId}`)
    return data
  }

  /**
   * Download a bundle as THIS tab's session. A plain link would carry only the session cookie,
   * which names whichever org this browser entered last (multi-org sign-in: each tab has its own).
   */
  function download(runId: string, files = false) {
    return downloadAsSession(`${base()}/${runId}/download${files ? '?files=1' : ''}`, 'backup')
  }

  async function verifyArchive(runId: string) {
    return guarded(async () => {
      const { data } = await httpClient.get(`${base()}/${runId}/verify`)
      return data
    })
  }

  /**
   * FR-13.30 — multipart, with the server's own size cap rather than `upload.maxFileSize`.
   *
   * ⚠ A file over the cap is refused here, before it is sent (#1729): a server that answers in the middle of an upload
   * closes the connection, and the browser then shows no answer at all.
   */
  async function uploadBundle(file: File) {
    return guarded(async () => {
      if (uploadMaxBytes.value && file.size > uploadMaxBytes.value) throw coded('backup_upload_too_large')
      const form = new FormData()
      form.append('file', file)
      uploadPercent.value = 0
      try {
        const { data } = await httpClient.post(`${base()}/upload`, form, saysLost({
          headers: { 'Content-Type': 'multipart/form-data' },
          onUploadProgress: e => { uploadPercent.value = Math.round((e.progress ?? 0) * 100) },
        }))
        return data
      } catch (e: any) {
        // The server's gate says it before the route can.
        if (e?.response?.data?.code === 'body_too_large') throw coded('backup_upload_too_large')
        // A 413 with no code is a proxy's on the way, whose limit this server does not know.
        if (e?.response?.status === 413 && !e.response.data?.code) throw coded('backup_upload_refused_on_the_way')
        throw isOutcomeUnknown(e) ? coded('backup_upload_cut') : e
      } finally {
        uploadPercent.value = null
      }
    })
  }

  /**
   * #1729: sends an inspection or a restore, and answers with its run, also where the connection is cut before the server
   * has answered: `followRestore` then asks for the run until it has ended.
   */
  async function run(ask: RestoreAsk, send: () => Promise<{ data: any }>): Promise<any> {
    const org = orgId()
    const url = `${base()}/restores`
    const read = async () => (await httpClient.get(url, quietly({ params: { size: 20 } }))).data.runs || []
    const before = new Set<string>((await read()).map((r: any) => String(r._id)))
    working.value = ask.mode
    // It may wait for its turn behind other organisations' (`restore-queue.ts`): its row says how many are before it.
    const mine = (r: any) => !before.has(String(r._id)) && r.mode === ask.mode && r.status === 'running'
    const turn = setInterval(() => {
      read().then(runs => { ahead.value = working.value && orgId() === org ? runs.find(mine)?.ahead ?? 0 : 0 }, () => { /* asked again in a moment; the run's own answer says what went wrong */ })
    }, 4000)
    try {
      return (await send()).data
    } catch (e) {
      if (!isOutcomeUnknown(e)) throw e
      cutOff.value = true
      const followed = await followRestore(ask, before, async () => (orgId() === org ? read() : null), r => { cutOff.value = r })
      if (followed.ended !== 'finished') throw coded(followed.ended === 'not_begun' ? 'restore_not_begun' : 'restore_outcome_unknown')
      if (['completed', 'incomplete'].includes(followed.run.status)) return followed.run
      if (followed.run.status === 'stopped' && ask.mode === 'inspect') throw coded('inspect_stopped')
      const advice = adviceFor(followed.run)
      if (advice) {
        stopped.value = followed.run
        throw coded(advice)
      }
      throw { response: { data: { message: ask.mode === 'inspect' ? 'The bundle could not be inspected' : 'The restore did not complete', detail: followed.run.error } } }
    } finally {
      clearInterval(turn)
      ahead.value = 0
      working.value = null
      cutOff.value = null
    }
  }

  /** FR-13.33 — writes nothing; its result is the precondition for a writing restore. */
  async function inspect(source: { type: string; runId?: string; path?: string }) {
    inspection.value = null
    const data = await guarded(() => run({ mode: 'inspect', source }, () => httpClient.post(`${base()}/restore/inspect`, { source }, saysLost({}))))
    if (data) inspection.value = data
    return data
  }

  async function restoreArchive(opts: {
    source: { type: string; runId?: string; path?: string }
    mode: 'merge' | 'replace'
    remap?: boolean
    confirmSlug?: string
    restoreFiles?: boolean
  }) {
    const inspectionId = inspection.value?._id
    const data = await guarded(() => run(
      { mode: opts.mode, source: opts.source, inspectionId },
      () => httpClient.post(`${base()}/restore/apply`, { ...opts, inspectionId }, saysLost({})),
    ))
    if (data) {
      lastRestore.value = data
      // The screen must not keep offering an Inspect that has already been spent: a second
      // apply from the same result would be a second write nobody re-examined.
      inspection.value = null
      await listRestores()
      await listArchives()   // the safety bundle is new history too
    } else {
      await listRestores()   // a failed one is in the history too, and one whose outcome is not known may be
    }
    await listSafetyCopies()   // it made one, and the oldest may be gone
    return data
  }

  return {
    runs, restores, safetyCopies, sysAdmin, configured, canCreate, createPerDay, canRestore, canUpload, loading, busy, error, errorCode, errorRoom, room, inspection, lastRestore,
    uploadMaxBytes, uploadPercent, working, ahead, cutOff, stopped,
    checkAccess, listArchives, listRestores, listSafetyCopies, createArchive, taskStatus, download,
    verifyArchive, uploadBundle, inspect, restoreArchive,
  }
})
