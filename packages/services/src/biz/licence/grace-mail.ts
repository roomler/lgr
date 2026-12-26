import { orgLocalParts } from '../digest/digest-time.js'
import { licenceStatus } from './licence-state.js'
import { GRACE_DAYS, type LicenceClaims, type LicencePlan } from './licence-token.js'

/**
 * FR-20.55 (B38, #1107) — the grace mail, as words and dates: on which day it is due, and what it says.
 *
 * In the 30 days of grace after a linked server's licence is paid through, nothing is blocked, the server shows its
 * banner, and lgrai.app mails the organization's admins once a day (`grace-mail.service.ts` sends it). The days are
 * the banner's own: `licenceStatus` on the org's calendar, so the mail goes on exactly the days the banner says
 * "grace", and says the same date for the stop.
 *
 * Import-pure.
 */

/** The org-local hour from which a day's mail goes: never in the night. A later tick the same day still sends it. */
export const GRACE_MAIL_HOUR = 9

export interface GraceMailDue {
  /** The org-local day the mail is for (`YYYY-MM-DD`): the once-a-day key. */
  day: string
  /** Calendar days from today to `restrictedFrom`: 1 on the grace's last day. */
  daysLeft: number
  /** The first org-local day new till sales and sales documents stop. */
  restrictedFrom: string
}

/**
 * The day's grace mail, or null: none before the paid-through date, none once the grace is over (from the day the
 * server restricts), and none before {@link GRACE_MAIL_HOUR} on the org's clock.
 */
export function graceMailDue(input: { paidThrough: Date; plan: LicencePlan; now: Date; timezone: string }): GraceMailDue | null {
  const claims: LicenceClaims = {
    v: 1, sub: '', org: '', orgName: '', node: '', plan: input.plan,
    paidThrough: input.paidThrough.toISOString(), graceDays: GRACE_DAYS, iat: 0, jti: '',
  }
  const status = licenceStatus({ claims, now: input.now, timezone: input.timezone, evaluationStart: input.now })
  if (status.state !== 'grace') return null
  const local = orgLocalParts(input.now, input.timezone)
  if (local.hour < GRACE_MAIL_HOUR) return null
  return { day: local.date, daysLeft: status.daysLeft, restrictedFrom: status.restrictedFrom }
}

/** The languages an org may choose (`Org.settings.locale`, the web app's four). Anything else reads English. */
export const GRACE_MAIL_LOCALES = ['en', 'bg', 'de', 'mk'] as const
export type GraceMailLocale = (typeof GRACE_MAIL_LOCALES)[number]

export function graceMailLocale(locale: unknown): GraceMailLocale {
  const two = String(locale ?? '').trim().slice(0, 2).toLowerCase()
  return (GRACE_MAIL_LOCALES as readonly string[]).includes(two) ? (two as GraceMailLocale) : 'en'
}

interface Words {
  /** "ends in {days}": one day, and {n} days. */
  inDays: [string, string]
  subject: string
  paid: string
  stop: string
  /** The days left: the last day, and {n} days. */
  left: [string, string]
  button: string
  why: string
  /** #1445: the same, to the org's billing contact (no list of admins from its server yet). */
  whyBilling: string
  /**
   * #1455: how the server gets the renewed licence: over its link to lgrai.app. lgrai.app cannot tell a server that is
   * offline that the org paid (it stops mailing, and the server's banner keeps counting down): the reader who pays is
   * told here, where it is read, that the server must link to take it.
   */
  receive: string
}

/** The banner's words (`ui-shared/src/locales/*.json`, `licence.grace`), said as a mail. */
const WORDS: Record<GraceMailLocale, Words> = {
  en: {
    inDays: ['1 day', '{n} days'],
    subject: 'LGR: the server licence of {org} ends in {days}',
    paid: 'The last paid day of the licence of {org} on its LGR server ({server}) was {paid}. It is in its 30 days of grace: nothing is blocked yet.',
    stop: 'Unless it is renewed on lgrai.app, the server stops new till sales and sales documents on {date}. Reading, exports, the SUPTO export, closing the day, credit notes and payments keep working.',
    left: ['Today is the last day of grace.', '{n} days of grace remain, today included.'],
    button: 'Renew the licence',
    why: 'You receive this mail once a day during the grace, as an administrator of {org}.',
    whyBilling: 'You receive this mail once a day during the grace, as the billing contact of {org}.',
    receive: 'The server receives the renewed licence over its link to lgrai.app: once you have paid, make sure it is online and linked, and the new licence arrives within minutes.',
  },
  bg: {
    inDays: ['1 ден', '{n} дни'],
    subject: 'LGR: лицензът на сървъра на {org} изтича след {days}',
    paid: 'Последният платен ден от лиценза на {org} за сървъра LGR ({server}) беше {paid}. Тече 30-дневният гратисен период: засега нищо не е спряно.',
    stop: 'Ако не бъде подновен в lgrai.app, сървърът спира нови продажби на касата и търговски документи на {date}. Справките, експортите, експортът за СУПТО, приключването на деня, кредитните известия и плащанията продължават да работят.',
    left: ['Днес е последният ден от гратисния период.', 'Остават {n} дни гратисен период, днес включително.'],
    button: 'Подновете лиценза',
    why: 'Получавате това писмо веднъж дневно по време на гратисния период като администратор на {org}.',
    whyBilling: 'Получавате това писмо веднъж дневно по време на гратисния период като лице за контакт по плащанията на {org}.',
    receive: 'Сървърът получава подновения лиценз чрез връзката си с lgrai.app: след плащането се уверете, че е онлайн и свързан, и новият лиценз пристига до минути.',
  },
  de: {
    inDays: ['1 Tag', '{n} Tagen'],
    subject: 'LGR: Die Serverlizenz von {org} endet in {days}',
    paid: 'Der letzte bezahlte Tag der Lizenz von {org} für ihren LGR-Server ({server}) war der {paid}. Sie läuft in ihrer 30-tägigen Nachfrist: Noch ist nichts gesperrt.',
    stop: 'Wird sie nicht auf lgrai.app verlängert, stoppt der Server am {date} neue Kassenverkäufe und Verkaufsbelege. Lesen, Exporte, der SUPTO-Export, Tagesabschluss, Gutschriften und Zahlungen funktionieren weiterhin.',
    left: ['Heute ist der letzte Tag der Nachfrist.', 'Es bleiben {n} Tage Nachfrist, heute eingeschlossen.'],
    button: 'Lizenz verlängern',
    why: 'Sie erhalten diese Nachricht während der Nachfrist einmal täglich als Administrator von {org}.',
    whyBilling: 'Sie erhalten diese Nachricht während der Nachfrist einmal täglich als Rechnungskontakt von {org}.',
    receive: 'Der Server erhält die verlängerte Lizenz über seine Verbindung mit lgrai.app: Sorgen Sie nach der Zahlung dafür, dass er online und verbunden ist, dann trifft die neue Lizenz innerhalb von Minuten ein.',
  },
  mk: {
    inDays: ['1 ден', '{n} дена'],
    subject: 'LGR: лиценцата на серверот на {org} истекува за {days}',
    paid: 'Последниот платен ден од лиценцата на {org} за серверот LGR ({server}) беше {paid}. Тече 30-дневниот грејс период: засега ништо не е запрено.',
    stop: 'Ако не се обнови на lgrai.app, серверот запира нови продажби на каса и продажни документи на {date}. Прегледите, извозите, извозот за СУПТО, затворањето на денот, кредитните ноти и плаќањата продолжуваат да работат.',
    left: ['Денес е последниот ден од грејс периодот.', 'Остануваат {n} дена грејс период, денес вклучително.'],
    button: 'Обновете ја лиценцата',
    why: 'Ја добивате оваа порака еднаш дневно за време на грејс периодот како администратор на {org}.',
    whyBilling: 'Ја добивате оваа порака еднаш дневно за време на грејс периодот како контакт за плаќање на {org}.',
    receive: 'Серверот ја добива обновената лиценца преку својата врска со lgrai.app: по плаќањето проверете дали е на интернет и поврзан, и новата лиценца пристигнува за неколку минути.',
  },
}

/**
 * The last org-local day the licence was paid for whole: the day before the first day of grace (the day the instant
 * after `paidThrough` falls on). Never the first day of grace itself: paid through 1 March 23:59:59.999 UTC is 2 March
 * 01:59 in Sofia, a day that is already the grace's, so the mail says 1 March.
 */
export function lastPaidDay(paidThrough: Date, timezone: string): string {
  const first = orgLocalParts(new Date(paidThrough.getTime() + 1), timezone).date
  return new Date(Date.parse(`${first}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
}

/** An org-local `YYYY-MM-DD`, as that day, long, in the org's language. */
function longDate(value: string, locale: GraceMailLocale): string {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!day) return value
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(+day[1], +day[2] - 1, +day[3], 12)))
  } catch {
    return value
  }
}

function esc(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

export interface GraceMail {
  subject: string
  html: string
}

/** The day's mail to an org's admins, in its language. */
export function renderGraceMail(input: {
  locale: GraceMailLocale
  orgName: string
  /** The org's home server, by name. */
  server: string
  paidThrough: Date
  due: GraceMailDue
  timezone: string
  /** Where an admin pays: lgrai.app's billing page. */
  payUrl: string
  /** #1445: to the org's billing contact, not its admins: the last line says so. */
  toBilling?: boolean
}): GraceMail {
  const w = WORDS[input.locale]
  const n = input.due.daysLeft
  const values: Record<string, string> = {
    days: (n === 1 ? w.inDays[0] : w.inDays[1]).replace('{n}', String(n)),
    org: input.orgName,
    server: input.server,
    paid: longDate(lastPaidDay(input.paidThrough, input.timezone), input.locale),
    date: longDate(input.due.restrictedFrom, input.locale),
    n: String(n),
  }
  // One pass, with a function: an org's name is text, never a placeholder or a replacement pattern.
  const fill = (s: string) => s.replace(/\{(days|org|server|paid|date|n)\}/g, (_, k: string) => values[k])
  const html = `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
<p>${esc(fill(w.paid))}</p>
<p><strong>${esc(fill(n === 1 ? w.left[0] : w.left[1]))}</strong></p>
<p>${esc(fill(w.stop))}</p>
<p>${esc(fill(w.receive))}</p>
<p style="margin: 32px 0;">
  <a href="${esc(input.payUrl)}" style="background:#1976d2;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold;">${esc(w.button)}</a>
</p>
<p style="color:#666;font-size:13px;">${esc(fill(input.toBilling ? w.whyBilling : w.why))}</p>
</div>`
  return { subject: fill(w.subject), html }
}
