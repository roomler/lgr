import { formatDateTime } from 'ui-shared/format'
import type { Desktop } from '../../store/desktop.store'

type T = (key: string, named?: Record<string, unknown>) => string
const DAY_MS = 24 * 60 * 60 * 1000

/** What a till's waiting version is said as, on its line of the Desktops page: a chip, and what a person does. */
export interface WaitWords { chip: string; advice: string; color: 'info' | 'warning' | 'error' }

/**
 * #1287, FR-20.131: a till that has waited a day for a free moment is marked; after three, listed as a crash loop is.
 * ⚠ On lgrai.app a till that installs at its start does so at no other moment (`startInstall`): it waits for a person who
 * restarts it, and says so from the first minute. Any other till takes it once it is free; a restart does it nothing.
 * `held`: its rollout is stopped, so it waits for *Release again* (#1501): neither helps.
 */
export function updateWaitWords(t: T, wait: Desktop['updateWait'], { onCloud, held, now = Date.now() }: { onCloud: boolean; held: boolean; now?: number }): WaitWords | null {
  const since = wait?.since ? Date.parse(wait.since) : NaN
  if (held || !Number.isFinite(since)) return null
  const days = Math.floor((now - since) / DAY_MS)
  const color = days >= 3 ? 'error' : days >= 1 ? 'warning' : 'info'
  const time = formatDateTime(wait!.since!)
  if (onCloud && wait!.startInstall) return { chip: t('desktops.wait.start', { version: wait!.version, time }), advice: t('desktops.wait.startAdvice'), color }
  if (days < 1) return null
  const day = t('desktops.wait.day', { time })
  if (days < 3) return { chip: day, advice: day, color }
  return { chip: t('desktops.wait.days', { days }), advice: t(wait!.startInstall ? 'desktops.wait.advice' : 'desktops.wait.adviceFree'), color }
}
