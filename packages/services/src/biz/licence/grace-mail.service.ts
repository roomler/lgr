import { randomUUID } from 'node:crypto'
import { config, nodeRole } from 'config'
import { Identity, LicenceGrace, Org, OrgHome, ServerNode, User, type GraceMailSource } from 'db/models'
import { logger } from '../../logger/logger.js'
import { administratorFilter } from '../access/role.service.js'
import { sendEmail, type SendEmailOptions, type SendEmailResult } from '../email.service.js'
import { billingContactEmail } from '../stripe.service.js'
import { homeFactsOf, type HomeFacts } from './grace-admins.js'
import { zoneOrBulgarian } from '../local-day.js'
import { entitlementsOf } from './licence-issue.service.js'
import { graceMailDue, graceMailLocale, renderGraceMail, type GraceMailDue } from './grace-mail.js'
import type { LicencePlan } from './licence-token.js'

/**
 * FR-20.55 (B38, #1107) — lgrai.app mails a linked server's org admins once a day in the licence's grace.
 *
 * **lgrai.app sends it, never a server** (`nodeRole()`): it signs a linked server's licence and holds the admins'
 * addresses, so the warning goes while the server is offline too. A server that was ever linked keeps its
 * `ServerNode`, so its orgs are still mailed once it goes offline for good (air-gapped after the link). Only a server
 * that never linked (a licence file from the start) is in no `ServerNode` here, and it has its banner only.
 *
 * - **Whose:** every org whose HOME is a linked server (`org_homes.home` is the `_id` of a `ServerNode`, of ANY status:
 *   a revoked server keeps running on its licence, and its banner counts down). Being on a server's `orgIds` is not
 *   enough: an org moved back to global, or never moved (no `OrgHome` row), gets nothing, and the mail names only its
 *   home server. A server that never linked has no `ServerNode`, so its orgs get nothing; one linked once and offline
 *   since keeps it, and they are mailed.
 * - **Which date:** the later of what global last signed for the org (`LicenceGrace.paidThrough`, which the server
 *   holds once the org stops being entitled and global signs nothing more) and what the org is entitled to now (paid
 *   again: no mail, the server gets the new licence when it next links). Neither: no licence, no grace, no mail.
 * - **Which days:** the banner's (`grace-mail.ts#graceMailDue`), on the org's clock, from 09:00.
 * - **Once a day:** one conditional write on the org's `LicenceGrace` row claims the day; another process, or this one
 *   after a restart, finds it claimed or mailed and sends nothing. The claim's `at` is the moment of the claim, never
 *   the tick's start: a tick that waits on slow sends would otherwise leave later orgs' claims already stale. A claim
 *   that never finished (the process died while sending) is taken over after 30 minutes, so a day is not lost to a
 *   crash; a day with no admin or no mail key is settled without mail.
 * - **An overtaken send is not sent twice (#1447):** before each send, one conditional write on the row, matched by
 *   this process's claim (`claim.by`), refreshes `claim.at` and records the address (`claim.sent`); no match, and the
 *   claim is another's: the loop stops, and settles nothing. So a live sender is never stale, and a takeover sends
 *   only to the addresses no claim recorded. The record comes BEFORE the send: a process that dies between the two
 *   leaves that one admin without the day's mail, never with two (and a sender stalled past the 30 minutes in its
 *   send has recorded it, so the takeover skips it). The skipped ones are in `lastMail` as `earlierClaim`. A process
 *   overtaken during its LAST send settles and gives back nothing either (#1455): its final write is matched by its
 *   claim too, and finding none it logs that it was taken over and counts nothing; the takeover's trace stands.
 * - **A timeout is not a refusal:** the day is given back for the next tick ONLY when every send got an HTTP status
 *   from the provider refusing it (`SendEmailResult.httpStatus`). A network error or the 60-second timeout may have
 *   sent the mail, so that day is settled `unclear` and not resent; and once a send was attempted, an error after it
 *   settles the day, never gives it back.
 * - **To whom (#1445):** the org's active Administrators, by the home server's link level (`ServerNode.linkLevel`):
 *   - **Full:** global's `User` rows (`administratorFilter`), which the mirror keeps current.
 *   - **Any other level (Control):** global's `User`/`Role` rows are as old as the move, so the list the home server
 *     sends over its uplink (`LicenceGrace.fromHome`, `grace-admins.ts`): its admins' identity ids, resolved through
 *     global's `Identity` (active ones only). A list from a server that is no longer the org's home is not read. A
 *     list older than `GRACE_LIST_STALE_DAYS` still counts (the operator's page flags it).
 *   - **No list (a server before #1445, or not linked since), or one that names nobody lgrai.app can mail:** the org's
 *     billing contact (`Org.subscription`'s Stripe customer, with a deadline). None (a pilot with no Stripe customer):
 *     the day is settled `no_administrators`.
 *   `lastMail.source` says which. The mail's language, zone and name are the ones the home server sent, when it did
 *   (at Control global's `Org` is as old as the move too), else global's `Org`.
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

/** #1445: the org's billing contact's address, or null when it has none. Throws when it cannot be read. */
export type BillingContact = (orgId: string) => Promise<string | null>

export interface GraceMailTick {
  /** Orgs homed on a linked server looked at. */
  checked: number
  /** Of those, the ones in their grace whose day's mail was due. */
  due: number
  /**
   * Days this process mailed and settled (one per org and day, to every admin). A day taken over before this process
   * settled it is not counted here (#1455): the takeover's trace is the row's.
   */
  sent: number
}

/**
 * Where an admin renews: lgrai.app's billing page, FOR THIS ORG (#1447). Stripe acts on the tab's current org, so an
 * admin of several would otherwise pay for whichever one the tab is in: `?orgId=` moves the tab into the org first,
 * and only an Administrator of it (`ui-shared/session/org-link.ts`). Not `?org=`: that is the old dev handoff's,
 * which a return path drops (`return-path.ts`), and a sign-in would lose it.
 */
export function graceMailPayUrl(orgId: unknown): string {
  return `${config.email.appUrl}/settings/billing?orgId=${encodeURIComponent(String(orgId))}`
}

/**
 * One tick: every org homed on a linked server whose licence is in its grace and whose day has not been mailed.
 * `now` decides the day; `clock` is read at each claim (the tick may wait on sends for minutes).
 */
export async function graceMailTick(
  now = new Date(),
  send: GraceMailSender = sendEmail,
  clock: () => Date = () => new Date(),
  billing: BillingContact = billingContactEmail,
): Promise<GraceMailTick> {
  const out: GraceMailTick = { checked: 0, due: 0, sent: 0 }
  if (nodeRole() !== 'global') return out
  // The org's home, never the servers that list it: a node's `orgIds` outlive a move back to global.
  const homes = await OrgHome.find({ home: { $ne: 'global' } }).select('orgId home').lean<Array<{ orgId: unknown; home: string }>>()
  if (!homes.length) return out
  const nodes = await ServerNode.find({ _id: { $in: [...new Set(homes.map(h => h.home))] } }).select('name linkLevel').lean<Array<{ _id: string; name?: string; linkLevel?: string }>>()
  const nodeOf = new Map(nodes.map(n => [String(n._id), n]))
  const serverOf = new Map<string, HomeServer>()
  for (const h of homes) {
    const n = nodeOf.get(String(h.home))
    if (n) serverOf.set(String(h.orgId), { id: String(n._id), name: String(n.name ?? n._id), level: n.linkLevel ?? 'control' })
  }
  const ids = [...serverOf.keys()]
  if (!ids.length) return out
  const [orgs, signed, entitled] = await Promise.all([
    Org.find({ _id: { $in: ids } }).select('name settings.locale settings.timezone').lean<GraceOrg[]>(),
    LicenceGrace.find({ _id: { $in: ids } }).select('plan paidThrough fromHome').lean<Array<{ _id: unknown; plan?: LicencePlan; paidThrough?: Date; fromHome?: HomeFacts }>>(),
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
    const server = serverOf.get(orgId)!
    // #1445: what the org's home said of it, only while it is the home; its zone, language and name before global's.
    const told = homeFactsOf(s?.fromHome, server.id)
    const timezone = zoneOrBulgarian(told?.timezone ?? org.settings?.timezone)
    const due = graceMailDue({ paidThrough: terms.paidThrough, plan: terms.plan, now, timezone })
    if (!due) continue
    out.due++
    const said: GraceOrg = { _id: org._id, name: told?.name ?? org.name, settings: { locale: told?.locale ?? org.settings?.locale, timezone } }
    try {
      if (await mailOrgDay({ org: said, server, told, paidThrough: terms.paidThrough, due, timezone, clock, send, billing })) out.sent++
    } catch (err) {
      logger.error({ orgId, day: due.day, err: String(err) }, 'The licence grace mail failed')
    }
  }
  return out
}

/** A claim of the org's day held by this process: whose it is, and the addresses a claim of the day recorded before. */
interface DayClaim {
  /** This claim's own id (`claim.by`): the one owner, whatever `claim.at` reads. */
  by: string
  /** Recorded by an earlier claim of the same day, which a process left (#1447): never sent again. */
  recorded: string[]
}

/** Claims the org's day: the claim, or null when another process has it, or the day was mailed. */
async function claimDay(orgId: unknown, day: string, clock: () => Date): Promise<DayClaim | null> {
  const at = clock()
  const by = randomUUID()
  const open = { _id: orgId, mailedDay: { $ne: day } }
  // A claim of this day that went stale: taken over, keeping the addresses it recorded (#1447).
  const taken = await LicenceGrace.findOneAndUpdate(
    { ...open, 'claim.day': day, 'claim.at': { $lte: new Date(at.getTime() - GRACE_MAIL_STALE_CLAIM_MS) } },
    { $set: { 'claim.at': at, 'claim.by': by } },
    { new: true },
  ).lean<{ claim?: { sent?: string[] } }>()
  if (taken) return { by, recorded: [...(taken.claim?.sent ?? [])] }
  try {
    // No claim of this day: a fresh one, with nothing recorded.
    const row = await LicenceGrace.findOneAndUpdate(
      { ...open, 'claim.day': { $ne: day } },
      { $set: { claim: { day, at, by, sent: [] } } },
      { upsert: true, new: true },
    ).lean()
    return row ? { by, recorded: [] } : null
  } catch (e) {
    // The row is there and did not match: the day is claimed or mailed.
    if ((e as { code?: unknown })?.code === 11000) return null
    throw e
  }
}

/** The org's home server: its id, its name (what the mail names) and its link level. */
interface HomeServer {
  id: string
  name: string
  level: string
}

/**
 * #1445: whose addresses the day's mail goes to, and from where (`lastMail.source`). Full: global's `User` rows. Any
 * other level: the home server's list through `Identity`, active ones only. No list, or one naming nobody lgrai.app
 * can mail: the billing contact.
 */
async function recipientsOf(orgId: unknown, server: HomeServer, told: HomeFacts | undefined, billing: BillingContact): Promise<{ source: GraceMailSource; emails: string[]; listAt?: Date }> {
  const clean = (list: unknown[]) => [...new Set(list.map(e => String(e ?? '').trim().toLowerCase()).filter(Boolean))]
  if (server.level === 'full') {
    const people = await User.find({ ...(await administratorFilter(orgId)), isActive: { $ne: false } }, { email: 1 }).lean<Array<{ email?: string }>>()
    return { source: 'users', emails: clean(people.map(p => p.email)) }
  }
  if (told) {
    const people = told.identityIds.length
      ? await Identity.find({ _id: { $in: told.identityIds }, isActive: true }, { email: 1 }).lean<Array<{ email?: string }>>()
      : []
    const emails = clean(people.map(p => p.email))
    if (emails.length) return { source: 'server_list', emails, listAt: new Date(told.at) }
  }
  const contact = await billing(String(orgId))
  return { source: 'billing_contact', emails: clean([contact]) }
}

async function mailOrgDay(input: {
  org: GraceOrg
  /** The org's home server. */
  server: HomeServer
  /** What the home server said of the org (`LicenceGrace.fromHome`), while it is the home. */
  told: HomeFacts | undefined
  billing: BillingContact
  paidThrough: Date
  due: GraceMailDue
  timezone: string
  clock: () => Date
  send: GraceMailSender
}): Promise<boolean> {
  const { org, due } = input
  const orgId = org._id
  const claim = await claimDay(orgId, due.day, input.clock)
  if (!claim) return false
  // Ours while `claim.by` is: a takeover writes its own, and then nothing here matches.
  const mine = { _id: orgId, 'claim.day': due.day, 'claim.by': claim.by }
  // An address an earlier claim recorded may have gone: the day is never given back once there is one.
  let attempted = claim.recorded.length > 0
  try {
    const { source, emails, listAt } = await recipientsOf(orgId, input.server, input.told, input.billing)
    const locale = graceMailLocale(org.settings?.locale)
    const recipients: GraceRecipient[] = []
    if (emails.length) {
      const mail = renderGraceMail({
        locale, orgName: String(org.name ?? ''), server: input.server.name, paidThrough: input.paidThrough, due, timezone: input.timezone, payUrl: graceMailPayUrl(orgId),
        toBilling: source === 'billing_contact',
      })
      for (const to of emails) {
        if (claim.recorded.includes(to)) {
          // An earlier claim of the day recorded it before its send: it may have gone, and is never sent again.
          recipients.push({ email: to, ok: false, unclear: true, earlierClaim: true })
          continue
        }
        // Before the send: still ours? Refresh the claim (a live sender never goes stale) and record the address. Not
        // ours any more (taken over after 30 minutes): stop, the takeover sends the rest and settles the day.
        const held = await LicenceGrace.updateOne(mine, { $set: { 'claim.at': input.clock() }, $addToSet: { 'claim.sent': to } })
        if (!held.matchedCount) {
          logger.warn({ orgId: String(orgId), day: due.day, sentHere: recipients.filter(r => !r.earlierClaim).length }, 'The licence grace mail was taken over by another process; this one stops')
          return false
        }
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
    // An earlier claim's address counts as no answer: it may have gone.
    const notAnswered = recipients.filter(r => r.unclear).length
    const refused = recipients.filter(r => !r.ok && r.httpStatus).length
    if (!ok && !notAnswered && refused) {
      // The provider answered and refused every send: no mail went, give the day back for the next tick. Only while the
      // claim is ours (#1455): a takeover that came during the last send has settled the day, and its trace stands.
      const back = await LicenceGrace.updateOne(mine, { $unset: { claim: 1 } })
      if (!back.matchedCount) {
        logger.warn({ orgId: String(orgId), day: due.day, recipients }, 'The licence grace mail was refused for every admin here, and taken over by another process meanwhile; its trace stands')
        return false
      }
      logger.warn({ orgId: String(orgId), day: due.day, recipients }, 'The licence grace mail was refused for every admin; it is tried again at the next tick')
      return false
    }
    // A send with no answer (a network error, the timeout) may have gone: the day is settled, never resent.
    const status = ok === emails.length && ok > 0 ? 'sent' : ok ? 'partial' : notAnswered ? 'unclear' : 'skipped'
    const reason = !emails.length
      ? 'no_administrators'
      : ok ? undefined : recipients.every(r => r.earlierClaim) ? 'earlier_claim' : notAnswered ? 'no_answer' : 'email_not_configured'
    const settled = await LicenceGrace.updateOne(mine, {
      $set: { mailedDay: due.day, lastMail: { day: due.day, at: input.clock(), status, ...(reason ? { reason } : {}), source, ...(listAt ? { listAt } : {}), daysLeft: due.daysLeft, locale, recipients } },
      $unset: { claim: 1 },
    })
    if (!settled.matchedCount) {
      // #1455: taken over during the last send (stalled past the 30 minutes). The takeover settled the day, and its
      // trace (this one's addresses as `earlierClaim`, `unclear`) is the row's: this process says what it did, and
      // counts nothing, so its log and its tick never say "sent" of a day the row calls otherwise.
      logger.warn({ orgId: String(orgId), day: due.day, sentHere: ok, recipients }, 'The licence grace mail was taken over by another process before it settled the day; the takeover\'s trace stands')
      return false
    }
    logger.info({ orgId: String(orgId), day: due.day, daysLeft: due.daysLeft, status, reason, source, sent: ok }, 'Licence grace mail')
    return ok > 0
  } catch (e) {
    if (attempted) {
      // A send was attempted: the day is never given back. Settle it; if that fails too, the claim stays and lapses
      // in 30 minutes, as a process that died while sending.
      await LicenceGrace.updateOne(mine, { $set: { mailedDay: due.day }, $unset: { claim: 1 } })
        .then(r => { if (!r.matchedCount) logger.warn({ orgId: String(orgId), day: due.day }, 'The grace mail failed after it was taken over; the takeover settles the day') })
        .catch(err => logger.warn({ orgId: String(orgId), err: String(err) }, 'The grace mail could not settle its day'))
    } else {
      // Nothing went: give the day back for the next tick. If that fails too, the claim lapses in 30 minutes.
      await LicenceGrace.updateOne(mine, { $unset: { claim: 1 } })
        .then(r => { if (!r.matchedCount) logger.warn({ orgId: String(orgId), day: due.day }, 'The grace mail failed after it was taken over; the takeover settles the day') })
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
  /** #1447: recorded by an earlier claim of the day, which a process left: not sent here (`unclear` too). */
  earlierClaim?: boolean
}

/** A failure the provider did not answer: the mail may have gone. */
function unclear(r: SendEmailResult): boolean {
  return !r.ok && r.reason === 'provider_error' && !r.httpStatus
}
