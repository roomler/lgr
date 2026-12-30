/**
 * FR-20.152 (B48): what a server's own status page says of the way back to the version before: whether it can be asked and
 * why not, what was asked, and what came of it. The route answers codes (`way-back-ask.service.ts#wayBackView`); the words
 * are here, and a code the page does not know is never shown raw.
 */
import type { useI18n } from 'vue-i18n'
import { formatDateTime } from 'ui-shared/format'

type Translate = ReturnType<typeof useI18n>['t']

/** An ask, as the route shows it. `by` and `reason` only where a person of this organization asked. */
interface Asked { from: string; to: string; askedAt: string; by?: string; reason?: string }

export interface WayBack {
  from: string | null
  to: string | null
  by: 'handover' | 'restart'
  confirmedAt: string | null
  refused: string | null
  goingBack: { left: string | null; to: string | null; at: string | null } | null
  asked: Asked | null
  last: (Asked & { at: string | null; code: string }) | null
}

const WHY = [
  'supervisor_silent', 'at_the_server', 'state_missing', 'under_way', 'watched', 'returning', 'nothing_before', 'not_confirmed', 'settled', 'not_whole',
  'cannot_read', 'updating', 'till_turn', 'other_version', 'in_flight', 'not_made', 'reason_required', 'elsewhere',
]

/** Why not, by its code. */
export function wayBackWhy(code: string | null | undefined, t: Translate): string {
  return t(`serverStatus.wayBack.why.${code && WHY.includes(code) ? code : 'not_known'}`)
}

const versions = (a: Asked) => ({ from: a.from, to: a.to, when: formatDateTime(a.askedAt) })

/** What the card says. `can`: the button is there. */
export function wayBackSays(w: WayBack, t: Translate) {
  const { asked, goingBack, last } = w
  const by = (a: Asked | null) => (a?.by ? t('serverStatus.wayBack.by', { name: a.by, reason: a.reason ?? '' }) : '')
  const now = goingBack
    ? t('serverStatus.wayBack.going', { from: goingBack.left ?? '', to: goingBack.to ?? '' })
    : asked ? t('serverStatus.wayBack.asked', versions(asked)) : ''
  const can = !now && !w.refused && !!w.from && !!w.to
  let came = ''
  if (last && !goingBack) {
    came = last.code === 'marked'
      ? t('serverStatus.wayBack.lastMade', versions(last))
      : last.code === 'returned'
        ? t('serverStatus.wayBack.lastReturned', versions(last))
        : t('serverStatus.wayBack.lastNot', { when: formatDateTime(last.askedAt), why: wayBackWhy(last.code, t) })
  }
  return {
    can,
    now,
    nowBy: by(goingBack ? last : asked),
    intro: can ? t('serverStatus.wayBack.intro', { from: w.from!, to: w.to! }) : '',
    confirmed: can && w.confirmedAt ? t('serverStatus.wayBack.confirmed', { from: w.from!, when: formatDateTime(w.confirmedAt) }) : '',
    why: !now && !can ? wayBackWhy(w.refused, t) : '',
    came,
    cameBy: came ? by(last) : '',
    /** Something went wrong with the last one. */
    cameBad: !!last && last.code !== 'marked',
  }
}

/** What the person reads before the yes, in order. */
export function wayBackBefore(w: WayBack, t: Translate): string[] {
  const v = { from: w.from ?? '', to: w.to ?? '' }
  return [
    t('serverStatus.wayBack.nothingLost'),
    t(w.by === 'handover' ? 'serverStatus.wayBack.gapHandover' : 'serverStatus.wayBack.gapRestart'),
    t('serverStatus.wayBack.tills', v),
    t('serverStatus.wayBack.after', v),
    t('serverStatus.wayBack.whole'),
  ]
}
