import { config, nodeRole } from 'config'
import { LicenceGrace, Org, ServerNode, User } from 'db/models'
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
 * - **Whose:** every org of an active linked server (`ServerNode`, the orgs its admins added).
 * - **Which date:** the later of what global last signed for the org (`LicenceGrace.paidThrough`, which the server
 *   holds once the org stops being entitled and global signs nothing more) and what the org is entitled to now (paid
 *   again: no mail, the server gets the new licence when it next links). Neither: no licence, no grace, no mail.
 * - **Which days:** the banner's (`grace-mail.ts#graceMailDue`), on the org's clock, from 09:00.
 * - **Once a day:** one conditional write on the org's `LicenceGrace` row claims the day; another process, or this one
 *   after a restart, finds it claimed or mailed and sends nothing. A claim that never finished (the process died while
 *   sending) is taken over after 30 minutes, so a day is not lost to a crash. A mail every admin's provider refused is
 *   given back and tried at the next tick; a day with no admin or no mail key is settled without mail.
 * - **To whom:** the org's active Administrators (`administratorFilter`), each in the org's language.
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
  /** Orgs of linked servers looked at. */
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

/** One tick: every org of a linked server whose licence is in its grace and whose day has not been mailed. */
export async function graceMailTick(now = new Date(), send: GraceMailSender = sendEmail): Promise<GraceMailTick> {
  const out: GraceMailTick = { checked: 0, due: 0, sent: 0 }
  if (nodeRole() !== 'global') return out
  const nodes = await ServerNode.find({ status: 'active' }).select('name orgIds').lean<Array<{ _id: string; name?: string; orgIds?: unknown[] }>>()
  const serversOf = new Map<string, string[]>()
  for (const n of nodes) {
    for (const id of n.orgIds ?? []) serversOf.set(String(id), [...(serversOf.get(String(id)) ?? []), String(n.name ?? n._id)])
  }
  const ids = [...serversOf.keys()]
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
      if (await mailOrgDay({ org, servers: serversOf.get(orgId)!, paidThrough: terms.paidThrough, due, timezone, now, send })) out.sent++
    } catch (err) {
      logger.error({ orgId, day: due.day, err: String(err) }, 'The licence grace mail failed')
    }
  }
  return out
}

/** Claims the org's day: false when another process has it, or the day was mailed. */
async function claimDay(orgId: unknown, day: string, now: Date): Promise<boolean> {
  try {
    const row = await LicenceGrace.findOneAndUpdate(
      {
        _id: orgId,
        mailedDay: { $ne: day },
        $or: [{ 'claim.day': { $ne: day } }, { 'claim.at': { $lte: new Date(now.getTime() - GRACE_MAIL_STALE_CLAIM_MS) } }],
      },
      { $set: { claim: { day, at: now } } },
      { upsert: true, new: true },
    ).lean()
    return !!row
  } catch (e) {
    // The row is there and did not match: the day is claimed or mailed.
    if ((e as { code?: unknown })?.code === 11000) return false
    throw e
  }
}

async function mailOrgDay(input: {
  org: GraceOrg
  servers: string[]
  paidThrough: Date
  due: GraceMailDue
  timezone: string
  now: Date
  send: GraceMailSender
}): Promise<boolean> {
  const { org, due, now } = input
  const orgId = org._id
  if (!(await claimDay(orgId, due.day, now))) return false
  const mine = { _id: orgId, 'claim.day': due.day, 'claim.at': now }
  try {
    const people = await User.find({ ...(await administratorFilter(orgId)), isActive: { $ne: false } }, { email: 1 }).lean<Array<{ email?: string }>>()
    const emails = [...new Set(people.map(p => String(p.email ?? '').trim().toLowerCase()).filter(Boolean))]
    const locale = graceMailLocale(org.settings?.locale)
    const recipients: Array<{ email: string; ok: boolean; error?: string }> = []
    let notConfigured = 0
    if (emails.length) {
      const mail = renderGraceMail({
        locale, orgName: String(org.name ?? ''), servers: input.servers, paidThrough: input.paidThrough, due, timezone: input.timezone, payUrl: graceMailPayUrl(),
      })
      for (const to of emails) {
        const r = await input.send({ to, subject: mail.subject, html: mail.html, orgId: String(orgId), entityType: 'licence_grace', log: false })
        if (r.ok) recipients.push({ email: to, ok: true })
        else {
          if (r.reason === 'not_configured') notConfigured++
          recipients.push({ email: to, ok: false, error: r.detail ?? r.reason })
        }
      }
    }
    const ok = recipients.filter(r => r.ok).length
    if (emails.length && !ok && notConfigured < emails.length) {
      // Every send failed at the provider: give the day back, the next tick tries again.
      await LicenceGrace.updateOne(mine, { $unset: { claim: 1 } })
      logger.warn({ orgId: String(orgId), day: due.day, recipients }, 'The licence grace mail was refused for every admin; it is tried again at the next tick')
      return false
    }
    const status = ok === emails.length && ok > 0 ? 'sent' : ok ? 'partial' : 'skipped'
    const reason = !emails.length ? 'no_administrators' : !ok ? 'email_not_configured' : undefined
    await LicenceGrace.updateOne(mine, {
      $set: { mailedDay: due.day, lastMail: { day: due.day, at: now, status, ...(reason ? { reason } : {}), daysLeft: due.daysLeft, locale, recipients } },
      $unset: { claim: 1 },
    })
    logger.info({ orgId: String(orgId), day: due.day, daysLeft: due.daysLeft, status, reason, sent: ok }, 'Licence grace mail')
    return ok > 0
  } catch (e) {
    // Give the day back for the next tick. If that fails too, the claim lapses in 30 minutes.
    await LicenceGrace.updateOne(mine, { $unset: { claim: 1 } }).catch(err => logger.warn({ orgId: String(orgId), err: String(err) }, 'The grace mail could not give its day back'))
    throw e
  }
}
