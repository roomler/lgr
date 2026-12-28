/**
 * #356, #373, FR-20.130: two lines of a server's own status page: whether another machine uses its LAN address, and
 * what the night restart waits for.
 */
import type { useI18n } from 'vue-i18n'
import { formatDateTime } from 'ui-shared/format'
import type { ErrorAnswers } from './servers.types'

export interface AddressCheck {
  on?: boolean | null
  reason?: string | null
  address?: string | null
  conflict?: { address?: string | null; otherMac?: string | null; firstSeen?: string | null; at?: string | null; probableClone?: boolean | null; current?: boolean | null } | null
  /** Windows' own check, which looks when the computer starts or the address is set (FR-20.130): said as that, never as a watch. */
  byWindows?: boolean | null
  /** What this Windows does not have for that check to read; the rest is read. */
  notLookedAt?: string | null
  /** #1701: the server's fixed address, which Windows found taken and does not use until this computer starts again. */
  notUsed?: string | null
}

export interface NightRestart {
  since?: string | null
  waiting?: string | null
  blockedNights?: number | null
  alarm?: boolean | null
  /** The machine waits, for Windows to restart it (FR-20.130), not the server for its own restart. */
  byWindows?: boolean | null
}

type Translate = ReturnType<typeof useI18n>['t']

/** Windows says of some conflicts that there is one, and not with whom: the supervisor then records zeros. */
const NO_MAC = '00:00:00:00:00:00'

/** Whether the line is red: another machine was seen at the address of late, or Windows does not use it now. */
export const addressIsWrong = (a: AddressCheck | null | undefined): boolean => !!(a?.notUsed || a?.conflict?.current)

/**
 * #1701: what brings back a fixed address that Windows does not use. The other device may be gone by now: the record's
 * last time is the address's own, so it is said as that. A record of another address (it could not be written) is left out.
 */
function notUsedLine(address: string, conflict: AddressCheck['conflict'], t: Translate): string {
  const advice = t('serverStatus.addressNotUsed', { address })
  if (conflict?.address !== address) return advice
  const line = `${advice} ${t('serverStatus.addressNotUsedBy', seen(conflict, t))}`
  return conflict.probableClone ? `${t('serverStatus.addressNotUsedClone')} ${line}` : line
}

function seen(c: NonNullable<AddressCheck['conflict']>, t: Translate) {
  const mac = c.otherMac && c.otherMac !== NO_MAC ? c.otherMac : t('serverStatus.anotherMachine')
  return { address: c.address ?? '—', mac, since: c.firstSeen ? formatDateTime(c.firstSeen) : '—', last: c.at ? formatDateTime(c.at) : '—' }
}

/** The last conflict recorded, and whether the address is watched now: a record outlives its conflict, and says neither. */
export function addressLine(a: AddressCheck | null | undefined, t: Translate): string {
  if (!a) return '—'
  const off = a.on ? '' : t('serverStatus.addressOff', { reason: a.reason ?? '' })
  const part = a.notLookedAt ? ` · ${t('serverStatus.addressPart', { part: a.notLookedAt })}` : ''
  const c = a.conflict
  if (a.notUsed) return `${off ? `${off} · ` : ''}${notUsedLine(a.notUsed, c, t)}${part}`
  // Windows found nothing out about an address that is not there (the cable is out).
  if (!c && !off && a.byWindows && !a.address) return t('serverStatus.addressNone')
  if (!c) return (off || t(a.byWindows ? 'serverStatus.addressByWindows' : 'serverStatus.addressWatched', { address: a.address ?? '—' })) + part
  const conflict = t(c.probableClone ? 'serverStatus.addressClone' : 'serverStatus.addressConflict', seen(c, t))
  return (off ? `${off} · ${conflict}` : conflict) + part
}

export function restartLine(n: NightRestart | null | undefined, t: Translate): string {
  if (!n) return ''
  // Without a time nothing is known to wait: the server says that it cannot tell, and why.
  const what = { since: n.since ? formatDateTime(n.since) : '', reason: n.waiting ?? '' }
  const waits = !n.since ? what.reason : n.byWindows ? t('serverStatus.restartWaitsWindows', what) : t('serverStatus.restartWaits', what)
  if (!n.alarm) return waits
  return `${waits} · ${n.byWindows ? t('servers.restartAlarmWindows', { n: n.blockedNights }) : t('servers.restartAlarm', { n: n.blockedNights })}`
}

/**
 * FR-20.140: the errors among the answers since the server's update by a handover, beside those of the version before, while
 * that version's server still runs it. For a person to read: a broken report asked again and again is no reason to go back.
 * ⚠ The API's exits stand beside them (one that is down answers no error), and nothing is said before it answered or ended.
 */
export function errorsLine(e: ErrorAnswers | null | undefined, t: Translate): string | null {
  if (!e || (!e.answers && !e.exits)) return null
  const n = (of: { errors: number; answers: number }) => ({ n: of.errors, answers: of.answers })
  const said = [
    t('servers.errorAnswers', { ...n(e), hours: Math.max(1, Math.ceil(e.secs / 3600)) }),
    e.before && t('servers.errorAnswersBefore', n(e.before)),
    e.exits && t('servers.errorAnswersExits', { n: e.exits }),
  ].filter(Boolean).join(', ')
  return `${said} (${t('servers.errorAnswersNote')})`
}
