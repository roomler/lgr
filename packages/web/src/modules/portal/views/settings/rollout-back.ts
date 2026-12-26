import { formatDateTime } from 'ui-shared/format'
import type { BackAsk, Rollout } from './rollout.types'

/** FR-20.128: the words of a way back that somebody asked, on the Desktops page. */

type T = (key: string, named: Record<string, unknown>) => string
type NameOf = (desktopId: string) => string

const STOPS = ['person', 'admin', 'check', 'unsaid']

/** Why the rollout stopped: which till goes back, and who asked it. */
export function backStopText(t: T, r: Pick<Rollout, 'stopReason' | 'stoppedTill' | 'stoppedWho'>, nameOf: NameOf): string {
  const why = r.stopReason?.replace(/^back_/, '') ?? ''
  return t(`desktops.rollout.back.stopped.${STOPS.includes(why) ? why : 'unsaid'}`, {
    name: r.stoppedTill ? nameOf(r.stoppedTill) : '—',
    who: r.stoppedWho || t('desktops.rollout.back.someone', {}),
  })
}

/** An administrator's ask, where it stands. */
export function backAskText(t: T, a: BackAsk, nameOf: NameOf): string {
  return t(`desktops.rollout.back.ask.${a.state === 'ended' ? a.ended ?? 'back' : a.state}`, {
    name: nameOf(a.desktopId), who: a.who || t('desktops.rollout.back.someone', {}), time: formatDateTime(a.at), reason: a.reason, by: a.endedBy || t('desktops.rollout.back.someone', {}),
  })
}
