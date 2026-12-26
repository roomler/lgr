/**
 * What a save of Settings → Organization sends (`PUT /org/:orgId`), and how its VAT rows hold the org's default rate.
 *
 * The route writes each value sent to its own path and keeps what a save does not name (#815). So the page sends what
 * a person can change on it, and sends a change as a change (#816):
 *
 * - **The default VAT rate** (`settings.taxConfig.defaultVatRate`, what a new document line starts from) is the rate
 *   of the one row ticked Default. The stored rows hold a name and a rate only, so the tick is not a row's: on load
 *   it goes on the first row whose rate is the stored default, and at most one row holds it. No row ticked sends no
 *   default, and the stored one stays.
 * - **A company field emptied** (tax number, VAT number, email, phone, website) is sent as `''`, which the route reads
 *   as "remove it". Left out, it kept the stored value.
 * - **An empty list of addresses or bank accounts** is sent as `[]`. Left out, the last row removed came back.
 * - **Nothing the page does not show**: no module list (the App Hub decides which apps an org has) and no payroll
 *   block (nothing reads the pay cycle, and the Bulgarian payroll has settings of its own).
 *
 * Import-pure: `unit/org-save-payload.test.ts` holds it.
 */
import { DEFAULT_DELIVERY_REQUIRED_METHODS } from 'config/deliveries'

export interface VatRateRow {
  name: string
  /** A number, or `''` while the field is emptied (`v-model.number`). */
  rate: number | string
  /** Whether this row is the org's default rate. The page's own: never sent, never stored. */
  default?: boolean
}

export interface OrgAddressRow {
  type: string
  street: string
  city: string
  state?: string
  postalCode: string
  country: string
  isDefault?: boolean
}

export interface OrgBankRow {
  bankName: string
  accountNumber?: string
  iban?: string
  swift?: string
  currency?: string
  isDefault?: boolean
}

/** The part of the page's form a save reads. */
export interface OrgSaveForm {
  name: string
  description: string
  taxNumber: string
  vatNumber: string
  email: string
  phone: string
  website: string
  representative: string
  placeOfIssue: string
  activityCode: string
  addresses: OrgAddressRow[]
  bankDetails: OrgBankRow[]
  baseCurrency: string
  defaultLocale: string
  vatEnabled: boolean
  vatRates: VatRateRow[]
  defaultCostingMethod: string
  allowNegativeStock: boolean
  cashRegister: Record<string, unknown>
  requireConnectedDevice: boolean
  /** FR-9.11 (#1349): the close of a session somebody forgot, at `autoCloseTime` (`HH:MM`) of the org's day. */
  autoCloseEnabled: boolean
  autoCloseTime: string
  /**
   * FR-35 R6: the payment methods whose documents must be delivered, as the page shows them (the org's, else the
   * default, bank transfer). Sent whole: the list replaces the stored one, and `[]` names none.
   */
  deliveryRequiredPaymentMethods: string[]
  /** What the org stored when the page loaded, or null when it never set them (the default stands, unsaved). */
  deliveryRequiredPaymentMethodsStored?: string[] | null
  /** #1485: whether a sales document may carry a line without an article, as the page shows it (unset: yes). */
  allowTypedLines?: boolean
  /** What the org stored when the page loaded, or null when it never set it (the default, yes, stands unsaved). */
  allowTypedLinesStored?: boolean | null
  /** #1537: whether a new document rounds each line to the cent before the sum, as the page shows it (unset: no). */
  roundLines?: boolean
  /** What the org stored when the page loaded, or null when it never set it. */
  roundLinesStored?: boolean | null
  digestEnabled: boolean
  digestHour: number
  digestLocale: string
  digestRecipients: string[]
  digestSections: Record<string, boolean>
}

const isRate = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** FR-9.11: a time of day the route takes for the automatic close (`org.controller.ts`, the same pattern). */
const AUTO_CLOSE_TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/

/** The rows as loaded, each a copy, with the Default tick on the first row whose rate is the stored default. */
export function vatRowsOf(stored: ReadonlyArray<{ name?: string; rate?: number }> | null | undefined, defaultVatRate: unknown): VatRateRow[] {
  const rows: VatRateRow[] = (stored ?? []).map(r => ({ name: r.name ?? '', rate: r.rate ?? 0, default: false }))
  const i = isRate(defaultVatRate) ? rows.findIndex(r => r.rate === defaultVatRate) : -1
  if (i >= 0) rows[i].default = true
  return rows
}

/** Tick a row Default, which unticks every other; or untick it, which leaves none ticked. */
export function tickDefaultRate(rows: VatRateRow[], index: number, ticked: boolean): void {
  rows.forEach((row, i) => { row.default = ticked && i === index })
}

/** The tax block a save sends: the rows as they are stored (a name and a rate), and the ticked row's rate if any. */
export function taxConfigPayload(vatEnabled: boolean, rows: ReadonlyArray<VatRateRow>) {
  const ticked = rows.find(r => r.default)
  return {
    vatEnabled,
    vatRates: rows.map(r => ({ name: r.name, rate: r.rate })),
    ...(ticked && isRate(ticked.rate) ? { defaultVatRate: ticked.rate } : {}),
  }
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(m => b.includes(m))

/** FR-35 R6: the payment methods requiring delivery go in the save once the org stored a list or the form left the default. */
function deliveryMethodsToSend(form: OrgSaveForm): boolean {
  // A form that does not carry the list (a caller built before FR-35) sends nothing for it.
  if (!Array.isArray(form.deliveryRequiredPaymentMethods)) return false
  if (form.deliveryRequiredPaymentMethodsStored) return true
  return !sameSet(form.deliveryRequiredPaymentMethods, DEFAULT_DELIVERY_REQUIRED_METHODS)
}

/** #1485: the switch goes in the save once the org stored it or the form turned it off. */
function typedLinesToSend(form: OrgSaveForm): boolean {
  // A form that does not carry it (a caller built before #1485) sends nothing for it.
  if (typeof form.allowTypedLines !== 'boolean') return false
  if (typeof form.allowTypedLinesStored === 'boolean') return true
  return form.allowTypedLines === false
}

/** #1537: the switch goes in the save once the org stored it or the form turned it on. */
const roundLinesToSend = (form: OrgSaveForm): boolean =>
  typeof form.roundLines === 'boolean' && (typeof form.roundLinesStored === 'boolean' || form.roundLines)

/** The invoicing block of the save: only what the org stored or the person changed (#816), else none. */
function invoicingPayload(form: OrgSaveForm): { invoicing?: { deliveryRequiredPaymentMethods?: string[]; allowTypedLines?: boolean; roundLines?: boolean } } {
  const invoicing = {
    ...(deliveryMethodsToSend(form) ? { deliveryRequiredPaymentMethods: [...form.deliveryRequiredPaymentMethods] } : {}),
    ...(typedLinesToSend(form) ? { allowTypedLines: form.allowTypedLines } : {}),
    ...(roundLinesToSend(form) ? { roundLines: form.roundLines } : {}),
  }
  return Object.keys(invoicing).length ? { invoicing } : {}
}

/** The body of the save. */
export function orgSavePayload(form: OrgSaveForm) {
  return {
    name: form.name,
    description: form.description,
    // `''` removes one (the route unsets it); `|| undefined` kept a value the person had emptied.
    taxNumber: form.taxNumber,
    vatNumber: form.vatNumber,
    email: form.email,
    phone: form.phone,
    website: form.website,
    // FR-25a: `''` clears one (the server unsets it), trimmed.
    representative: form.representative.trim(),
    placeOfIssue: form.placeOfIssue.trim(),
    activityCode: form.activityCode.trim(),
    // An empty list is sent: it empties the stored one.
    addresses: form.addresses,
    bankDetails: form.bankDetails,
    settings: {
      baseCurrency: form.baseCurrency,
      locale: form.defaultLocale,
      taxConfig: taxConfigPayload(form.vatEnabled, form.vatRates),
      inventory: {
        defaultCostingMethod: form.defaultCostingMethod,
        allowNegativeStock: form.allowNegativeStock,
      },
      cashRegister: {
        ...form.cashRegister,
        requireConnectedDevice: form.requireConnectedDevice,
        // A cleared or half-typed time is not sent (the route refuses one that is no HH:MM, and the whole save with it):
        // the stored time stays, and the server's default stands where there is none.
        autoClose: { enabled: form.autoCloseEnabled, ...(AUTO_CLOSE_TIME.test(form.autoCloseTime ?? '') ? { time: form.autoCloseTime } : {}) },
      },
      // FR-35 R6: the methods, sent whole once the org holds a list or the person changed the default; #1485: the
      // typed-line switch, the same way. An untouched default is not written (#816: a save changes only what was changed).
      ...invoicingPayload(form),
      // FR-11.1 (#21). The route writes each value sent to its own path, so the sections this page has no
      // switch for (Backups, the server's own) stay as they are stored.
      dailyDigest: {
        enabled: form.digestEnabled,
        hour: form.digestHour,
        // `''` is "the org's language": sent, the route removes the digest's own. Left out, it would keep it.
        locale: form.digestLocale,
        recipients: form.digestRecipients.map(id => ({ userId: id })),
        sections: { ...form.digestSections },
      },
    },
  }
}
