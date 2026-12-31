/**
 * FR-20.154: the unlock of the numbering refused, since the last numbers kept on the backup drive are not known. The server
 * decides whether a person may go on without them (`goOn`), and checks their yes. A server from before it never answers so,
 * and is never sent one.
 */
import type { useI18n } from 'vue-i18n'

type Translate = ReturnType<typeof useI18n>['t']

/** `reason`: why, in the person's language; the server's own English (`detail`) is for its log and an older page. */
export interface DriveRefusal { text: string; reason: string | null; goOn: boolean }
const REASONS = ['no_answer', 'no_rights', 'not_found', 'no_numbers']

/** What the page says of a refusal; null when it is none of the drive's. */
export function driveRefusal(data: { code?: string; folder?: string; goOn?: boolean; reason?: string } | null | undefined, t: Translate): DriveRefusal | null {
  const goOn = data?.goOn === true
  const said = data?.code === 'drive_missing' ? 'missing' : data?.code === 'drive_silent' ? (goOn ? 'stillSilent' : 'silent') : null
  const why = REASONS.find(r => r === data?.reason)
  return said && { text: t(`servers.lastNumbers.drive.${said}`, { folder: data?.folder ?? '' }), reason: why ? t(`servers.lastNumbers.drive.reason.${why}`) : null, goOn }
}
