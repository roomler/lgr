import { test, expect } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { lan, master } from './helpers/master'

/**
 * FR-20.41: a master that is not linked to lgrai.app manages its people itself
 * (`scripts/master-stack.ts` starts one, air-gapped).
 *
 * Its administrator makes a person, changes their name, their address and their password, through
 * the routes the Users page calls (`web/src/modules/portal/store/settings.store.ts`), and the person
 * signs in on the master's sign-in page with what they were given; a reset of that address is the
 * master's own to send. On a LINKED master the same edits answer 409 `edit_on_lgrai` and name lgrai.app
 * (`manageOn`): that half is `tests/src/integration/linked-master-people.flow.test.ts` and the field
 * lane. Last, the person is removed the way the product removes one (deactivated, the record kept),
 * so the other specs and a second run find the master's people as they were.
 *
 * ⚠ Never the administrator's own name, address or password: every other spec signs in with them.
 */
test.skip(!master.url, 'no master to run against: run packages/e2e/scripts/master-stack.ts')
// ⚠ Serial: each test works on the person the one before made. After a failure the rest are skipped
// rather than run against a person who is not there, and afterAll removes the person either way.
test.describe.configure({ mode: 'serial' })

/** What this file makes starts with this, so a later run can tell it is gone. */
const PREFIX = 'e2e-people-'
type Answer = { status: number; json: any }

let admin = ''
let activeBefore: string[] = []
let person = { id: '', identityId: '', username: '', email: '', password: '' }
let personToken = ''
let removed = false
const answers = new Map<string, Answer>()

const users = () => `/api/org/${master.orgId}/user`
const idOf = (u: any) => String(u?._id ?? u?.id ?? '')

async function listed(query = '') {
  const r = await lan(`${users()}${query}`, { token: admin })
  expect(r.status, JSON.stringify(r.json)).toBe(200)
  return (r.json?.users ?? []) as any[]
}

/**
 * Step 6, applied to every answer as it comes back, before anything else reads it: not the refusal
 * of a LINKED master, 409 `edit_on_lgrai`. Its source is `applyAdminIdentityEdit` in
 * `services/src/biz/identity/identity.service.ts` for an edit, and the reset routes of
 * `api/src/controllers/auth.controller.ts` for a reset.
 */
function notRefused(what: string, r: Answer) {
  expect(r.json?.code, `${what} was refused as a linked master refuses it: ${JSON.stringify(r.json)}`).not.toBe('edit_on_lgrai')
  expect(r.status, `${what}: ${JSON.stringify(r.json)}`).not.toBe(409)
}

/** An administrator's edit of the person, through the route the Users page saves with, then read back. */
async function edit(what: string, body: Record<string, unknown>) {
  const r = await lan(`${users()}/${person.id}`, { method: 'PUT', token: admin, body })
  answers.set(what, r)
  notRefused(what, r)
  expect(r.status, `${what}: ${JSON.stringify(r.json)}`).toBe(200)
  const back = await lan(`${users()}/${person.id}`, { token: admin })
  expect(back.status, JSON.stringify(back.json)).toBe(200)
  return back.json?.user
}

test.beforeAll(async () => {
  const signedIn = await lan('/api/auth/login', { body: { username: master.email, password: master.password } })
  expect(signedIn.status, JSON.stringify(signedIn.json)).toBe(200)
  admin = String(signedIn.json?.token || '')
  const active = await listed()
  activeBefore = active.map(idOf).sort()
  // A second run finds nothing an earlier one made still active: the removal below held.
  expect(active.map(u => String(u.username)).filter(n => n.startsWith(PREFIX)), 'a person an earlier run made is still active').toEqual([])
  const stamp = `${Date.now().toString(36)}${randomBytes(2).toString('hex')}`
  person = { id: '', identityId: '', username: `${PREFIX}${stamp}`, email: `${PREFIX}${stamp}@lgr.invalid`, password: '' }
  personToken = ''
  removed = false
  answers.clear()
})

test.afterAll(async () => {
  // Whatever happened above, nothing this file made stays active on the master.
  if (person.id && !removed) await lan(`${users()}/${person.id}`, { method: 'DELETE', token: admin })
})

test.describe('a master that is not linked manages its people itself', () => {
  test('the administrator makes a person of the master\'s own', async () => {
    const r = await lan(users(), {
      token: admin,
      body: {
        username: person.username, email: person.email, password: `first-${randomBytes(8).toString('hex')}`,
        firstName: 'Shop', lastName: 'Clerk',
      },
    })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    person.id = idOf(r.json?.user)
    expect(person.id).toMatch(/^[0-9a-f]{24}$/)
    expect(r.json.user).toMatchObject({ username: person.username, email: person.email, isActive: true })
    // A person, not a bare membership: the edits below reach their identity, where a linked master refuses them.
    person.identityId = String(r.json.user.identityId || '')
    expect(person.identityId, 'the membership names its person').toMatch(/^[0-9a-f]{24}$/)
  })

  test('the administrator changes the person\'s name, and it reads back', async () => {
    const back = await edit('the name edit', { firstName: 'Senior', lastName: 'Cashier' })
    expect(back).toMatchObject({ firstName: 'Senior', lastName: 'Cashier' })
  })

  test('the administrator changes the person\'s address, and it reads back', async () => {
    const moved = person.email.replace('@', '-moved@')
    const back = await edit('the address edit', { email: moved })
    expect(back?.email).toBe(moved)
    person.email = moved
  })

  test('the administrator sets the person\'s password, and the person signs in with it on the master', async ({ page }) => {
    person.password = `set-${randomBytes(8).toString('hex')}`
    await edit('the password edit', { password: person.password })

    // Through the master's sign-in page, as a person at the till does it (`masterSignIn`), with the
    // address and the password the administrator gave them.
    await page.goto('/auth/login', { waitUntil: 'domcontentloaded' })
    await page.getByRole('textbox', { name: /username/i }).fill(person.email)
    await page.getByRole('textbox', { name: /password/i }).fill(person.password)
    await page.getByRole('button', { name: /sign in/i }).click()
    await page.waitForURL(u => !u.pathname.startsWith('/auth/'), { timeout: 30000 })

    const me = await page.evaluate(async () => {
      const token = sessionStorage.getItem('lgr_token') || localStorage.getItem('lgr_token') || ''
      const res = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
      return { token, status: res.status, body: await res.json().catch(() => null) }
    })
    expect(me.status, JSON.stringify(me.body)).toBe(200)
    expect(me.body?.user).toMatchObject({ id: person.id, email: person.email, orgId: master.orgId })
    // The person's own record carries the edits, with the password as the administrator's: the
    // record a linked master leaves to lgrai.app (`manageOn`), and the master names none.
    expect(me.body?.identity).toMatchObject({
      id: person.identityId, email: person.email, firstName: 'Senior', lastName: 'Cashier', passwordSetBy: 'admin', manageOn: null,
    })
    personToken = me.token
  })

  test('a reset of the person\'s address is the master\'s own to send, not refused for lgrai.app', async () => {
    // An unlinked master answers 200 with one sentence for every address (`/password/forgot` in
    // api/src/controllers/auth.controller.ts): it sends the link from here (`requestPasswordReset`),
    // limited per address and per IP, and the answer never says whether the address has an account.
    // A linked master answers 409 `edit_on_lgrai` with `manageOn` before it looks at the address: a
    // person's password is reset on lgrai.app there.
    const r = await lan('/api/auth/password/forgot', { body: { email: person.email } })
    answers.set('the reset request', r)
    notRefused('the reset request', r)
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json).not.toHaveProperty('manageOn')
    expect(String(r.json?.message)).toMatch(/link/i)
  })

  test('none of it was refused for lgrai.app, and the master names no lgrai.app to manage its people on', async () => {
    // Step 6: every answer above, together. All four came back, and not one is the linked refusal.
    expect([...answers.keys()].sort()).toEqual(['the address edit', 'the name edit', 'the password edit', 'the reset request'])
    for (const [what, r] of answers) notRefused(what, r)
    // The master's own word on where a person is managed: lgrai.app's address on a linked master.
    const me = await lan('/api/auth/me', { token: admin })
    expect(me.status, JSON.stringify(me.json)).toBe(200)
    expect(me.json?.identity?.manageOn).toBeNull()
  })

  test('removing the person leaves the master\'s people as they were', async () => {
    const r = await lan(`${users()}/${person.id}`, { method: 'DELETE', token: admin })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    removed = true
    // Deactivated, the way the product removes a person: the record stays, among the deactivated.
    const all = await listed('?includeDeactivated=true')
    expect(all.find(u => idOf(u) === person.id)).toMatchObject({ isActive: false })
    expect((await listed()).map(idOf).sort()).toEqual(activeBefore)
    // And the session the person held ends with it.
    const me = await lan('/api/auth/me', { token: personToken })
    expect(me.status, JSON.stringify(me.json)).toBe(401)
  })
})
