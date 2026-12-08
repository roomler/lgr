import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { expect, type Page } from '@playwright/test'
import { makeNodeStub, nodeEnrollBody, type NodeStub } from '../../../tests/src/helpers/node-stub'

/**
 * The cloud and the shop server the `node` project runs against (FR-20 Part F.3). Both addresses come
 * from the environment, so the specs do not care what stands behind them:
 * `scripts/node-stack.ts` starts the stand-in (two processes behind a TLS front), and a field lane
 * points the same specs at real machines. Empty outside either, and the specs skip.
 *
 * Cells select by exact name (`E2E_ORG_SLUG`, `E2E_HOMED_ORG_SLUG`, `E2E_NODE_NAME`): two orgs, and the
 * one server registered for both at Full.
 *
 * **Where the orgs live, the rule every spec holds to.** The files run in name order on one stack,
 * and a journey may change where an org lives. So no spec counts on another having run: each starts
 * from what the stack hands over (a fresh stack per run, here and on a lane), and a spec that needs
 * its org at one home asserts that first (`homeOf`), so a stack that handed over something else
 * fails there and not three pages later:
 * - `E2E_ORG_SLUG` lives on the cloud, and its admin has no local password. The move's journey
 *   (`node-move-wizard`) moves it to the server in the browser and leaves it there. A spec that needs it on the server and finds
 *   it on the cloud moves it there first through the API (`moveToServer`), as the stack moves the second org. Nothing
 *   moves an org back to the cloud on the stand-in stack (a move back or a promotion needs the server's
 *   mirror, which only a real supervisor sends), so no spec but the move's may need it on the cloud.
 *   Where a supervisor runs (`E2E_NODE_SUPERVISOR`), `node-promote-wizard` promotes the cloud's copy and
 *   leaves the org on the cloud: no spec after it may need the org on the server. The admin's local
 *   password is set by `node-onprem-credentials` and left set: the sign-in on the server needs it, and
 *   only the move's journey, which runs before it, needs it unset.
 * - `E2E_HOMED_ORG_SLUG` lives on the server: the stack moved it there through the API before
 *   Playwright started, with its admin's local password (`E2E_HOMED_LOCAL_PASSWORD`). No spec moves it.
 *   `node-invite` leaves a newcomer a member of it with a local password, and their invitation
 *   Joined: no spec after it counts that org's users or invitations.
 * - `E2E_SPARE_ORG_SLUG` lives on the cloud, and only `node-second-move` reads it: it moves it to the
 *   server, back, and to the server again, and leaves it there. No spec makes it, because a server
 *   joins an org by a request signed with its own key, which only its supervisor holds: a lane hands
 *   it over with the server registered for it at Full. The stand-in stack hands over none.
 * A spec that changes anything else a later one reads (a cut, a registration) puts it back before it
 * ends, in a `finally` or an `afterAll`. ⚠ The cut (`node-promote-wizard`) takes the ONE server offline
 * for both orgs: it links it again in a `finally` and waits until the cloud says it is online, because
 * `node-readonly-mirror`, after it by name, asserts the second org's server online.
 */
export const node = {
  /** The cloud (lgrai.app's part), as a browser reaches it: the project's base URL. */
  cloudUrl: process.env.E2E_NODE_CLOUD_URL || '',
  /**
   * The shop server as a person in the shop opens it: its LAN front, through a till paired with it
   * (the API answers nothing on its LAN without one, FR-20.32). The stand-in stack pairs a till of
   * `E2E_HOMED_ORG_SLUG` and stamps its credential on every request, as the desktop's proxy does.
   */
  masterUrl: process.env.E2E_NODE_MASTER_URL || '',
  /** The org that lives on the cloud when the run starts. */
  orgSlug: process.env.E2E_ORG_SLUG || '',
  /** The server registered for both orgs at Full, by its exact name on the Servers page. */
  nodeName: process.env.E2E_NODE_NAME || '',
  /** The org's admin on the cloud. */
  email: process.env.E2E_NODE_ADMIN_EMAIL || '',
  password: process.env.E2E_NODE_ADMIN_PASSWORD || '',
  /** The org that lives on the server when the run starts, and its admin. */
  homed: {
    orgSlug: process.env.E2E_HOMED_ORG_SLUG || '',
    email: process.env.E2E_HOMED_ADMIN_EMAIL || '',
    /** On the cloud. */
    password: process.env.E2E_HOMED_ADMIN_PASSWORD || '',
    /** On the server: the local password the admin set before the move (FR-20.40). */
    localPassword: process.env.E2E_HOMED_LOCAL_PASSWORD || '',
  },
  /**
   * An org of `node-second-move`'s own and its admin on the cloud, which a lane hands over (the rule
   * above): on the cloud when the run starts, the server registered for it at Full. Unset on the
   * stand-in stack.
   */
  spare: {
    orgSlug: process.env.E2E_SPARE_ORG_SLUG || '',
    email: process.env.E2E_SPARE_ADMIN_EMAIL || '',
    password: process.env.E2E_SPARE_ADMIN_PASSWORD || '',
  },
  /**
   * Set where a real supervisor (`lgr-server`) runs the server: its tunnel and its mirror. The
   * stand-in stack has none, and a journey that needs one skips there.
   */
  supervisor: process.env.E2E_NODE_SUPERVISOR === '1',
  /**
   * Set where the cloud signs "Sign in with LGR" with a key the server trusts. A server verifies the
   * cloud's assertion only with the keys built into it (a test build also with those its lane names,
   * `LGR_TEST_IDP_KEYS`), never with one it learned over a network: the stand-in stack runs both from
   * the source tree, whose cloud holds no such key, so the sign-in's last step skips there.
   */
  idpTrusted: process.env.E2E_NODE_IDP_TRUSTED === '1',
  /**
   * A file that cuts the server off from the cloud while it exists, as a dead line does, and links it
   * again once removed (`cutOff`, `relink`). The stand-in's supervisor watches it and drops its two
   * sockets; a lane makes the same cut on its real line, or leaves this unset and the cut's journey skips.
   */
  cutFile: process.env.E2E_NODE_CUT_FILE || '',
  /**
   * The address of `E2E_HOMED_ORG_SLUG` on the cloud (`https://<label>.<apex>`, no port), as a person
   * away from the shop opens it: the cloud carries it through the server's tunnel, which only a real
   * supervisor holds. Unset on the stand-in stack.
   */
  addressUrl: process.env.E2E_NODE_ADDRESS_URL || '',
  /**
   * The file the stand-in stack writes the cloud's output to as it arrives: where a link the cloud
   * would have mailed is read (`activationLink`). A lane on real machines hands none over.
   */
  cloudLog: process.env.E2E_NODE_CLOUD_LOG || '',
}

/** Why a spec of this project skips: nothing to run against. */
export const NO_STACK = 'no cloud to run against: run packages/e2e/scripts/node-stack.ts, or point E2E_NODE_* at a lane'
/** Why a step on the server's own pages skips: no front for a browser in the shop. */
export const NO_SERVER_FRONT = 'no front of the server for a browser in the shop: E2E_NODE_MASTER_URL'
/** Why a journey that opens a link the cloud mails skips: no mailbox, and no log of the cloud to read it in. */
export const NO_CLOUD_LOG = 'no log of the cloud to read a mailed link in: only the stand-in stack hands one over (E2E_NODE_CLOUD_LOG)'

/**
 * The newest activation link the cloud mailed to `to`, read from its log (`node.cloudLog`): a cloud
 * with no mail key logs the link instead (`auth.service.ts#sendPersonActivationEmail`), one JSON line
 * whose object holds `to` and `activationUrl`. As the link's path and fragment: it names the address
 * the cloud listens on, and a browser opens the cloud on its front.
 */
export async function activationLink(to: string): Promise<string> {
  const newest = () => {
    let link = ''
    for (const line of readFileSync(node.cloudLog, 'utf8').split('\n')) {
      if (!line.includes('"activationUrl"')) continue
      try {
        const entry = JSON.parse(line)
        if (String(entry.to).toLowerCase() !== to.toLowerCase()) continue
        const url = new URL(String(entry.activationUrl))
        link = `${url.pathname}${url.hash}`
      } catch { /* not one JSON object: not a line of the cloud's logger */ }
    }
    return link
  }
  await expect.poll(newest, { message: `the cloud logs an activation link for ${to}`, timeout: 30_000 }).not.toBe('')
  return newest()
}

type Init = { method?: string; body?: unknown; token?: string }

/**
 * A request to the cloud. Native fetch: Playwright's APIRequestContext mis-parses Set-Cookie
 * (`login.ts`). A cloud behind a test CA is trusted through `NODE_EXTRA_CA_CERTS`.
 */
export function cloud(path: string, init: Init = {}) {
  return call(node.cloudUrl, path, init)
}

/** Why the cut's journey skips: nothing to cut the line with. */
export const NO_CUT = 'nothing cuts the server off from the cloud: E2E_NODE_CUT_FILE'

/** A request to the server, on its LAN front (`E2E_NODE_MASTER_URL`), as a browser in the shop sends it. */
export function server(path: string, init: Init = {}) {
  return call(node.masterUrl, path, init)
}

async function call(base: string, path: string, init: Init) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: {
      ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  let json: any = null
  try { json = await res.json() } catch { /* not JSON */ }
  return { status: res.status, json }
}

/** An org and its admin on the cloud: `node` itself, or `node.homed`. */
export type OrgAdmin = { orgSlug: string; email: string; password: string }

/** The org's admin, signed in through the API: a token and the org's id. */
export async function adminSession(org: OrgAdmin = node): Promise<{ token: string; orgId: string }> {
  const r = await cloud('/api/auth/login', { body: { orgSlug: org.orgSlug, username: org.email, password: org.password } })
  expect(r.status, `the org's admin signs in: ${JSON.stringify(r.json).slice(0, 200)}`).toBe(200)
  return { token: String(r.json.token), orgId: String(r.json.org?.id ?? r.json.user?.orgId ?? '') }
}

/** The org's admin, through the cloud's sign-in page, as a person does it. */
export async function cloudSignIn(page: Page, org: OrgAdmin = node) {
  await page.goto('/auth/login', { waitUntil: 'domcontentloaded' })
  await fillSignIn(page, org.email, org.password)
  await page.waitForURL(u => !u.pathname.startsWith('/auth/'), { timeout: 30000 })
}

/** The sign-in page the browser is on, filled and sent: "Sign In", never the "Sign in with LGR" a server offers beside it. */
export async function fillSignIn(page: Page, email: string, password: string) {
  await page.getByRole('textbox', { name: /username/i }).fill(email)
  await page.getByRole('textbox', { name: /password/i }).fill(password)
  await page.getByRole('button', { name: 'Sign In', exact: true }).click()
}

/**
 * "Sign in with LGR" on the server's own sign-in page (FR-20.39), to the cloud's consent page: the
 * server sends the browser to the cloud, which has the person sign in there first and then comes back
 * to the page that asks them. Ends on that page, as the person meets it. `from` is where the person
 * opens the server: its LAN front, or the org's address through the tunnel.
 */
export async function serverToCloudConsent(page: Page, org: OrgAdmin, from = node.masterUrl) {
  const cloudOrigin = new URL(node.cloudUrl).origin
  await page.goto(`${from}/auth/login`, { waitUntil: 'domcontentloaded' })
  const button = page.locator('[data-test="sign-in-with-lgr"]')
  await expect(button, 'a linked server offers Sign in with LGR').toHaveText('Sign in with LGR', { timeout: 15_000 })
  await button.click()
  await page.waitForURL(u => u.origin === cloudOrigin && u.pathname === '/auth/login', { timeout: 30_000 })
  await fillSignIn(page, org.email, org.password)
  await page.waitForURL(u => u.origin === cloudOrigin && u.pathname === '/idp/authorize', { timeout: 30_000 })
}

/**
 * Where the cloud says the org lives (`GET /org/:id/home`, what the banner above every page reads):
 * `here` on the cloud, or `master` with the server's id and name; `moving` while a move is under way.
 */
export async function homeOf(session: { token: string; orgId: string }): Promise<{
  home: 'here' | 'master' | 'global'
  state: string
  moving: boolean
  server?: { id: string; name: string }
  online?: boolean
  asOf?: string | null
  /** Legal numbering waits for the site's last numbers (a promotion leaves it so, FR-20.81). */
  seriesFrozen?: { since: string }
}> {
  const r = await cloud(`/api/org/${session.orgId}/home`, { token: session.token })
  expect(r.status, `the cloud says where the org lives: ${JSON.stringify(r.json).slice(0, 200)}`).toBe(200)
  return r.json
}

/**
 * The server cut off from the cloud (`E2E_NODE_CUT_FILE`), until `relink`. Resolves once the cloud
 * says the server is offline for `watch`, an org that lives there. ⚠ One server holds both orgs: the
 * cut takes the other's offline too, so whoever cuts puts the link back in a `finally`.
 */
export async function cutOff(watch: { token: string; orgId: string }) {
  writeFileSync(node.cutFile, `cut at ${new Date().toISOString()}\n`)
  await expect.poll(async () => (await homeOf(watch)).online, {
    message: 'the cloud sees the server offline', timeout: 60_000, intervals: [1_000],
  }).toBe(false)
}

/** The link back, and the cloud seeing the server online again for `watch`, an org that lives there. */
export async function relink(watch: { token: string; orgId: string }) {
  rmSync(node.cutFile, { force: true })
  await expect.poll(async () => (await homeOf(watch)).online, {
    message: 'the cloud sees the server online again', timeout: 90_000, intervals: [1_000],
  }).toBe(true)
}

/** The id of the server the project is pointed at (`E2E_NODE_NAME`), as the org's Servers page lists it. */
export async function serverId(session: { token: string; orgId: string }): Promise<string> {
  const r = await cloud(`/api/org/${session.orgId}/nodes`, { token: session.token })
  expect(r.status, `the org's servers are listed: ${JSON.stringify(r.json).slice(0, 200)}`).toBe(200)
  const ours = (r.json?.nodes ?? []).filter((n: any) => n.name === node.nodeName)
  expect(ours, `one server named ${node.nodeName} is registered for the org`).toHaveLength(1)
  return String(ours[0].id)
}

/**
 * The org moved to the server through the API, for a spec that needs it there and finds it on the
 * cloud (the state rule above): as the stack moves the second org and the Servers page moves the first
 * (FR-20.79). Its checks until they pass, the people without a local password let go without one as
 * the person ticks them; the move, until it is done; then the cloud says the org lives on the server,
 * online again (the change of home closes the server's bulk socket, and the supervisor reopens it).
 */
export async function moveToServer(session: { token: string; orgId: string }) {
  const nodeId = await serverId(session)
  const moves = `/api/org/${session.orgId}/moves`
  let allowMissing: string[] = []
  await expect.poll(async () => {
    const r = await cloud(`${moves}/preflight`, { token: session.token, body: { nodeId, allowMissing } })
    allowMissing = (r.json?.missingCredentials ?? []).map((m: any) => String(m.identityId))
    return r.json?.ok === true ? 'ok' : JSON.stringify((r.json?.checks ?? []).filter((c: any) => !c.ok))
  }, { message: 'the move checks pass', timeout: 90_000, intervals: [1_000] }).toBe('ok')
  const started = await cloud(`${moves}/`, { token: session.token, body: { nodeId, allowMissing } })
  expect(started.status, `the move starts: ${JSON.stringify(started.json).slice(0, 300)}`).toBe(200)
  await expect.poll(async () => (await cloud(`${moves}/current`, { token: session.token })).json?.move?.state, {
    message: 'the move ends', timeout: 180_000, intervals: [2_000],
  }).toMatch(/^(done|aborted)$/)
  const move = (await cloud(`${moves}/current`, { token: session.token })).json?.move
  expect(move?.state, `the move ended: ${JSON.stringify(move).slice(0, 300)}`).toBe('done')
  await expect.poll(async () => {
    const h = await homeOf(session)
    return `${h.home} ${h.server?.id} ${h.state} ${h.online}`
  }, { message: 'the cloud says the org lives on the server, online', timeout: 30_000, intervals: [1_000] }).toBe(`master ${nodeId} active true`)
}

/**
 * A shop server of its own for a spec, as `lgr-server register` makes one: an id, a key, and the
 * registration it sends with the code a person read off the Servers page. Never the server the
 * project is pointed at: what a spec registers or removes, it registers or removes for itself.
 */
export function spareServer(name: string): NodeStub & { name: string } {
  return Object.assign(makeNodeStub(), { name })
}

/** The server's setup, given a code: `POST /api/node/v1/enroll` with a proof signed by its key. */
export function registerWithCode(server: NodeStub & { name: string }, code: string, linkLevel: 'control' | 'full') {
  return cloud('/api/node/v1/enroll', {
    body: nodeEnrollBody(server, `${node.cloudUrl}/api/node/v1/enroll`, { code, name: server.name, linkLevel }),
  })
}

/** What the server's supervisor asks every few minutes: a node token for an assertion by its key. */
export function serverToken(server: NodeStub) {
  return cloud('/api/node/v1/token', {
    body: { assertion: server.assertion({ sub: server.nodeId, audience: `${node.cloudUrl}/api/node/v1/token` }) },
  })
}
