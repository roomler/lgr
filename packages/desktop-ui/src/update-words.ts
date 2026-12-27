import type { ShellStatus } from './shell'

type T = (key: string, named?: Record<string, unknown>) => string

/**
 * What a version that waits is waiting for, on the Overview. ⚠ The next start is named only where it installs there
 * (`update.start.next`). lgrai.app gives such a till no other moment (FR-20.131); a shop's own server, which the
 * desktop trusts by its pin, gives it one once it is free too.
 */
export function waitingWords(t: T, status: Pick<ShellStatus, 'update' | 'serverPin'>): string {
  const version = status.update.request?.version ?? ''
  if (status.update.start?.next !== version) return t('shell.overview.updateWaiting', { version })
  return t(status.serverPin ? 'shell.overview.updateWaitsFreeOrStart' : 'shell.overview.updateWaitsNextStart', { version })
}

/** Whether the ten minutes after the last fiscal command are what it waits for: not where it waits for a restart. */
export function busyCounts(status: Pick<ShellStatus, 'update' | 'serverPin'>): boolean {
  return !!status.serverPin || !status.update.start?.next
}

/** An error of the shell a person can act on, by its code: the words on the card, and the short ones inside a sentence. */
const ERRORS: Record<string, [string, string]> = {
  // #1470: a fault inside the shell; the till's log has the panic.
  shell_fault: ['updateFault', 'updateFaultShort'],
  install_panicked: ['updateFault', 'updateFaultShort'],
  // FR-20.131: thrown away and fetched once more, and damaged again; and one fetch or install at a time.
  installer_damaged: ['updateDamaged', 'updateDamagedShort'],
  install_in_progress: ['updateInProgress', 'updateInProgressShort'],
}

/** Every other error as the shell gave it. */
export function errorWords(t: T, error: string, short = false): string {
  const words = ERRORS[error.split(':')[0]!]
  return words ? t(`shell.overview.${words[short ? 1 : 0]}`) : error
}
