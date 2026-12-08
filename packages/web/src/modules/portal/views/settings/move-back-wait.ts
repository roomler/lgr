/**
 * FR-20.80, B31 (R11): what the Servers page shows of a move back that waits. What it waits on, with lgrai.app's
 * detail; and when the digests of its sales differ and the server was asked for their ids, the issued sales
 * lgrai.app's copy holds that the server lacks (the first 50 numbers, and how many more), that the move back cannot
 * finish while they are missing on the server, and what a person can do today: abort it with the card's own button
 * and go on working on the server. Nothing here points at a page or an action that does not exist.
 */
import type { useI18n } from 'vue-i18n'

type Translate = ReturnType<typeof useI18n>['t']

/** A move, as the page reads it from `GET /moves/current`. */
export interface MoveBackRow {
  state: string
  waiting?: { on: string; detail?: string | null } | null
  salesOnlyHere?: { count?: number | null; numbers?: string[] | null } | null
}

/** The wait in one line, and the sentences about the sales (none when none are named). */
export interface MoveBackWait {
  waiting: string
  sales: string[]
}

/** What the page shows of the move back's wait, or null while it waits on nothing (or is not catching up). */
export function moveBackWait(m: MoveBackRow, t: Translate): MoveBackWait | null {
  if (m.state !== 'copying' || !m.waiting) return null
  const numbers = m.salesOnlyHere?.numbers ?? []
  const count = m.salesOnlyHere?.count ?? 0
  const named = m.waiting.on === 'digests' && count > 0 && numbers.length > 0
  // lgrai.app's detail is English: of a digest wait whose sales are named, only the collections that differ, which
  // `digestDetail` (move-back.service.ts) puts before its `;`. The sales are said below, in the person's language.
  const detail = named ? m.waiting.detail?.split(';')[0] : m.waiting.detail
  const waiting = t('servers.moveBack.waitingFor', { what: t(`servers.moveBack.waiting.${m.waiting.on}`) }) + (detail ? ` (${detail})` : '')
  if (!named) return { waiting, sales: [] }
  const more = count - numbers.length
  const list = more > 0 ? t('servers.moveBack.salesMore', { numbers: numbers.join(', '), more }) : numbers.join(', ')
  return {
    waiting,
    sales: [
      t('servers.moveBack.salesOnlyHere', { n: count, numbers: list }),
      t('servers.moveBack.salesHold'),
      t('servers.moveBack.salesToday', { abort: t('servers.move.abort') }),
    ],
  }
}
