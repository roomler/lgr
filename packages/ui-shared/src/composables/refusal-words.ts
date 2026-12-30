import type { I18n } from 'vue-i18n'
import { CONTACT_REQUIRED, contactRequiredKey } from 'config/document-party'
import { getToken } from '../session/session'
import { RECORD_ID_MISSING } from './missing-id'
import { STOCK_REFUSAL_CODES } from './stock-refusals'
import { EARLIER_TRY_CODE, SERVER_UPDATING_CODE, SESSION_CHANGED_CODE, setRefusalTranslator, UNEXPECTED_ERROR_CODE } from './useHttpClient'

/**
 * The app's words for a refusal the server names by its code (`setRefusalTranslator`), in the reader's language.
 *
 * #1628: set once, as the app starts (`web/src/main.ts`). They were the shell's banner's (`HomeBanner.vue`), so what was
 * refused before a shell was up, a page load's first `/auth/me` or a sign-in, was said in the server's English.
 */
/**
 * #1701: LGR Desktop's own word, never a server's: the shop's server it is paired with did not answer (its proxy's 502,
 * `proxy.rs#unanswered`). A Windows server that lost its address at a start is back only once its computer restarts.
 */
export const SHOP_SERVER_SILENT = 'server_unreachable'

const REFUSALS: Record<string, string> = {
  org_home_elsewhere: 'home.writeRefused',
  series_frozen: 'home.seriesFrozen',
  // FR-25 §3.11 (#1387): payroll and people's personal data on a store's server.
  personal_data_on_lgrai_only: 'home.personalDataOnLgraiOnly',
  // FR-25 §3.11 (#1387): an employee number is kept in clear in the audit trail, so it is never an ЕГН.
  employee_number_is_national_id: 'payroll.employeeNumberNationalId',
  // FR-29.23, FR-29.26: "try again", never a sign-out.
  session_check_unavailable: 'common.sessionCheckUnavailable',
  // #1628: the same for a till's own row, asked of every page a shop's server gives one.
  desktop_check_unavailable: 'common.tillCheckUnavailable',
  [SHOP_SERVER_SILENT]: 'common.shopServerSilent',
  query_timeout: 'common.queryTimeout',
  // What a request sends (`api/src/lib/request-bodies.ts`): refused before anything read it, so nothing was changed.
  body_too_large: 'common.requestTooLarge',
  body_too_complex: 'common.requestTooLarge',
  server_busy: 'common.serverBusy',
  // FR-20.134: the client sent it again by itself, and the server still did not take it: it never ran.
  [SERVER_UPDATING_CODE]: 'common.serverUpdating',
  [EARLIER_TRY_CODE]: 'common.earlierTryUnanswered',
  [SESSION_CHANGED_CODE]: 'common.sessionChanged',
  // #1287: the till's printer is being taken off it, or is just being changed (a 503, which is said here).
  fiscal_device_changing: 'cashRegister.receipt.deviceChanging',
  // #1474: an address whose id cannot name a record: the server's 404 (`services/biz/route-ids.ts`), and the web's own
  // for an address it does not send (`missing-id.ts`).
  no_such_record: 'common.noSuchRecord',
  [RECORD_ID_MISSING]: 'common.noSuchRecord',
}

type Words = { t: (key: string, named?: Record<string, unknown>) => string; te: (key: string) => boolean }

/**
 * The words of a coded refusal (FR-31.9): the home's, the stock refusals' (`warehouse.refusals.*`, with what the refusal
 * names), and the last fallback for an answer that says nothing a person can read. Null for any other code, which keeps
 * the server's sentence.
 */
export function refusalWords({ t, te }: Words, code: string, data?: Record<string, unknown>): string | null {
  if (REFUSALS[code]) return t(REFUSALS[code])
  // #1628: the role could not be read. "You are still signed in" only to someone who is: a sign-in is told to try it again.
  if (code === 'role_check_unavailable') return t(getToken() ? 'common.roleCheckUnavailable' : 'auth.errors.role_check_unavailable')
  // #1387: the org's personal data locked here: a person's words, with the reference the log line carries.
  if (code === 'personal_data_locked') return t('home.personalDataLocked', { ref: typeof data?.ref === 'string' ? data.ref : '' })
  // #1540: a till in its update; `waits`: past its 2 minutes, when only its word or an admin ends it. A device move
  // refused under the same code says its own sentence.
  if (code === 'till_updating' && typeof data?.waits === 'boolean') return t(data.waits ? 'common.tillUpdateWaits' : 'common.tillUpdating')
  if (code === UNEXPECTED_ERROR_CODE) return t('common.unexpectedError')
  if ((STOCK_REFUSAL_CODES as readonly string[]).includes(code)) return t(`warehouse.refusals.${code}`, data ?? {})
  // #1263: a document issued, or a bill received, without its customer or supplier: the party the refusal names.
  if (code === CONTACT_REQUIRED) return t(contactRequiredKey(data?.party))
  // #1805: a name, a code or a number another row of the list holds; a deleted row keeps its own. The list as the menu
  // names it; one with no page has no word here, and the server's sentence stands.
  if (code === 'name_taken' || code === 'name_taken_by_deleted') {
    const list = `nav.${String(data?.list)}`
    if (!te(list)) return null
    const key = code === 'name_taken' ? 'other' : data?.back ? 'deletedBack' : 'deleted'
    return t(`common.nameTaken.${key}`, { value: String(data?.value ?? ''), list: t(list) })
  }
  // #1832: a duplicate key of a list that says no more than the fields (`services/biz/duplicate-words.ts`).
  if (code === 'duplicate_record') {
    const fields = Array.isArray(data?.fields) ? data.fields.map(String).join(', ') : ''
    return fields ? t('common.duplicateRecordOf', { fields }) : t('common.duplicateRecord')
  }
  // B37: an EU VAT check that could not run, in the words of its reason. This is the message a clerk meets first:
  // a 5xx is said here, and the form's own sentence queues behind it (the same words are said once).
  const why = code === 'lookup_unavailable' && typeof data?.reason === 'string' ? `invoicing.vatLookupUnavailable.${data.reason}` : ''
  if (why && te(why)) return t(why)
  return null
}

/** Say refusals in this i18n's language. `ready`: the language is loaded (`whenI18nReady`), which a refusal waits for. */
export function sayRefusalsIn(i18n: I18n, ready: Promise<void>): () => void {
  const words = i18n.global as unknown as Words
  return setRefusalTranslator((code, data) => refusalWords(words, code, data), ready)
}
