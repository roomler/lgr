/**
 * FR-20.154: the unlock of the numbering refused, since the last numbers kept on the backup drive are not known. The server
 * decides whether a person may go on without them (`goOn`), and checks their yes. A server from before it never answers so,
 * and is never sent one.
 */
import type { useI18n } from 'vue-i18n'
import { formatDateTime } from 'ui-shared/format'

type Translate = ReturnType<typeof useI18n>['t']

/** `reason`: why, in the person's language; the server's own English (`detail`) is for its log and an older page. */
export interface DriveRefusal { text: string; reason: string | null; goOn: boolean }
const REASONS = ['no_answer', 'no_rights', 'not_found', 'no_numbers', 'no_org']

/** What the page says of a refusal; null when it is none of the drive's. */
export function driveRefusal(data: { code?: string; folder?: string; goOn?: boolean; reason?: string; begun?: string; until?: string; again?: string } | null | undefined, t: Translate): DriveRefusal | null {
  const goOn = data?.goOn === true
  if (data?.code === 'drive_unsure') {
    // FR-20.155: its numbers are there and may not be the last ones; the server says since when they are kept there.
    const at = (when?: string) => (when ? formatDateTime(when) : '—')
    const away = data.again ? t('servers.lastNumbers.drive.reason.away', { until: at(data.until), again: at(data.again) }) : null
    return { text: t('servers.lastNumbers.drive.unsure', { folder: data.folder ?? '', begun: at(data.begun) }), reason: away, goOn }
  }
  const said = data?.code === 'drive_missing' ? 'missing' : data?.code === 'drive_silent' ? (goOn ? 'stillSilent' : 'silent') : null
  const why = REASONS.find(r => r === data?.reason)
  return said && { text: t(`servers.lastNumbers.drive.${said}`, { folder: data?.folder ?? '' }), reason: why ? t(`servers.lastNumbers.drive.reason.${why}`) : null, goOn }
}
