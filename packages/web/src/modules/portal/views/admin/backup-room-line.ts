/**
 * #1790: the room for the backups on a shop's own server, in the reader's language and with its numbers: on the backup page and on the
 * server's own page. The server says it only where there is something to say (`backup-status.service.ts#roomTold`).
 */
import { formatNumber } from 'ui-shared/format'

type Translate = (key: string, named: Record<string, unknown>) => string

export interface RoomTold {
  /** `short`: room for fewer nights than are set. `none`: the last night, or the backup before an update, found none. */
  state: 'short' | 'none'
  of?: 'night' | 'update'
  freeBytes: number
  floorBytes: number
  nightBytes?: number
  needBytes?: number
  nights?: number
  keep?: number
  fits?: number
}

export function sizeText(bytes?: number | null): string {
  if (bytes === undefined || bytes === null) return '—'
  const units = ['B', 'KB', 'MB', 'GB']
  let i = 0
  let v = bytes
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${formatNumber(v, { maxDecimals: i === 0 ? 0 : 1 })} ${units[i]}`
}

/** How much a person has to free, never told as less than it is: as the server and its mail say it (`upload-disk.ts#toFree`). */
export function toFree(r?: Partial<RoomTold> | null): number {
  const [mb, gb] = [1024 ** 2, 1024 ** 3]
  const lacks = Math.max((r?.needBytes ?? 0) + (r?.floorBytes ?? 0) - (r?.freeBytes ?? 0), mb)
  return lacks > 1023 * mb ? Math.ceil(lacks / gb * 10) / 10 * gb : Math.ceil(lacks / mb) * mb
}

/** The numbers every sentence about room takes. */
export const roomNumbers = (r?: Partial<RoomTold> | null) => ({
  need: sizeText(r?.needBytes), free: sizeText(r?.freeBytes), floor: sizeText(r?.floorBytes), night: sizeText(r?.nightBytes), more: sizeText(toFree(r)),
  nights: r?.nights ?? '—', keep: r?.keep ?? '—', fits: r?.fits ?? '—',
})

/** What there is to say, and what a person can do about it. */
export function roomLine(r: RoomTold, t: Translate): { title: string; hint: string; none: boolean } {
  const n = roomNumbers(r)
  if (r.state === 'none') return { title: t(r.of === 'update' ? 'backup.room.noneUpdate' : 'backup.room.noneNight', n), hint: t(r.of === 'update' ? 'backup.room.noneUpdateHint' : 'backup.room.noneHint', n), none: true }
  return { title: t('backup.room.short', n), hint: t('backup.room.shortHint', n), none: false }
}

/** Why a run in the list failed: in the reader's language where the server gave a code, its own sentence otherwise. */
export function failureText(run: { status?: string; reason?: string; reasonCode?: string; room?: Partial<RoomTold> | null }, t: Translate): string {
  if (run.status !== 'failed') return ''
  if (run.reasonCode === 'server_ended') return t('backup.room.serverEnded', {})
  if (run.reasonCode === 'no_room') return run.room ? t('backup.room.reason', roomNumbers(run.room)) : t('backup.room.reasonPlain', {})
  return run.reason ?? ''
}
