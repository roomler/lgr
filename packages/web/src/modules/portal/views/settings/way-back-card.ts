/**
 * FR-20.152 (B48): what a server's own status page says of the way back to the version before: whether it can be asked and
 * why not, what was asked, and what came of it. The route answers codes (`way-back-ask.service.ts#wayBackView`); the words
 * are here, and a code the page does not know is never shown raw.
 */
import type { useI18n } from 'vue-i18n'
import { formatDateTime } from 'ui-shared/format'

type Translate = ReturnType<typeof useI18n>['t']

/** An ask, as the route shows it. `by` and `reason` only where a person of this organization asked. */
interface Asked { from: string; to: string; askedAt: string; by?: string; reason?: string; kind?: 'way-back' | 'settle' }

export interface WayBack {
  from: string | null
  to: string | null
  by: 'handover' | 'restart'
  confirmedAt: string | null
  refused: string | null
  goingBack: { left: string | null; to: string | null; at: string | null } | null
  /** `ask`: its name, by which an administrator of the organization that asked takes it back. */
  asked: (Asked & {
    endsAt: string; takenUp: boolean; ask?: string
    /** On lgrai.app: the server's last word on it, or none yet; and a taking back that waits for one. */
    heard?: { state: string; code: string | null } | null
    takingBack?: boolean
  }) | null
  last: (Asked & { at: string | null; code: string }) | null
  /** FR-20.153, on lgrai.app's page alone: why no settle can be asked; null when one can. */
  settleRefused?: string | null
}

/** FR-20.153: the page is lgrai.app's, which asks the server down its link. */
const onCloud = (w: WayBack) => w.settleRefused !== undefined

const WHY = [
  'supervisor_silent', 'at_the_server', 'state_missing', 'under_way', 'watched', 'returning', 'nothing_before', 'not_confirmed', 'settled', 'not_whole',
  'cannot_read', 'updating', 'till_turn', 'other_version', 'in_flight', 'not_made', 'reason_required', 'elsewhere',
  'expired', 'clock_changed', 'taken_back', 'no_ask', 'taken_up', 'settling', 'clone', 'went_back_since', 'taken', 'no_right',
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
    : asked ? t(asked.kind === 'settle' ? 'serverStatus.wayBack.cloud.settleAsked' : 'serverStatus.wayBack.asked', versions(asked)) : ''
  const can = !now && !w.refused && !!w.from && !!w.to
  let came = ''
  const UNKNOWN = ['outcome_unknown', 'may_have_begun', 'taken']
  if (last && !goingBack && last.code === 'no_right_unheard') {
    came = t('serverStatus.wayBack.cloud.noRightUnheard', versions(last))
  } else if (last && !goingBack && last.kind === 'settle') {
    came = last.code === 'settled_now' ? t('serverStatus.wayBack.cloud.settleMade', versions(last)) : UNKNOWN.includes(last.code) ? t('serverStatus.wayBack.cloud.settleUnknown', versions(last)) : t('serverStatus.wayBack.cloud.settleNot', { ...versions(last), why: wayBackWhy(last.code, t) })
  } else if (last && !goingBack) {
    came = last.code === 'marked'
      ? t('serverStatus.wayBack.lastMade', versions(last))
      : last.code === 'returned'
        ? t('serverStatus.wayBack.lastReturned', versions(last))
        : last.code === 'outcome_unknown'
          ? t('serverStatus.wayBack.lastUnknown', versions(last))
          // ⚠ Never "was not made" of one that may have been.
          : last.code === 'may_have_begun' ? t('serverStatus.wayBack.cloud.lastMaybe', versions(last))
          : last.code === 'taken' ? t('serverStatus.wayBack.cloud.lastTook', versions(last))
          : t('serverStatus.wayBack.lastNot', { when: formatDateTime(last.askedAt), why: wayBackWhy(last.code, t) })
  }
  const heard = !goingBack && asked && onCloud(w) && !asked.takenUp
    ? asked.takingBack ? t('serverStatus.wayBack.cloud.takingBack') : !asked.heard ? t('serverStatus.wayBack.cloud.notHeard') : asked.heard.state === 'waits' ? t('serverStatus.wayBack.cloud.waits', { why: wayBackWhy(asked.heard.code, t) }) : ''
    : ''
  return {
    can,
    /** The settle's button is there. */
    settle: !now && w.settleRefused === null && !!w.from,
    heard,
    now,
    /** Until when it stands, or that it is begun; and the name to take it back by, where that can be done. */
    until: goingBack || !asked ? '' : asked.takenUp ? t('serverStatus.wayBack.begun') : t('serverStatus.wayBack.askedUntil', { until: formatDateTime(asked.endsAt) }),
    takeBack: !goingBack && asked && !asked.takenUp && !asked.takingBack ? asked.ask ?? null : null,
    nowBy: by(goingBack ? last : asked),
    intro: can ? t(onCloud(w) ? 'serverStatus.wayBack.cloud.intro' : 'serverStatus.wayBack.intro', { from: w.from!, to: w.to! }) : '',
    confirmed: can && w.confirmedAt ? t('serverStatus.wayBack.confirmed', { from: w.from!, when: formatDateTime(w.confirmedAt) }) : '',
    why: !now && !can ? wayBackWhy(w.refused, t) : '',
    came,
    cameBy: came ? by(last) : '',
    /** Something went wrong with the last one: not that a person took it back. */
    cameBad: !!last && !['marked', 'taken_back', 'settled_now', 'taken'].includes(last.code),
  }
}

/** What the person reads before the yes, in order. */
export function wayBackBefore(w: WayBack, t: Translate): string[] {
  const v = { from: w.from ?? '', to: w.to ?? '' }
  return [
    t('serverStatus.wayBack.nothingLost'),
    t(w.by === 'handover' ? 'serverStatus.wayBack.gapHandover' : 'serverStatus.wayBack.gapRestart'),
    // A handover waits for a backup, or is called off by it; a restart cuts it.
    ...(w.by === 'handover' ? [] : [t('serverStatus.wayBack.backup')]),
    t('serverStatus.wayBack.tills', v),
    t('serverStatus.wayBack.after', v),
    t('serverStatus.wayBack.whole'),
    t(onCloud(w) ? 'serverStatus.wayBack.cloud.standsFor' : 'serverStatus.wayBack.standsFor'),
  ]
}

/** The same before a settle. */
export function settleBefore(w: WayBack, t: Translate): string[] {
  const v = { from: w.from ?? '' }
  return [t('serverStatus.wayBack.cloud.settle1'), t('serverStatus.wayBack.cloud.settle2'), t('serverStatus.wayBack.cloud.settle3', v), t('serverStatus.wayBack.cloud.settleWhole'), t('serverStatus.wayBack.cloud.standsFor')]
}
