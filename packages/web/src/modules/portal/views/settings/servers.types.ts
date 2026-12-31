/** A shop server (master) of this org as `GET /org/:orgId/nodes` answers it (`node.controller.ts`): the Servers page's row. */
import type { NodeAlarm } from 'ui-shared/composables/useNodeAlarms'
import type { WayBack } from './way-back-card'

export interface ServerRow {
  id: string
  name: string
  linkLevel: 'control' | 'full'
  status: 'active' | 'revoked'
  ephemeral: boolean
  os?: { platform?: string; version?: string }
  versions?: { app?: string }
  lastSeenAt?: string
  cloneAlarm?: boolean
  /** FR-20.51 (P3-7): what the server says of this org: its database went back, its numbering is locked. */
  orgState?: { at?: string; wentBack?: { at?: string; reason: string; detail?: string }; numbering?: { since?: string; reason: string; detail?: string } } | null
  connected?: { interactive: boolean; bulk: boolean }
  /** FR-20.59: what global relays for this org on the server, and whether its admin chose that (else the link level decides). */
  relays?: { mail: boolean; mailChosen: boolean; documents: boolean; documentsChosen: boolean }
  /** FR-20.101 (P3-8): what the server's health and its mirror say needs a person (a mirror's lag: this org's only). */
  alarms?: NodeAlarm[]
  /** FR-20.153: of the server that writes the organization alone. */
  wayBack?: WayBack | null
  health?: {
    appVersion?: string
    diskFreeBytes?: number
    apiOk?: boolean
    /** #952: `failing` carries the helper's last `error`, `failedAt` and `nextTryAt` (none from an older server). */
    update?: { state?: string; available?: string; reason?: string; blockedWindows?: number; alarm?: boolean; error?: string; failedAt?: string; nextTryAt?: string; returnFailed?: { version: string; from: string }; lastStep?: boolean; inTheWay?: { by: string; why: string } }
    nightRestart?: { since?: string; waiting?: string; blockedNights?: number; alarm?: boolean }
    errorAnswers?: ErrorAnswers
  } | null
}

/** FR-20.140: the errors among the answers since an update by a handover, its API's exits, and the version before's when known. */
export interface ErrorAnswers {
  errors: number
  answers: number
  secs: number
  exits: number
  before?: { errors: number; answers: number }
}

/** FR-20.69 (P3-3): an org's files and records on lgrai.app while one of its servers is its home. */
export interface MirrorFiles {
  home: string
  files: boolean
  referenced: number
  held: number
  arriving: number
  waiting: number
  missingOnMaster: number
  failing: number
  complete: boolean
  /** FR-20.70 (P3-7f): the last reconcile of the copy, after the server lost the record of its changes. */
  reconcile: { since: string; doneAt: string | null; deleted: number; kept: Array<{ number: string; at: string }>; asked: number | null; byHand?: boolean } | null
  /** B32: whether an administrator can ask for one now, why not, and an ask the server has not started. */
  ask?: { can: boolean; why: string | null; askedAt: string | null; lapsed: boolean }
  /** B32: what the last pass over the files no record names found. */
  sweep?: { at: string; mode: 'report' | 'remove'; held: string[]; unnamed: number; unnamedBytes: number; graceDays: number; lastRemoved: { at: string; files: number; bytes: number } | null } | null
  /** FR-20.65 (P3-2c): the server's documents lgrai.app set aside instead of writing. */
  deadLetters: { open: number; items: Array<{ coll: string; id: string; reason: string; detail: string | null; at: string; attempts: number }> }
}
