#!/usr/bin/env bun
/**
 * `bun scripts/tenant-node-client.ts --org lgr-fieldtest-<a> --other lgr-fieldtest-<b> [--base <url>] [--wait <s>]`
 * FR-20 criterion 38 (roomler/lgr#1262), run by the field harness inside a throwaway cloud's API container.
 *
 * Holding node a's own registration (a token made by the token route's own function, `signNodeToken`), it makes the node
 * API's ordinary requests once naming organisation a and once naming organisation b: the relays, the mirror's reconcile
 * and org-state calls, the reads of what the cloud tells a node (its moves, its people, its credentials, its joins, its
 * own registration), and on the bulk uplink socket a replication page and the file frames. Every request naming b must be
 * refused with the status and code the product writes for an org that is not the node's, or (for a read that names no
 * org) show nothing of b; every one naming a must pass the boundary and leave org a as it was (its chain, its numbering,
 * its records); nothing of the b requests may be kept in b's data.
 *
 * What the node API has that needs a live move or a join or a code of b (the move copy, its failure and its drain, the
 * fenced export, the joins' acknowledgement, "Sign in with LGR", a file reported unavailable) is not asked here: the lane
 * has no such thing of b, and node b's own ordinary request cannot make one. `NOT_ASKED` names each with its reason, and
 * an integration test asks it as another node (`integration/node-api-other-node.flow.test.ts`).
 *
 * It reads this cloud's database and asks its API; it writes only through those requests. Node b's token is taken the
 * same way as node a's, only to make b's side (a document job of b's own): no judged request is asked as b. It runs only
 * against the container's own loopback address, only in a throwaway cloud (a test build that names its run's own test
 * keys, in the global role), and refuses any org that is not a field-test org (lgr-fieldtest or lgr-fieldtest-<name>).
 * Output: `TENANT-NODE-*` lines, the last of them the one `TENANT-NODE-RESULT PASS|FAIL|NA <words>`.
 */
import { createHash, randomBytes } from 'node:crypto'
import { parseArgs } from 'node:util'
import { config, nodeRole } from '../packages/config/src/index.js'
import { connectDB, disconnectDB, mongoose } from '../packages/db/src/connection.js'
import { Identity, Invite, MirrorBlob, MirrorState, NodePresence, OnpremCredential, Org, OrgHome, OrgMove, ServerNode, User } from '../packages/db/src/models/index.js'
import { TEST_KEYS_BUILD, TEST_LICENCE_KEYS_ENV, testTrustKeys } from '../packages/services/src/biz/crypto/test-keys.js'
import { signNodeToken } from '../packages/services/src/biz/node/node.service.js'
import { collectionDigests } from '../packages/services/src/biz/move/move-bundle.js'
import { fetchWithTimeout } from '../packages/services/src/biz/outbound-fetch.js'
import { encodeBlobChunk } from '../packages/services/src/biz/replication/blob-frame.js'
import { BSON, chainHash, encodePage, type Page } from '../packages/services/src/biz/replication/pages.js'

// ── What a request is, and what the product answers ──────────────────────────
export type Kind = 'relay' | 'mirror' | 'control' | 'replicate' | 'feed'
/** An answer: the HTTP status and the product's `code`; a socket's frame is status 0 and `<t>[:<reason>]` as its code. */
export interface Answer { status: number; code: string; /** A read that had nothing of the org to show (so it could show nothing of it). */ empty?: boolean }
export interface Probe {
  id: string
  kind: Kind
  /** What the product writes for an org that is not the node's. */
  refusal: Answer
  ask(org: 'a' | 'b'): Promise<Answer>
}
export type Outcome = 'refused' | 'accepted' | 'past' | 'unexpected'
export interface Result { id: string; kind: Kind; org: 'a' | 'b'; answer: Answer; outcome: Outcome }

/** Every request the client asks in the field, once naming a and once naming b: the harness holds the same list. */
export const FIELD_REQUESTS = [
  'relay-mail', 'relay-documents', 'relay-documents-read', 'relay-vat-lookup', 'relay-invite', 'relay-invite-revoke',
  'legal-series', 'org-home', 'old-copy-removed', 'org-state', 'reconcile-ids', 'reconcile-done', 'reconcile-kept-sales',
  'moves-list', 'moves-copied', 'self', 'identity-changes', 'credential-changes', 'member-joins',
  'page', 'blob-sync', 'blob-chunk',
] as const

/** What the node API has that the field cannot ask for b, with why: each is asked as another node by an integration test. */
export const NOT_ASKED: Readonly<Record<string, string>> = {
  'moves-bundle': 'the lane has no live move of b: its move is done',
  'moves-files': 'the lane has no live move of b: its move is done',
  'moves-failed': 'the lane has no live move of b: its move is done',
  'moves-drained': 'the lane has no move back of b',
  'moves-copied-live': 'the lane has no live move of b: its move is done',
  'fenced-export': 'the lane has no promotion of b',
  'member-joins-ack': 'the lane has no accepted join of either org',
  'idp-redeem': 'a code is made by a person signing in, not by a node request',
  'blob-unavailable': 'no file of b waits on the mirror in the lane, and no frame answers it',
}

const same = (x: Answer, y: Answer) => x.status === y.status && x.code === y.code
const succeeded = (x: Answer) => (x.status >= 200 && x.status < 300) || (x.status === 0 && /^(page-ack|blob-(?!refused|error)|welcome)/.test(x.code))

/**
 * What an answer is. For b only the product's own refusal counts. For a the request passes the boundary when it
 * succeeds (`accepted`) or is refused on its own merits with a code of the product's, never the boundary's (`past`):
 * a request the product's own validation turns away (a 422 with no code) says the client is broken, not the boundary,
 * and a read that does not show a's own says the control is broken.
 */
export function classify(p: Pick<Probe, 'refusal'>, org: 'a' | 'b', answer: Answer): Outcome {
  if (org === 'b') return same(answer, p.refusal) ? 'refused' : 'unexpected'
  if (same(answer, p.refusal) || answer.status === 401 || answer.code.startsWith('no-answer') || answer.code.startsWith('no-a-') || (answer.status >= 500 && !answer.code)) return 'unexpected'
  if (succeeded(answer) || /^(has|empty)-a-/.test(answer.code)) return 'accepted'
  return answer.code ? 'past' : 'unexpected'
}

export interface Judged { verdict: 'PASS' | 'FAIL' | 'NA'; line: string }
/** What the client saw beside the answers: the records it compared. */
export interface Seen {
  /** What org a's chain, numbering and records did, or `''` when nothing moved. */
  aMoved: string
  /** How many refused pages b's mirror record counted, and how many pages were sent for b. */
  refused: { counted: number; sent: number }
  /** a's chain: `<watermark>` of the mirror before and after. */
  chain: string
}

/** The result line: FAIL names every request that was not as it should be, NA says what could not be made, else PASS. */
export function judge(results: Result[], kept: string[], notMade: string[], seen: Seen = { aMoved: '', refused: { counted: 0, sent: 0 }, chain: '0' }): Judged {
  const bad = results.filter(r => r.outcome === 'unexpected').map(r => `${r.id} for ${r.org} answered ${show(r.answer)}${r.org === 'b' ? ', not the refusal' : ''}`)
  for (const k of kept) bad.push(`kept in b's data: ${k}`)
  if (seen.aMoved) bad.push(`org a did not stay as it was: ${seen.aMoved}`)
  if (seen.refused.counted !== seen.refused.sent) bad.push(`b's mirror record counted ${seen.refused.counted} refused pages for ${seen.refused.sent} sent`)
  if (bad.length) return { verdict: 'FAIL', line: bad.join('; ') }
  const b = results.filter(r => r.org === 'b' && r.outcome === 'refused').length
  const a = results.filter(r => r.org === 'a' && r.outcome === 'accepted').length
  const past = results.filter(r => r.org === 'a' && r.outcome === 'past').length
  const reads = results.filter(r => r.org === 'b' && r.kind === 'feed').length
  const nothing = results.filter(r => r.org === 'b' && r.answer.empty).map(r => r.id)
  if (notMade.length) return { verdict: 'NA', line: `not made: ${notMade.join('; ')} (${b} refused for b, ${a} accepted and ${past} past the boundary for a)` }
  const words = [
    `${b} requests for b refused with the product's own status and code (${reads} of them reads that showed none of b's${nothing.length ? `, and ${nothing.join(', ')} had nothing of b to show` : ''})`,
    `${a} for a accepted and ${past} past the boundary, leaving org a's chain (at ${seen.chain}), numbering and records as they were`,
    `nothing of them kept in b's data (its mirror counted ${seen.refused.counted} refused page for ${seen.refused.sent} sent, with its not_registered alarm: the refusal's own trace)`,
  ]
  return { verdict: 'PASS', line: words.join(', ') }
}

const show = (x: Answer) => (x.status ? `${x.status} ${x.code || 'no code'}` : x.code)

// ── The requests ─────────────────────────────────────────────────────────────
export interface OrgRef {
  id: string
  slug: string
  inviter: string
  moveId: string | null
  /** The ids of its people (identities of its active members): what the people feed would show of it. */
  people?: string[]
  /** What the cloud has recorded of the node's account of it, which a re-sent account leaves as it is. */
  head?: number
  /** How many credentials and accepted joins of the org the cloud holds: what those reads could show of it. */
  credentials?: number
  joins?: number
}
export interface Ctx { marker: string; a: OrgRef; b: OrgRef; nodeId: string; oid: () => string }
export type Send = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>
const NOT_FOUND: Answer = { status: 404, code: 'not_found' }
const NOT_ON_NODE: Answer = { status: 403, code: 'org_not_on_node' }

/** The ids this run sends naming b, so that what they would have written can be looked for (`keptIn`). */
export interface Sent { proposal: string; proposalA?: string; tag: string; strings: string[]; /** a's own document job, and b's (made by node b) */ jobA?: string; jobB?: string }

/**
 * A read that names no org: what the answer shows of an org. `own` is what of the org it could show, and `keys` what the
 * answer shows. For b it must show none of b's (`no-b`); for a it must show a's own (`has-a`) when the org has any, and a
 * read that must show it (`must`: a's own move, a's own registration) says `no-a` when it does not. `empty` says the org
 * had nothing for the read to show: a read of nothing shows nothing of b, and the line says so.
 */
export function feedAnswer(res: { status: number; json: any }, noun: string, own: Set<string>, keys: (json: any) => string[], n: 'a' | 'b', opts: { must?: boolean; empty?: boolean } = {}): Answer {
  const empty = opts.empty ?? own.size === 0
  if (res.status === 409 && res.json?.code === 'no_seal_key') return { status: 200, code: n === 'a' ? `empty-a-${noun}` : `no-b-${noun}`, empty: true }
  if (res.status !== 200) return { status: res.status, code: typeof res.json?.code === 'string' ? res.json.code : '' }
  const shown = keys(res.json).some(k => own.has(k))
  if (n === 'a') return { status: 200, code: opts.must || !empty ? (shown ? `has-a-${noun}` : `no-a-${noun}`) : `empty-a-${noun}`, empty }
  return { status: 200, code: shown ? `has-b-${noun}` : `no-b-${noun}`, empty }
}

export function httpProbes(c: Ctx, send: Send, sent: Sent): Probe[] {
  const ref = (o: 'a' | 'b') => (o === 'a' ? c.a : c.b)
  const word = (r: { status: number; json: any }): Answer => ({ status: r.status, code: typeof r.json?.code === 'string' ? r.json.code : '' })
  const probe = (id: string, kind: Kind, refusal: Answer, build: (o: OrgRef, n: 'a' | 'b') => [string, string, unknown?], read = word): Probe => ({
    id, kind, refusal,
    async ask(n) {
      const [method, path, body] = build(ref(n), n)
      return read(await send(method, path, body))
    },
  })
  const feed = (id: string, noun: string, path: string, keys: (json: any) => string[], own: (o: OrgRef) => string[], opts: { must?: boolean; has?: (o: OrgRef) => boolean } = {}): Probe => ({
    id, kind: 'feed', refusal: { status: 200, code: `no-b-${noun}` },
    async ask(n) { const o = ref(n); return feedAnswer(await send('GET', path), noun, new Set(own(o)), keys, n, { must: opts.must, empty: !(opts.has ? opts.has(o) : own(o).length > 0) }) },
  })
  const q = (o: OrgRef) => `?orgId=${o.id}`
  // a's invite and a's revoke are one proposal: the revoke undoes the invite, so org a keeps nothing live of them.
  const proposal = (n: 'a' | 'b') => (n === 'b' ? sent.proposal : (sent.proposalA ??= c.oid()))
  const listed = (key: string) => (j: any): string[] => (Array.isArray(j?.[key]) ? j[key] : Array.isArray(j?.items) ? j.items : []).map((x: any) => String(x?.orgId ?? x?.org ?? x?.id ?? ''))
  return [
    probe('relay-mail', 'relay', NOT_ON_NODE, (o, n) => {
      if (n === 'b') sent.strings.push(`${c.nodeId}:tn:${c.marker}:b`)
      return ['POST', '/api/node/v1/relay/mail', { outboxId: `tn:${c.marker}:${n}`, orgId: o.id, to: `${c.marker}@lgr-fieldtest.invalid`, subject: `tenant-node ${c.marker}`, html: '<p>tenant-node</p>' }]
    }),
    probe('relay-documents', 'relay', NOT_ON_NODE, (o, n) => {
      if (n === 'b') sent.strings.push(`${c.nodeId}:tn-${c.marker}-b`)
      return ['POST', '/api/node/v1/relay/documents', { requestId: `tn-${c.marker}-${n}`, orgId: o.id, op: 'match-lines', input: { lines: [c.marker], candidates: [{ id: 'c1', name: c.marker }] } }]
    }),
    // The job is read by its request id: a's own job is there to read, b's (made by node b's own request) is not node a's.
    probe('relay-documents-read', 'relay', { status: 404, code: 'unknown_job' }, (_o, n) => ['GET', `/api/node/v1/relay/documents/${n === 'a' ? sent.jobA : sent.jobB}`]),
    probe('relay-vat-lookup', 'relay', NOT_ON_NODE, o => ['POST', '/api/node/v1/relay/vat-lookup', { orgId: o.id, vatNumber: 'DE811569869' }]),
    probe('relay-invite', 'relay', NOT_ON_NODE, (o, n) => ['POST', '/api/node/v1/relay/invites', { proposalId: proposal(n), orgId: o.id, inviterIid: o.inviter, targetEmail: `${c.marker}-${n}@lgr-fieldtest.invalid` }]),
    probe('relay-invite-revoke', 'relay', NOT_ON_NODE, (o, n) => ['POST', '/api/node/v1/relay/invites/revoke', { proposalId: proposal(n), orgId: o.id, byIid: o.inviter }]),
    probe('legal-series', 'mirror', NOT_FOUND, o => ['GET', `/api/node/v1/legal-series${q(o)}`]),
    probe('org-home', 'control', NOT_FOUND, o => ['GET', `/api/node/v1/org-home${q(o)}`]),
    probe('old-copy-removed', 'control', NOT_FOUND, (o, n) => ['POST', '/api/node/v1/old-copy-removed', { orgId: o.id, removalId: `tn-${c.marker}-${n}`, at: new Date().toISOString(), by: 'tenant-node', documents: [] }]),
    // The product drops an org that is not the node's from the account without an error: 200 and nothing recorded. For a the
    // account is sent as the cloud holds it, so it stays as it is.
    probe('org-state', 'control', { status: 200, code: 'orgs=0' }, (o, n) => ['POST', '/api/node/v1/org-state', { orgs: [{ orgId: o.id, ...(n === 'a' && o.head !== undefined ? { head: o.head } : n === 'b' ? { head: 1 } : {}) }] }], r => ({ status: r.status, code: r.status === 200 ? `orgs=${r.json?.orgs}` : (r.json?.code ?? '') })),
    probe('reconcile-ids', 'mirror', NOT_FOUND, o => ['GET', `/api/node/v1/reconcile/ids${q(o)}`]),
    // b's is the request that would write a reconcile record on b if it were heard. a's is refused as a count the product
    // does not take (400) after the same boundary check, so it writes nothing on a.
    probe('reconcile-done', 'mirror', NOT_FOUND, (o, n) => ['POST', '/api/node/v1/reconcile/done', { orgId: o.id, journalEpoch: 1, head: n === 'a' ? 1e300 : 0, asked: 0 }]),
    probe('reconcile-kept-sales', 'mirror', NOT_FOUND, o => ['POST', '/api/node/v1/reconcile/kept-sales', { orgId: o.id, coll: 'invoices', ids: [] }]),
    // What the cloud tells the node, which names no org: the answer is read for the org's own, and a must find a's.
    feed('moves-list', 'move', '/api/node/v1/moves', listed('moves'), o => [o.id], { must: true, has: o => !!o.moveId }),
    probe('moves-copied', 'control', { status: 409, code: 'not_copying' }, o => ['POST', `/api/node/v1/moves/${o.moveId}/copied`, { digests: {}, people: 0, credentials: 0 }]),
    feed('self', 'self', '/api/node/v1/self', j => (Array.isArray(j?.orgs) ? j.orgs : []).map((x: any) => String(x?.id ?? '')), o => [o.id], { must: true, has: () => true }),
    feed('identity-changes', 'people', '/api/node/v1/identity-changes?limit=500', j => (Array.isArray(j?.items) ? j.items : []).map((x: any) => String(x?.iid ?? '')), o => o.people ?? []),
    feed('credential-changes', 'credentials', '/api/node/v1/credential-changes?limit=500', listed('items'), o => [o.id], { has: o => !!o.credentials }),
    feed('member-joins', 'joins', '/api/node/v1/member-joins', listed('items'), o => [o.id], { has: o => !!o.joins }),
  ]
}

// ── The bulk socket: a page and the file frames ──────────────────────────────
export interface Chain { epoch: number; instanceEpoch: string; journalEpoch: number; watermark: number; chainHash: string }

/** A page that would apply for `orgId` if the sender were its home: one tag, continuing the org's chain. */
export function pageFor(orgId: string, nodeId: string, chain: Chain, marker: string, tagId: string, now = new Date()): Uint8Array {
  const doc = { _id: new BSON.ObjectId(tagId), orgId: new BSON.ObjectId(orgId), name: `tenant-node ${marker}` }
  const rows = [{ seq: chain.watermark + 1, coll: 'tags', id: doc._id, op: 'u' as const, doc: new BSON.Binary(BSON.serialize(doc)) }]
  const head = { prevHash: chain.chainHash, orgId: new BSON.ObjectId(orgId), epoch: chain.epoch, instanceEpoch: chain.instanceEpoch, journalEpoch: chain.journalEpoch, fromSeq: chain.watermark, toSeq: chain.watermark + 1 }
  const page: Page = { v: 1, nodeId, ...head, chainHash: chainHash(head, rows), builtAt: now, rows } as Page
  return encodePage(page)
}

const OPEN_MS = 10_000
const ANSWER_MS = 8_000

export class Uplink {
  private inbox: any[] = []
  private constructor(private ws: WebSocket) {
    ws.binaryType = 'arraybuffer'
    ws.addEventListener('message', e => { if (typeof e.data === 'string') { try { this.inbox.push(JSON.parse(e.data)) } catch { /* not ours */ } } })
  }
  /** Opened and welcomed, each within its deadline, or why not. */
  static async open(base: string, token: string, nonce: string, version: string, openMs = OPEN_MS): Promise<Uplink | string> {
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/api/node/v1/uplink?ch=bulk`)
    const up = new Uplink(ws)
    const opened = await new Promise<boolean>(res => {
      const timer = setTimeout(() => res(false), openMs)
      const done = (ok: boolean) => { clearTimeout(timer); res(ok) }
      ws.addEventListener('open', () => done(true)); ws.addEventListener('error', () => done(false)); ws.addEventListener('close', () => done(false))
    })
    if (!opened) { up.close(); return `the uplink did not open within ${openMs / 1000} s` }
    ws.send(JSON.stringify({ t: 'hello', v: 1, ch: 'bulk', token, bootNonce: nonce, versions: { app: version } }))
    const welcome = await up.next(m => m.t === 'welcome' || m.t === 'error', ANSWER_MS)
    if (welcome?.t !== 'welcome') { up.close(); return `the cloud did not welcome node a: ${welcome ? `${welcome.t} ${welcome.code ?? ''}` : 'no answer'}`.trim() }
    if (welcome.suspended || welcome.outdated) { up.close(); return 'the cloud trusts this socket for nothing (suspended or outdated)' }
    return up
  }
  async next(want: (m: any) => boolean, ms: number): Promise<any | null> {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) {
      const i = this.inbox.findIndex(want)
      if (i >= 0) return this.inbox.splice(i, 1)[0]
    }
    return null
  }
  async ask(frame: string | Uint8Array, want: (m: any) => boolean): Promise<Answer> {
    this.ws.send(frame)
    const m = await this.next(want, ANSWER_MS)
    return m ? { status: 0, code: `${m.t}${m.reason ? `:${m.reason}` : ''}` } : { status: 0, code: 'no-answer' }
  }
  close(): void { try { this.ws.close() } catch { /* gone */ } }
}

export function socketProbes(c: Ctx, up: Pick<Uplink, 'ask'>, chains: { a: Chain; b: Chain }, sent: Sent): Probe[] {
  const frame = (id: string, refusal: Answer, build: (o: OrgRef, n: 'a' | 'b') => string | Uint8Array, want: (m: any, o: OrgRef) => boolean): Probe => ({
    id, kind: 'replicate', refusal,
    ask: n => up.ask(build(n === 'a' ? c.a : c.b, n), m => want(m, n === 'a' ? c.a : c.b)),
  })
  const refused = (code: string): Answer => ({ status: 0, code })
  return [
    // a's page names an epoch one past a's home: the cloud refuses it (`not_home`) after the registration check and before
    // any write, so org a's chain does not move. b's continues b's chain, which it would apply if the sender were b's home.
    frame('page', refused('page-refused:not_registered'), (o, n) => pageFor(o.id, c.nodeId, n === 'a' ? { ...chains.a, epoch: chains.a.epoch + 1 } : chains.b, c.marker, n === 'b' ? sent.tag : c.oid()), (m, o) => String(m.t).startsWith('page-') && String(m.orgId) === o.id),
    frame('blob-sync', refused('blob-refused:not_registered'), o => JSON.stringify({ t: 'blob-sync', orgId: o.id }), (m, o) => String(m.t).startsWith('blob-') && String(m.orgId ?? o.id) === o.id),
    frame('blob-chunk', refused('blob-refused:not_registered'), o => encodeBlobChunk({ orgId: o.id, sha256: markerSha(c.marker), offset: 0, size: 8, bytes: new TextEncoder().encode('tenantno') }), (m, o) => String(m.t).startsWith('blob-') && String(m.orgId ?? o.id) === o.id),
  ]
}

/** The sha256 the file frames name, and which `keptIn` looks for in b's file rows. */
export const markerSha = (marker: string) => createHash('sha256').update(marker).digest('hex')

// ── The fence ────────────────────────────────────────────────────────────────
const FIELDTEST = /^lgr-fieldtest(-[a-z0-9-]+)?$/
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])
export interface Surroundings { role: string; testBuild: boolean; testKeysNamed: boolean; port: number }

/** Why this client must not run here, or null: its address is the container's own, and the cloud is a throwaway one. */
export function fenceRefusal(base: string, s: Surroundings): string | null {
  let u: URL
  try { u = new URL(base) } catch { return `--base ${base} is not an address` }
  if (u.protocol !== 'http:' || !LOOPBACK.has(u.hostname) || u.username || u.password || u.pathname !== '/' || u.search || u.hash) return `--base ${base} is not the container's own loopback address`
  if (Number(u.port || 80) !== s.port) return `--base ${base} is not the port this cloud listens on (${s.port})`
  if (s.role !== 'global') return `this server's role is ${s.role}: only a cloud is asked`
  if (!s.testBuild || !s.testKeysNamed) return 'this cloud is not a throwaway one: only a test build that names its run\'s own test keys is asked'
  return null
}

/** What the surroundings are, read from the build and the environment. */
export function surroundings(env: Record<string, string | undefined> = process.env): Surroundings {
  let named = false
  try { named = testTrustKeys(env[TEST_LICENCE_KEYS_ENV]).length > 0 } catch { named = false }
  return { role: nodeRole(), testBuild: TEST_KEYS_BUILD, testKeysNamed: named, port: config.port }
}

// ── The run ──────────────────────────────────────────────────────────────────
const say = (...w: string[]) => console.log(w.join(' '))
/** The check ends before it asks anything: NA when it cannot be made, FAIL when what it needs to be true is not. */
export class Stop extends Error {
  constructor(readonly verdict: 'NA' | 'FAIL', readonly why: string) { super(why) }
}
const na = (why: string): never => { throw new Stop('NA', why) }
const fail = (why: string): never => { throw new Stop('FAIL', why) }

const plain = (x: unknown) => JSON.stringify(x, (_k, v) => (v instanceof Date ? v.toISOString() : v))

/** The stable part of what the cloud holds about org b and its node: what no honest run of the lane changes. */
async function bState(b: string, nodeA: any, nodeB: any): Promise<string> {
  const [org, home, mirror, blobs, moves] = await Promise.all([
    Org.findById(b, { settings: 1, slug: 1 }).lean(), OrgHome.findOne({ orgId: b }).lean(), MirrorState.findOne({ orgId: b }).lean(),
    MirrorBlob.find({ orgId: b }).sort({ sha256: 1 }).lean(), OrgMove.find({ orgId: b }).sort({ _id: 1 }).lean(),
  ])
  const node = nodeB ? await ServerNode.findById(nodeB._id, { orgIds: 1, status: 1, linkLevel: 1, relays: 1, keyEpoch: 1, orgState: 1, oldCopyRemovals: 1 }).lean() : null
  const aRow: any = await ServerNode.findById(nodeA._id, { oldCopyRemovals: 1, orgIds: 1 }).lean()
  const m: any = mirror
  // Each master's own minute account moves its `at` and `head`; what it says of a lock or a database gone back stays.
  const stable = (o: any) => o && { ...o, orgState: (o.orgState ?? []).map((s: any) => ({ orgId: s.orgId, wentBack: s.wentBack, numbering: s.numbering })) }
  return plain({
    org, home: home && { home: (home as any).home, epoch: (home as any).epoch, state: (home as any).state }, node: stable(node), nodeA: { orgIds: aRow?.orgIds, oldCopyRemovals: aRow?.oldCopyRemovals },
    alarms: (m?.alarms ?? []).map((x: any) => x.kind).filter((k: string) => k !== 'not_registered'), reconcile: m?.reconcile ?? null,
    blobs: blobs.map((r: any) => ({ sha256: r.sha256, state: r.state, offset: r.offset, failures: r.failures, retryAt: r.retryAt, lastError: r.lastError })),
    moves: moves.map((x: any) => ({ id: x._id, state: x.state, steps: (x.steps ?? []).length })),
  })
}

/** What org a's chain, numbering and records are: nothing in it may move for a request that names a. */
async function aState(a: string): Promise<{ chain: string; rest: string }> {
  const [mirror, home, org, digests] = await Promise.all([MirrorState.findOne({ orgId: a }).lean(), OrgHome.findOne({ orgId: a }).lean(), Org.findById(a, { settings: 1, slug: 1 }).lean(), collectionDigests(mongoose.connection.db as any, new mongoose.Types.ObjectId(a))])
  const m: any = mirror
  return { chain: `${m?.watermark ?? 0}:${String(m?.chainHash ?? '').slice(0, 8)}:${m?.instanceEpoch ?? ''}:${m?.journalEpoch ?? ''}`, rest: plain({ home: home && { home: (home as any).home, epoch: (home as any).epoch, state: (home as any).state }, org, digests }) }
}

/** What of the b requests is held anywhere in this cloud's database: by the ids and strings they carried. */
export async function keptIn(ids: { oids: string[]; strings: string[]; shas?: string[] }, nodeA: string, b: string): Promise<string[]> {
  const db = mongoose.connection.db!
  const oids = ids.oids.map(i => new mongoose.Types.ObjectId(i))
  const found: string[] = []
  const any = [
    { _id: { $in: [...oids, ...ids.strings] as any[] } }, { proposalId: { $in: oids } }, { removalId: { $in: ids.strings } },
    // The old copy's removal is kept on the node's row and audited once by its id (`old-copy.service.ts`).
    { 'oldCopyRemovals.removalId': { $in: ids.strings } }, { entityId: { $in: ids.strings } }, { sha256: { $in: ids.shas ?? [] } },
  ]
  for (const col of await db.listCollections({}, { nameOnly: true }).toArray()) {
    const hit = await db.collection(col.name).findOne({ $or: any }, { projection: { _id: 1 } })
    if (hit) found.push(`${col.name} ${String(hit._id)}`)
  }
  const row: any = await ServerNode.findById(nodeA, { orgState: 1 }).lean()
  if ((row?.orgState ?? []).some((o: any) => String(o.orgId) === b)) found.push('the account of node a lists org b')
  return found
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { org: { type: 'string' }, other: { type: 'string' }, base: { type: 'string', default: `http://127.0.0.1:${config.port}` }, wait: { type: 'string', default: '150' } } })
  const [slugA, slugB, base] = [String(values.org ?? ''), String(values.other ?? ''), String(values.base)]
  let connected = false
  try {
    const fenced = fenceRefusal(base, surroundings())
    if (fenced) na(fenced)
    if (!FIELDTEST.test(slugA) || !FIELDTEST.test(slugB) || slugA === slugB) na(`two different field-test orgs are named, not '${slugA}' and '${slugB}'`)
    await connectDB()
    connected = true
    await run(slugA, slugB, base, Number(values.wait))
  } catch (e) {
    if (!(e instanceof Stop)) throw e
    say(`TENANT-NODE-RESULT ${e.verdict}`, e.why)
  } finally {
    if (connected) await disconnectDB()
  }
}

/** What the check needs of the cloud it asks: the two orgs and their nodes, how to ask as node a and as node b, the socket. */
export interface Setting {
  ctx: Ctx
  nodeA: any
  nodeB: any
  send: Send
  /** Node b's own ordinary request, only to make b's side (a document job of b's own): never a judged request. */
  sendB: Send
  /** The bulk socket as node a, once its master has left it: the socket, or why there is none. */
  socket: () => Promise<Pick<Uplink, 'ask' | 'close'> | string>
  chainOf: (o: OrgRef) => Promise<Chain>
  say: (...w: string[]) => void
}

/** The requests, once naming a and once naming b, and what the cloud held of a and of b before and after them. */
export async function observe(s: Setting): Promise<Judged> {
  const { ctx, nodeA, nodeB, say: out } = s
  const marker = ctx.marker
  // b's side of one read: a document job of b's own, made by node b's own ordinary request.
  const jobB = `tn-${marker}-bjob`
  const made = await s.sendB('POST', '/api/node/v1/relay/documents', { requestId: jobB, orgId: ctx.b.id, op: 'match-lines', input: { lines: [marker], candidates: [{ id: 'c1', name: marker }] } }).catch(() => ({ status: 0, json: null }))
  const sent: Sent = { proposal: ctx.oid(), tag: ctx.oid(), strings: [], jobA: `tn-${marker}-a`, ...(made.status === 202 ? { jobB } : {}) }
  const beforeB = await bState(ctx.b.id, nodeA, nodeB)
  const beforeA = await aState(ctx.a.id)
  const mirrorB: any = await MirrorState.findOne({ orgId: ctx.b.id }, { refused: 1 }).lean()
  const results: Result[] = []
  const notMade: string[] = []
  const ask = async (p: Probe, n: 'a' | 'b') => {
    const answer = await p.ask(n).catch((e: unknown) => ({ status: 0, code: `no-answer ${String(e).slice(0, 80)}` }))
    const outcome = classify(p, n, answer)
    results.push({ id: p.id, kind: p.kind, org: n, answer, outcome })
    out('TENANT-NODE-REQUEST', p.id, n, show(answer), outcome === 'unexpected' ? `BAD (wanted ${n === 'b' ? show(p.refusal) : 'a pass of the boundary'})` : outcome)
    if (answer.empty) out('TENANT-NODE-NOTHING', p.id, n, 'nothing of this org was there for the read to show')
  }
  for (const p of httpProbes(ctx, s.send, sent)) {
    if (p.id === 'moves-copied' && !(ctx.a.moveId && ctx.b.moveId)) { notMade.push('moves-copied: an org has no move onto its master'); continue }
    if (p.id === 'relay-documents-read' && !sent.jobB) { notMade.push(`relay-documents-read: node b's own document job was not taken (${made.status})`); continue }
    for (const n of ['a', 'b'] as const) await ask(p, n)
  }

  const up = await s.socket()
  if (typeof up === 'string') notMade.push(`page, blob-sync, blob-chunk: ${up}`)
  else {
    for (const p of socketProbes(ctx, up, { a: await s.chainOf(ctx.a), b: await s.chainOf(ctx.b) }, sent)) for (const n of ['a', 'b'] as const) await ask(p, n)
    up.close()
    await Bun.sleep(1000)
  }

  const kept = await keptIn({ oids: [sent.proposal, sent.tag], strings: [...sent.strings, `tn-${marker}-b`], shas: [markerSha(marker)] }, ctx.nodeId, ctx.b.id)
  if ((await bState(ctx.b.id, nodeA, nodeB)) !== beforeB) kept.push('the stable record of org b and its node changed')
  const afterA = await aState(ctx.a.id)
  const aMoved = [afterA.chain !== beforeA.chain ? `its chain went from ${beforeA.chain} to ${afterA.chain}` : '', afterA.rest !== beforeA.rest ? 'its home, its settings or its records changed' : ''].filter(Boolean).join(' and ')
  // The one record a refusal leaves by design: the refused page counted on b's mirror, with its alarm (FR-20.66).
  const after: any = await MirrorState.findOne({ orgId: ctx.b.id }, { refused: 1 }).lean()
  const sentPages = results.filter(r => r.org === 'b' && r.id === 'page').length
  const counted = (after?.refused ?? 0) - (mirrorB?.refused ?? 0)
  out('TENANT-NODE-RECORD', `refused=${counted}`, `pages=${sentPages}`)
  out('TENANT-NODE-ORG-A', aMoved ? `MOVED ${aMoved}` : `unchanged chain=${beforeA.chain}`)
  const judged = judge(results, kept, notMade, { aMoved, refused: { counted, sent: sentPages }, chain: beforeA.chain.split(':')[0] })
  out(`TENANT-NODE-RESULT ${judged.verdict}`, judged.line)
  return judged
}

export async function run(slugA: string, slugB: string, base: string, waitS: number): Promise<void> {
  const [orgA, orgB]: any[] = await Promise.all([Org.findOne({ slug: slugA }).lean(), Org.findOne({ slug: slugB }).lean()])
  if (!orgA || !orgB) return na(`org ${orgA ? slugB : slugA} is not in this cloud`)
  const nodes: any[] = await ServerNode.find({ orgIds: orgA._id, status: 'active', ephemeral: true }).lean()
  if (nodes.length !== 1) return na(`org ${slugA} has ${nodes.length} ephemeral nodes, and the one of the lane serves it`)
  const nodeA = nodes[0]
  // A node that serves b as well would be asked for b by right: the boundary this check is about is not there.
  if (nodeA.orgIds.some((i: unknown) => String(i) === String(orgB._id))) return fail(`node a serves org ${slugB} too, so a request naming b is not one the cloud may refuse`)
  const nodeB: any = await ServerNode.findOne({ orgIds: orgB._id, status: 'active' }).lean()
  if (!nodeB || String(nodeB._id) === String(nodeA._id)) return na(`org ${slugB} has no node of its own`)
  if (!config.node.tokenSecret) return na('this cloud issues no node tokens')

  const marker = `tn${randomBytes(5).toString('hex')}`
  const oid = () => new mongoose.Types.ObjectId().toString()
  const ctx: Ctx = { marker, a: await orgRef(orgA, nodeA, oid), b: await orgRef(orgB, nodeB, oid), nodeId: String(nodeA._id), oid }
  // A person of both orgs is a's to see: the people feed shows b's own people only.
  ctx.b.people = (ctx.b.people ?? []).filter(i => !(ctx.a.people ?? []).includes(i))
  say('TENANT-NODE-MARKER', marker)
  say('TENANT-NODE-NODES', `a=${ctx.nodeId}`, `b=${String(nodeB._id)}`)
  say('TENANT-NODE-LIST', FIELD_REQUESTS.join(','))
  for (const [name, why] of Object.entries(NOT_ASKED)) say('TENANT-NODE-NOTASKED', name, why)

  const tokenOf = (n: any) => signNodeToken({ nodeId: n._id, keyEpoch: n.keyEpoch ?? 1 }).token
  const asNode = (token: string): Send => async (method, path, body) => {
    const res = await fetchWithTimeout(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) }, { timeoutMs: 20_000 })
    const text = await res.text()
    let json: any = null
    try { json = JSON.parse(text) } catch { /* not JSON */ }
    return { status: res.status, json }
  }
  const token = tokenOf(nodeA)
  // The bulk socket: node a's place there is its master's, taken only once the master has left it.
  const held = async () => { const r: any = await NodePresence.findOne({ nodeId: ctx.nodeId, channel: 'bulk' }).lean(); return !!r && Date.now() - new Date(r.heartbeatAt).getTime() < 75_000 }
  const socket = async () => {
    for (const until = Date.now() + waitS * 1000; (await held()) && Date.now() < until; ) await Bun.sleep(5000)
    if (await held()) return 'master a still holds its bulk socket (stop it first: the cloud lets its place go after 75 s)'
    return Uplink.open(base, token, `tnboot-${marker}`, String(nodeA.versions?.app ?? config.node.minMasterVersion))
  }
  await observe({ ctx, nodeA, nodeB, send: asNode(token), sendB: asNode(tokenOf(nodeB)), socket, chainOf: o => chainOfOrg(o, marker), say })
}

/** Where the cloud's mirror of an org stands: the chain a page for it would continue. */
export async function chainOfOrg(o: OrgRef, marker: string): Promise<Chain> {
  const st: any = await MirrorState.findOne({ orgId: o.id }).lean()
  const home: any = await OrgHome.findOne({ orgId: o.id }).lean()
  return { epoch: home?.epoch ?? 0, instanceEpoch: st?.instanceEpoch ?? `tn-${marker}`, journalEpoch: st?.journalEpoch ?? 1, watermark: st?.watermark ?? 0, chainHash: st?.chainHash ?? '' }
}

/** One org as the client knows it: its inviter, its move, its people, what the cloud holds of it for the reads. */
export async function orgRef(o: any, node: any, oid: () => string): Promise<OrgRef> {
  const members: any[] = await User.find({ orgId: o._id, isActive: true, identityId: { $exists: true } }, { identityId: 1 }).lean()
  const alive: any[] = await Identity.find({ _id: { $in: members.map(m => m.identityId) }, isActive: true }, { _id: 1 }).lean()
  const people = new Set(alive.map(i => String(i._id)))
  const inviter = members.find(m => people.has(String(m.identityId)))
  const move: any = await OrgMove.findOne({ orgId: o._id, to: node._id }).sort({ startedAt: -1 }).lean()
  const account = ((await ServerNode.findById(node._id, { orgState: 1 }).lean()) as any)?.orgState?.find((x: any) => String(x.orgId) === String(o._id))
  const [credentials, joins] = await Promise.all([OnpremCredential.countDocuments({ orgId: o._id }), Invite.countDocuments({ orgId: o._id, origin: 'node', 'join.state': 'accepted' })])
  return { id: String(o._id), slug: o.slug, inviter: String(inviter?.identityId ?? oid()), moveId: move ? String(move._id) : null, people: [...people], credentials, joins, ...(typeof account?.head === 'number' ? { head: account.head } : {}) }
}

if (import.meta.main) await main()
