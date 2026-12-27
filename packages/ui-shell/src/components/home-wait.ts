/**
 * FR-20.80, B31 (R12): what the banner says on a server while the org's move back waits: what it waits on and since
 * when, with lgrai.app's latest detail as lgrai.app gives it (the issued sales its copy holds and the server lacks are
 * named there). Null while the status says none of it, as from lgrai.app of an earlier release, or names a wait this
 * release has no words for: the banner then says what it said before, that the organization is moving.
 * On a server that was replaced (FR-20.84, #1681): that what it wrote last still waits to be gathered, since when.
 */
import type { useI18n } from 'vue-i18n'

type Translate = ReturnType<typeof useI18n>['t']

/** What `GET /org/:orgId/home` says of a move back that waits, as lgrai.app's last answer said it. */
export interface HomeWait {
  on: string
  since: string
  detail?: string | null
}

export interface HomeWaitStatus {
  home: 'here' | 'master' | 'global'
  moving: boolean
  state?: string
  waiting?: HomeWait | null
}

/** The waits the Servers page has words for (`servers.moveBack.waiting.*`): the banner says them the same way. */
const WAITS = ['pages', 'files', 'digests']

export function homeWaitText(s: HomeWaitStatus, t: Translate, when: (v: string) => string): string | null {
  if (s.home === 'global' && s.state === 'fenced' && !s.moving) {
    return s.waiting?.on === 'journal' && s.waiting.since ? t('home.fencedGathers', { since: when(s.waiting.since) }) : null
  }
  const w = s.home === 'here' && s.moving ? s.waiting : null
  if (!w?.since || !WAITS.includes(w.on)) return null
  return t('home.movingBack', { what: t(`servers.moveBack.waiting.${w.on}`), since: when(w.since), detail: w.detail ? ` (${w.detail})` : '' })
}
