import { egnChecksumHolds } from './bg/person-id.js'

/**
 * FR-25 §3.11 (#1387): an employee number is kept in clear, in every payroll audit entry and as each employee entry's
 * `entityName`, so it is never a national ID. One that is a valid ЕГН (`egnChecksumHolds`), or holds one as a run of
 * ten digits, is refused on a create, an update and every import: a 422 by this code, which the shell words in
 * en/bg/de/mk (`payroll.employeeNumberNationalId`). Import-pure.
 */
export const EMPLOYEE_NUMBER_IS_NATIONAL_ID = {
  code: 'employee_number_is_national_id',
  message: "An employee number must not be a national ID (ЕГН): give the person a number of the firm's own, such as E-0001.",
} as const

/**
 * True when `value` is ten digits whose ЕГН checksum holds, written with or without spaces, dots, dashes or slashes
 * between them, or holds such ten digits as a run of its own (`E-7513020014`).
 */
export function employeeNumberIsNationalId(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const candidates = [value.replace(/[\s./-]/g, ''), ...(value.match(/\d+/g) ?? [])]
  return candidates.some(egnChecksumHolds)
}

export class EmployeeNumberIsNationalIdError extends Error {
  readonly code = EMPLOYEE_NUMBER_IS_NATIONAL_ID.code
  readonly statusCode = 422
  constructor() {
    super(EMPLOYEE_NUMBER_IS_NATIONAL_ID.message)
    this.name = 'EmployeeNumberIsNationalIdError'
  }
}

/** Throws `EmployeeNumberIsNationalIdError` for an employee number that is an ЕГН, before anything is written. */
export function refuseNationalIdAsEmployeeNumber(value: unknown): void {
  if (employeeNumberIsNationalId(value)) throw new EmployeeNumberIsNationalIdError()
}
