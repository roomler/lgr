import { expect, type Page } from '@playwright/test'
import { makeNodeStub, nodeEnrollBody, type NodeStub } from '../../../tests/src/helpers/node-stub'

/**
 * The cloud and the shop server the `node` project runs against (FR-20 Part F.3). Both addresses come
 * from the environment, so the specs do not care what stands behind them:
 * `scripts/node-stack.ts` starts the stand-in (two processes behind a TLS front), and a field lane
 * points the same specs at real machines. Empty outside either, and the specs skip.
 *
 * Cells select by exact name (`E2E_ORG_SLUG`, `E2E_NODE_NAME`): the org on the cloud, and the server
 * registered for it at Full.
 */
export const node = {
  /** The cloud (lgrai.app's part), as a browser reaches it: the project's base URL. */
  cloudUrl: process.env.E2E_NODE_CLOUD_URL || '',
  /** The shop server as a till on its LAN reaches it. */
  masterUrl: process.env.E2E_NODE_MASTER_URL || '',
  orgSlug: process.env.E2E_ORG_SLUG || '',
  /** The server registered for the org at Full, by its exact name on the Servers page. */
  nodeName: process.env.E2E_NODE_NAME || '',
  /** The org's admin on the cloud. */
  email: process.env.E2E_NODE_ADMIN_EMAIL || '',
  password: process.env.E2E_NODE_ADMIN_PASSWORD || '',
  /**
   * Set where a real supervisor (`lgr-server`) runs the server: its tunnel and its mirror. The
   * stand-in stack has none, and a journey that needs one skips there.
   */
  supervisor: process.env.E2E_NODE_SUPERVISOR === '1',
}

/** Why a spec of this project skips: nothing to run against. */
export const NO_STACK = 'no cloud to run against: run packages/e2e/scripts/node-stack.ts, or point E2E_NODE_* at a lane'

type Init = { method?: string; body?: unknown; token?: string }

/**
 * A request to the cloud. Native fetch: Playwright's APIRequestContext mis-parses Set-Cookie
 * (`login.ts`). A cloud behind a test CA is trusted through `NODE_EXTRA_CA_CERTS`.
 */
export async function cloud(path: string, init: Init = {}) {
  const res = await fetch(`${node.cloudUrl}${path}`, {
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

/** The org's admin, signed in through the API: a token and the org's id. */
export async function adminSession(): Promise<{ token: string; orgId: string }> {
  const r = await cloud('/api/auth/login', { body: { orgSlug: node.orgSlug, username: node.email, password: node.password } })
  expect(r.status, `the org's admin signs in: ${JSON.stringify(r.json).slice(0, 200)}`).toBe(200)
  return { token: String(r.json.token), orgId: String(r.json.org?.id ?? r.json.user?.orgId ?? '') }
}

/** The org's admin, through the cloud's sign-in page, as a person does it. */
export async function cloudSignIn(page: Page) {
  await page.goto('/auth/login', { waitUntil: 'domcontentloaded' })
  await page.getByRole('textbox', { name: /username/i }).fill(node.email)
  await page.getByRole('textbox', { name: /password/i }).fill(node.password)
  await page.getByRole('button', { name: /sign in/i }).click()
  await page.waitForURL(u => !u.pathname.startsWith('/auth/'), { timeout: 30000 })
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
