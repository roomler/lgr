import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { Identity, Org, User } from 'db/models'
import { mongoose } from 'db/connection'
import { zoneOrBulgarian } from 'services/biz/local-day'

/**
 * #1402: one zone for an org's day, everywhere it is read. `/auth/me` answers the zone `orgBrief` does (one this
 * runtime knows, or Bulgarian time), never the raw stored value; the settings route refuses a zone it does not know;
 * and the digest, the backups and the settings page fall back to Bulgarian time as the numbers do, never UTC.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia
const PW = crypto.randomUUID()
let seq = 0

beforeAll(async () => {
  await setupTestDB()
  await Identity.init()
  await User.init()
  app = new Elysia().use(createApiApp())
}, 120_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  const res = await app.handle(new Request(`http://localhost/api${path}`, {
    method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  }))
  return { status: res.status, body: (await res.json().catch(() => null)) as any }
}

/** An org storing `zone` as it is (no validator in the way), and its admin signed in. */
async function signedInto(zone: string) {
  const o = await createTestOrg({ slug: `zone-${Date.now()}-${++seq}`, name: `Zone ${seq}` } as any)
  await Org.collection.updateOne({ _id: o._id }, { $set: { 'settings.timezone': zone } })
  const email = `zone-${Date.now()}-${seq}@x.test`
  const identity = await Identity.create({ email, firstName: 'Zo', lastName: 'Ne', password: await Bun.password.hash(PW), passwordSetBy: 'self' })
  await createTestUser(o._id, { email, username: email.split('@')[0], identityId: identity._id } as any)
  const signIn = await call('POST', '/auth/login', { body: { username: email.split('@')[0], password: PW, orgSlug: o.slug } })
  expect(signIn.status).toBe(200)
  return { orgId: String(o._id), token: signIn.body.token as string, signIn }
}

const storedZone = async (orgId: string) => ((await Org.collection.findOne({ _id: new mongoose.Types.ObjectId(orgId) })) as any).settings.timezone

describe("/auth/me answers the org's zone as the sign-in does (#1402)", () => {
  it('a zone this runtime does not know reads Bulgarian time in both; a known one as it is; the other settings stay', async () => {
    const unknown = await signedInto('Not/AZone')
    expect(unknown.signIn.body.org.settings.timezone).toBe('Europe/Sofia')
    const me = await call('GET', '/auth/me', { token: unknown.token })
    expect(me.status).toBe(200)
    expect(me.body.org.settings.timezone).toBe('Europe/Sofia')
    expect(me.body.org.settings.baseCurrency).toBeTruthy()

    const berlin = await signedInto('Europe/Berlin')
    expect((await call('GET', '/auth/me', { token: berlin.token })).body.org.settings.timezone).toBe('Europe/Berlin')
  })
})

describe('the settings route refuses a zone it does not know (#1402)', () => {
  it('422 with a code and a sentence, nothing stored; a known zone is stored', async () => {
    const w = await signedInto('Europe/Sofia')
    const refused = await call('PUT', `/org/${w.orgId}`, { token: w.token, body: { settings: { timezone: 'Mars/Olympus' } } })
    expect([refused.status, refused.body?.code]).toEqual([422, 'unknown_time_zone'])
    expect(refused.body.message).toContain('Mars/Olympus')
    expect(await storedZone(w.orgId)).toBe('Europe/Sofia')

    const taken = await call('PUT', `/org/${w.orgId}`, { token: w.token, body: { settings: { timezone: 'Europe/Berlin' } } })
    expect(taken.status).toBe(200)
    expect(await storedZone(w.orgId)).toBe('Europe/Berlin')
  })
})

describe('an org that names no zone it knows counts its day in Bulgarian time everywhere, never UTC (#1402)', () => {
  const root = join(import.meta.dir, '..', '..', '..')
  const read = (...p: string[]) => readFileSync(join(root, ...p), 'utf8')

  it('zoneOrBulgarian', () => {
    expect([zoneOrBulgarian('Europe/Berlin'), zoneOrBulgarian(undefined), zoneOrBulgarian(''), zoneOrBulgarian('Not/AZone'), zoneOrBulgarian(42)])
      .toEqual(['Europe/Berlin', 'Europe/Sofia', 'Europe/Sofia', 'Europe/Sofia', 'Europe/Sofia'])
  })

  it('the digest and the backups (their routes and their runners) and the settings page take it', () => {
    for (const file of [
      ['api', 'src', 'controllers', 'digest.controller.ts'],
      ['api', 'src', 'controllers', 'backup.controller.ts'],
      ['services', 'src', 'biz', 'digest', 'digest-runner.service.ts'],
      ['services', 'src', 'biz', 'digest', 'daily-digest.service.ts'],
      ['services', 'src', 'biz', 'backup', 'backup-runner.service.ts'],
      ['services', 'src', 'biz', 'backup', 'pre-update-backup.service.ts'],
    ]) expect([file.at(-1), /zoneOrBulgarian\([^)]*settings\?*\.timezone\)/.test(read(...file))]).toEqual([file.at(-1), true])
    const page = read('web', 'src', 'modules', 'portal', 'views', 'settings', 'OrganizationView.vue')
    expect(page).toContain("orgTimezone.value = orgZone(org.settings?.timezone)")
  })

  it('no source falls back to UTC for an org\'s zone', () => {
    const found: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue
        const path = join(dir, name)
        if (statSync(path).isDirectory()) walk(path)
        else if (/\.(ts|vue)$/.test(name) && /timezone\s*(\|\||\?\?)\s*['"]UTC['"]/.test(readFileSync(path, 'utf8'))) found.push(path.slice(root.length))
      }
    }
    for (const pkg of ['api', 'services', 'web', 'ui-shared']) walk(join(root, pkg, 'src'))
    expect(found).toEqual([])
  })
})
