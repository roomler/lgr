import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import { config } from 'config'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { EmailLog, Identity, Invite, LicenceGrace, OrgHome, OrgLicence, ServerNode, User } from 'db/models'
import { mongoose } from 'db/connection'
import { forgetAllHomes } from 'db/home/home'
import { issueLicences } from 'services/biz/licence/licence-issue.service'
import { GRACE_MAIL_STALE_CLAIM_MS, graceMailTick, type BillingContact } from 'services/biz/licence/grace-mail.service'
import { GRACE_LIST_STALE_DAYS, graceMailViews, recordHomeFacts } from 'services/biz/licence/grace-admins'
import type { SendEmailResult as SendResult } from 'services/biz/email.service'
import { logger } from 'services/logger'

/**
 * FR-20.55 (B38, #1107) — in the 30 days of grace after a linked server's licence is paid through, lgrai.app mails the
 * organization's admins once a day, in the organization's language, and never before or after the grace; never from a
 * server, and never for an air-gapped one.
 *
 * The clock is the tick's `now`, moved across days. SendGrid is faked: every mail it was asked to send is kept.
 * No `.rejects` / `.resolves` (Known Issues).
 */

const DAY = 86_400_000
const NODE = 'master-aaaaaaaaaaaaaaaa'
const OTHER_NODE = 'master-bbbbbbbbbbbbbbbb'
const realFetch = globalThis.fetch
const saved = { key: config.email.sendgridApiKey, role: config.node.role, sysAdmins: config.backup.sysAdmins }

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  globalThis.fetch = realFetch
  ;(config.email as any).sendgridApiKey = saved.key
  ;(config.node as any).role = saved.role
  ;(config.backup as any).sysAdmins = saved.sysAdmins
  forgetAllHomes()
  await clearCollections()
}, 30_000)

interface Mail { to: string; subject: string; html: string }

/**
 * SendGrid, faked: every mail is kept, and answered `status()`. A status of 0 is no answer at all: the request was
 * sent and the answer never came (a network error, the 60-second timeout), so the mail is kept as sent.
 */
function fakeSendGrid(status: () => number = () => 202): Mail[] {
  ;(config.email as any).sendgridApiKey = 'SG.test-key'
  const sent: Mail[] = []
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url).startsWith('https://api.sendgrid.com/')) {
      const code = status()
      if (code === 0) {
        const body = JSON.parse(init.body)
        sent.push({ to: body.personalizations[0].to[0].email, subject: body.subject, html: body.content[0].value })
        throw new Error('The operation timed out.')
      }
      const body = JSON.parse(init.body)
      if (code < 300) sent.push({ to: body.personalizations[0].to[0].email, subject: body.subject, html: body.content[0].value })
      return new Response(code < 300 ? '' : 'provider down', { status: code })
    }
    return realFetch(url, init)
  }) as any
  return sent
}

/**
 * An org on a linked server, homed there, with two admins, a manager and a switched-off admin. Its pilot ran until
 * `until` (the whole of that UTC day), and global signed the server's licence for it, as the uplink does.
 */
async function linkedOrg(opts: { locale?: string; timezone?: string; until: string; name?: string; node?: string; home?: string | null; thirdAdmin?: boolean; level?: 'control' | 'full' }) {
  ;(config.node as any).role = 'global'
  const org = await createTestOrg({ name: opts.name ?? 'Shop Ltd', settings: { locale: opts.locale ?? 'bg', timezone: opts.timezone ?? 'Europe/Sofia' } } as any)
  const orgId = String(org._id)
  const tag = orgId.slice(-6)
  await createTestUser(org._id as any, { role: 'admin', email: `owner-${tag}@shop.test` } as any)
  await createTestUser(org._id as any, { role: 'admin', email: `second-${tag}@shop.test` } as any)
  await createTestUser(org._id as any, { role: 'manager', email: `manager-${tag}@shop.test` } as any)
  await createTestUser(org._id as any, { role: 'admin', email: `gone-${tag}@shop.test`, isActive: false } as any)
  // #1447: a third active admin, before the org leaves for its server (global then writes none of its people).
  if (opts.thirdAdmin) await createTestUser(org._id as any, { role: 'admin', email: `third-${tag}@shop.test` } as any)
  const node = opts.node ?? NODE
  if (!(await ServerNode.exists({ _id: node }))) {
    // #1445: Full unless a test says otherwise: at Full the mail reads global's `User` rows, as B38 built it.
    await ServerNode.create({ _id: node, name: `Server ${node.slice(-4)}`, installationId: `inst-${node}`, publicKey: 'AAAA', orgIds: [org._id], enrolledAt: new Date(), linkLevel: opts.level ?? 'full' })
  } else {
    await ServerNode.updateOne({ _id: node }, { $push: { orgIds: org._id } })
  }
  await OrgLicence.create({ orgId: org._id, kind: 'pilot', until: new Date(`${opts.until}T23:59:59.999Z`), issuedBy: 'sys@lgr.test', issuedAt: new Date() })
  // The link up: global signs the server's licence (`uplink.ts` at its welcome, and every 10 minutes).
  expect((await issueLicences(node, [orgId])).size).toBe(1)
  // The org is written on its server: global writes none of its data for this mail.
  if (opts.home !== null) await OrgHome.create({ orgId: org._id, home: opts.home ?? node, epoch: 1, state: 'active' } as any)
  forgetAllHomes()
  return { org, orgId, tag }
}

/** The link cut, and nothing more to sign: the pilot revoked, so global signs no licence and the server keeps its own. */
const revokePilot = (orgId: string) => OrgLicence.updateOne({ orgId }, { $set: { revokedAt: new Date(), revokedBy: 'sys@lgr.test' } })

/** 10:00 (or `hour`) on the org-local day `d` in Sofia, which is UTC+2 in winter and UTC+3 from 29 March 2026. */
function sofia(d: string, hour = 10): Date {
  const summer = d >= '2026-03-29' && d < '2026-10-25'
  return new Date(Date.parse(`${d}T00:00:00Z`) + (hour - (summer ? 3 : 2)) * 3_600_000)
}
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10)

describe('B38: the grace mail goes once a day in the grace, and never outside it', () => {
  it('across the days around the grace (link cut): none before, one a day in it to each active admin, none after', async () => {
    const sent = fakeSendGrid()
    const { orgId, tag } = await linkedOrg({ until: '2026-03-01' })
    await revokePilot(orgId)

    const byDay = new Map<string, Mail[]>()
    for (let d = '2026-02-25'; d <= '2026-04-08'; d = addDays(d, 1)) {
      const before = sent.length
      await graceMailTick(sofia(d, 7)) // before 09:00 on the org's clock: never
      expect(sent.length).toBe(before)
      await graceMailTick(sofia(d, 10))
      await graceMailTick(sofia(d, 15)) // a restart, a later tick: the day is mailed
      await graceMailTick(sofia(d, 23))
      byDay.set(d, sent.slice(before))
    }
    const mailed = [...byDay].filter(([, m]) => m.length).map(([d]) => d)
    // Paid through 1 March (UTC), which is 2 March 01:59 in Sofia: the grace starts on the 2nd. It ends 30 days later,
    // 1 April 02:59 Sofia (summer time), so the banner says "stops on 2 April", and the 1st is the last day mailed.
    expect(mailed[0]).toBe('2026-03-02')
    expect(mailed[mailed.length - 1]).toBe('2026-04-01')
    expect(mailed.length).toBe(31)
    for (const [d, mails] of byDay) {
      if (!mails.length) continue
      expect(mails.map(m => m.to).sort()).toEqual([`owner-${tag}@shop.test`, `second-${tag}@shop.test`])
      expect(new Set(mails.map(m => m.subject)).size).toBe(1)
      expect(d >= '2026-03-02' && d <= '2026-04-01').toBe(true)
    }
    // It says how many days are left, and the last day says it is the last.
    expect(byDay.get('2026-03-02')![0].html).toContain('Остават 31 дни гратисен период')
    expect(byDay.get('2026-03-31')![0].html).toContain('Остават 2 дни гратисен период')
    expect(byDay.get('2026-04-01')![0].html).toContain('Днес е последният ден от гратисния период.')
    expect(byDay.get('2026-04-01')![0].subject).toContain('изтича след 1 ден')
    // What happens after, and the link to pay.
    expect(byDay.get('2026-03-02')![0].html).toContain('2 април 2026')
    expect(byDay.get('2026-03-02')![0].html).toContain(`${config.email.appUrl}/settings/billing`)

    const row: any = await LicenceGrace.findById(orgId).lean()
    expect(row.mailedDay).toBe('2026-04-01')
    expect(row.lastMail).toMatchObject({ day: '2026-04-01', status: 'sent', daysLeft: 1, locale: 'bg' })
    expect(row.claim).toBeUndefined()
    // The mail is global's own: no row of the org's mail log, which is the org's data on its server.
    expect(await EmailLog.countDocuments({})).toBe(0)
  }, 120_000)

  it('with the link up, re-signing every check on the same dates: still once a day', async () => {
    const sent = fakeSendGrid()
    const { orgId } = await linkedOrg({ until: '2026-03-01' })
    for (const d of ['2026-03-05', '2026-03-06']) {
      for (const h of [10, 11, 12]) {
        await issueLicences(NODE, [orgId]) // the 10-minute re-check signs the same paid-through
        await graceMailTick(sofia(d, h))
      }
    }
    expect(sent.length).toBe(4) // two admins, two days
  })

  it('never twice on one day across two processes, and a claim a dead process left is taken over', async () => {
    const sent = fakeSendGrid()
    const { orgId } = await linkedOrg({ until: '2026-03-01' })
    const at = sofia('2026-03-10')
    const [a, b] = await Promise.all([graceMailTick(at), graceMailTick(at)])
    expect(a.sent + b.sent).toBe(1)
    expect(sent.length).toBe(2)

    // The next day another process claimed and died while sending. Within 30 minutes nobody sends over it ...
    const next = sofia('2026-03-11')
    await LicenceGrace.updateOne({ _id: orgId }, { $set: { claim: { day: '2026-03-11', at: new Date(next.getTime() - 5 * 60_000) } } })
    // (`clock` is the moment of a claim, which the tick reads at each org.)
    expect((await graceMailTick(next, undefined, () => next)).sent).toBe(0)
    expect(sent.length).toBe(2)
    // ... after them, the day is not lost.
    const later = new Date(next.getTime() + GRACE_MAIL_STALE_CLAIM_MS)
    expect((await graceMailTick(later, undefined, () => later)).sent).toBe(1)
    expect(sent.length).toBe(4)
    expect((await graceMailTick(later, undefined, () => later)).sent).toBe(0)
  })

  it('in the organization\'s language, each org its own, English for one the mail does not speak', async () => {
    const sent = fakeSendGrid()
    const orgs = {
      bg: await linkedOrg({ locale: 'bg', until: '2026-03-01', name: 'Магазин ООД' }),
      de: await linkedOrg({ locale: 'de', timezone: 'Europe/Berlin', until: '2026-03-01', name: 'Laden GmbH' }),
      mk: await linkedOrg({ locale: 'mk', timezone: 'Europe/Skopje', until: '2026-03-01', name: 'Продавница ДООЕЛ' }),
      en: await linkedOrg({ locale: 'en', timezone: 'Europe/London', until: '2026-03-01', name: 'Shop Ltd' }),
      fr: await linkedOrg({ locale: 'fr', timezone: 'Europe/Paris', until: '2026-03-01', name: 'Boutique SARL' }),
    }
    expect((await graceMailTick(new Date('2026-03-12T12:00:00Z'))).sent).toBe(5)
    const of = (k: keyof typeof orgs) => sent.filter(m => m.to.endsWith(`-${orgs[k].tag}@shop.test`))
    expect(of('bg')[0].subject).toBe('LGR: лицензът на сървъра на Магазин ООД изтича след 21 дни')
    expect(of('de')[0].subject).toBe('LGR: Die Serverlizenz von Laden GmbH endet in 21 Tagen')
    expect(of('de')[0].html).toContain('Es bleiben 21 Tage Nachfrist')
    expect(of('mk')[0].subject).toBe('LGR: лиценцата на серверот на Продавница ДООЕЛ истекува за 21 дена')
    expect(of('en')[0].subject).toBe('LGR: the server licence of Shop Ltd ends in 21 days')
    expect(of('fr')[0].subject).toBe('LGR: the server licence of Boutique SARL ends in 21 days')
    for (const k of Object.keys(orgs) as Array<keyof typeof orgs>) expect(of(k).length).toBe(2)
    // Both orgs share the one server, which the mail names.
    expect(of('en')[0].html).toContain('Server aaaa')
  })

  it('none from a server, and none for an air-gapped one, which global only ever gave a licence file', async () => {
    const sent = fakeSendGrid()
    await linkedOrg({ until: '2026-03-01' })
    ;(config.node as any).role = 'master'
    expect(await graceMailTick(sofia('2026-03-10'))).toEqual({ checked: 0, due: 0, sent: 0 })
    expect(sent.length).toBe(0)

    // A server air-gapped from the start never registers, so no `ServerNode` has its id (one linked once keeps it, #1447): even with global's home record naming it
    // (the org moved there by file) and a licence global signed for it, its org gets nothing.
    ;(config.node as any).role = 'global'
    await clearCollections()
    const org = await createTestOrg({ settings: { locale: 'bg', timezone: 'Europe/Sofia' } } as any)
    await createTestUser(org._id as any, { role: 'admin', email: 'airgap@shop.test' } as any)
    await OrgLicence.create({ orgId: org._id, kind: 'pilot', until: new Date('2026-03-01T23:59:59.999Z'), issuedBy: 'sys@lgr.test', issuedAt: new Date() })
    expect((await issueLicences(OTHER_NODE, [String(org._id)])).size).toBe(1) // the licence file
    await OrgHome.create({ orgId: org._id, home: OTHER_NODE, epoch: 1, state: 'active' } as any)
    forgetAllHomes()
    expect(await ServerNode.exists({ _id: OTHER_NODE })).toBeNull()
    expect((await graceMailTick(sofia('2026-03-10'))).checked).toBe(0)
    expect(sent.length).toBe(0)
  })

  it('none once paid again, while the server is still offline on its old licence', async () => {
    const sent = fakeSendGrid()
    const { orgId } = await linkedOrg({ until: '2026-03-01' })
    // Renewed on lgrai.app; the server has not linked since, so nothing new was signed for it.
    await OrgLicence.updateOne({ orgId }, { $set: { until: new Date('2026-06-30T23:59:59.999Z') } })
    expect((await graceMailTick(sofia('2026-03-10'))).due).toBe(0)
    expect(sent.length).toBe(0)
  })

  it('a day the provider refused (an HTTP status) is given back and tried again; a day with no mail key is settled without mail', async () => {
    let code = 500
    const sent = fakeSendGrid(() => code)
    const { orgId } = await linkedOrg({ until: '2026-03-01' })
    expect((await graceMailTick(sofia('2026-03-10', 10))).sent).toBe(0)
    expect(((await LicenceGrace.findById(orgId).lean()) as any).mailedDay).toBeUndefined()
    code = 202
    expect((await graceMailTick(sofia('2026-03-10', 11))).sent).toBe(1)
    expect(sent.length).toBe(2)

    ;(config.email as any).sendgridApiKey = ''
    expect((await graceMailTick(sofia('2026-03-11'))).sent).toBe(0)
    const row: any = await LicenceGrace.findById(orgId).lean()
    expect(row.mailedDay).toBe('2026-03-11')
    expect(row.lastMail).toMatchObject({ status: 'skipped', reason: 'email_not_configured' })
  })

  it('a timeout or a network error is not a refusal: the day is settled unclear, never resent (mend 1)', async () => {
    let code = 0
    const sent = fakeSendGrid(() => code)
    const { orgId } = await linkedOrg({ until: '2026-03-01' })
    expect((await graceMailTick(sofia('2026-03-10', 10))).sent).toBe(0)
    expect(sent.length).toBe(2) // both requests went out; no answer came
    const row: any = await LicenceGrace.findById(orgId).lean()
    expect(row.mailedDay).toBe('2026-03-10')
    expect(row.claim).toBeUndefined()
    expect(row.lastMail).toMatchObject({ day: '2026-03-10', status: 'unclear', reason: 'no_answer' })
    expect(row.lastMail.recipients.every((r: any) => r.unclear === true && r.ok === false && !r.httpStatus)).toBe(true)
    // The provider is back: that day is not resent; the next day goes.
    code = 202
    expect((await graceMailTick(sofia('2026-03-10', 11))).sent).toBe(0)
    expect(sent.length).toBe(2)
    expect((await graceMailTick(sofia('2026-03-11', 10))).sent).toBe(1)
    expect(sent.length).toBe(4)

    // One admin refused (an HTTP status), the other no answer: the day is settled, never given back.
    let n = 0
    fakeSendGrid(() => (n++ === 0 ? 500 : 0))
    expect((await graceMailTick(sofia('2026-03-12', 10))).sent).toBe(0)
    const mixed: any = await LicenceGrace.findById(orgId).lean()
    expect(mixed.mailedDay).toBe('2026-03-12')
    expect(mixed.lastMail.status).toBe('unclear')
    expect(mixed.lastMail.recipients.map((r: any) => r.httpStatus ?? 'none').sort()).toEqual([500, 'none'])
  })

  it('an error after the sends went out never gives the day back (mend 1)', async () => {
    const sent = fakeSendGrid()
    const { orgId } = await linkedOrg({ until: '2026-03-01' })
    // The write that records the day's mail fails once.
    const real = LicenceGrace.updateOne.bind(LicenceGrace) as (...a: any[]) => any
    let failed = 0
    ;(LicenceGrace as any).updateOne = (filter: any, update: any, ...rest: any[]) => {
      if (!failed && update?.$set?.lastMail) { failed++; throw new Error('the database went away') }
      return real(filter, update, ...rest)
    }
    try {
      expect((await graceMailTick(sofia('2026-03-10', 10))).sent).toBe(0) // the tick logs the error and goes on
    } finally {
      delete (LicenceGrace as any).updateOne
    }
    expect(failed).toBe(1)
    expect(sent.length).toBe(2)
    const row: any = await LicenceGrace.findById(orgId).lean()
    expect(row.mailedDay).toBe('2026-03-10')
    expect(row.claim).toBeUndefined()
    expect((await graceMailTick(sofia('2026-03-10', 11))).sent).toBe(0)
    expect(sent.length).toBe(2)
  })

  it('a claim is stamped when it is made, not when the tick started: a slow tick is never overtaken (mend 1)', async () => {
    const start = sofia('2026-03-10', 10)
    let t = start.getTime()
    const clock = () => new Date(t)
    const a = await linkedOrg({ until: '2026-03-01', name: 'First' })
    const b = await linkedOrg({ until: '2026-03-01', name: 'Second' })
    const mails: string[] = []
    const claims: Date[] = []
    let overtaken = -1
    const send = async (o: { to: string; orgId?: string }) => {
      mails.push(o.to)
      const row: any = await LicenceGrace.findById(o.orgId).lean()
      if (row?.claim) claims.push(new Date(row.claim.at))
      if (mails.length === 1) t += 40 * 60_000 // the first org's provider takes 40 minutes
      if (o.orgId === b.orgId && overtaken < 0) {
        // Another process ticks now: the second org's claim is minutes old, never stale.
        overtaken = (await graceMailTick(new Date(t), send, clock)).sent
      }
      return { ok: true as const }
    }
    const r = await graceMailTick(start, send, clock)
    expect(r.sent).toBe(2)
    expect(overtaken).toBe(0)
    expect(mails.filter(m => m.endsWith(`-${b.tag}@shop.test`)).length).toBe(2) // each of its two admins once
    const second: any = await LicenceGrace.findById(b.orgId).lean()
    expect(second.lastMail.at.getTime()).toBe(t)
    // The second org's claim was stamped 40 minutes into the tick.
    expect(claims.some(c => c.getTime() === start.getTime() + 40 * 60_000)).toBe(true)
    void a
  })
})

describe('B38 mend 1: only orgs whose HOME is a linked server, and the mail names that server', () => {
  const BEE = 'master-bbbbbbbbbbbbbbbb'

  it('no home record (never moved): none, though a server lists the org', async () => {
    const sent = fakeSendGrid()
    await linkedOrg({ until: '2026-03-01', home: null })
    expect(await graceMailTick(sofia('2026-03-10'))).toEqual({ checked: 0, due: 0, sent: 0 })
    expect(sent.length).toBe(0)
  })

  it('home global after a move back: none, though the server still lists the org', async () => {
    const sent = fakeSendGrid()
    await linkedOrg({ until: '2026-03-01', home: 'global' })
    expect(await graceMailTick(sofia('2026-03-10'))).toEqual({ checked: 0, due: 0, sent: 0 })
    expect(sent.length).toBe(0)
  })

  it('homed on B but listed on A: one mail a day, naming B only', async () => {
    const sent = fakeSendGrid()
    await ServerNode.create({ _id: BEE, name: 'Server bbbb', installationId: `inst-${BEE}`, publicKey: 'BBBB', orgIds: [], enrolledAt: new Date(), linkLevel: 'full' })
    const { tag } = await linkedOrg({ until: '2026-03-01', node: NODE, home: BEE })
    expect((await graceMailTick(sofia('2026-03-10'))).sent).toBe(1)
    expect(sent.map(m => m.to).sort()).toEqual([`owner-${tag}@shop.test`, `second-${tag}@shop.test`])
    for (const m of sent) {
      expect(m.html).toContain('(Server bbbb)')
      expect(m.html).not.toContain('Server aaaa')
    }
  })

  it('homed on a revoked server: still mailed, its banner counts down on the licence it keeps', async () => {
    const sent = fakeSendGrid()
    const { orgId } = await linkedOrg({ until: '2026-03-01' })
    await ServerNode.updateOne({ _id: NODE }, { $set: { status: 'revoked' }, $pull: { orgIds: orgId } })
    expect((await graceMailTick(sofia('2026-03-10'))).sent).toBe(1)
    expect(sent.length).toBe(2)
  })
})

describe('#1447: an overtaken send is not sent twice, and the pay link names the org', () => {
  it('a send stalled past the 30 minutes: the takeover mails only the admins not yet recorded, three mails in all', async () => {
    const { orgId } = await linkedOrg({ until: '2026-03-01', locale: 'en', thirdAdmin: true })
    const start = sofia('2026-03-10')
    const calls: string[] = []
    let taken: { sent: number } | undefined
    // A's first send stalls 31 minutes (a send that hung, a paused pod); meanwhile B ticks, and takes the claim over.
    const sendB = async (m: { to: string }) => { calls.push(`B:${m.to}`); return { ok: true as const } }
    const sendA = async (m: { to: string }) => {
      calls.push(`A:${m.to}`)
      if (!taken) {
        const later = new Date(start.getTime() + 31 * 60_000)
        taken = await graceMailTick(later, sendB, () => later)
      }
      return { ok: true as const }
    }
    const a = await graceMailTick(start, sendA, () => start)
    expect(taken!.sent).toBe(1)
    // A stops at its next send: the claim is no longer its own. It reports nothing sent and settles nothing.
    expect(a.sent).toBe(0)
    expect(calls.length).toBe(3)
    expect(calls.filter(c => c.startsWith('A:')).length).toBe(1)
    const to = calls.map(c => c.slice(2)).sort()
    expect(new Set(to).size).toBe(3) // each admin once
    const row: any = await LicenceGrace.findById(orgId).lean()
    expect(row.mailedDay).toBe('2026-03-10')
    expect(row.claim).toBeUndefined()
    // B's trace: its two sends, and the one an earlier claim recorded, which B did not send.
    expect(row.lastMail.status).toBe('partial')
    expect(row.lastMail.recipients.filter((r: any) => r.ok).length).toBe(2)
    expect(row.lastMail.recipients.filter((r: any) => r.earlierClaim).map((r: any) => r.email)).toEqual([calls[0]!.slice(2)])
  })

  it('a sender killed mid-list: the takeover mails only the rest, and the admin whose send never finished gets none that day', async () => {
    const { orgId } = await linkedOrg({ until: '2026-03-01', locale: 'en', thirdAdmin: true })
    const start = sofia('2026-03-10')
    const byA: string[] = []
    let killed!: () => void
    const atKill = new Promise<void>(r => { killed = r })
    // A's second send never returns: the process died there.
    const sendA = (m: { to: string }) => {
      byA.push(m.to)
      if (byA.length === 2) { killed(); return new Promise<never>(() => {}) }
      return Promise.resolve({ ok: true as const })
    }
    void graceMailTick(start, sendA as any, () => start)
    await atKill
    const recorded: any = await LicenceGrace.findById(orgId).lean()
    expect([...recorded.claim.sent].sort()).toEqual([...byA].sort())

    // Within the 30 minutes nobody sends over it; after them the takeover mails only the third.
    const byB: string[] = []
    const sendB = async (m: { to: string }) => { byB.push(m.to); return { ok: true as const } }
    const soon = new Date(start.getTime() + 29 * 60_000)
    expect((await graceMailTick(soon, sendB, () => soon)).sent).toBe(0)
    const later = new Date(start.getTime() + GRACE_MAIL_STALE_CLAIM_MS + 60_000)
    expect((await graceMailTick(later, sendB, () => later)).sent).toBe(1)
    expect(byB.length).toBe(1)
    expect(byA).not.toContain(byB[0])
    const row: any = await LicenceGrace.findById(orgId).lean()
    expect(row.mailedDay).toBe('2026-03-10')
    expect(row.lastMail.recipients.filter((r: any) => r.earlierClaim).map((r: any) => r.email).sort()).toEqual([...byA].sort())
    // And the day is done: another tick sends nothing.
    expect((await graceMailTick(later, sendB, () => later)).sent).toBe(0)
    expect(byB.length).toBe(1)
  })

  it('a live sender is never overtaken: each send refreshes the claim, so a slow list is not taken over at 30 minutes', async () => {
    await linkedOrg({ until: '2026-03-01', locale: 'en', thirdAdmin: true })
    const start = sofia('2026-03-10')
    let t = start.getTime()
    const clock = () => new Date(t)
    const calls: string[] = []
    let other = -1
    const sendB = async (m: { to: string }) => { calls.push(`B:${m.to}`); return { ok: true as const } }
    const sendA = async (m: { to: string }) => {
      calls.push(`A:${m.to}`)
      if (calls.length === 1) t += 20 * 60_000 // the first send takes 20 minutes
      else if (calls.length === 2) {
        t += 15 * 60_000 // the second 15: 35 minutes from the claim, 15 from its refresh
        other = (await graceMailTick(new Date(t), sendB, clock)).sent
      }
      return { ok: true as const }
    }
    expect((await graceMailTick(start, sendA, clock)).sent).toBe(1)
    expect(other).toBe(0)
    expect(calls.length).toBe(3)
    expect(calls.every(c => c.startsWith('A:'))).toBe(true)
  })

  it('a day every send of which was refused is given back whole: the next tick mails every admin again', async () => {
    let code = 503
    const sent = fakeSendGrid(() => code)
    const { orgId } = await linkedOrg({ until: '2026-03-01' })
    expect((await graceMailTick(sofia('2026-03-10', 10))).sent).toBe(0)
    const row: any = await LicenceGrace.findById(orgId).lean()
    expect(row.claim).toBeUndefined() // the recorded addresses go with the claim
    code = 202
    expect((await graceMailTick(sofia('2026-03-10', 11))).sent).toBe(1)
    expect(sent.length).toBe(2)
  })

  /** A's LAST send stalls 31 minutes; meanwhile B ticks and takes the claim over. `result` answers A's sends. */
  async function overtakenAtTheLast(result: () => SendResult) {
    const { orgId } = await linkedOrg({ until: '2026-03-01', locale: 'en' })
    const start = sofia('2026-03-10')
    const calls: string[] = []
    let taken: { sent: number } | undefined
    const sendB = async (m: { to: string }) => { calls.push(`B:${m.to}`); return { ok: true as const } }
    const sendA = async (m: { to: string }) => {
      calls.push(`A:${m.to}`)
      if (calls.length === 2) {
        const later = new Date(start.getTime() + 31 * 60_000)
        taken = await graceMailTick(later, sendB, () => later)
      }
      return result()
    }
    const info = spyOn(logger, 'info')
    const warn = spyOn(logger, 'warn')
    try {
      const a = await graceMailTick(start, sendA, () => start)
      const said = (spy: typeof info) => spy.mock.calls.map(c => ({ fields: c[0] as any, msg: String(c[1] ?? '') }))
      return { orgId, a, taken: taken!, calls, infos: said(info), warns: said(warn) }
    } finally {
      info.mockRestore()
      warn.mockRestore()
    }
  }

  it('#1455: taken over during its LAST send, a sender counts nothing and logs no "sent": the takeover\'s trace stands', async () => {
    const { orgId, a, taken, calls, infos, warns } = await overtakenAtTheLast(() => ({ ok: true as const }))
    // B found both addresses recorded: it sent nothing, and settled the day unclear.
    expect(calls.filter(c => c.startsWith('B:'))).toEqual([])
    expect(taken.sent).toBe(0)
    const row: any = await LicenceGrace.findById(orgId).lean()
    expect(row.mailedDay).toBe('2026-03-10')
    expect(row.lastMail).toMatchObject({ status: 'unclear', reason: 'earlier_claim' })
    expect(row.lastMail.recipients.every((r: any) => r.earlierClaim && r.unclear)).toBe(true)
    // A's last send came back ok, after the takeover: it counts nothing and never logs the day as sent.
    expect(a.sent).toBe(0)
    expect(infos.filter(l => l.msg === 'Licence grace mail').map(l => l.fields.status)).toEqual(['unclear'])
    expect(warns.some(l => /taken over by another process before it settled the day/.test(l.msg) && l.fields.sentHere === 2)).toBe(true)
  })

  it('#1455: refused for every admin and taken over meanwhile: nothing is given back, and the log says it was taken over', async () => {
    const { orgId, a, infos, warns } = await overtakenAtTheLast(() => ({ ok: false as const, reason: 'provider_error' as const, httpStatus: 503, detail: 'down' }))
    expect(a.sent).toBe(0)
    const row: any = await LicenceGrace.findById(orgId).lean()
    expect(row.mailedDay).toBe('2026-03-10')
    expect(row.lastMail).toMatchObject({ status: 'unclear', reason: 'earlier_claim' })
    expect(infos.filter(l => l.msg === 'Licence grace mail').length).toBe(1) // B's settle only
    expect(warns.some(l => /taken over by another process meanwhile/.test(l.msg))).toBe(true)
    expect(warns.some(l => /tried again at the next tick/.test(l.msg))).toBe(false)
  })

  it('the pay link opens the billing of THAT org: it names the org', async () => {
    const sent = fakeSendGrid()
    const { orgId } = await linkedOrg({ until: '2026-03-01' })
    await graceMailTick(sofia('2026-03-10'))
    expect(sent.length).toBe(2)
    for (const m of sent) expect(m.html).toContain(`href="${config.email.appUrl}/settings/billing?orgId=${orgId}"`)
  })
})

describe('#1445: at Control the admins are the ones the home server sends; with none yet, the billing contact', () => {
  /** An identity of lgrai.app (global's own record of a person, with the address). */
  const identity = async (email: string, isActive = true) => String((await Identity.create({ email, firstName: 'A', lastName: 'B', isActive }))._id)
  const oid = (id: unknown) => new mongoose.Types.ObjectId(String(id))
  /**
   * Mend 1: a person of the org as global knows them, with an identity of lgrai.app. `moved`: global's own `User` row
   * of the org (`linkedOrg` made it before the move) names the identity, as the move's copy does. `joined`: a person
   * who joined on the server by an invitation global recorded (B29), with no `User` row here at all. `refused`: a join
   * the server refused, which sanctions nothing. Raw writes: the org's home is its server, global writes none of its
   * rows (and an invitation's join is written by global's own routes, which are not under test here).
   */
  const admin = async (orgId: string, email: string, how: 'moved' | 'joined' | 'refused', isActive = true) => {
    const id = await identity(email, isActive)
    if (how === 'moved') {
      expect((await User.collection.updateOne({ orgId: oid(orgId), email }, { $set: { identityId: oid(id) } })).matchedCount).toBe(1)
    } else {
      await Invite.collection.insertOne({
        code: `join-${email}`, orgId: oid(orgId), inviterId: new mongoose.Types.ObjectId(), targetEmail: email, status: 'exhausted', useCount: 1, maxUses: 1,
        origin: 'node', nodeId: NODE, proposalId: new mongoose.Types.ObjectId(),
        join: how === 'joined'
          ? { identityId: oid(id), acceptedAt: new Date(), state: 'joined', joinedAt: new Date() }
          : { identityId: oid(id), acceptedAt: new Date(), state: 'refused', reason: 'username_taken' },
      } as any)
    }
    return id
  }
  /** A billing lookup that answers `email`, and counts its calls. */
  const billingSays = (email: string | null) => {
    const asked: string[] = []
    const fn: BillingContact = async orgId => { asked.push(orgId); return email }
    return Object.assign(fn, { asked })
  }
  const noBilling = billingSays(null)

  it('Control with a list: the server\'s admins through Identity, never global\'s stale User rows; an ex-admin not mailed, a new admin mailed', async () => {
    const sent = fakeSendGrid()
    const { orgId, tag } = await linkedOrg({ until: '2026-03-01', level: 'control' })
    await revokePilot(orgId)
    // Global's User rows say owner and second are the admins (as old as the move). On the server owner is no longer
    // one, `fresh` became one (no User row here at all), and `off` is one whose identity lgrai.app switched off.
    const owner = await admin(orgId, `owner-${tag}@shop.test`, 'moved')
    const second = await admin(orgId, `second-${tag}@shop.test`, 'moved')
    const fresh = await admin(orgId, `fresh-${tag}@shop.test`, 'joined')
    const off = await admin(orgId, `off-${tag}@shop.test`, 'joined', false)
    expect(await recordHomeFacts(NODE, [{ orgId, identityIds: [second, fresh, off] }])).toBe(1)
    const billing = billingSays('billing@shop.test')

    expect((await graceMailTick(sofia('2026-03-10'), undefined, undefined, billing)).sent).toBe(1)
    expect(sent.map(m => m.to).sort()).toEqual([`fresh-${tag}@shop.test`, `second-${tag}@shop.test`])
    expect(billing.asked).toEqual([])
    const row: any = await LicenceGrace.findById(orgId).lean()
    expect(row.lastMail).toMatchObject({ day: '2026-03-10', status: 'sent', source: 'server_list' })
    expect(new Date(row.lastMail.listAt).getTime()).toBe(new Date(row.fromHome.at).getTime())
    // The mail says they are its administrators.
    expect(sent[0].html).toContain('като администратор на')

    // The next day the server says owner is an admin again, and second is not: the mail follows the server.
    await recordHomeFacts(NODE, [{ orgId, identityIds: [owner] }])
    const before = sent.length
    await graceMailTick(sofia('2026-03-11'), undefined, undefined, billing)
    expect(sent.slice(before).map(m => m.to)).toEqual([`owner-${tag}@shop.test`])
  })

  it('Control with no list yet (a server before #1445): the org\'s billing contact, and the mail says why it came', async () => {
    const sent = fakeSendGrid()
    const { orgId, tag } = await linkedOrg({ until: '2026-03-01', level: 'control' })
    await revokePilot(orgId)
    const billing = billingSays('billing@shop.test')
    expect((await graceMailTick(sofia('2026-03-10'), undefined, undefined, billing)).sent).toBe(1)
    // Never global's stale User admins.
    expect(sent.map(m => m.to)).toEqual(['billing@shop.test'])
    expect(sent.some(m => m.to.includes(tag))).toBe(false)
    expect(billing.asked).toEqual([orgId])
    expect(sent[0].html).toContain('като лице за контакт по плащанията на')
    const row: any = await LicenceGrace.findById(orgId).lean()
    expect(row.lastMail).toMatchObject({ status: 'sent', source: 'billing_contact' })
    expect(row.lastMail.listAt).toBeUndefined()
  })

  it('Control, a list naming nobody lgrai.app can mail: the billing contact too', async () => {
    const sent = fakeSendGrid()
    const { orgId } = await linkedOrg({ until: '2026-03-01', level: 'control' })
    await revokePilot(orgId)
    const off = await admin(orgId, 'off@shop.test', 'joined', false)
    await recordHomeFacts(NODE, [{ orgId, identityIds: [off] }])
    await graceMailTick(sofia('2026-03-10'), undefined, undefined, billingSays('billing@shop.test'))
    expect(sent.map(m => m.to)).toEqual(['billing@shop.test'])
    expect(((await LicenceGrace.findById(orgId).lean()) as any).lastMail.source).toBe('billing_contact')
  })

  it('Control, no list and no billing contact (a pilot with no Stripe customer): settled no_administrators; a failed lookup gives the day back', async () => {
    const sent = fakeSendGrid()
    const { orgId } = await linkedOrg({ until: '2026-03-01', level: 'control' })
    await revokePilot(orgId)
    // The lookup fails (Stripe down, its deadline): nothing went, the day is given back for the next tick.
    const failing: BillingContact = async () => { throw new Error('Stripe did not answer within 10 s') }
    expect((await graceMailTick(sofia('2026-03-10'), undefined, undefined, failing)).sent).toBe(0)
    const given: any = await LicenceGrace.findById(orgId).lean()
    expect(given.mailedDay).toBeUndefined()
    expect(given.claim).toBeUndefined()
    // It answers: none.
    await graceMailTick(sofia('2026-03-10', 11), undefined, undefined, noBilling)
    expect(sent.length).toBe(0)
    const row: any = await LicenceGrace.findById(orgId).lean()
    expect(row.mailedDay).toBe('2026-03-10')
    expect(row.lastMail).toMatchObject({ status: 'skipped', reason: 'no_administrators', source: 'billing_contact' })
  })

  it('Full is unchanged: global\'s User rows, which the mirror keeps current, even with a list from the server', async () => {
    const sent = fakeSendGrid()
    const { orgId, tag } = await linkedOrg({ until: '2026-03-01', level: 'full' })
    await revokePilot(orgId)
    await recordHomeFacts(NODE, [{ orgId, identityIds: [await admin(orgId, `fresh-${tag}@shop.test`, 'joined')] }])
    const billing = billingSays('billing@shop.test')
    await graceMailTick(sofia('2026-03-10'), undefined, undefined, billing)
    expect(sent.map(m => m.to).sort()).toEqual([`owner-${tag}@shop.test`, `second-${tag}@shop.test`])
    expect(billing.asked).toEqual([])
    expect(((await LicenceGrace.findById(orgId).lean()) as any).lastMail.source).toBe('users')
    // Mend 1: the licences page knows it is Full, and says no "no admins from its server yet" (none is awaited).
    expect((await graceMailViews([orgId])).get(orgId)).toMatchObject({ full: true, lastMail: { source: 'users' } })
  })

  it('mend 1: only the org\'s own people: a stranger the server names is dropped and never mailed; an admin who joined by invitation (B29) and one moved with the org are kept', async () => {
    const sent = fakeSendGrid()
    const { orgId, tag } = await linkedOrg({ until: '2026-03-01', level: 'control' })
    await revokePilot(orgId)
    const moved = await admin(orgId, `owner-${tag}@shop.test`, 'moved')
    const joined = await admin(orgId, `joined-${tag}@shop.test`, 'joined')
    // An identity of lgrai.app with no membership of the org: the server names it, global never sanctioned it.
    const stranger = await identity(`stranger-${tag}@elsewhere.test`)
    // People of ANOTHER org, sanctioned there (its `User` row, a join of it): not this org's.
    const otherOrg = String((await createTestOrg())._id)
    await createTestUser(otherOrg as any, { role: 'admin', email: `owner-other-${tag}@shop.test` } as any)
    const elsewhere = await admin(otherOrg, `owner-other-${tag}@shop.test`, 'moved')
    const elsewhereJoined = await admin(otherOrg, `joined-other-${tag}@shop.test`, 'joined')
    // A join the server refused sanctions nothing.
    const refused = await admin(orgId, `refused-${tag}@shop.test`, 'refused')
    expect(await recordHomeFacts(NODE, [{ orgId, identityIds: [moved, joined, stranger, elsewhere, elsewhereJoined, refused] }])).toBe(1)
    const row: any = await LicenceGrace.findById(orgId).lean()
    expect(row.fromHome.identityIds.map(String).sort()).toEqual([moved, joined].sort())
    const billing = billingSays('billing@shop.test')
    await graceMailTick(sofia('2026-03-10'), undefined, undefined, billing)
    const mine = (from: number) => sent.slice(from).map(m => m.to).sort()
    expect(mine(0)).toEqual([`joined-${tag}@shop.test`, `owner-${tag}@shop.test`])
    expect(billing.asked.includes(orgId)).toBe(false)

    // A list that keeps nobody (the server names only a stranger): the billing contact, as no list.
    expect(await recordHomeFacts(NODE, [{ orgId, identityIds: [stranger] }])).toBe(1)
    expect(((await LicenceGrace.findById(orgId).lean()) as any).fromHome.identityIds).toEqual([])
    const before = sent.length
    await graceMailTick(sofia('2026-03-11'), undefined, undefined, billing)
    expect(mine(before)).toEqual(['billing@shop.test'])
    expect(((await LicenceGrace.findById(orgId).lean()) as any).lastMail.source).toBe('billing_contact')
    // Never the stranger, nor the other org's people, nor a refused joiner.
    const never = [`stranger-${tag}@elsewhere.test`, `owner-other-${tag}@shop.test`, `joined-other-${tag}@shop.test`, `refused-${tag}@shop.test`]
    expect(sent.filter(m => never.includes(m.to))).toEqual([])
  })

  it('the language, the zone and the name are the server\'s, not global\'s copy as old as the move', async () => {
    const sent = fakeSendGrid()
    // Global's copy: English, London, the old name. The server: German, Berlin, the new name.
    const { orgId, tag } = await linkedOrg({ until: '2026-03-01', level: 'control', locale: 'en', timezone: 'Europe/London', name: 'Old Shop Ltd' })
    await revokePilot(orgId)
    await recordHomeFacts(NODE, [{ orgId, identityIds: [await admin(orgId, `owner-${tag}@shop.test`, 'moved')], name: 'Neuer Laden GmbH', locale: 'de', timezone: 'Europe/Berlin' }])
    // 08:30 UTC on 10 March: 09:30 in Berlin (due), 08:30 in London (not yet). The mail goes: the zone is Berlin's.
    expect((await graceMailTick(new Date('2026-03-10T08:30:00Z'))).sent).toBe(1)
    expect(sent[0].subject).toContain('LGR: Die Serverlizenz von Neuer Laden GmbH endet in ')
    expect(sent[0].html).not.toContain('Old Shop Ltd')
    expect(((await LicenceGrace.findById(orgId).lean()) as any).lastMail.locale).toBe('de')
  })

  it('a list from a server that is no longer the org\'s home is not read: the billing contact', async () => {
    const sent = fakeSendGrid()
    const { orgId, tag } = await linkedOrg({ until: '2026-03-01', level: 'control' })
    await revokePilot(orgId)
    await recordHomeFacts(NODE, [{ orgId, identityIds: [await admin(orgId, `owner-${tag}@shop.test`, 'moved')], locale: 'de' }])
    // The org moved to another server, which has not sent its list yet.
    const BEE = 'master-bbbbbbbbbbbbbbbb'
    await ServerNode.create({ _id: BEE, name: 'Server bbbb', installationId: `inst-${BEE}`, publicKey: 'BBBB', orgIds: [orgId], enrolledAt: new Date() })
    await OrgHome.updateOne({ orgId }, { $set: { home: BEE, epoch: 2 } })
    forgetAllHomes()
    await graceMailTick(sofia('2026-03-10'), undefined, undefined, billingSays('billing@shop.test'))
    expect(sent.map(m => m.to)).toEqual(['billing@shop.test'])
    // Nor its language: global's copy (bg).
    expect(((await LicenceGrace.findById(orgId).lean()) as any).lastMail).toMatchObject({ source: 'billing_contact', locale: 'bg' })
  })

  it(`a list older than ${GRACE_LIST_STALE_DAYS} days still counts, and the operator's licences page flags it`, async () => {
    const sent = fakeSendGrid()
    const { orgId, tag } = await linkedOrg({ until: '2026-03-01', level: 'control' })
    await revokePilot(orgId)
    const now = sofia('2026-03-10')
    await recordHomeFacts(NODE, [{ orgId, identityIds: [await admin(orgId, `owner-${tag}@shop.test`, 'moved')] }], new Date(now.getTime() - (GRACE_LIST_STALE_DAYS + 1) * DAY))
    await graceMailTick(now, undefined, undefined, billingSays('billing@shop.test'))
    expect(sent.map(m => m.to)).toEqual([`owner-${tag}@shop.test`])

    // The operator (a sys-admin, in an org of lgrai.app's own) reads the licences page.
    const ops = await createTestOrg({ slug: `ops-${tag}` } as any)
    const op = await createTestUser(ops._id as any, { role: 'admin', email: `ops-${tag}@lgr.test` } as any)
    ;(config.backup as any).sysAdmins = [`ops-${tag}@lgr.test`]
    const jwt = (new Elysia().use((await import('@elysiajs/jwt')).default({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
    const token = await jwt.sign({ id: String(op._id), email: op.email, username: op.username, role: op.role, orgId: String(ops._id), permissions: [], operatorCode: op.operatorCode })
    const app = new Elysia().use(createApiApp())
    const read = async () => {
      const res = await app.handle(new Request('http://localhost/api/admin/licences', { headers: { authorization: `Bearer ${token}` } }))
      expect(res.status).toBe(200)
      return res.json() as Promise<any>
    }
    const page = await read()
    expect(page.graceListStaleDays).toBe(GRACE_LIST_STALE_DAYS)
    const mine = page.orgs.find((o: any) => o.id === orgId)
    expect(mine.graceMail.list).toMatchObject({ admins: 1, stale: true })
    expect(mine.graceMail.full).toBe(false)
    expect(mine.graceMail.lastMail).toMatchObject({ day: '2026-03-10', status: 'sent', source: 'server_list' })
    // Never the ids or the addresses themselves.
    expect(JSON.stringify(mine.graceMail)).not.toContain('@')
    // A fresh list is not flagged.
    await recordHomeFacts(NODE, [{ orgId, identityIds: [] }])
    expect((await read()).orgs.find((o: any) => o.id === orgId).graceMail.list).toMatchObject({ admins: 0, stale: false })
  })
})

