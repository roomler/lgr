import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { config } from 'config'
import { BackupRun, DigestRun, EmailLog, Org, Outbox, RelayReceipt, User } from 'db/models'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { mailExistingRun, runBackupForOrg, STALE_CLAIM_MS } from 'services/biz/backup/backup-runner.service'
import { runDigestForOrg, sendDigestTo, STALE_CLAIM_MS as DIGEST_STALE_MS } from 'services/biz/digest/digest-runner.service'

/**
 * #1684: one mail for one backup, wherever its run was cut, on a server (its outbox) and on lgrai.app (which sends by
 * itself). A run is cut here as a stopped process leaves it: the write, or the answer, it stood at never comes, nothing
 * after it happens, and the next try finds the database as it was left.
 */

const DAY = '2026-12-27'
const DIGEST_DAY = '2026-12-26'
const never = () => new Promise<never>(() => {})

let TMP = ''
const realFetch = globalThis.fetch
const realUpdate = BackupRun.updateOne
const realDigestUpdate = DigestRun.updateOne
const realFindOne = User.findOne
const saved = { role: config.node.role, id: (config.node as any).id, key: config.email.sendgridApiKey }

/** What SendGrid was given and took, and what it does with the next mail. */
let taken: any[] = []
let provider: () => Promise<Response> = async () => new Response('', { status: 202 })

beforeAll(async () => {
  await setupTestDB()
  TMP = mkdtempSync(join(tmpdir(), 'lgr-backup-mail-'))
  config.upload.dir = join(TMP, 'uploads')
  mkdirSync(config.upload.dir, { recursive: true })
}, 90_000)

afterAll(async () => {
  await teardownTestDB()
  if (TMP) rmSync(TMP, { recursive: true, force: true })
}, 60_000)

beforeEach(() => {
  taken = []
  provider = async () => new Response('', { status: 202 })
})

afterEach(async () => {
  globalThis.fetch = realFetch
  BackupRun.updateOne = realUpdate
  DigestRun.updateOne = realDigestUpdate
  User.findOne = realFindOne
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  config.email.sendgridApiKey = saved.key
  forgetAllHomes()
  await clearCollections()
}, 30_000)

type Where = 'a server' | 'lgrai.app'

async function anOrg(where: Where): Promise<string> {
  const org: any = await createTestOrg({ settings: { timezone: 'Europe/Sofia' } } as any)
  const id = String(org._id)
  if (where === 'a server') {
    ;(config.node as any).role = 'master'
    ;(config.node as any).id ??= 'node-1'
    await homeNewOrg(id)
  } else {
    config.email.sendgridApiKey = 'SG.test'
    globalThis.fetch = (async (url: any, init: any) => {
      if (!String(url).startsWith('https://api.sendgrid.com/')) throw new Error(`unstubbed fetch: ${url}`)
      const body = JSON.parse(init.body)
      const answer = await provider()
      if (answer.ok) taken.push(body)
      return answer
    }) as any
  }
  const user: any = await createTestUser(org._id)
  await Org.updateOne({ _id: org._id }, { $set: { 'settings.dailyDigest.recipients': [{ userId: user._id }] } })
  return id
}

/** How many mails of this kind left (lgrai.app), or stand to leave (a server), for the organisation. */
async function mails(where: Where, orgId: string, entityType = 'backup'): Promise<number> {
  if (where === 'a server') return Outbox.countDocuments({ orgId, kind: 'mail', 'payload.entityType': entityType })
  return taken.length
}

/** Start `work` and leave it where `hold` stops it. `hold` is given the word to say that the run stands there. */
async function cutAt(hold: (here: () => void) => void, work: () => Promise<unknown>): Promise<void> {
  let here!: () => void
  const reached = new Promise<void>(r => { here = r })
  hold(here)
  const ended = work().then(() => { throw new Error('the run ended before its cut') })
  await Promise.race([reached, ended])
}

/** The run stands before the write that says it is done: its mail has gone, nothing notes it. */
function beforeTheNote(here: () => void) {
  BackupRun.updateOne = function (f: any, u: any, ...rest: any[]) {
    if (u?.$set?.status === 'completed') { here(); return { exec: never } as any }
    return (realUpdate as any).call(BackupRun, f, u, ...rest)
  } as any
}

/** The run stands where it reads whom to mail: the bundle is made, no mail has gone. */
function beforeTheMail(here: () => void) {
  User.findOne = (() => { here(); return { lean: () => ({ exec: never }) } }) as any
}

/** The process starts again, an hour and more later. */
async function later(orgId: string) {
  BackupRun.updateOne = realUpdate
  User.findOne = realFindOne
  await BackupRun.collection.updateMany({ orgId: (await Org.findById(orgId).lean())!._id, status: 'running' }, { $set: { startedAt: new Date(Date.now() - STALE_CLAIM_MS - 60_000) } })
}

for (const where of ['a server', 'lgrai.app'] as const) {
  describe(`one mail for one backup, on ${where} (#1684)`, () => {
    it('cut after its mail: the second try sends nothing', async () => {
      const orgId = await anOrg(where)
      await cutAt(beforeTheNote, () => runBackupForOrg(orgId, DAY))
      expect(await mails(where, orgId)).toBe(1)
      await later(orgId)
      expect(await runBackupForOrg(orgId, DAY)).toMatchObject({ status: 'completed', emailed: true })
      expect(await mails(where, orgId)).toBe(1)
      expect(await EmailLog.countDocuments({ orgId, entityType: 'backup' })).toBe(1)
    })

    it('cut before its mail: the second try sends it', async () => {
      const orgId = await anOrg(where)
      await cutAt(beforeTheMail, () => runBackupForOrg(orgId, DAY))
      expect(await mails(where, orgId)).toBe(0)
      await later(orgId)
      expect(await runBackupForOrg(orgId, DAY)).toMatchObject({ status: 'completed', emailed: true })
      expect(await mails(where, orgId)).toBe(1)
    })

    it('done and noted: nothing more goes', async () => {
      const orgId = await anOrg(where)
      expect(await runBackupForOrg(orgId, DAY)).toMatchObject({ status: 'completed' })
      expect(await runBackupForOrg(orgId, DAY)).toBeNull()
      expect(await mails(where, orgId)).toBe(1)
    })

    it('a run that failed after its mail comes again at once, without a second mail', async () => {
      const orgId = await anOrg(where)
      BackupRun.updateOne = function (f: any, u: any, ...rest: any[]) {
        if (u?.$set?.status === 'completed') return { exec: async () => { throw new Error('the database went away') } } as any
        return (realUpdate as any).call(BackupRun, f, u, ...rest)
      } as any
      expect(await runBackupForOrg(orgId, DAY)).toMatchObject({ status: 'failed' })
      BackupRun.updateOne = realUpdate
      expect(await runBackupForOrg(orgId, DAY)).toMatchObject({ status: 'completed' })
      expect(await mails(where, orgId)).toBe(1)
    })

    it('forced for a day that has one, twice: a mail each', async () => {
      const orgId = await anOrg(where)
      await runBackupForOrg(orgId, DAY)
      for (const n of [2, 3]) {
        await runBackupForOrg(orgId, DAY, { force: true })
        expect(await mails(where, orgId)).toBe(n)
      }
    })

    it('forced for a day that has one, and cut after its mail: the second try is that run, and sends nothing', async () => {
      const orgId = await anOrg(where)
      await runBackupForOrg(orgId, DAY)
      await cutAt(beforeTheNote, () => runBackupForOrg(orgId, DAY, { force: true }))
      expect(await mails(where, orgId)).toBe(2)
      await later(orgId)
      expect(await runBackupForOrg(orgId, DAY)).toMatchObject({ status: 'completed' })
      expect(await mails(where, orgId)).toBe(2)
    })

    it('forced, and cut before its mail: the second try sends the forced one its own; forced on a day with none, and cut after it: nothing', async () => {
      const orgId = await anOrg(where)
      await runBackupForOrg(orgId, DAY)
      await cutAt(beforeTheMail, () => runBackupForOrg(orgId, DAY, { force: true }))
      expect(await mails(where, orgId)).toBe(1)
      await later(orgId)
      expect(await runBackupForOrg(orgId, DAY)).toMatchObject({ status: 'completed', emailed: true })
      expect(await mails(where, orgId)).toBe(2)

      await cutAt(beforeTheNote, () => runBackupForOrg(orgId, '2026-12-28', { force: true }))
      expect(await mails(where, orgId)).toBe(3)
      await later(orgId)
      expect(await runBackupForOrg(orgId, '2026-12-28')).toMatchObject({ status: 'completed', emailed: true })
      expect(await mails(where, orgId)).toBe(3)
    })

    it('started by hand, twice in a day, beside the night: three mails; another day, another', async () => {
      const orgId = await anOrg(where)
      await runBackupForOrg(orgId, DAY)
      for (const stamp of ['manual-data-101112', 'manual-data-101113']) {
        await runBackupForOrg(orgId, DAY, { force: true, claimKey: stamp, filenameSuffix: stamp, source: 'manual' })
      }
      expect(await mails(where, orgId)).toBe(3)
      await runBackupForOrg(orgId, '2026-12-28')
      expect(await mails(where, orgId)).toBe(4)
    })

    it('the test mail of a bundle that is there goes each time it is asked', async () => {
      const orgId = await anOrg(where)
      await runBackupForOrg(orgId, DAY)
      const run: any = await BackupRun.findOne({ orgId }).lean()
      for (let i = 0; i < 2; i++) expect(await mailExistingRun(orgId, run, 'asker@lgr.test')).toMatchObject({ emailed: true })
      expect(await mails(where, orgId)).toBe(3)
    })

    it('the daily digest, cut after its mail: the second try sends nothing; a test of it goes each time', async () => {
      const orgId = await anOrg(where)
      await cutAt(here => {
        DigestRun.updateOne = (() => { here(); return { exec: never } }) as any
      }, () => runDigestForOrg(orgId, DAY))
      expect(await mails(where, orgId, 'digest')).toBe(1)
      DigestRun.updateOne = realDigestUpdate
      await DigestRun.collection.updateMany({}, { $set: { startedAt: new Date(Date.now() - DIGEST_STALE_MS - 60_000) } })
      expect((await runDigestForOrg(orgId, DAY))?.recipients).toMatchObject([{ ok: true }])
      expect(await mails(where, orgId, 'digest')).toBe(1)
      for (let i = 0; i < 2; i++) await sendDigestTo(orgId, DIGEST_DAY, [{ email: 'asker@lgr.test' }], { test: true })
      expect(await mails(where, orgId, 'digest')).toBe(3)
    })
  })
}

describe('a mail that failed is tried again (#1684)', () => {
  it('on a server: one lgrai.app refused is queued again under its id, with the recipient of now, and one log row', async () => {
    const orgId = await anOrg('a server')
    await cutAt(beforeTheNote, () => runBackupForOrg(orgId, DAY))
    const first: any = await Outbox.findOne({ orgId }).lean()
    await Outbox.updateOne({ _id: first._id }, { $set: { state: 'failed', attempts: 3, doneAt: new Date(), lastError: 'bad_recipient: no', payload: { to: 'gone@lgr.test', subject: 'x' } } })
    await EmailLog.updateOne({ outboxId: first._id }, { $set: { status: 'failed', error: 'bad_recipient: no', to: 'gone@lgr.test' } })
    await later(orgId)
    await runBackupForOrg(orgId, DAY)
    const again: any[] = await Outbox.find({ orgId }).lean()
    expect(again).toHaveLength(1)
    expect(again[0]).toMatchObject({ _id: first._id, state: 'queued', attempts: 0, payload: { to: first.payload.to, entityType: 'backup' } })
    expect(again[0].payload.html).toContain('sha256')
    expect([again[0].doneAt, again[0].lastError]).toEqual([undefined, undefined])
    const log: any[] = await EmailLog.find({ orgId }).lean()
    expect(log.map(l => [l.status, l.to, l.error])).toEqual([['queued', first.payload.to, undefined]])
  })

  it('on a server: one that waits, is being sent or has gone is left as it is', async () => {
    const orgId = await anOrg('a server')
    await cutAt(beforeTheNote, () => runBackupForOrg(orgId, DAY))
    for (const state of ['queued', 'sending', 'sent'] as const) {
      await Outbox.updateOne({ orgId }, { $set: { state, attempts: 2 } })
      await later(orgId)
      await BackupRun.updateOne({ orgId }, { $set: { status: 'failed', completedAt: null, attempts: 1 } })
      expect(await runBackupForOrg(orgId, DAY)).toMatchObject({ status: 'completed' })
      expect((await Outbox.find({ orgId }).lean()).map((i: any) => [i.state, i.attempts])).toEqual([[state, 2]])
    }
  })

  const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
  for (const [name, fails] of [
    ['the provider refused it', async () => new Response('no', { status: 500 })],
    ['the provider was never reached', async () => { throw refused }],
  ] as const) {
    it(`on lgrai.app, ${name}: the second try sends it`, async () => {
      const orgId = await anOrg('lgrai.app')
      provider = fails as any
      await cutAt(beforeTheNote, () => runBackupForOrg(orgId, DAY))
      expect([taken.length, await RelayReceipt.countDocuments({})]).toEqual([0, 0])
      provider = async () => new Response('', { status: 202 })
      await later(orgId)
      expect(await runBackupForOrg(orgId, DAY)).toMatchObject({ emailed: true })
      expect(taken).toHaveLength(1)
    })
  }

  it('on lgrai.app, cut while the provider has it, or its answer never read: not sent again, and the row says so', async () => {
    const orgId = await anOrg('lgrai.app')
    let asked = 0
    await cutAt(here => { provider = () => { asked++; here(); return never() } }, () => runBackupForOrg(orgId, DAY))
    provider = async () => { asked++; return new Response('', { status: 202 }) }
    await later(orgId)
    expect(await runBackupForOrg(orgId, DAY)).toMatchObject({ status: 'completed', emailed: false, emailSkippedReason: 'mail_may_have_gone' })
    expect(asked).toBe(1)

    provider = async () => { asked++; throw Object.assign(new Error('closed'), { code: 'ECONNRESET' }) }
    await cutAt(beforeTheNote, () => runBackupForOrg(orgId, '2026-12-28'))
    provider = async () => { asked++; return new Response('', { status: 202 }) }
    await later(orgId)
    expect(await runBackupForOrg(orgId, '2026-12-28')).toMatchObject({ emailed: false, emailSkippedReason: 'mail_may_have_gone' })
    expect(asked).toBe(2)
  })
})
