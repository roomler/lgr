/**
 * FR-20.20, #952: a master's update in one line, the same on the Servers page, the sys-admin Nodes page and the
 * server's own status page: what installs, what waits and why (after seven nights with
 * the alarm: what was in the way in the last of them, and the one thing to do), and an update whose last attempt failed, with its error and its next try. Before it, a way back and a return that
 * both failed (FR-20.140), which a person ends.
 */
import type { useI18n } from 'vue-i18n'
import { formatDateTime } from 'ui-shared/format'

export interface UpdateHealth {
  state?: string | null
  available?: string | null
  reason?: string | null
  blockedWindows?: number | null
  alarm?: boolean | null
  /** #952: the helper's last attempt failed (`failing`): what it said, and when it is tried again. */
  error?: string | null
  nextTryAt?: string | null
  /** The version the server stays on, not confirmed, and the one gone back to that did not run. */
  returnFailed?: { version: string; from: string } | null
  /** FR-20.146: `available` serves already, and what waits is the last step of its update, a restart of the server. */
  lastStep?: boolean | null
  /** FR-20.146: what kept the last night it waited in, by what an owner does about it (none from an older server). */
  inTheWay?: { by: string; why: string } | null
}

type Translate = ReturnType<typeof useI18n>['t']

/** The line, or '' when there is nothing to say here (up to date, or a state this page does not know). */
export function updateLine(u: UpdateHealth | null | undefined, t: Translate): string {
  return [returnFailedLine(u, t), offerLine(u, t)].filter(Boolean).join(' · ')
}

/** What a person does where a way back and the return after it both failed, or ''. */
export const returnFailedLine = (u: UpdateHealth | null | undefined, t: Translate) => (u?.returnFailed ? t('servers.returnFailed', { ...u.returnFailed }) : '')

function offerLine(u: UpdateHealth | null | undefined, t: Translate): string {
  if (u?.state === 'installing') return t('servers.updateInstalling', { version: u.available })
  if (u?.state === 'deferred') {
    const waits = t(u.lastStep ? 'servers.updateLastStep' : 'servers.updateWaits', { version: u.available, reason: u.reason ?? '' })
    return u.alarm ? `${waits} · ${alarmLine(u, t)}` : waits
  }
  if (u?.state === 'failing') {
    const failed = t('servers.updateFailing', { version: u.available, error: u.error ?? '' })
    // FR-20.150: a switch that is called off night after night fails each time, and the nights count.
    // #1883: what to do about a backup folder that does not answer is said from the first night on.
    const folder = u.inTheWay?.by === 'backupFolder' ? `${failed} · ${wayLine(u.inTheWay, u, t)}` : failed
    const failing = u.alarm ? `${failed} · ${alarmLine(u, t)}` : folder
    // Outside the window, or kept by tills: the next try, or why there is none to give.
    const next = u.nextTryAt ? t('servers.updateNextTry', { when: formatDateTime(u.nextTryAt) }) : u.reason
    return next ? `${failing} · ${next}` : failing
  }
  return ''
}

const IN_THE_WAY: Record<string, string> = {
  tills: 'servers.updateInTheWay.tills',
  desktop: 'servers.updateInTheWay.desktop',
  backup: 'servers.updateInTheWay.backup',
  backupRuns: 'servers.updateInTheWay.backupRuns',
  backupHangs: 'servers.updateInTheWay.backupHangs',
  backupFolder: 'servers.updateInTheWay.backupFolder',
  off: 'servers.updateInTheWay.off',
}

/** For how many nights, what was in the way in the last of them, and what to do. An older server counts open tills alone. */
function alarmLine(u: UpdateHealth, t: Translate): string {
  const way = u.inTheWay
  const nights = t(u.lastStep ? 'servers.updateLastStepAlarm' : way ? 'servers.updateAlarmNights' : 'servers.updateAlarm', { n: u.blockedWindows ?? 0 })
  return way ? `${nights} · ${wayLine(way, u, t)}` : nights
}

function wayLine(way: { by: string; why: string }, u: UpdateHealth, t: Translate): string {
  // ⚠ A restart is the last step itself; it installs no update that waits.
  const other = u.lastStep ? 'servers.updateInTheWay.other' : 'servers.updateInTheWay.otherUpdate'
  return t(IN_THE_WAY[way.by] ?? other, { why: way.why })
}

/** Said in red: kept out for seven nights, or failing, or no version runs clean. */
export const updateAlarmed = (u: UpdateHealth | null | undefined) => !!u?.returnFailed || u?.state === 'failing' || (u?.state === 'deferred' && !!u.alarm)
