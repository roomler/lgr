import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ADD_REFUSAL_KEYS, addBody, addRefusalOf, addedKey } from '../../../web/src/modules/portal/views/settings/add-member-view'

/**
 * Owner, 2026-12-13: the Users page's invitation dialog adds at once someone who already works with the administrator
 * in another organization (`POST /org/:orgId/user/add-existing`). What the dialog says is decided in
 * `add-member-view.ts`, and held here: every code the add answers has words in the four languages, and the one answer
 * for "no one we can add" offers the invitation.
 */

const PACKAGES = join(import.meta.dir, '..', '..', '..')
const read = (...parts: string[]) => readFileSync(join(PACKAGES, ...parts), 'utf8')

const LOCALES = ['en', 'bg', 'de', 'mk'].map(l => ({ l, json: JSON.parse(read('ui-shared', 'src', 'locales', `${l}.json`)) as Record<string, unknown> }))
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

/** The part of a source between two markers. */
function slice(text: string, from: string, to: string): string {
  const start = text.indexOf(from)
  expect(start).toBeGreaterThanOrEqual(0)
  return text.slice(start, text.indexOf(to, start))
}
const codesIn = (text: string) => [...text.matchAll(/IdentityError\('([a-z_]+)'\)|code: '([a-z_]+)'/g)].map(m => m[1] ?? m[2])

/** The codes the add can answer: its service, its route, and FR-27.8's refusals of a role (`role.service`). */
function addCodes(): string[] {
  const service = slice(read('services', 'src', 'biz', 'identity', 'account.service.ts'), 'export async function addExistingMember', 'const SLUG')
  const route = slice(read('api', 'src', 'controllers', 'user.controller.ts'), "'/add-existing'", ".get('/:userId'")
  const role = read('services', 'src', 'biz', 'access', 'role.service.ts')
  const reach = [...slice(role, 'function assertWithin', 'const capsOf').matchAll(/refuse\(\d+, '([a-z_]+)'/g), ...slice(role, 'async function roleInOrg', 'const isAdministratorRole').matchAll(/refuse\(\d+, '([a-z_]+)'/g)].map(m => m[1])
  return [...new Set([...codesIn(service), ...codesIn(route), ...reach])].sort()
}

const err = (data: Record<string, unknown> | undefined, status = 422) => ({ response: data ? { status, data } : undefined })
const keyOf = (key: string) => `<${key}>`

describe('the add in the invitation dialog', () => {
  it('has words for every code the add answers, in the four languages', () => {
    const codes = addCodes()
    expect(codes).toEqual(expect.arrayContaining(['already_member', 'administrator_only', 'beyond_your_role', 'invalid_email', 'invite_instead', 'invite_only', 'org_home_elsewhere']))
    expect(codes.filter(c => !(c in ADD_REFUSAL_KEYS))).toEqual([])
    expect(missingTexts(Object.values(ADD_REFUSAL_KEYS))).toEqual([])
    expect(missingTexts(['settings.addPerson.add', 'settings.addPerson.hint', 'settings.addPerson.added', 'settings.addPerson.reactivated', 'settings.inviteInstead'])).toEqual([])
  })

  it('offers the invitation for the one answer "no one we can add", and only for it', () => {
    expect(addRefusalOf(err({ code: 'invite_instead', message: 'raw' }), keyOf)).toEqual({ text: '<settings.addPerson.errors.invite_instead>', offerInvite: true })
    for (const code of Object.keys(ADD_REFUSAL_KEYS).filter(c => c !== 'invite_instead')) {
      expect(addRefusalOf(err({ code, message: 'raw' }), keyOf)).toEqual({ text: `<${ADD_REFUSAL_KEYS[code]}>`, offerInvite: false })
    }
    // A code the dialog has no words for keeps the server's sentence; nothing at all, a general one.
    expect(addRefusalOf(err({ code: 'last_administrator', message: 'raw' }, 409), keyOf)).toEqual({ text: 'raw', offerInvite: false })
    expect(addRefusalOf(err(undefined), keyOf)).toEqual({ text: '<common.operationFailed>', offerInvite: false })
    expect(addRefusalOf(null, keyOf)).toEqual({ text: '<common.operationFailed>', offerInvite: false })
  })

  it('sends the address trimmed, and the role only when one is chosen', () => {
    expect(addBody('  a@b.test ', 'r1')).toEqual({ email: 'a@b.test', roleId: 'r1' })
    expect(addBody('a@b.test', '')).toEqual({ email: 'a@b.test' })
    expect(addBody('a@b.test', null)).toEqual({ email: 'a@b.test' })
  })

  it('says added, or switched on again', () => {
    expect(addedKey({ reactivated: true })).toBe('settings.addPerson.reactivated')
    for (const answer of [{ reactivated: false }, {}, null, undefined]) expect(addedKey(answer)).toBe('settings.addPerson.added')
    // #1411 mend 5 (N2): an unproven address was mailed an invitation, not added.
    expect(addedKey({ invited: true })).toBe('settings.addPerson.invitedToConfirm')
  })

  it('the Users page posts the add from the invitation dialog, and refreshes its list', () => {
    const page = read('web', 'src', 'modules', 'portal', 'views', 'settings', 'UsersView.vue')
    const dialog = slice(page, '<v-dialog v-model="inviteDialog"', '</v-dialog>')
    expect(dialog).toContain('data-testid="add-person"')
    expect(dialog).toContain('data-testid="add-person-invite"')
    const add = slice(page, 'async function addPerson', 'async function sendInvite')
    expect(add).toContain('/user/add-existing')
    expect(add).toContain('await fetchItems()')
  })
})
