/** What `GET /org/:orgId/desktops/rollout` answers of each rollout, as the Desktops page reads it. */
export interface CheckResult { result: 'passed' | 'failed' | 'not_made'; reason?: string }
/** FR-20.128: what a till's shell found after its update. `holds`: the rollout waits for it, or for a person. */
export interface TillCheck {
  desktopId: string; at: string; outcome: 'proven' | 'back' | 'printer_owed' | 'held'; holds: boolean
  page: CheckResult; bridge: CheckResult; printer: CheckResult
  devices?: { id: string; bridge: CheckResult; printer: CheckResult }[]
}
export interface Rollout {
  /** #1494: the record as this page read it, sent back by *Release again*. Null: no record yet (#1506). */
  rev: number | null
  /** #1506: only where the version offered has no record yet: how many active tills do not run it. */
  behind?: number
  version: string; state: 'open' | 'stopped'; stoppedBy: string | null; stopReason: string | null; firstTillId: string | null
  turn: null | {
    desktopId: string; step: string; since: string; installingAt: string | null; refusing: boolean; legacy: boolean; silent: boolean
    /** #1434 mend 2: no word of the turn for 15 minutes: "End this till's turn", an Administrator's. */
    endable?: boolean
    /** FR-20.128: a turn to go back that somebody asked, and to which version. */
    back?: { by: string; to: string | null }
  }
  passed: string[]; failed: Array<{ desktopId: string; reason: string | null }>; skipped: string[]; waiting: Array<{ desktopId: string; since: string; reason: string }>; printerAwaited?: string[]
  /** #1672: the tills that hold the others with a printer, no answer of theirs awaited, and why; absent from a server from before it. */
  printerHeld?: { desktopId: string; why: 'runs' | 'unheard' | 'left' }[]
  /** #1672: the tills that went back from this version: they take it by themselves no more. */
  wentBack?: string[]
  /** #1672: the tills that would be the first to take it and keep no version to go back to. */
  noWayBack?: string[]
  /** Tills gone on without whose printing stays refused until each says a word naming that turn, or its devices are released. */
  silentRefused?: string[]
  /** FR-20 B59: tills somebody else installs, from the start of their install; absent from a server from before it. */
  alone?: AloneInstall[]
  /** #1488: tills that crash-loop on this version with no way back. */
  stuck?: Array<{ desktopId: string; name: string; fallback: string | null; reason: string | null }>
  /** FR-20.128; absent from a server from before it. */
  checks?: TillCheck[]
  /** FR-20.128, `stoppedBy: 'back'`: the till that goes back, and the administrator who asked it. */
  stoppedTill?: string | null
  stoppedWho?: string | null
  /** The administrators' asks to send a till back from this version. */
  backAsks?: BackAsk[]
  /** The last 24 hours' presses at each till, by a person there. */
  backPresses?: { desktopId: string; at: string; times: number }[]
  /** The tills whose way back could not be made. */
  backNotMade?: { desktopId: string; at: string; reason: string | null; to: string | null }[]
}
/** `silent`: no word for 15 minutes, so its devices may be released. */
export interface AloneInstall { desktopId: string; since: string; silent: boolean }
/** FR-20.128: an administrator's ask to send a till back: asked, taken by its shell, or ended (`ended` says how). */
export interface BackAsk {
  id: string
  desktopId: string; who: string | null; reason: string; at: string
  state: 'asked' | 'taken' | 'ended'; ended: string | null; endedBy?: string | null; why: string | null
}
