/**
 * FR-20.154: the unlock of the numbering refused, since the last numbers kept on the backup drive are not known. The server
 * decides whether a person may go on without them (`goOn`), and checks their yes. A server from before it never answers so,
 * and is never sent one.
 */
import type { useI18n } from 'vue-i18n'

type Translate = ReturnType<typeof useI18n>['t']

export interface DriveRefusal { text: string; goOn: boolean }

/** What the page says of a refusal; null when it is none of the drive's. */
export function driveRefusal(data: { code?: string; folder?: string; goOn?: boolean } | null | undefined, t: Translate): DriveRefusal | null {
  const goOn = data?.goOn === true
  const said = data?.code === 'drive_missing' ? 'missing' : data?.code === 'drive_silent' ? (goOn ? 'stillSilent' : 'silent') : null
  return said && { text: t(`servers.lastNumbers.drive.${said}`, { folder: data?.folder ?? '' }), goOn }
}
