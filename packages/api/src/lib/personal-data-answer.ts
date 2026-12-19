import { logger } from 'services/logger'
import { PERSONAL_DATA_LOCKED_WORDS, type PersonalDataLockedError } from 'services/biz/personal-data/personal-data.service'
import { errorRef } from './server-error.js'

/**
 * #1387: what a person is answered when the org's personal data is locked here (503 `personal_data_locked`). The answer
 * carries words written for a person and a reference (the shell says them in en/bg/de/mk, `home.personalDataLocked`);
 * the reason, which may name the org, a model, the KEK or a runbook, goes to the log only, under the same reference.
 */
export function personalDataLockedBody(e: PersonalDataLockedError, where?: { method?: string; path?: string }): { code: string; message: string; ref: string } {
  const ref = errorRef()
  logger.error({ ref, code: e.code, reason: e.reason, ...where }, 'Personal data is locked on this server')
  return { code: e.code, message: `${PERSONAL_DATA_LOCKED_WORDS} (ref ${ref}).`, ref }
}
