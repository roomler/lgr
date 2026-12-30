import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as view from '../../../web/src/modules/portal/views/settings/invite-admin-view'
import { CODES, inviteErrorKey, inviteErrorText } from '../../../web/src/modules/portal/views/settings/invite-errors'
import { JOIN_REFUSALS } from 'services/biz/identity/member-join.service'
import { RECORDED_WAITS } from 'services/biz/identity/member-join-verdict'

/**
 * The administrator's pages of a LINKED server for its invitations (FR-20 B29): Users and Invitations. People of
 * its organisations are lgrai.app's, so a newcomer is invited and accepts there, and the server adds them when the
 * join arrives. Every decision those pages make is in `invite-admin-view.ts`, and is held here. On the cloud and on
 * a server that is not linked, both pages are what they were.
 */

const UNIT = import.meta.dir
const PACKAGES = join(UNIT, '..', '..', '..')
const RELAY = join(PACKAGES, 'services', 'src', 'biz', 'relay')

/** A missing key renders literally (there is no fallback): every text of these pages is in en, bg, de and mk. */
const LOCALES = ['en', 'bg', 'de', 'mk'].map(l => ({
  l,
  json: JSON.parse(readFileSync(join(PACKAGES, 'ui-shared', 'src', 'locales', `${l}.json`), 'utf8')) as Record<string, unknown>,
}))
function missingTexts(keys: readonly string[]): string[] {
  const out: string[] = []
  for (const { l, json } of LOCALES) {
    for (const key of keys) {
      const value = key.split('.').reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), json)
      if (typeof value !== 'string' || !value.trim()) out.push(`${l}: ${key}`)
    }
  }
  return out
}

/**
 * The codes the invitation routes of a linked server can answer an administrator, read from their sources: the
 * route's own refusals (making and withdrawing one) and the cloud's that it passes on. A new code there fails here
 * until it has words.
 */
function serverCodes(): string[] {
  const files = ['invite-proposal.service.ts', 'invite-items.service.ts', 'invite-relay.service.ts']
  const codes = files.flatMap(f => [...readFileSync(join(RELAY, f), 'utf8').matchAll(/\brefus(?:e|al)\(\d+, '([a-z_]+)'/g)].map(m => m[1]))
  return [...new Set(codes)].sort()
}

const err = (data: Record<string, unknown> | undefined, status = 409) => ({ response: data ? { status, data } : undefined })
const keyOf = (key: string) => `<${key}>`

describe('one module decides, the pages render (property 2)', () => {
  it('reads viaCloud from a list\'s answer: true only when the answer says true', () => {
    expect(view.viaCloudOf({ viaCloud: true, items: [] })).toBe(true)
    for (const answer of [{}, { viaCloud: false }, { viaCloud: 'true' }, { viaCloud: 1 }, null, undefined, 'viaCloud']) {
      expect({ answer, viaCloud: view.viaCloudOf(answer) }).toEqual({ answer, viaCloud: false })
    }
  })

  it('knows every code the invitation routes answer an administrator, so none falls back to a raw message', () => {
    const codes = serverCodes()
    expect(codes.length).toBeGreaterThanOrEqual(17)
    expect(codes.filter(c => !(CODES as readonly string[]).includes(c))).toEqual([])
  })

  it('gives a known code its words, and anything else the message or a general sentence, as before', () => {
    for (const code of CODES) {
      expect(inviteErrorKey(code)).toBe(`settings.inviteErrors.${code}`)
      expect(inviteErrorText(err({ code, message: 'raw' }), keyOf)).toBe(`<settings.inviteErrors.${code}>`)
    }
    for (const code of ['http_500', 'waiting', '', undefined, 42]) expect(inviteErrorKey(code)).toBeNull()
    expect(inviteErrorText(err({ code: 'http_500', message: 'raw' }), keyOf)).toBe('raw')
    expect(inviteErrorText(err(undefined), keyOf)).toBe('<common.operationFailed>')
  })

  it('has the words of every known code in the four languages', () => {
    expect(missingTexts(CODES.map(c => `settings.inviteErrors.${c}`))).toEqual([])
  })
})

const SETTINGS = join(PACKAGES, 'web', 'src', 'modules', 'portal', 'views', 'settings')
const source = (file: string) => readFileSync(join(SETTINGS, file), 'utf8')

describe('the Users page (property 3)', () => {
  it('on a linked server both buttons open the invitation dialog; elsewhere the add button opens the user form, as before', () => {
    expect(view.usersPageButtons(true)).toEqual({ add: 'linkedInvite', invite: 'linkedInvite' })
    expect(view.usersPageButtons(false)).toEqual({ add: 'userForm', invite: 'inviteDialog' })
  })

  it('gives a stale page that still posts the user form the words of invite_only, and every other refusal as before', () => {
    expect(view.userFormRefusalKey(err({ code: 'invite_only', message: 'raw' }))).toBe('settings.inviteErrors.invite_only')
    for (const code of ['identity_exists', 'already_member', 'one_address', undefined]) {
      expect({ code, key: view.userFormRefusalKey(err({ code, message: 'raw' })) }).toEqual({ code, key: null })
    }
    expect(view.userFormRefusalKey(err(undefined))).toBeNull()
    expect(view.userFormRefusalKey(new Error('network'))).toBeNull()
  })

  it('#1835: the last Administrator, and a backup without one, are said in each language', () => {
    expect(view.userFormRefusalKey(err({ code: 'last_administrator', message: 'raw' }))).toBe('settings.lastAdministrator')
    const said = ['bg', 'en', 'de', 'mk'].map(l => JSON.parse(readFileSync(join(PACKAGES, 'ui-shared', 'src', 'locales', `${l}.json`), 'utf8')))
    expect(new Set(said.map(w => w.settings.lastAdministrator)).size).toBe(4)
    expect(new Set(said.map(w => w.backup.errors.restore_no_administrator)).size).toBe(4)
    // The route passes the code on: the page's words are found by it.
    expect(readFileSync(join(PACKAGES, 'api', 'src', 'controllers', 'backup.controller.ts'), 'utf8')).toContain("'restore_no_administrator'")
  })

  it('reads viaCloud from its own list, opens what the module says, and the dialog says why first', () => {
    const page = source('UsersView.vue')
    expect(page).toContain('onAnswer: data => { viaCloud.value = viaCloudOf(data) }')
    expect(page).toContain('usersPageButtons(viaCloud.value)')
    expect(page).toContain('userFormRefusalKey(e)')
    expect(page).toContain('<LinkedInviteDialog')
    expect(source('LinkedInviteDialog.vue')).toContain("$t('settings.inviteResult.viaCloud')")
  })

  it('has its words in the four languages: why people are invited, and the stale form\'s refusal', () => {
    expect(missingTexts(['settings.inviteResult.viaCloud', 'settings.inviteErrors.invite_only'])).toEqual([])
  })
})

describe('inviting on a linked server (property 4)', () => {
  it('opens the linked dialog on the Invitations page too, and the page\'s own dialog elsewhere', () => {
    expect(view.inviteDialogOf(true)).toBe('linkedInvite')
    expect(view.inviteDialogOf(false)).toBe('inviteDialog')
  })

  it('sends one address, the role and, when given, whole hours from 1 to 720; never an open link or a number of uses', () => {
    expect(view.linkedInviteBody({ targetEmail: '  new@shop.test ', assignRoleId: 'r1', expiresInHours: '' })).toEqual({ targetEmail: 'new@shop.test', assignRoleId: 'r1' })
    expect(view.linkedInviteBody({ targetEmail: 'new@shop.test', assignRoleId: '', expiresInHours: 48 })).toEqual({ targetEmail: 'new@shop.test', expiresInHours: 48 })
    expect(view.linkedInviteBody({ targetEmail: 'new@shop.test', assignRoleId: 'r1', expiresInHours: '720' })).toEqual({ targetEmail: 'new@shop.test', assignRoleId: 'r1', expiresInHours: 720 })
    for (const targetEmail of ['', '   ']) expect(view.linkedInviteBody({ targetEmail, assignRoleId: 'r1', expiresInHours: null })).toBeNull()
    for (const hours of [0, 721, 1.5, -1, 'x', '12h']) {
      expect({ hours, body: view.linkedInviteBody({ targetEmail: 'a@b.test', assignRoleId: '', expiresInHours: hours }) }).toEqual({ hours, body: null })
      expect({ hours, ok: view.hoursAllowed(hours) }).toEqual({ hours, ok: false })
    }
    for (const hours of [null, undefined, '', 1, 720, '24']) expect({ hours, ok: view.hoursAllowed(hours) }).toEqual({ hours, ok: true })
    expect(view.EXPIRY_HOURS).toEqual({ min: 1, max: 720 })
  })

  it('tells the three outcomes apart: recorded (whether the mail went, else the link), waiting (and why), refused', () => {
    const link = 'https://lgrai.test/invite/c1'
    expect(view.resultView(view.outcomeOfAnswer({ state: 'recorded', id: 'p1', targetEmail: 'a@b.test', inviteId: 'i1', expiresAt: '2026-12-15T00:00:00.000Z', mail: 'sent', link })))
      .toEqual({ alert: 'success', textKey: 'settings.inviteResult.emailSent', email: 'a@b.test', reasonKey: null, link: null })
    expect(view.resultView(view.outcomeOfAnswer({ state: 'recorded', id: 'p1', targetEmail: 'a@b.test', mail: 'not_sent', link })))
      .toEqual({ alert: 'warning', textKey: 'settings.inviteResult.emailFailed', email: 'a@b.test', reasonKey: null, link })
    expect(view.resultView(view.outcomeOfAnswer({ state: 'waiting', code: 'waiting', message: 'raw', id: 'p1', targetEmail: 'a@b.test', reason: 'cloud_unreachable' })))
      .toEqual({ alert: 'info', textKey: 'settings.inviteResult.waiting', email: 'a@b.test', reasonKey: 'settings.inviteResult.waitReasons.cloud_unreachable', link: null })
    for (const reason of view.WAIT_REASONS) expect(view.waitReasonKey(reason)).toBe(`settings.inviteResult.waitReasons.${reason}`)
    for (const data of [{ state: 'waiting', targetEmail: 'a@b.test' }, { state: 'waiting', targetEmail: 'a@b.test', reason: 'a_new_reason' }, { targetEmail: 'a@b.test' }]) {
      expect(view.resultView(view.outcomeOfAnswer(data))).toEqual({ alert: 'info', textKey: 'settings.inviteResult.waiting', email: 'a@b.test', reasonKey: null, link: null })
    }
    expect(view.resultView(view.outcomeOfRefusal(err({ code: 'already_invited', message: 'raw', id: 'p1', targetEmail: 'a@b.test' }))))
      .toEqual({ alert: 'error', textKey: 'settings.inviteErrors.already_invited', email: '', reasonKey: null, link: null })
    for (const e of [err({ code: 'http_500', message: 'raw' }), err({ message: 'raw' }), err(undefined), new Error('network')]) {
      expect(view.resultView(view.outcomeOfRefusal(e)).textKey).toBe('settings.inviteResult.refused')
    }
  })

  it('the dialog asks for what the module sends, and both pages show its result', () => {
    const dialog = source('LinkedInviteDialog.vue')
    expect(dialog).toContain('linkedInviteBody(form)')
    expect(dialog).toContain("$t('settings.inviteResult.expiresIn')")
    for (const gone of ['maxUses', 'createMode', 'Shareable']) expect({ gone, found: dialog.includes(gone) }).toEqual({ gone, found: false })
    // The hours in the house's number field (FR-31.16: no new raw number input), where emptied means lgrai.app's default.
    expect({ raw: dialog.includes('type="number"'), field: dialog.includes('<DecimalField'), cleared: dialog.includes('@cleared="form.expiresInHours = null"') })
      .toEqual({ raw: false, field: true, cleared: true })
    expect(source('InviteResultDialog.vue')).toContain('resultView(props.outcome)')
    const invites = source('InvitesView.vue')
    expect(invites).toContain('onAnswer: data => { viaCloud.value = viaCloudOf(data) }')
    expect(invites).toContain('inviteDialogOf(viaCloud.value)')
    for (const page of ['UsersView.vue', 'InvitesView.vue']) {
      expect({ page, dialog: source(page).includes('<LinkedInviteDialog'), outcome: source(page).includes(':outcome="inviteOutcome"') }).toEqual({ page, dialog: true, outcome: true })
    }
  })

  it('says that the server\'s mail is off, with the link to hand over; without that reason, that the email did not go (#1674)', () => {
    const answer = { state: 'recorded', targetEmail: 'a@b.test', mail: 'not_sent', link: 'https://lgrai.test/invite/c1' }
    const shown = { alert: 'warning', email: 'a@b.test', reasonKey: null, link: answer.link }
    expect(view.resultView(view.outcomeOfAnswer({ ...answer, mailReason: 'relay_disabled' }))).toEqual({ ...shown, textKey: 'settings.inviteResult.emailRelayOff' } as any)
    for (const mailReason of [undefined, 'other', 1]) {
      expect(view.resultView(view.outcomeOfAnswer({ ...answer, mailReason }))).toEqual({ ...shown, textKey: 'settings.inviteResult.emailFailed' } as any)
    }
    expect(view.outcomeOfRefusal(err({ code: 'relay_disabled', message: 'raw' }, 403))).toEqual({ kind: 'refused', textKey: 'settings.inviteErrors.relay_disabled' })
  })

  it('names lgrai.app and the Servers page by its own title wherever it says that mail is off, in the four languages (#1674)', () => {
    for (const { l, json } of LOCALES) {
      const at = (key: string) => key.split('.').reduce<any>((node, part) => node?.[part], json) as string
      for (const key of ['settings.inviteErrors.relay_disabled', 'settings.inviteResult.emailRelayOff', 'settings.inviteResult.mailRelayOff']) {
        expect({ l, key, names: String(at(key)).includes('lgrai.app') && String(at(key)).includes(at('servers.title')) }).toEqual({ l, key, names: true })
      }
    }
  })

  it('has the words of every result in the four languages', () => {
    const keys = ['settings.inviteResult.expiresIn', 'settings.inviteResult.refused', 'settings.inviteResult.emailSent', 'settings.inviteResult.emailFailed', 'settings.inviteResult.waiting']
    expect(missingTexts([...keys, ...view.WAIT_REASONS.map(r => `settings.inviteResult.waitReasons.${r}`)])).toEqual([])
  })
})

describe('the list of a linked server (property 5)', () => {
  const date = (iso: string) => `[${iso.slice(0, 10)}]`
  const L = 'https://lgrai.test/invite/c1'
  const base = { id: 'p1', targetEmail: 'a@b.test', assignRoleId: 'r1', invitedBy: { iid: 'i1', name: 'An Admin' }, createdAt: '2026-12-01T10:00:00.000Z' }

  it('names the states the route lists', () => {
    const union = /export type ListedState = ([^\n]+)/.exec(readFileSync(join(RELAY, 'invite-items.service.ts'), 'utf8'))?.[1] ?? ''
    expect([...union.matchAll(/'([a-z_]+)'/g)].map(m => m[1])).toEqual([...view.LISTED_STATES])
  })

  it('shows the address, the role (its id when no label came), who asked and when; not the uses nor an open link\'s code', () => {
    expect(view.LINKED_COLUMNS.map(c => c.key)).toEqual(['targetEmail', 'role', 'invitedBy', 'createdAt', 'state', 'actions'])
    expect(view.rowView({ ...base, roleLabel: 'Cashier', state: 'waiting' }, date)).toMatchObject({ role: 'Cashier', by: 'An Admin' })
    expect(view.rowView({ ...base, invitedBy: { iid: 'i1' }, state: 'waiting' }, date)).toMatchObject({ role: 'r1', by: 'i1' })
  })

  it('labels each state as a chip, with what belongs to it', () => {
    const S = (s: string) => `settings.inviteResult.states.${s}`
    const R = (k: string) => `settings.inviteResult.${k}`
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ state: 'waiting' }, { stateKey: S('waiting'), color: 'info', details: [], link: null }],
      [{ state: 'waiting', reason: 'not_home' }, { stateKey: S('waiting'), color: 'info', details: [{ key: R('waitReasons.not_home') }], link: null }],
      [{ state: 'active', expiresAt: '2026-12-15T00:00:00.000Z', mail: 'sent', link: L },
        { stateKey: S('active'), color: 'success', details: [{ key: R('expiresOn'), params: { date: '[2026-12-15]' } }, { key: R('mailWent') }], link: L }],
      [{ state: 'active', expiresAt: '2026-12-15T00:00:00.000Z', mail: 'not_sent', link: L },
        { stateKey: S('active'), color: 'success', details: [{ key: R('expiresOn'), params: { date: '[2026-12-15]' } }, { key: R('mailNotWent') }], link: L }],
      // FR-20.132 (#1674): the server's mail is off; a reason this page does not know keeps the general line.
      [{ state: 'active', expiresAt: '2026-12-15T00:00:00.000Z', mail: 'not_sent', mailReason: 'relay_disabled', link: L },
        { stateKey: S('active'), color: 'success', details: [{ key: R('expiresOn'), params: { date: '[2026-12-15]' } }, { key: R('mailRelayOff') }], link: L }],
      [{ state: 'active', expiresAt: '2026-12-15T00:00:00.000Z', mail: 'not_sent', mailReason: 'other', link: L },
        { stateKey: S('active'), color: 'success', details: [{ key: R('expiresOn'), params: { date: '[2026-12-15]' } }, { key: R('mailNotWent') }], link: L }],
      [{ state: 'expired', expiresAt: '2026-12-15T00:00:00.000Z', mail: 'sent' }, { stateKey: S('expired'), color: 'grey', details: [{ key: R('expiredOn'), params: { date: '[2026-12-15]' } }], link: null }],
      [{ state: 'refused', code: 'already_member' }, { stateKey: S('refused'), color: 'error', details: [{ key: 'settings.inviteErrors.already_member' }], link: null }],
      [{ state: 'refused', code: 'http_502' }, { stateKey: S('refused'), color: 'error', details: [{ key: R('refused') }], link: null }],
      [{ state: 'not_sent', reason: 'cloud_unreachable' }, { stateKey: S('not_sent'), color: 'warning', details: [{ key: R('waitReasons.cloud_unreachable') }], link: null }],
      [{ state: 'withdrawn', withdrawnAt: '2026-12-08T12:00:00.000Z' }, { stateKey: S('withdrawn'), color: 'grey', details: [{ key: R('withdrawnOn'), params: { date: '[2026-12-08]' } }], link: null }],
      [{ state: 'withdrawn', withdrawnAt: '2026-12-08T12:00:00.000Z', revoke: 'owed' },
        { stateKey: S('withdrawn'), color: 'grey', details: [{ key: R('withdrawnOn'), params: { date: '[2026-12-08]' } }, { key: R('revokeOwed') }], link: null }],
      [{ state: 'withdrawn', withdrawnAt: '2026-12-08T12:00:00.000Z', revoke: 'done' }, { stateKey: S('withdrawn'), color: 'grey', details: [{ key: R('withdrawnOn'), params: { date: '[2026-12-08]' } }], link: null }],
    ]
    for (const [row, shown] of cases) expect({ row, shown: view.rowView({ ...base, ...row }, date) }).toEqual({ row, shown: { role: 'r1', by: 'An Admin', ...shown } })
  })

  it('labels the states of a join, with what belongs to them (S1d)', () => {
    const S = (s: string) => `settings.inviteResult.states.${s}`
    const R = (k: string) => `settings.inviteResult.${k}`
    const at = '2026-12-08T12:00:00.000Z'
    const on = { key: R('joinedOn'), params: { date: '[2026-12-08]' } }
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ state: 'joined', joinedAt: at }, { stateKey: S('joined'), color: 'success', details: [on], link: null }],
      [{ state: 'joined', joinedAt: at, withoutRole: true }, { stateKey: S('joined'), color: 'success', details: [on, { key: R('joinedWithoutRole') }], link: null }],
      ...view.JOIN_REFUSALS.map((reason): [Record<string, unknown>, Record<string, unknown>] =>
        [{ state: 'join_refused', reason }, { stateKey: S('join_refused'), color: 'error', details: [{ key: R(`joinRefusals.${reason}`) }], link: null }]),
      [{ state: 'join_refused', reason: 'later' }, { stateKey: S('join_refused'), color: 'error', details: [], link: null }],
      ...view.JOIN_WAITS.map((reason): [Record<string, unknown>, Record<string, unknown>] =>
        [{ state: 'join_waiting', reason, waitingSince: at }, { stateKey: S('join_waiting'), color: 'warning', details: [{ key: R(`joinWaits.${reason}`) }, { key: R('waitingSince'), params: { date: '[2026-12-08]' } }], link: null }]),
    ]
    expect(cases.length).toBe(14)
    for (const [row, shown] of cases) expect({ row, shown: view.rowView({ ...base, ...row }, date) }).toEqual({ row, shown: { role: 'r1', by: 'An Admin', ...shown } })
  })

  it('#1412: a member\'s join waiting for their other organisations names those the viewer belongs to, and counts the rest', () => {
    const R = (k: string) => `settings.inviteResult.${k}`
    const at = '2026-12-08T12:00:00.000Z'
    const waits = { key: R('joinWaits.member_others') }
    const since = { key: R('waitingSince'), params: { date: '[2026-12-08]' } }
    const cases: Array<[unknown, unknown[]]> = [
      [{ orgs: ['Shop Two', 'Shop Three'], others: 1 }, [waits, { key: R('waitsForOrgs'), params: { orgs: 'Shop Two, Shop Three' } }, { key: R('waitsForOthers'), params: { count: '1' } }, since]],
      [{ orgs: [], others: 2 }, [waits, { key: R('waitsForOthers'), params: { count: '2' } }, since]],
      [{ orgs: ['Shop Two'], others: 0 }, [waits, { key: R('waitsForOrgs'), params: { orgs: 'Shop Two' } }, since]],
      // Mend 1: nobody left to name or count is said.
      [{ orgs: [], others: 0 }, [waits, { key: R('waitsForNone') }, since]],
      // Memberships that are not active still hold the wait: said without a number, never "nobody left".
      [{ orgs: [], others: 0, inactive: true }, [waits, { key: R('waitsForOtherMemberships') }, since]],
      // Nothing the page can read: the wait's own sentence alone.
      [undefined, [waits, since]],
      [{ orgs: 'Shop Two', others: -1 }, [waits, since]],
    ]
    for (const [waitsFor, details] of cases) {
      expect({ waitsFor, details: view.rowView({ ...base, state: 'join_waiting', reason: 'member_others', waitingSince: at, waitsFor } as any, date).details })
        .toEqual({ waitsFor, details })
    }
  })

  it('#1412 mend 1: a wait lgrai.app ended says so, and names nobody to wait for', () => {
    const R = (k: string) => `settings.inviteResult.${k}`
    expect(view.rowView({ ...base, state: 'join_waiting', reason: 'member_others', waitingSince: '2026-12-08T12:00:00.000Z', ended: true, waitsFor: { orgs: ['Shop Two'], others: 1 } } as any, date).details)
      .toEqual([{ key: R('joinWaits.member_others') }, { key: R('joinWaitEnded') }, { key: R('waitingSince'), params: { date: '[2026-12-08]' } }])
    expect(missingTexts(['waitsForNone', 'waitsForOtherMemberships', 'joinWaitEnded', 'renewalWaitsAccepted', 'waitReasons.accepted_first', 'joinRefusals.member_accounts_differ'].map(R))).toEqual([])
  })

  it('#1412 mend 1: a renewal that waits for the old acceptance\'s refusal says so', () => {
    const R = (k: string) => `settings.inviteResult.${k}`
    expect(view.rowView({ ...base, state: 'withdrawn', withdrawnAt: '2026-12-08T12:00:00.000Z', revoke: 'done', renewal: true, renewalReason: 'accepted_first' } as any, date).details)
      .toEqual([{ key: R('withdrawnOn'), params: { date: '[2026-12-08]' } }, { key: R('renewalWaitsAccepted') }])
    expect(view.outcomeOfAnswer({ state: 'waiting', targetEmail: 'lena@shop.test', reason: 'accepted_first' }))
      .toEqual({ kind: 'waiting', targetEmail: 'lena@shop.test', reasonKey: R('waitReasons.accepted_first') })
  })

  it('#1412: a withdrawn member\'s invitation says when its renewal waits for lgrai.app', () => {
    const R = (k: string) => `settings.inviteResult.${k}`
    expect(view.rowView({ ...base, state: 'withdrawn', withdrawnAt: '2026-12-08T12:00:00.000Z', revoke: 'owed', renewal: true }, date).details)
      .toEqual([{ key: R('withdrawnOn'), params: { date: '[2026-12-08]' } }, { key: R('revokeOwed') }, { key: R('renewalWaits') }])
    expect(view.outcomeOfAnswer({ state: 'waiting', targetEmail: 'lena@shop.test', reason: 'revoke_first' }))
      .toEqual({ kind: 'waiting', targetEmail: 'lena@shop.test', reasonKey: R('waitReasons.revoke_first') })
    expect(missingTexts(['waitsForOrgs', 'waitsForOthers', 'renewalWaits', 'waitReasons.revoke_first'].map(R))).toEqual([])
  })

  it('knows the reasons the server records: the refusals, and the waits a person can end', () => {
    expect([...view.JOIN_REFUSALS]).toEqual([...JOIN_REFUSALS])
    expect([...view.JOIN_WAITS]).toEqual([...RECORDED_WAITS])
  })

  it('has the words of a join\'s states and lines in the four languages', () => {
    expect(missingTexts([
      ...['joinedOn', 'joinedWithoutRole', 'waitingSince'].map(k => `settings.inviteResult.${k}`),
      ...view.JOIN_REFUSALS.map(r => `settings.inviteResult.joinRefusals.${r}`),
      ...view.JOIN_WAITS.map(r => `settings.inviteResult.joinWaits.${r}`),
    ])).toEqual([])
  })

  it('shows a state it does not know as a general label, never a blank or an error', () => {
    for (const state of ['accepted', 'gone', '', undefined]) {
      expect({ state, shown: view.rowView({ ...base, state }, date) })
        .toEqual({ state, shown: { role: 'r1', by: 'An Admin', stateKey: 'settings.inviteResult.states.other', color: 'grey', details: [], link: null } })
    }
  })

  it('the Invitations page renders the module\'s rows and columns on a linked server', () => {
    const page = source('InvitesView.vue')
    expect(page).toContain('rowView(item, formatDate)')
    expect(page).toContain('LINKED_COLUMNS.map(')
  })

  it('has the words of every column, state and line in the four languages', () => {
    const keys = [
      ...view.LINKED_COLUMNS.map(c => c.titleKey).filter(k => k),
      ...[...view.LISTED_STATES, 'other'].map(s => `settings.inviteResult.states.${s}`),
      ...['expiresOn', 'expiredOn', 'mailWent', 'mailNotWent', 'withdrawnOn', 'revokeOwed', 'copy', 'copied'].map(k => `settings.inviteResult.${k}`),
    ]
    expect(missingTexts(keys)).toEqual([])
  })
})

describe('withdrawing on a linked server (property 6)', () => {
  it('is offered on waiting, not sent, active and expired rows; not on refused or withdrawn ones', () => {
    const states = ['waiting', 'not_sent', 'active', 'expired', 'refused', 'withdrawn', 'accepted', '', undefined]
    expect(states.filter(state => view.canWithdraw({ state }))).toEqual(['waiting', 'not_sent', 'active', 'expired'])
  })

  it('is offered on a join that waits; not on one joined or refused here', () => {
    expect(['joined', 'join_refused', 'join_waiting'].filter(state => view.canWithdraw({ state }))).toEqual(['join_waiting'])
  })

  it('asks first, naming the address', () => {
    expect(view.withdrawQuestion({ id: 'p1', targetEmail: 'a@b.test', state: 'waiting' }))
      .toEqual({ textKey: 'settings.inviteResult.withdrawConfirm', params: { email: 'a@b.test' }, confirmKey: 'settings.inviteResult.withdraw' })
  })

  it('on 200 the row shows its new state from the answer, and the other rows stay as they were', () => {
    const rows = [{ id: 'p1', state: 'waiting' }, { id: 'p2', state: 'active', link: 'https://lgrai.test/invite/c1' }]
    const after = view.withRow(rows, { invite: { id: 'p2', state: 'withdrawn', withdrawnAt: '2026-12-08T12:00:00.000Z', revoke: 'done' } })
    expect(after).toEqual([{ id: 'p1', state: 'waiting' }, { id: 'p2', state: 'withdrawn', withdrawnAt: '2026-12-08T12:00:00.000Z', revoke: 'done' }])
    expect(after[0]).toBe(rows[0])
    expect(rows[1]).toEqual({ id: 'p2', state: 'active', link: 'https://lgrai.test/invite/c1' })
    for (const answer of [{}, null, undefined, { invite: null }, { invite: { state: 'withdrawn' } }]) {
      expect({ answer, after: view.withRow(rows, answer) }).toEqual({ answer, after: rows })
    }
  })

  it('gives each refusal its own words, and any other a general sentence', () => {
    for (const code of ['already_accepted', 'invite_refused', 'inviter_unknown', 'cloud_unreachable', 'not_home', 'clone_alarm', 'rate_limited']) {
      expect(view.withdrawRefusalKey(err({ code, message: 'raw', id: 'p1' }))).toBe(`settings.inviteErrors.${code}`)
    }
    for (const e of [err({ message: 'Invite not found or already revoked' }, 404), err({ code: 'http_502', message: 'raw' }, 502), new Error('network')]) {
      expect(view.withdrawRefusalKey(e)).toBe('settings.inviteResult.withdrawFailed')
    }
  })

  it('the Invitations page asks, shows the answer\'s row on 200, and on a refusal says why and reads the list again', () => {
    const page = source('InvitesView.vue')
    expect(page).toContain('viaCloud && canWithdraw(item)')
    expect(page).toContain('await askConfirm(')
    expect(page).toContain('const data = await inviteStore.revokeInvite(row.id)')
    expect(page).toContain('items.value = withRow(items.value, data)')
    expect(page).toMatch(/showError\(t\(withdrawRefusalKey\(e\)\)\)\s+await fetchItems\(\)/)
    // Without viaCloud, the page's own revoke as before.
    expect(page).toContain('v-else-if="!viaCloud && item.status === \'active\'"')
    const store = readFileSync(join(PACKAGES, 'web', 'src', 'modules', 'portal', 'store', 'invite.store.ts'), 'utf8')
    expect(/async function revokeInvite[\s\S]*?\n {2}\}/.exec(store)?.[0]).toContain('return data')
  })

  it('has its words in the four languages', () => {
    expect(missingTexts(['withdraw', 'withdrawConfirm', 'withdrawFailed'].map(k => `settings.inviteResult.${k}`))).toEqual([])
  })
})

describe('the texts of this stint, in the four languages (property 7)', () => {
  const textAt = (json: Record<string, unknown>, key: string) =>
    key.split('.').reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), json)
  /** Every key under a block of en.json. */
  const keysUnder = (block: string): string[] => {
    const walk = (node: unknown, at: string): string[] =>
      typeof node === 'object' && node !== null ? Object.entries(node).flatMap(([k, v]) => walk(v, `${at}.${k}`)) : [at]
    return walk(textAt(LOCALES[0].json, block), block)
  }
  /**
   * The keys of this stint: the two blocks of the administrator's words, the keys the module and the pages write out,
   * and those the module builds (a code's words, a reason's, a state's, a column's title).
   */
  const stintKeys = (): string[] => {
    const files = ['invite-admin-view.ts', 'LinkedInviteDialog.vue', 'InviteResultDialog.vue', 'UsersView.vue', 'InvitesView.vue']
    const written = files.flatMap(f => [...source(f).matchAll(/'(settings\.invite(?:Errors|Result)\.[A-Za-z_.]*[A-Za-z_])'/g)].map(m => m[1]))
    const built = [
      ...CODES.map(c => `settings.inviteErrors.${c}`),
      ...view.WAIT_REASONS.map(r => `settings.inviteResult.waitReasons.${r}`),
      ...[...view.LISTED_STATES, 'other'].map(s => `settings.inviteResult.states.${s}`),
      ...view.LINKED_COLUMNS.map(c => c.titleKey).filter(k => k),
    ]
    return [...new Set([...keysUnder('settings.inviteErrors'), ...keysUnder('settings.inviteResult'), ...written, ...built])].sort()
  }

  it('finds the keys of every property', () => {
    const keys = stintKeys()
    for (const key of ['settings.inviteErrors.rate_limited', 'settings.inviteErrors.invite_only', 'settings.inviteResult.viaCloud',
      'settings.inviteResult.expiresIn', 'settings.inviteResult.states.other', 'settings.inviteResult.withdrawFailed']) {
      expect(keys).toContain(key)
    }
  })

  it('has each of them in en, bg, de and mk', () => {
    expect(missingTexts(stintKeys())).toEqual([])
  })

  it('gives each the same placeholders in the four languages', () => {
    const holes = (text: unknown) => (typeof text === 'string' ? [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort().join() : '')
    const differing = stintKeys().flatMap(key => LOCALES.slice(1)
      .filter(({ json }) => holes(textAt(json, key)) !== holes(textAt(LOCALES[0].json, key)))
      .map(({ l }) => `${l}: ${key}`))
    expect(differing).toEqual([])
  })
})
