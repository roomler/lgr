import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { createHash, randomBytes } from 'crypto'
import { config } from 'config'
import { setupTestDB, teardownTestDB } from '../setup'
import { builtinRoleIdOf, createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { AuthToken, Desktop, Identity, RefreshToken, User } from 'db/models'
import { sessionFor } from 'services/biz/auth.service'
import { forgetMember } from 'services/biz/access/live'
import { identityClaims } from 'services/biz/identity/session.service'
import { createDesktopHandoff, createLoginHandoff } from 'services/biz/oauth.service'
import { revokeDesktop, rotateDesktopKey } from 'services/biz/desktop/desktop.service'
import { REUSE_GRACE_MS, REFRESH_TTL_SECONDS } from 'services/biz/identity/refresh-token.service'
import type { Types } from 'mongoose'

/**
 * Refresh tokens (2026-12): a session token still lives 24 hours, and the browser keeps a refresh token in the
 * httpOnly `__Host-refresh` cookie that trades for a fresh session, 30 days from its last use.
 *
 *   - every sign-in that yields a person sets the cookie; a refresh rotates it and mints the session from current data;
 *   - a rotated token presented again within the grace window gets a sibling, after it the family is revoked;
 *   - a sign-out revokes the family; a password change revokes every family but gives its own browser a new one;
 *   - the tab's (possibly expired) token must name the same person, and an org session a live membership of theirs;
 *   - no refresh for a session without a person (`iid`), nor for an expired refresh token;
 *   - a sign-in redeemed on a desktop begins a desktop family, held to the desktop's registration on every refresh.
 *     A till's PIN family is `local-signin.flow.test.ts`'s (it needs a master and a till).
 */

let app: Elysia
// Fresh per run: no credential-shaped literal sits in the repository.
const PW = crypto.randomUUID()
const PW2 = crypto.randomUUID()
let seq = 0

beforeAll(async () => {
  await setupTestDB()
  await Identity.init()
  await User.init()
  await RefreshToken.init()
  app = new Elysia().use(createApiApp())
}, 120_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

interface Answer {
  status: number
  body: any
  cookies: string[]
}

async function call(
  method: string,
  path: string,
  opts: { token?: string; refresh?: string; body?: unknown; cookies?: Record<string, string> } = {},
): Promise<Answer> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  const jar = { ...(opts.refresh ? { '__Host-refresh': opts.refresh } : {}), ...opts.cookies }
  if (Object.keys(jar).length) headers.cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ')
  const res = await app.handle(
    new Request(`http://localhost/api${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }),
  )
  return { status: res.status, body: (await res.json().catch(() => null)) as any, cookies: res.headers.getSetCookie() }
}

const cookieNamed = (a: Answer, name: string) => a.cookies.find(c => c.startsWith(`${name}=`))
/** The refresh token a response set, or '' (a clearing sets it empty). */
const refreshOf = (a: Answer) => /^__Host-refresh=([^;]*)/.exec(cookieNamed(a, '__Host-refresh') ?? '')?.[1] ?? ''
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
const hashOf = (token: string) => createHash('sha256').update(token).digest('hex')
const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
/** A token for these claims that ran out an hour ago: what a tab left open overnight holds. */
const expired = (claims: Record<string, unknown>) => signer.sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 3600 }) as Promise<string>

const signIn = (username: string, password: string, extra: Record<string, unknown> = {}) =>
  call('POST', '/auth/login', { body: { username, password, ...extra } })
const refresh = (token: string, refreshToken: string) => call('POST', '/auth/refresh', { token, refresh: refreshToken })

async function org(prefix: string) {
  const o = await createTestOrg({ slug: `${prefix}-${Date.now()}-${++seq}` } as any)
  return { id: String(o._id), slug: o.slug as string, _id: o._id as Types.ObjectId }
}

async function person(email: string, orgs: { _id: Types.ObjectId }[]) {
  const identity = await Identity.create({
    email,
    firstName: 'Re',
    lastName: 'Fresh',
    password: await Bun.password.hash(PW),
    passwordSetBy: 'self',
    isActive: true,
  })
  const members = []
  for (const o of orgs) members.push(await createTestUser(o._id, { email, identityId: identity._id, isActive: true } as any))
  return { identity, members }
}

/** A person in one org, signed in: their session token and the refresh token the browser got. */
async function signedIn(prefix: string) {
  const a = await org(prefix)
  const email = `${prefix}-${seq}@refresh.test`
  const { identity, members } = await person(email, [a])
  const res = await signIn(email, PW)
  expect(res.status).toBe(200)
  return { org: a, email, identity, member: members[0], token: res.body.token as string, refresh: refreshOf(res), res }
}

describe('a sign-in keeps the person signed in', () => {
  it('sets the refresh cookie, and a refresh rotates it and mints the session from current data', async () => {
    const s = await signedIn('rt-basic')
    const set = cookieNamed(s.res, '__Host-refresh')!
    expect(s.refresh.length).toBeGreaterThanOrEqual(43)
    expect(set).toContain(`Max-Age=${REFRESH_TTL_SECONDS}`)
    expect(set).toMatch(/HttpOnly/i)
    expect(set).toMatch(/Secure/i)
    expect(set).toMatch(/SameSite=Strict/i)
    expect(set).toMatch(/Path=\/(;|$)/)
    expect(set).not.toMatch(/Domain=/i)
    // Never in a body: the cookie is the only place it lives.
    expect(JSON.stringify(s.res.body)).not.toContain(s.refresh)
    // Only its hash is stored.
    expect(await RefreshToken.exists({ tokenHash: hashOf(s.refresh), identityId: s.identity._id })).toBeTruthy()
    expect(await RefreshToken.exists({ tokenHash: s.refresh })).toBeNull()

    // What the session says changes after the sign-in: a new name, a new role.
    await User.updateOne({ _id: s.member._id }, { $set: { firstName: 'Renamed', roleId: await builtinRoleIdOf(s.org._id, 'member') } }).exec()
    forgetMember(s.member._id) // what a role change through its route does in this process

    const res = await refresh(await expired(claimsOf(s.token)), s.refresh)
    expect(res.status).toBe(200)
    const claims = claimsOf(res.body.token)
    expect(claims).toMatchObject({ id: String(s.member._id), orgId: s.org.id, iid: String(s.identity._id), tv: 0, firstName: 'Renamed' })
    expect(claims.rid).toBe(await builtinRoleIdOf(s.org._id, 'member'))
    expect(claims.exp - Math.floor(Date.now() / 1000)).toBeGreaterThan(24 * 3600 - 60)
    expect(res.body.user.firstName).toBe('Renamed')
    expect(JSON.stringify(res.body)).not.toContain(s.refresh)

    // A new refresh token, and the session cookie for the new token, as every sign-in sets it.
    const next = refreshOf(res)
    expect(next).not.toBe('')
    expect(next).not.toBe(s.refresh)
    expect(cookieNamed(res, '__Host-auth')).toContain(res.body.token)
    expect((await call('GET', '/auth/me', { token: res.body.token })).status).toBe(200)
    const old = await RefreshToken.findOne({ tokenHash: hashOf(s.refresh) }).lean().exec()
    expect(old!.rotatedAt).toBeInstanceOf(Date)
    expect(String(old!.replacedBy)).toBe(String((await RefreshToken.findOne({ tokenHash: hashOf(next) }).lean().exec())!._id))
  })

  it('an identity-only token is refreshed into an identity-only token, with no session cookie', async () => {
    const a = await org('rt-person-a')
    const b = await org('rt-person-b')
    const email = `rt-person-${seq}@refresh.test`
    await person(email, [a, b])
    const res = await signIn(email, PW)
    expect(res.body.needsOrgChoice).toBe(true)
    expect(refreshOf(res)).not.toBe('')
    expect(cookieNamed(res, '__Host-auth')).toBeUndefined()

    const again = await refresh(res.body.token, refreshOf(res))
    expect(again.status).toBe(200)
    expect(claimsOf(again.body.token)).toMatchObject({ type: 'identity', email })
    expect(claimsOf(again.body.token).orgId).toBeUndefined()
    expect(cookieNamed(again, '__Host-auth')).toBeUndefined()
  })

  it('a switch keeps the cookie the browser has', async () => {
    const a = await org('rt-switch-a')
    const b = await org('rt-switch-b')
    const email = `rt-switch-${seq}@refresh.test`
    await person(email, [a, b])
    const res = await signIn(email, PW, { preferredOrgId: a.id })
    const switched = await call('POST', '/auth/switch', { token: res.body.token, body: { orgId: b.id } })
    expect(switched.status).toBe(200)
    expect(cookieNamed(switched, '__Host-refresh')).toBeUndefined()
    // The browser's one refresh token serves the switched tab too.
    const again = await refresh(switched.body.token, refreshOf(res))
    expect(again.status).toBe(200)
    expect(claimsOf(again.body.token).orgId).toBe(b.id)
  })

  it('answers 400 when no refresh token is presented, never 401', async () => {
    const s = await signedIn('rt-none')
    expect((await call('POST', '/auth/refresh', { token: s.token })).status).toBe(400)
    expect((await call('POST', '/auth/refresh')).status).toBe(400)
  })
})

describe('reuse', () => {
  it('within the grace window: a sibling in the same family; after it: the whole family is revoked', async () => {
    const s = await signedIn('rt-reuse')
    const first = await refresh(s.token, s.refresh)
    expect(first.status).toBe(200)
    // Another tab, or a retried request, still holding the old token.
    const sibling = await refresh(s.token, s.refresh)
    expect(sibling.status).toBe(200)
    const [r2, r3] = [refreshOf(first), refreshOf(sibling)]
    expect(r3).not.toBe(r2)
    const family = (await RefreshToken.findOne({ tokenHash: hashOf(s.refresh) }).lean().exec())!.familyId
    expect((await RefreshToken.findOne({ tokenHash: hashOf(r3) }).lean().exec())!.familyId).toBe(family)
    // Both are live.
    const r4 = refreshOf(await refresh(first.body.token, r2))
    expect(r4).not.toBe('')

    // The same old token, long after its rotation: taken as stolen.
    await RefreshToken.updateOne({ tokenHash: hashOf(s.refresh) }, { $set: { rotatedAt: new Date(Date.now() - REUSE_GRACE_MS - 1000) } }).exec()
    const late = await refresh(s.token, s.refresh)
    expect(late.status).toBe(401)
    expect(cookieNamed(late, '__Host-refresh')).toMatch(/^__Host-refresh=;/)
    expect(await RefreshToken.countDocuments({ familyId: family, revokedAt: null })).toBe(0)
    expect((await refresh(sibling.body.token, r4)).status).toBe(401)
    expect((await refresh(sibling.body.token, r3)).status).toBe(401)
  })

  it('two tabs refreshing at the same moment both go on, in the one family, and nothing is revoked', async () => {
    const s = await signedIn('rt-race')
    const answers = await Promise.all([refresh(s.token, s.refresh), refresh(s.token, s.refresh), refresh(s.token, s.refresh)])
    expect(answers.map(a => a.status)).toEqual([200, 200, 200])
    const tokens = answers.map(refreshOf)
    expect(new Set(tokens).size).toBe(3)
    const family = (await RefreshToken.findOne({ tokenHash: hashOf(s.refresh) }).lean().exec())!
    expect(family.rotatedAt).toBeInstanceOf(Date)
    expect(await RefreshToken.countDocuments({ familyId: family.familyId, revokedAt: { $ne: null } })).toBe(0)
    // Exactly one of them is the rotation's successor; the others are siblings. Every one of them is live.
    expect(tokens.map(hashOf)).toContain((await RefreshToken.findById(family.replacedBy).lean().exec())!.tokenHash)
    for (const [i, t] of tokens.entries()) expect((await refresh(answers[i].body.token, t)).status).toBe(200)
  })

  it('a sign-out landing while a refresh is being written leaves no live token behind', async () => {
    const s = await signedIn('rt-interleave')
    const create = RefreshToken.create.bind(RefreshToken)
    // The refresh writes its successor; before it claims the presented token, the browser signs out.
    ;(RefreshToken as any).create = async (...args: any[]) => {
      const made = await (create as any)(...args)
      ;(RefreshToken as any).create = create
      expect((await call('POST', '/auth/logout', { token: s.token, refresh: s.refresh })).status).toBe(200)
      return made
    }
    try {
      const res = await refresh(s.token, s.refresh)
      expect(res.status).toBe(401)
    } finally {
      ;(RefreshToken as any).create = create
    }
    const family = (await RefreshToken.findOne({ tokenHash: hashOf(s.refresh) }).lean().exec())!.familyId
    expect(await RefreshToken.countDocuments({ familyId: family, revokedAt: null })).toBe(0)
  })

  it('a claim that fails leaves the presented token unspent, so the tab simply tries again', async () => {
    const s = await signedIn('rt-claim-fails')
    const claim = RefreshToken.findOneAndUpdate.bind(RefreshToken)
    ;(RefreshToken as any).findOneAndUpdate = () => {
      ;(RefreshToken as any).findOneAndUpdate = claim
      throw new Error('the database went away')
    }
    const failed = await (async () => {
      try {
        return await refresh(s.token, s.refresh)
      } finally {
        ;(RefreshToken as any).findOneAndUpdate = claim
      }
    })()
    expect(failed.status).toBeGreaterThanOrEqual(500)
    expect(cookieNamed(failed, '__Host-refresh')).toBeUndefined()
    const record = (await RefreshToken.findOne({ tokenHash: hashOf(s.refresh) }).lean().exec())!
    expect(record.rotatedAt).toBeNull()
    // The successor nobody was given is gone: the family is the one token, which still trades.
    expect(await RefreshToken.countDocuments({ familyId: record.familyId })).toBe(1)
    expect((await refresh(s.token, s.refresh)).status).toBe(200)
  })
})

describe('what ends a family', () => {
  it('a sign-out revokes the family and clears the cookie', async () => {
    const s = await signedIn('rt-logout')
    const r2 = refreshOf(await refresh(s.token, s.refresh))
    const out = await call('POST', '/auth/logout', { token: s.token, refresh: r2 })
    expect(out.status).toBe(200)
    expect(cookieNamed(out, '__Host-refresh')).toMatch(/^__Host-refresh=;.*Max-Age=0/)
    expect((await refresh(s.token, r2)).status).toBe(401)
    expect((await RefreshToken.findOne({ tokenHash: hashOf(r2) }).lean().exec())!.revokeReason).toBe('logout')
  })

  it('a sign-out with a session that ran out still ends the family', async () => {
    const s = await signedIn('rt-logout-late')
    const out = await call('POST', '/auth/logout', { token: await expired(claimsOf(s.token)), refresh: s.refresh })
    expect(out.status).toBe(200)
    expect(cookieNamed(out, '__Host-refresh')).toMatch(/^__Host-refresh=;/)
    expect((await refresh(s.token, s.refresh)).status).toBe(401)
  })

  it("one person's sign-out never ends the family of another who signed in later in the same browser", async () => {
    const earlier = await signedIn('rt-logout-p')
    const later = await signedIn('rt-logout-q') // the browser's cookie is the later person's now
    const out = await call('POST', '/auth/logout', { token: earlier.token, refresh: later.refresh })
    expect(out.status).toBe(200)
    expect(cookieNamed(out, '__Host-refresh')).toBeUndefined()
    expect(await RefreshToken.exists({ tokenHash: hashOf(later.refresh), revokedAt: null })).toBeTruthy()
    expect((await refresh(later.token, later.refresh)).status).toBe(200)
  })

  it("a password change ends every other browser's refresh, not the changer's", async () => {
    const a = await org('rt-pw')
    const email = `rt-pw-${seq}@refresh.test`
    const { identity } = await person(email, [a])
    const here = await signIn(email, PW)
    const elsewhere = await signIn(email, PW)

    const changed = await call('POST', '/auth/password', { token: here.body.token, refresh: refreshOf(here), body: { currentPassword: PW, newPassword: PW2 } })
    expect(changed.status).toBe(200)
    const kept = refreshOf(changed)
    expect(kept).not.toBe('')

    expect((await refresh(elsewhere.body.token, refreshOf(elsewhere))).status).toBe(401)
    expect((await refresh(here.body.token, refreshOf(here))).status).toBe(401)
    const going = await refresh(changed.body.token, kept)
    expect(going.status).toBe(200)
    expect(claimsOf(going.body.token).tv).toBe(1)

    // A reset by email ends that one too.
    const resetToken = randomBytes(32).toString('base64url')
    await AuthToken.create({ purpose: 'password_reset', identityId: identity._id, tokenHash: hashOf(resetToken), email: identity.email, expiresAt: new Date(Date.now() + 600_000) })
    expect((await call('POST', '/auth/password/reset', { body: { token: resetToken, newPassword: PW } })).status).toBe(200)
    expect((await refresh(going.body.token, refreshOf(going))).status).toBe(401)
  })

  it('an expired refresh token', async () => {
    const s = await signedIn('rt-expired')
    await RefreshToken.updateOne({ tokenHash: hashOf(s.refresh) }, { $set: { expiresAt: new Date(Date.now() - 1000) } }).exec()
    const res = await refresh(s.token, s.refresh)
    expect(res.status).toBe(401)
    expect(cookieNamed(res, '__Host-refresh')).toMatch(/^__Host-refresh=;/)
  })
})

describe('the session it is asked for', () => {
  it('a switched-off membership is not refreshed, while the same person\'s other one is', async () => {
    const a = await org('rt-off-a')
    const b = await org('rt-off-b')
    const email = `rt-off-${seq}@refresh.test`
    const { identity, members } = await person(email, [a, b])
    const res = await signIn(email, PW, { preferredOrgId: a.id })
    expect(claimsOf(res.body.token).orgId).toBe(a.id)

    await User.updateOne({ _id: members[0]._id }, { $set: { isActive: false, deactivatedAt: new Date() } }).exec()
    const refused = await refresh(res.body.token, refreshOf(res))
    expect(refused.status).toBe(401)
    // The browser keeps the cookie: its tabs in the person's other org still refresh with it.
    expect(cookieNamed(refused, '__Host-refresh')).toBeUndefined()

    // The refresh token itself was not spent: the person's live membership goes on with it.
    const other = await sessionFor(members[1], identity)
    const ok = await refresh(await expired(other), refreshOf(res))
    expect(ok.status).toBe(200)
    expect(claimsOf(ok.body.token).orgId).toBe(b.id)
  })

  it("another person's token is refused", async () => {
    const p = await signedIn('rt-p')
    const q = await signedIn('rt-q')
    const res = await refresh(q.token, p.refresh)
    expect(res.status).toBe(401)
    // One browser, two people signed in one after the other: the earlier one's tab must not take the later one's cookie.
    expect(cookieNamed(res, '__Host-refresh')).toBeUndefined()
    // Q's token named another person; P's refresh token is still P's.
    expect((await refresh(p.token, p.refresh)).status).toBe(200)
  })

  it('a session without a person gets no refresh token, and cannot use one', async () => {
    const a = await org('rt-legacy')
    const legacyUser = await createTestUser(a._id, { username: `legacy${seq}`, password: await Bun.password.hash(PW) } as any)
    const legacy = await signIn(legacyUser.username, PW, { orgSlug: a.slug })
    expect(legacy.status).toBe(200)
    expect(claimsOf(legacy.body.token).iid).toBeUndefined()
    expect(cookieNamed(legacy, '__Host-refresh')).toBeUndefined()

    const someone = await signedIn('rt-legacy-other')
    expect((await refresh(legacy.body.token, someone.refresh)).status).toBe(401)
  })

  it('a PIN session (with an ordinary family), a token that is no session, and a forged signature are refused', async () => {
    const s = await signedIn('rt-pin')
    const claims = claimsOf(s.token)
    const forged = `${s.token.split('.')[0]}.${Buffer.from(JSON.stringify({ ...claims, firstName: 'X' })).toString('base64url')}.${s.token.split('.')[2]}`
    // A PIN session refreshes with a PIN family only: an ordinary family would mint it a full session.
    for (const bearer of [await expired({ ...claims, amr: ['pin'] }), await expired({ type: 'oauth_pending', iid: claims.iid }), forged]) {
      const res = await refresh(bearer, s.refresh)
      expect(res.status).toBe(401)
      expect(cookieNamed(res, '__Host-refresh')).toBeUndefined()
    }
    // None of them spent the token, nor took it from the browser.
    expect((await refresh(s.token, s.refresh)).status).toBe(200)
  })
})

describe('the other ways in', () => {
  it('an OAuth sign-in, into an org or not yet into one, gives the browser a refresh token', async () => {
    const a = await org('rt-oauth')
    const { identity, members } = await person(`rt-oauth-${seq}@refresh.test`, [a])
    const code = await createLoginHandoff(await sessionFor(members[0], identity))
    const res = await call('POST', '/auth/oauth-code/redeem', { cookies: { '__Host-oauth_handoff': code } })
    expect(res.status).toBe(200)
    expect(refreshOf(res)).not.toBe('')
    expect((await refresh(res.body.token, refreshOf(res))).status).toBe(200)

    const chooser = await createLoginHandoff(identityClaims(identity))
    const choose = await call('POST', '/auth/oauth-code/redeem', { cookies: { '__Host-oauth_handoff': chooser } })
    expect(choose.status).toBe(200)
    expect(choose.body.needsOrgChoice).toBe(true)
    expect(refreshOf(choose)).not.toBe('')
  })

  it('founding an org begins a family of its own', async () => {
    const s = await signedIn('rt-found')
    const founded = await call('POST', '/auth/orgs', { token: s.token, refresh: s.refresh, body: { name: 'Founded Ltd', slug: `rt-founded-${seq}` } })
    expect(founded.status).toBe(200)
    const own = refreshOf(founded)
    expect(own).not.toBe('')
    const familyOf = async (t: string) => (await RefreshToken.findOne({ tokenHash: hashOf(t) }).lean().exec())!.familyId
    expect(await familyOf(own)).not.toBe(await familyOf(s.refresh))
  })
})

/**
 * FR-14.14, the desktop's window (2026-12): a sign-in redeemed on a desktop begins a DESKTOP family, which every refresh
 * holds to the desktop's registration as it was when the family began: active, in its org, under the same key epoch.
 */
describe('a sign-in redeemed on a desktop', () => {
  async function onDesktop(prefix: string) {
    const s = await signedIn(prefix)
    const desktop = await Desktop.create({
      orgId: s.org._id, name: 'TILL-RT', installationId: `inst-rt-${seq}`, machineId: `machine-rt-${seq}`, publicKey: 'x'.repeat(60), status: 'active',
    })
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const code = await createDesktopHandoff(await sessionFor(s.member, s.identity), String(desktop._id), challenge)
    const redeemed = await call('POST', '/auth/desktop-code/redeem', { body: { code, verifier } })
    expect(redeemed.status).toBe(200)
    expect(cookieNamed(redeemed, '__Host-auth')).toBeDefined()
    return { ...s, desktop, token: redeemed.body.token as string, refresh: refreshOf(redeemed) }
  }
  const recordOf = async (t: string) => (await RefreshToken.findOne({ tokenHash: hashOf(t) }).lean().exec())!

  it('gives the window a refresh token of a desktop family, which refreshes while the desktop is registered', async () => {
    const d = await onDesktop('rt-desk')
    expect(d.refresh.length).toBeGreaterThanOrEqual(43)
    const record = await recordOf(d.refresh)
    expect(record.scope).toMatchObject({ kind: 'desktop', keyEpoch: 1 })
    expect(String(record.scope!.desktopId)).toBe(String(d.desktop._id))
    expect(String(record.scope!.orgId)).toBe(d.org.id)

    const res = await refresh(await expired(claimsOf(d.token)), d.refresh)
    expect(res.status).toBe(200)
    // A full session, as the redeem gave: the desktop family carries no PIN.
    expect(claimsOf(res.body.token)).toMatchObject({ id: String(d.member._id), orgId: d.org.id, iid: String(d.identity._id) })
    expect(claimsOf(res.body.token).amr).toBeUndefined()
    // Its successor is of the same family, scope and all.
    expect((await recordOf(refreshOf(res))).scope).toMatchObject({ kind: 'desktop', keyEpoch: 1 })
  })

  it('a desktop revoked, re-keyed, re-enrolled or removed since: refused, and the cookie cleared', async () => {
    const changes: Record<string, (id: unknown) => Promise<unknown>> = {
      revoked: id => Desktop.updateOne({ _id: id }, { $set: { status: 'revoked' } }).exec(),
      // A rotation or a re-enrollment (`upsertDesktop` revives a revoked row under a new epoch): active again, another key.
      rekeyed: id => Desktop.updateOne({ _id: id }, { $set: { keyEpoch: 2 } }).exec(),
      removed: id => Desktop.deleteOne({ _id: id }).exec(),
    }
    for (const [what, change] of Object.entries(changes)) {
      const d = await onDesktop(`rt-desk-${what}`)
      await change(d.desktop._id)
      const res = await refresh(d.token, d.refresh)
      expect(res.status).toBe(401)
      expect(cookieNamed(res, '__Host-refresh')).toMatch(/^__Host-refresh=;/)
      expect((await recordOf(d.refresh)).revokeReason).toBe('desktop')
    }
  })

  it("the admin's revocation and key rotation end the desktop's families at once", async () => {
    for (const act of [
      (d: { org: { id: string }; desktop: { _id: unknown }; member: { _id: unknown } }) => revokeDesktop(d.org.id, String(d.desktop._id), String(d.member._id)),
      (d: { org: { id: string }; desktop: { _id: unknown } }) => rotateDesktopKey(d.org.id, String(d.desktop._id)),
    ]) {
      const d = await onDesktop('rt-desk-admin')
      const elsewhere = await signIn(d.email, PW)
      await act(d)
      expect((await recordOf(d.refresh)).revokeReason).toBe('desktop')
      expect((await refresh(d.token, d.refresh)).status).toBe(401)
      // The person's sign-ins elsewhere go on.
      expect((await refresh(elsewhere.body.token, refreshOf(elsewhere))).status).toBe(200)
    }
  })

  it("refreshes the desktop's org only: a tab switched to another org is refused, and the family goes on", async () => {
    const d = await onDesktop('rt-desk-switch')
    const b = await org('rt-desk-switch-b')
    await createTestUser(b._id, { email: d.email, identityId: d.identity._id, isActive: true } as any)
    const switched = await call('POST', '/auth/switch', { token: d.token, body: { orgId: b.id } })
    expect(switched.status).toBe(200)
    const res = await refresh(switched.body.token, d.refresh)
    expect(res.status).toBe(401)
    expect(cookieNamed(res, '__Host-refresh')).toBeUndefined()
    // The window's tab in the desktop's org goes on with it.
    expect((await refresh(d.token, d.refresh)).status).toBe(200)
  })

  it('a PIN session cannot use a desktop family, and does not end it', async () => {
    const d = await onDesktop('rt-desk-pin')
    const res = await refresh(await expired({ ...claimsOf(d.token), amr: ['pin'] }), d.refresh)
    expect(res.status).toBe(401)
    expect(cookieNamed(res, '__Host-refresh')).toBeUndefined()
    expect((await refresh(d.token, d.refresh)).status).toBe(200)
  })
})
