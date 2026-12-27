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

/** What a shell says of a way back that did not come to be. Anything else (a system's own text) is `other`. */
const WHY = ['installer_ended', 'installer_did_not_start', 'kept_installer_invalid', 'no_rollback_kept', 'back_below_min', 'turn_not_kept', 'called_off']
const whyText = (t: T, why: string | null): string => t(`desktops.rollout.back.why.${why && WHY.includes(why) ? why : 'other'}`, {})

/** A till that had its yes to go back and did not: its installer did not do it, or it was called off before. */
export function notMadeText(t: T, m: NonNullable<Rollout['backNotMade']>[number], version: string, nameOf: NameOf): string {
  return t(`desktops.rollout.back.${m.to ? 'notMade' : 'notMadeNoVersion'}`, { name: nameOf(m.desktopId), to: m.to, version, time: formatDateTime(m.at), why: whyText(t, m.reason) })
}

/** #1672: which tills hold the others with a printer and what ends it, a line for each cause. */
export function printerHeldTexts(t: T, held: Rollout['printerHeld'], nameOf: NameOf): string[] {
  return (['runs', 'unheard', 'left'] as const).flatMap(why => {
    const names = (held ?? []).filter(h => h.why === why).map(h => nameOf(h.desktopId))
    return names.length ? [t(`desktops.rollout.printerHeld.${why}`, { names: names.join(', ') })] : []
  })
}

/** An administrator's ask, where it stands. */
export function backAskText(t: T, a: BackAsk, nameOf: NameOf): string {
  return t(`desktops.rollout.back.ask.${a.state === 'ended' ? a.ended ?? 'back' : a.state}`, {
    name: nameOf(a.desktopId), who: a.who || t('desktops.rollout.back.someone', {}), time: formatDateTime(a.at), reason: a.reason, by: a.endedBy || t('desktops.rollout.back.someone', {}), ...(a.ended === 'cannot' ? { why: whyText(t, a.why) } : {}),
  })
}
