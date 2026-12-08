import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as view from '../../../web/src/modules/portal/views/settings/invite-admin-view'
import { CODES, inviteErrorKey, inviteErrorText } from '../../../web/src/modules/portal/views/settings/invite-errors'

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
