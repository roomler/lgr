import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isPendingJoin } from 'ui-shared/session/useOrgSession'
import { isIdentityRoute } from 'services/biz/identity-routes'
import {
  accountParts,
  activationBody,
  asksCurrentPassword,
  credentialRefusal,
  JOIN_ENDINGS,
  JOIN_REFUSALS,
  joinReasonKey,
  keptOnServer,
  keepsInviteAfterRegistration,
  registrationBody,
  landingCard,
  pickerShows,
  readActivationLink,
  refusalAction,
  type InviteAnswer,
} from '../../../web/src/modules/portal/views/invite/join-view'

/**
 * The cloud's pages for an invitation that an organisation's own server proposed (FR-20 B29). Accepting one records a
 * join and enters nothing: the server adds the person on its next connection. Every decision the pages make is in
 * `join-view.ts`, and is held here.
 */

const UNIT = import.meta.dir
const PACKAGES = join(UNIT, '..', '..', '..')

const cloudInvite: InviteAnswer = {
  code: 'c1',
  orgName: 'Shop',
  orgSlug: 'shop',
  inviterName: 'An Admin',
  isValid: true,
  status: 'active',
  targetEmail: null,
  role: '',
  joinsOn: 'here',
}
const serverInvite: InviteAnswer = { ...cloudInvite, targetEmail: 'p@example.test', joinsOn: 'server', roleLabel: 'Cashier' }
const used = { isValid: false, status: 'exhausted' }

/** A missing key renders literally (there is no fallback): every text of these pages is in en, bg, de and mk. */
const LOCALES = ['en', 'bg', 'de', 'mk'].map(l => ({
  l,
  json: JSON.parse(readFileSync(join(PACKAGES, 'ui-shared', 'src', 'locales', `${l}.json`), 'utf8')) as Record<string, unknown>,
}))
function missingTexts(keys: string[]): string[] {
  const out: string[] = []
  for (const { l, json } of LOCALES) {
    for (const key of keys) {
      const value = key.split('.').reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), json)
      if (typeof value !== 'string' || !value.trim()) out.push(`${l}: ${key}`)
    }
  }
  return out
}

describe('accepting a server invitation enters no organisation (property 1)', () => {
  it('tells the pending answer from a session', () => {
    expect(isPendingJoin({ joined: 'pending', org: { name: 'Shop', slug: 'shop' } })).toBe(true)
    expect(isPendingJoin({ token: 't', org: { id: 'o1', name: 'O', slug: 'o' }, user: {}, orgs: [], needsOrgChoice: false })).toBe(false)
    expect(isPendingJoin(null)).toBe(false)
    expect(isPendingJoin(undefined)).toBe(false)
    expect(isPendingJoin('pending')).toBe(false)
  })

  it('leaves the tab in the session it had on a pending answer, and enters on a session (a cloud invitation)', () => {
    const script = `
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { getOrg, getToken, setSession } from 'ui-shared/session/session'
import { acceptInvite } from 'ui-shared/session/useOrgSession'
class Mem { m = new Map(); getItem(k) { return this.m.has(k) ? this.m.get(k) : null } setItem(k, v) { this.m.set(k, v) } removeItem(k) { this.m.delete(k) } }
globalThis.window = { sessionStorage: new Mem(), localStorage: new Mem(), addEventListener() {}, location: { pathname: '/invite/c1' } }
globalThis.document = { addEventListener() {}, visibilityState: 'visible' }
const tok = c => 'h.' + btoa(JSON.stringify(c)).replace(/=+$/, '') + '.s'
const person = tok({ type: 'identity', iid: 'p1', tv: 0, email: 'p@example.test', exp: 4102444800 })
setSession(person, null)
httpClient.post = async () => ({ status: 202, data: { joined: 'pending', org: { name: 'Shop', slug: 'shop' } } })
const pending = await acceptInvite('c1')
const kept = { token: getToken() === person, org: getOrg() }
const entered = tok({ id: 'u1', orgId: 'o1', iid: 'p1', tv: 0, exp: 4102444800 })
httpClient.post = async () => ({ status: 200, data: { token: entered, org: { id: 'o1', name: 'O1', slug: 'o1' }, user: {}, orgs: [], needsOrgChoice: false } })
await acceptInvite('c2')
console.log(JSON.stringify({ pending, kept, entered: { token: getToken() === entered, org: getOrg()?.id ?? null } }))
process.exit(0)
`
    const r = Bun.spawnSync([process.execPath, '-e', script], { cwd: join(UNIT, '..', '..'), stdout: 'pipe', stderr: 'pipe' })
    expect(r.stderr.toString()).toBe('')
    expect(JSON.parse(r.stdout.toString().trim())).toEqual({
      pending: { joined: 'pending', org: { name: 'Shop', slug: 'shop' } },
      kept: { token: true, org: null },
      entered: { token: true, org: 'o1' },
    })
  })

  it('shows the accepted card right after a pending answer', () => {
    expect(landingCard(serverInvite, true)).toEqual({ kind: 'accepted' })
  })
})

describe('the landing page tells where the person stands (property 2)', () => {
  it('renders a cloud invitation as today', () => {
    expect(landingCard(cloudInvite)).toEqual({ kind: 'offer', onServer: false, roleLabel: '' })
    expect(landingCard({ ...cloudInvite, ...used })).toEqual({ kind: 'unavailable', status: 'exhausted' })
    const { joinsOn: _absent, ...older } = cloudInvite
    expect(landingCard(older)).toEqual({ kind: 'offer', onServer: false, roleLabel: '' })
    // A field of a server's join on a cloud invitation changes nothing.
    expect(landingCard({ ...cloudInvite, ...used, joinState: 'joined' })).toEqual({ kind: 'unavailable', status: 'exhausted' })
  })

  it('offers a server invitation with its role and says the server adds the person', () => {
    expect(landingCard(serverInvite)).toEqual({ kind: 'offer', onServer: true, roleLabel: 'Cashier' })
    expect(landingCard({ ...serverInvite, roleLabel: null })).toEqual({ kind: 'offer', onServer: true, roleLabel: '' })
    expect(landingCard({ ...serverInvite, isValid: false, status: 'expired' })).toEqual({ kind: 'unavailable', status: 'expired' })
  })

  it('replaces the used invitation card with the state of its join', () => {
    expect(landingCard({ ...serverInvite, ...used, joinState: 'accepted' })).toEqual({ kind: 'accepted' })
    expect(landingCard({ ...serverInvite, ...used, joinState: 'joined' })).toEqual({ kind: 'joined' })
    expect(landingCard({ ...serverInvite, ...used, joinState: 'refused', joinReason: 'address_held' })).toEqual({
      kind: 'refused',
      reasonKey: 'invite.join.refusedReasons.address_held',
    })
    expect(landingCard({ ...serverInvite, ...used, joinState: 'ended', joinReason: 'not_taken' })).toEqual({
      kind: 'ended',
      reasonKey: 'invite.join.endedReasons.not_taken',
    })
  })

  it('never shows a raw reason code: an unknown or missing one has a general sentence', () => {
    expect(joinReasonKey('refused', 'something_new')).toBe('invite.join.refusedReasons.other')
    expect(joinReasonKey('refused', undefined)).toBe('invite.join.refusedReasons.other')
    expect(joinReasonKey('ended', 'address_held')).toBe('invite.join.endedReasons.other')
    expect(joinReasonKey('ended', 'home_changed')).toBe('invite.join.endedReasons.home_changed')
    for (const r of JOIN_REFUSALS) expect(joinReasonKey('refused', r)).toBe(`invite.join.refusedReasons.${r}`)
    for (const r of JOIN_ENDINGS) expect(joinReasonKey('ended', r)).toBe(`invite.join.endedReasons.${r}`)
  })

  it('has every text it shows in all four languages', () => {
    const keys = [
      'invite.onServer',
      'invite.roleLabel',
      'invite.join.acceptedTitle',
      'invite.join.accepted',
      'invite.join.joinedTitle',
      'invite.join.joined',
      'invite.join.refusedTitle',
      'invite.join.endedTitle',
      'invite.join.inviteAgain',
      ...[...JOIN_REFUSALS, 'other'].map(r => joinReasonKey('refused', r === 'other' ? 'x' : r)),
      ...[...JOIN_ENDINGS, 'other'].map(r => joinReasonKey('ended', r === 'other' ? 'x' : r)),
    ]
    expect(missingTexts(keys)).toEqual([])
  })

  it('never imports a server file: the lists are mirrored', () => {
    const view = readFileSync(join(PACKAGES, 'web', 'src', 'modules', 'portal', 'views', 'invite', 'join-view.ts'), 'utf8')
    expect(view).not.toMatch(/from ['"]services\//)
  })

  it('mirrors the server lists of reasons exactly', () => {
    const service = readFileSync(join(PACKAGES, 'services', 'src', 'biz', 'identity', 'member-join.service.ts'), 'utf8')
    const list = (name: string) => {
      const m = service.match(new RegExp(`export const ${name} = \\[([^\\]]*)\\] as const`))
      return (m?.[1] ?? '').split(',').map(s => s.trim().replace(/^'|'$/g, '')).filter(Boolean)
    }
    expect([...JOIN_REFUSALS]).toEqual(list('JOIN_REFUSALS'))
    expect([...JOIN_ENDINGS]).toEqual(list('JOIN_ENDINGS'))
  })
})

describe('the refusals of this journey have texts, and no action that cannot work (property 3)', () => {
  const ACCEPT_REFUSALS = [
    'bearer_required',
    'not_a_person',
    'invite_invalid',
    'invite_for_other_email',
    'own_password_required',
    'already_member',
    'membership_deactivated',
    'home_unavailable',
    'org_home_elsewhere',
    // FR-20 B40 (mend 4): the code mailed at the acceptance of a member's invitation, and its refusals.
    'confirmation_wrong',
    'confirmation_spent',
    'confirmation_attempts',
    'confirmation_limit',
    'confirmation_not_sent',
  ]
  const OTHER_REFUSALS = ['not_activated', 'kept_on_server', 'no_operator_code']

  it('has a text for every refusal code in all four languages', () => {
    expect(missingTexts([...ACCEPT_REFUSALS, ...OTHER_REFUSALS].map(c => `identity.errors.${c}`))).toEqual([])
  })

  it('offers only an action that can work', () => {
    const here = { onServer: false, hasOrgSession: true }
    const server = { onServer: true, hasOrgSession: true }
    expect(refusalAction('own_password_required', here)).toBe('account')
    expect(refusalAction('own_password_required', { onServer: false, hasOrgSession: false })).toBe('forgotPassword')
    expect(refusalAction('already_member', here)).toBe('openOrg')
    // Its server keeps that membership: a switch into it answers kept_on_server, so it is not offered.
    expect(refusalAction('already_member', server)).toBe('account')
    expect(refusalAction('invite_for_other_email', server)).toBe('signOut')
    expect(refusalAction('not_a_person', here)).toBe('signOut')
    // A join that no longer waits: the invitation is read again, and its card says where it stands.
    expect(refusalAction('invite_invalid', server)).toBe('reload')
    // FR-20 B40 (mend 4): the code's refusals need nothing beyond the card's own "Email a new code".
    const confirmations = ['confirmation_wrong', 'confirmation_spent', 'confirmation_attempts', 'confirmation_limit', 'confirmation_not_sent', 'address_unproven']
    for (const code of ['home_unavailable', 'org_home_elsewhere', 'membership_deactivated', 'bearer_required', 'kept_on_server', 'something_new', '', ...confirmations]) {
      expect(refusalAction(code, server)).toBeNull()
      expect(refusalAction(code, here)).toBeNull()
    }
  })
})

describe('registration through a server invitation ends at a working activation link (property 4)', () => {
  const identityId = '0123456789abcdef01234567'
  const code = 'A'.repeat(43)

  it('reads the link that names the person, and posts { identityId, token }', () => {
    const link = readActivationLink(`#identityId=${identityId}&code=${code}`)
    expect(link).toEqual({ kind: 'person', identityId, code })
    expect(activationBody(link)).toEqual({ identityId, token: code })
  })

  it('reads the older link that names a membership exactly as before', () => {
    const userId = 'fedcba9876543210fedcba98'
    const link = readActivationLink(`#userId=${userId}&code=${code}`)
    expect(link).toEqual({ kind: 'member', userId, code })
    expect(activationBody(link)).toEqual({ userId, token: code })
  })

  it('#1411 (mend 3): a link whose code is not a mailed one (7 characters, before #1411) is invalid at once, as a bad id', () => {
    const userId = 'fedcba9876543210fedcba98'
    expect(readActivationLink(`#userId=${userId}&code=Ab3_x9Q`)).toEqual({ kind: 'invalid' })
    expect(readActivationLink(`#identityId=${identityId}&code=Ab3_x9Q`)).toEqual({ kind: 'invalid' })
    expect(readActivationLink(`#userId=${userId}&code=${code}A`)).toEqual({ kind: 'invalid' })
    expect(readActivationLink(`#userId=${userId}&code=${'A'.repeat(42)}!`)).toEqual({ kind: 'invalid' })
    expect(readActivationLink(`#userId=u1&code=${code}`)).toEqual({ kind: 'invalid' })
    expect(readActivationLink(`#identityId=not-an-id&code=${code}`)).toEqual({ kind: 'invalid' })
  })

  it('opens the form for a new link without a fragment, and says a broken one is invalid', () => {
    expect(readActivationLink('')).toEqual({ kind: 'none' })
    expect(readActivationLink('#')).toEqual({ kind: 'none' })
    expect(readActivationLink(`#identityId=${identityId}`)).toEqual({ kind: 'invalid' })
    expect(readActivationLink('#userId=u1')).toEqual({ kind: 'invalid' })
    expect(readActivationLink(`#code=${code}`)).toEqual({ kind: 'invalid' })
    expect(activationBody({ kind: 'invalid' })).toBeNull()
    expect(activationBody({ kind: 'none' })).toBeNull()
  })

  it('keeps the pending invitation after registering for a server one, so the sign-in comes back to it', () => {
    expect(keepsInviteAfterRegistration({ joinsOn: 'server' })).toBe(true)
    // A cloud invitation joined at the registration: nothing waits after it.
    expect(keepsInviteAfterRegistration({ joinsOn: 'here' })).toBe(false)
    expect(keepsInviteAfterRegistration({})).toBe(false)
    expect(keepsInviteAfterRegistration(null)).toBe(false)
  })
})

describe('a membership that its server keeps is shown as one (property 5)', () => {
  it('is never offered to enter: a switch into it answers kept_on_server', () => {
    expect(keptOnServer({ keptOnServer: true })).toBe(true)
    expect(keptOnServer({ keptOnServer: false })).toBe(false)
    expect(keptOnServer({})).toBe(false)
  })

  it('leaves a person whose only membership is such a one on the list of organisations, not on an error', () => {
    const only = [{ orgId: 'o1', name: 'Shop', slug: 'shop', role: '', current: false, keptOnServer: true }]
    expect(pickerShows(only)).toBe('list')
    expect(pickerShows([])).toBe('none')
  })

  it('has its texts in all four languages', () => {
    expect(missingTexts(['orgPicker.keptOnServer', 'orgPicker.localCredentials'])).toEqual([])
  })
})

describe('the account page opens for a person who is in no organisation (property 6)', () => {
  const PORTAL = join(PACKAGES, 'web', 'src', 'modules', 'portal')

  it('is a person page: a session in no organisation is not sent away from it', () => {
    const routes = readFileSync(join(PORTAL, 'routes.ts'), 'utf8')
    const entry = routes.split(/\r?\n/).find(l => l.includes("path: 'account'"))
    expect(entry).toContain("name: 'account'")
    expect(entry).toContain('meta: { person: true }')
  })

  it('shows only what that session can reach, and says why the rest is not there', () => {
    expect(accountParts(true)).toEqual({ personCards: true, onprem: true, personOnlyNote: false })
    expect(accountParts(false)).toEqual({ personCards: false, onprem: true, personOnlyNote: true })
    // Why: the person's own cards are read from /auth/me, which refuses a session in no organisation.
    expect(isIdentityRoute('GET', '/api/auth/me')).toBe(false)
    expect(missingTexts(['account.personOnly'])).toEqual([])
  })

  it('calls from the credential card only routes that take a session in no organisation', () => {
    const card = readFileSync(join(PORTAL, 'views', 'account', 'OnpremCredentialsCard.vue'), 'utf8')
    const calls = [...card.matchAll(/httpClient\.(get|put|post|delete)\(\s*[`'"]([^`'"]+)[`'"]/g)].map(
      ([, method, path]) => [method!.toUpperCase(), `/api${path!.replace(/\$\{org\.orgId\}/g, ':org').replace(/\$\{kind\}/g, ':kind')}`] as const,
    )
    expect(calls.length).toBeGreaterThanOrEqual(3)
    for (const [method, path] of calls) expect(`${method} ${path}: ${isIdentityRoute(method, path)}`).toBe(`${method} ${path}: true`)
  })

  it('the credential card asks for the current password only when the person has one; an answer without the field asks', () => {
    expect(asksCurrentPassword({ orgs: [], hasPassword: true })).toBe(true)
    expect(asksCurrentPassword({ orgs: [], hasPassword: false })).toBe(false)
    expect(asksCurrentPassword({ orgs: [] })).toBe(true)
    expect(asksCurrentPassword(null)).toBe(true)
  })

  it('both branches of the page read it from /auth/onprem: the page passes the card nothing', () => {
    const view = readFileSync(join(PORTAL, 'views', 'account', 'AccountView.vue'), 'utf8')
    expect(view.match(/<OnpremCredentialsCard[^>]*>/g)?.map(tag => tag.includes('has-password'))).toEqual([false, false])
  })

  it('a password that was set for the person: the card says so and links the reset page, in an organisation and in none', () => {
    expect(credentialRefusal('own_password_required', true)).toEqual({ textKey: 'account.onprem.ownPasswordRequired', resetLink: true })
    expect(credentialRefusal('own_password_required', false)).toEqual({ textKey: 'account.onprem.ownPasswordReset', resetLink: true })
    const others: Array<[string | null, string]> = [
      ['wrong_password', 'account.pin.wrongPassword'],
      ['same_as_global', 'account.onprem.sameAsGlobal'],
      ['no_operator_code', 'account.onprem.noOperatorCode'],
      ['pin_rule', 'account.pin.rule'],
      ['password_rule', 'account.onprem.passwordRule'],
      ['too_many_attempts', 'account.onprem.tooMany'],
      ['constructor', 'account.onprem.failed'],
      [null, 'account.onprem.failed'],
    ]
    for (const inOrg of [true, false]) {
      for (const [code, textKey] of others) expect([code, credentialRefusal(code, inOrg)]).toEqual([code, { textKey, resetLink: false }])
    }
    const card = readFileSync(join(PORTAL, 'views', 'account', 'OnpremCredentialsCard.vue'), 'utf8')
    expect(card).toContain(":to=\"{ name: 'auth.forgot-password' }\"")
    expect(missingTexts(['account.onprem.ownPasswordRequired', 'account.onprem.ownPasswordReset', 'auth.forgotPassword', ...others.map(([, k]) => k)])).toEqual([])
  })
})

describe('what the registration page posts', () => {
  const form = {
    orgName: '', orgSlug: '', email: 'nia@example.com', username: 'nia', password: 'a long enough password',
    firstName: 'Nia', lastName: 'Newcomer', baseCurrency: 'EUR', locale: 'en',
  }

  it('through an invitation: the invitation, and no field of an organisation at all', () => {
    const body = registrationBody(form, 'CODE-1')
    expect(body.inviteCode).toBe('CODE-1')
    // Absent, not empty: the route refuses an organisation's name or slug shorter than two characters.
    expect('orgName' in body).toBe(false)
    expect('orgSlug' in body).toBe(false)
    expect(body).toMatchObject({ email: 'nia@example.com', username: 'nia', firstName: 'Nia', lastName: 'Newcomer' })
  })

  it('founding an organisation: its name and its slug, and no invitation', () => {
    const body = registrationBody({ ...form, orgName: 'Acme', orgSlug: 'acme' }, '')
    expect(body).toMatchObject({ orgName: 'Acme', orgSlug: 'acme' })
    expect('inviteCode' in body).toBe(false)
  })

  it('leaves the page\'s form as it was', () => {
    registrationBody(form, 'CODE-1')
    expect(form).toMatchObject({ orgName: '', orgSlug: '' })
  })
})
