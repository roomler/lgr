import { t } from 'elysia'
import { PersonalDataLockedError } from 'services/biz/personal-data/personal-data.service'
import { personalDataLockedBody } from '../../lib/personal-data-answer.js'
import { UnsupportedPayrollCaseError } from 'services/biz/payroll/bg/engine'
import { PayrollParameterMissingError } from 'services/biz/payroll/bg/parameters'
import { DeveloperEikMissingError } from 'services/biz/payroll/bg/import.service'
import { EmployeeNumberIsNationalIdError } from 'services/biz/payroll/employee-number'
import { PAYROLL_REVEAL_REASONS } from 'services/biz/audit-log.service'

/**
 * FR-25 §3.12: a missing or wrong key is a 503 with a name, never a blank. Anything else is a bug. #1387: in words a
 * person reads, with a reference; the reason (an org id, a model, a runbook) goes to the log only.
 */
export function lockedAnswer(status: any, e: unknown) {
  if (e instanceof PersonalDataLockedError) return status(e.statusCode, personalDataLockedBody(e))
  throw e
}

/**
 * And what the payroll engine and its imports refuse, by name. Those messages name a number and a period, no person;
 * an employee number that would be an ЕГН is refused without naming it (`employee_number_is_national_id`, 422).
 */
export function payrollAnswer(status: any, e: unknown) {
  if (
    e instanceof UnsupportedPayrollCaseError || e instanceof PayrollParameterMissingError || e instanceof DeveloperEikMissingError
    || e instanceof EmployeeNumberIsNationalIdError
  ) {
    return status(e.statusCode, { message: e.message, code: e.code })
  }
  return lockedAnswer(status, e)
}

export const PERSONAL_REFUSAL = { message: 'Permission required: payroll.personal', code: 'permission_required' }

/** Why a sealed value is being read. It goes in the audit row, and the value never does (`audit-log.service.ts#storedChanges`). */
export const REVEAL_REASON = t.Union(PAYROLL_REVEAL_REASONS.map(r => t.Literal(r)))

export const RECORD_REFUSAL = { message: 'The read could not be recorded, so it was refused', code: 'audit_unavailable' }
