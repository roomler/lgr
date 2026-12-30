import { DuplicateError } from 'dal'
import { logger } from '../logger/logger.js'

/**
 * #1832: a duplicate key said to a person, one sentence for the driver's error, a bulk write's and the repository's
 * `DuplicateError`: the fields that collided, never the organisation's id, a value, the database, the collection or the
 * index. A list whose names people give says more (`taken-name.ts`), and is asked first.
 */

/** A duplicate key: the repository's, the driver's, or a bulk write that carries one; also one whose text a wrapper copied. */
export function isDuplicate(err: any): boolean {
  if (err instanceof DuplicateError) return true
  if (err?.code === 11000 || err?.code === 11001) return true
  if (err?.writeErrors?.[0]?.code === 11000) return true
  return /\bE11000\b/.test(String(err?.message ?? ''))
}

/** The fields a duplicate key collided on, without the org every unique index starts with. */
export function duplicateFields(err: any): string[] {
  const keys = err instanceof DuplicateError ? err.fields : err?.keyPattern ?? err?.keyValue ?? err?.writeErrors?.[0]?.err?.keyPattern
  if (!keys || typeof keys !== 'object') return []
  // `unknown`: the repository was given no key.
  return Object.keys(keys).filter(k => k !== 'orgId' && k !== 'unknown')
}

/** The sentence. */
export function duplicateWords(err: unknown): string {
  const fields = duplicateFields(err)
  return `Not saved: another record already has the same ${fields.length ? fields.map(f => `"${f}"`).join(' and ') : 'value'}`
}

/**
 * #1835: the same for the row of an import, with what clashed: whoever goes through the rows looks for the record here that
 * has it. A number, a name or a code; an id is none of a person's words.
 */
export function clashWords(err: any): string {
  const said = duplicateFields(err).map(f => err?.keyValue?.[f]).filter(v => typeof v === 'string' || typeof v === 'number')
  return `${errorWords(err)}${said.length ? `: ${said.join(', ')}` : ''}`
}

/**
 * What a list of results, a job or a refusal quotes of an error: its message, a duplicate key in the words above. The whole
 * of a duplicate goes to the log, since the answer no longer says which record it was.
 */
export function errorWords(err: any): string {
  if (!isDuplicate(err)) return String(err?.message || err)
  logger.warn({ err }, 'A duplicate key, said in a result')
  return duplicateWords(err)
}
