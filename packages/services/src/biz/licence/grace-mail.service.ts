import { config, nodeRole } from 'config'
import { LicenceGrace, Org, OrgHome, ServerNode, User } from 'db/models'
import { logger } from '../../logger/logger.js'
import { administratorFilter } from '../access/role.service.js'
import { sendEmail, type SendEmailOptions, type SendEmailResult } from '../email.service.js'
import { zoneOrBulgarian } from '../local-day.js'
import { entitlementsOf } from './licence-issue.service.js'
import { graceMailDue, graceMailLocale, renderGraceMail, type GraceMailDue } from './grace-mail.js'
import type { LicencePlan } from './licence-token.js'

/**
 * FR-20.55 (B38, #1107) — lgrai.app mails a linked server's org admins once a day in the licence's grace.
 *
 * **lgrai.app sends it, never a server** (`nodeRole()`): it signs a linked server's licence and holds the admins'
 * addresses, so the warning goes while the server is offline too. An air-gapped server never registers, so it is in
 * no `ServerNode` here, and it has its banner only.
 *
 * - **Whose:** every org whose HOME is a linked server (`org_homes.home` is the `_id` of a `ServerNode`, of ANY status:
 *   a revoked server keeps running on its licence, and its banner counts down). Being on a server's `orgIds` is not
 *   enough: an org moved back to global, or never moved (no `OrgHome` row), gets nothing, and the mail names only its
 *   home server. An air-gapped server never registers, so no `ServerNode` has its id, and its orgs get nothing.
 * - **Which date:** the later of what global last signed for the org (`LicenceGrace.paidThrough`, which the server
 *   holds once the org stops being entitled and global signs nothing more) and what the org is entitled to now (paid
 *   again: no mail, the server gets the new licence when it next links). Neither: no licence, no grace, no mail.
 * - **Which days:** the banner's (`grace-mail.ts#graceMailDue`), on the org's clock, from 09:00.
 * - **Once a day:** one conditional write on the org's `LicenceGrace` row claims the day; another process, or this one
 *   after a restart, finds it claimed or mailed and sends nothing. The claim's `at` is the moment of the claim, never
 *   the tick's start: a tick that waits on slow sends would otherwise leave later orgs' claims already stale. A claim
 *   that never finished (the process died while sending) is taken over after 30 minutes, so a day is not lost to a
 *   crash; a day with no admin or no mail key is settled without mail.
 * - **A timeout is not a refusal:** the day is given back for the next tick ONLY when every send got an HTTP status
 *   from the provider refusing it (`SendEmailResult.httpStatus`). A network error or the 60-second timeout may have
 *   sent the mail, so that day is settled `unclear` and not resent; and once a send was attempted, an error after it
 *   settles the day, never gives it back.
 * - **To whom:** the org's active Administrators (`administratorFilter`), each in the org's language. ⚠ Global's
 *   `User`/`Role` rows are as old as the move: right at link level Full only. Which admins at Control: #1445.
 *
 * ⚠ Global writes only its own node state here (`LicenceGrace`), never the org's data: the org's home is a server.
 * So the mail keeps no `EmailLog` row (`log: false`), which is the org's data; the row's `lastMail` is the trace.
 */

/** What the mail reads of an org. */
interface GraceOrg {
  _id: unknown
  name?: string
  settings?: { locale?: string; timezone?: string }
}

export const GRACE_MAIL_STALE_CLAIM_MS = 30 * 60 * 1000

export type GraceMailSender = (opts: SendEmailOptions) => Promise<SendEmailResult>

export interface GraceMailTick {
  /** Orgs homed on a linked server looked at. */
  checked: number
  /** Of those, the ones in their grace whose day's mail was due. */
  due: number
  /** Mails this process sent (one per org and day, to every admin). */
  sent: number
}

/** Where an admin renews: lgrai.app's billing page. */
export function graceMailPayUrl(): string {
  return `${config.email.appUrl}/settings/billing`
}

/**
 * One tick: every org homed on a linked server whose licence is in its grace and whose day has not been mailed.
 * `now` decides the day; `clock` is read at each claim (the tick may wait on sends for minutes).
 */
export async function graceMailTick(
  now = new Date(),
  send: GraceMailSender = sendEmail,
  clock: () => Date = () => new Date(),
): Promise<GraceMailTick> {
  const out: GraceMailTick = { checked: 0, due: 0, sent: 0 }
  if (nodeRole() !== 'global') return out
  // The org's home, never the servers that list it: a node's `orgIds` outlive a move back to global.
  const homes = await OrgHome.find({ home: { $ne: 'global' } }).select('orgId home').lean<Array<{ orgId: unknown; home: string }>>()
  if (!homes.length) return out
  const nodes = await ServerNode.find({ _id: { $in: [...new Set(homes.map(h => h.home))] } }).select('name').lean<Array<{ _id: string; name?: string }>>()
  const nameOf = new Map(nodes.map(n => [String(n._id), String(n.name ?? n._id)]))
  const serverOf = new Map<string, string>()
  for (const h of homes) {
    const name = nameOf.get(String(h.home))
    if (name !== undefined) serverOf.set(String(h.orgId), name)
  }
  const ids = [...serverOf.keys()]
  if (!ids.length) return out
  const [orgs, signed, entitled] = await Promise.all([
    Org.find({ _id: { $in: ids } }).select('name settings.locale settings.timezone').lean<GraceOrg[]>(),
    LicenceGrace.find({ _id: { $in: ids } }).select('plan paidThrough').lean<Array<{ _id: unknown; plan?: LicencePlan; paidThrough?: Date }>>(),
    entitlementsOf(ids),
  ])
  const signedOf = new Map(signed.map(r => [String(r._id), r]))
  for (const org of orgs) {
    const orgId = String(org._id)
    out.checked++
    const s = signedOf.get(orgId)
    const e = entitled.get(orgId)
    const terms = [
      ...(s?.paidThrough ? [{ plan: s.plan ?? 'enterprise', paidThrough: new Date(s.paidThrough) }] : []),
      ...(e ? [e] : []),
    ].sort((a, b) => b.paidThrough.getTime() - a.paidThrough.getTime())[0]
    if (!terms) continue
    const timezone = zoneOrBulgarian(org.settings?.timezone)
    const due = graceMailDue({ paidThrough: terms.paidThrough, plan: terms.plan, now, timezone })
    if (!due) continue
    out.due++
    try {
      if (await mailOrgDay({ org, server: serverOf.get(orgId)!, paidThrough: terms.paidThrough, due, timezone, clock, send })) out.sent++
    } catch (err) {
      logger.error({ orgId, day: due.day, err: String(err) }, 'The licence grace mail failed')
    }
  }
  return out
}

/** Claims the org's day: the claim's time, or null when another process has it, or the day was mailed. */
async function claimDay(orgId: unknown, day: string, clock: () => Date): Promise<Date | null> {
  const at = clock()
  try {
    const row = await LicenceGrace.findOneAndUpdate(
      {
        _id: orgId,
        mailedDay: { $ne: day },
        $or: [{ 'claim.day': { $ne: day } }, { 'claim.at': { $lte: new Date(at.getTime() - GRACE_MAIL_STALE_CLAIM_MS) } }],
      },
      { $set: { claim: { day, at } } },
      { upsert: true, new: true },
    ).lean()
    return row ? at : null
  } catch (e) {
    // The row is there and did not match: the day is claimed or mailed.
    if ((e as { code?: unknown })?.code === 11000) return null
    throw e
  }
}

async function mailOrgDay(input: {
  org: GraceOrg
  /** The org's home server, by name. */
  server: string
  paidThrough: Date
  due: GraceMailDue
  timezone: string
  clock: () => Date
  send: GraceMailSender
}): Promise<boolean> {
  const { org, due } = input
  const orgId = org._id
  const claimedAt = await claimDay(orgId, due.day, input.clock)
  if (!claimedAt) return false
  const mine = { _id: orgId, 'claim.day': due.day, 'claim.at': claimedAt }
  let attempted = false
  try {
    const people = await User.find({ ...(await administratorFilter(orgId)), isActive: { $ne: false } }, { email: 1 }).lean<Array<{ email?: string }>>()
    const emails = [...new Set(people.map(p => String(p.email ?? '').trim().toLowerCase()).filter(Boolean))]
    const locale = graceMailLocale(org.settings?.locale)
    const recipients: GraceRecipient[] = []
    if (emails.length) {
      const mail = renderGraceMail({
        locale, orgName: String(org.name ?? ''), server: input.server, paidThrough: input.paidThrough, due, timezone: input.timezone, payUrl: graceMailPayUrl(),
      })
      for (const to of emails) {
        attempted = true
        let r: SendEmailResult
        try {
          r = await input.send({ to, subject: mail.subject, html: mail.html, orgId: String(orgId), entityType: 'licence_grace', log: false })
        } catch (err) {
          // No answer from the provider: the mail may have gone.
          r = { ok: false, reason: 'provider_error', detail: String(err) }
        }
        recipients.push(r.ok ? { email: to, ok: true } : { email: to, ok: false, error: r.detail ?? r.reason, ...(r.httpStatus ? { httpStatus: r.httpStatus } : {}), ...(unclear(r) ? { unclear: true } : {}) })
      }
    }
    const ok = recipients.filter(r => r.ok).length
    const notAnswered = recipients.filter(r => r.unclear).length
    const refused = recipients.filter(r => !r.ok && r.httpStatus).length
    if (!ok && !notAnswered && refused) {
      // The provider answered and refused every send: no mail went, give the day back for the next tick.
      await LicenceGrace.updateOne(mine, { $unset: { claim: 1 } })
      logger.warn({ orgId: String(orgId), day: due.day, recipients }, 'The licence grace mail was refused for every admin; it is tried again at the next tick')
      return false
    }
    // A send with no answer (a network error, the timeout) may have gone: the day is settled, never resent.
    const status = ok === emails.length && ok > 0 ? 'sent' : ok ? 'partial' : notAnswered ? 'unclear' : 'skipped'
    const reason = !emails.length ? 'no_administrators' : ok ? undefined : notAnswered ? 'no_answer' : 'email_not_configured'
    await LicenceGrace.updateOne(mine, {
      $set: { mailedDay: due.day, lastMail: { day: due.day, at: input.clock(), status, ...(reason ? { reason } : {}), daysLeft: due.daysLeft, locale, recipients } },
      $unset: { claim: 1 },
    })
    logger.info({ orgId: String(orgId), day: due.day, daysLeft: due.daysLeft, status, reason, sent: ok }, 'Licence grace mail')
    return ok > 0
  } catch (e) {
    if (attempted) {
      // A send was attempted: the day is never given back. Settle it; if that fails too, the claim stays and lapses
      // in 30 minutes, as a process that died while sending.
      await LicenceGrace.updateOne(mine, { $set: { mailedDay: due.day }, $unset: { claim: 1 } })
        .catch(err => logger.warn({ orgId: String(orgId), err: String(err) }, 'The grace mail could not settle its day'))
    } else {
      // Nothing went: give the day back for the next tick. If that fails too, the claim lapses in 30 minutes.
      await LicenceGrace.updateOne(mine, { $unset: { claim: 1 } })
        .catch(err => logger.warn({ orgId: String(orgId), err: String(err) }, 'The grace mail could not give its day back'))
    }
    throw e
  }
}

interface GraceRecipient {
  email: string
  ok: boolean
  error?: string
  /** The provider's refusal. */
  httpStatus?: number
  /** No answer from the provider (a network error, the timeout): the mail may have gone. */
  unclear?: boolean
}

/** A failure the provider did not answer: the mail may have gone. */
function unclear(r: SendEmailResult): boolean {
  return !r.ok && r.reason === 'provider_error' && !r.httpStatus
}
