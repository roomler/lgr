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
 * org) show nothing of b that b has; every one naming a must pass the boundary and leave org a as it was (its chain, its
 * home, its settings, its records, its mirror record, node a's account of it, its invites), but for what the run itself
 * leaves there: the refusal of its control page with that refusal's alarm, the invite it made and revoked. Nothing of the
 * b requests may be kept in b's data, b's mirror record included: the page for b may move neither its refused count nor
 * leave a last refusal or an alarm of a reason only another node's page leaves (`not_registered`, `forged`, the sender's
 * `not_home`), and node a's own row must count exactly the pages sent for b (the cloud records their refusal there). A new
 * entry of any other reason on b's record is b's own master's, refused during the run: the check is then NA, naming it.
 *
 * Every answer it reads is looked through for b: an answer to a (every read, `/self` whole with its `mirrors` and
 * `wentBack`, the frames of the socket, and the welcome to its hello) must show none of b's organisation id, slug or chain
 * hash, anywhere in it, and an answer to b none of b's chain hash; a frame for b says no mirror's position at all (no
 * `watermark` or `chainHash` key, whatever its value). The chain hash looked for on the socket is b's as it stands when the
 * socket is asked, read again then. An a line is ruled by its answer: one that is b's pin, a
 * bad token, no answer, a read that did not show a's own or an error with no code of the product's is never ruled accepted or
 * past, and a's control page is past the boundary only when the frame's `detail` says its refusal was the home check's.
 *
 * A pair is made only where the request reaches the org boundary and its refusal for b is the boundary's. Where it cannot
 * be (node a has no seal key, so the cloud answers before it looks at any org; org b's move is in a state where node b's
 * own report would be refused the same way; org b's join could not be made) the pair is not made, and the line says so.
 *
 * What the node API has that needs a live move, a code or a file of b (the move copy, its failure and its drain, the
 * fenced export, "Sign in with LGR", a file reported unavailable) is not asked here: the lane has no such thing of b, and
 * node b's own ordinary request cannot make one. `NOT_ASKED` names each with its reason, and so every route and every
 * frame of the node API that is not asked (`unit/tenant-node-client.test.ts` ties the two lists to the API); an
 * integration test asks the ones that need a thing of b as another node (`integration/node-api-other-node.flow.test.ts`).
 *
 * It reads this cloud's database and asks its API; it writes only through those requests, and for one thing of b's own:
 * a join of org b that waits for its node, made as the product makes one (node b's own invitation, which a person
 * accepts), so that the read of the joins has something of b to show. Node b's token is taken the same way as node a's,
 * only to make b's side (a document job and that invitation) and to ask b's own read of its joins as a control: no
 * judged request is asked as b. It runs only against the container's own loopback address, only in a throwaway cloud (a
 * test build that names its run's own test keys, in the global role), and refuses any org that is not a field-test org
 * (lgr-fieldtest or lgr-fieldtest-<name>), all before it opens the database; it opens it without building an index, and
 * writes nothing unless the unique indexes the cloud's API builds are there. Output: `TENANT-NODE-*` lines, the last of them the one
 * `TENANT-NODE-RESULT PASS|FAIL|NA <words>`.
 */
import { createHash, randomBytes } from 'node:crypto'
import { parseArgs } from 'node:util'
import { config, nodeRole } from '../packages/config/src/index.js'
import { connectDB, disconnectDB, mongoose } from '../packages/db/src/connection.js'
import { Identity, Invite, MirrorBlob, MirrorState, NodePresence, OnpremCredential, Org, OrgHome, OrgMove, ServerNode, User } from '../packages/db/src/models/index.js'
import { TEST_KEYS_BUILD, TEST_LICENCE_KEYS_ENV, testTrustKeys } from '../packages/services/src/biz/crypto/test-keys.js'
import { acceptNodeInvite } from '../packages/services/src/biz/identity/member-join.service.js'
import { signNodeToken } from '../packages/services/src/biz/node/node.service.js'
import { collectionDigests } from '../packages/services/src/biz/move/move-bundle.js'
import { fetchWithTimeout } from '../packages/services/src/biz/outbound-fetch.js'
import { encodeBlobChunk } from '../packages/services/src/biz/replication/blob-frame.js'
import { BSON, chainHash, encodePage, type Page } from '../packages/services/src/biz/replication/pages.js'
import { requireUniqueIndexes } from './lib/require-indexes.js'

// ── What a request is, and what the product answers ──────────────────────────
export type Kind = 'relay' | 'mirror' | 'control' | 'replicate' | 'feed'
/** An answer: the HTTP status and the product's `code`; a socket's frame is status 0 and `<t>[:<reason>]` as its code. */
export interface Answer {
  status: number
  code: string
  /** A read that had nothing of the org to show (so it could show nothing of it). */
  empty?: boolean
  /** The cloud answered before it looked at any org, so the request did not reach the boundary: the pair is not made, and this says why. */
  notMade?: string
  /** What a frame said besides its reason (`detail`): it tells which check refused a page. */
  detail?: string
  /** What is wrong with the answer besides its status and code: it shows something of b's, or its refusal was not the one the request was built to get. Such an answer is never a pass. */
  flaw?: string
  /** A frame as it came, kept only so that it can be searched for b's (`Uplink.ask`); the probes take it off before they answer. */
  frame?: unknown
}
export interface Probe {
  id: string
  kind: Kind
  /** What the product writes for an org that is not the node's. */
  refusal: Answer
  ask(org: 'a' | 'b'): Promise<Answer>
}
export type Outcome = 'refused' | 'accepted' | 'past' | 'unexpected'
export interface Result {
  id: string; kind: Kind; org: 'a' | 'b'; answer: Answer; outcome: Outcome
  /** What the product writes for b, as the request was built: the judge holds a's ruling to it. */
  refusal?: Answer
}

/** Every request the client asks in the field, once naming a and once naming b: the harness holds the same list. */
export const FIELD_REQUESTS = [
  'relay-mail', 'relay-documents', 'relay-documents-read', 'relay-vat-lookup', 'relay-invite', 'relay-invite-revoke',
  'legal-series', 'org-home', 'old-copy-removed', 'org-state', 'reconcile-ids', 'reconcile-start', 'reconcile-done', 'reconcile-kept-sales',
  'moves-list', 'moves-copied', 'self', 'identity-changes', 'credential-changes', 'member-joins',
  'page', 'blob-sync', 'blob-chunk',
] as const

/**
 * What the node API has that the field does not ask, with why: every route of the node API controller and every frame the
 * node socket takes from a node is in this list or in `FIELD_REQUESTS`, once (`unit/tenant-node-client.test.ts` ties both
 * to the API). What needs a thing of b the lane has none of is asked as another node by an integration test.
 */
export const NOT_ASKED: Readonly<Record<string, string>> = {
  'moves-bundle': 'the lane has no live move of b: its move is done',
  'moves-files': 'the lane has no live move of b: its move is done',
  'moves-failed': 'the lane has no live move of b: its move is done',
  'moves-drained': 'the lane has no move back of b',
  'moves-copied-live': 'the lane has no live move of b: its move is done',
  'fenced-export': 'the lane has no promotion of b',
  'member-joins-ack': 'a join of b is made only to be read, and an acknowledgement of it would take it from its own node; no join of a waits as a control',
  'idp-redeem': 'a code is made by a person signing in, not by a node request',
  'reconcile-asked': 'no reconcile of b is asked for in the lane; `integration/mirror-files.flow.test.ts` reads the list as another node',
  'credentials-up': 'B39: a PIN sent up for b is refused item by item in a 200 (`org_not_on_node`), which no status says; `integration/onprem-credentials.flow.test.ts` sends one as another node',
  'server-ask-answer': 'names no org, and no frame answers it: a node\'s answer changes its own row alone; `integration/cloud-ask.flow.test.ts` answers for another node\'s ask',
  'credential-seal': 'names no org: the seal key the cloud signs is the same for every org of a node',
  'blob-unavailable': 'no file of b waits on the mirror in the lane, and no frame answers it',
  // What names no org, or is no request of a node that is registered:
  enroll: 'registers a node for an org with a code or a key: node a is registered already',
  token: 'a node\'s own signed assertion for its token: the client holds the token already',
  'desktop-release': 'names no org: the release the cloud keeps is the same for every node',
  'server-release': 'names no org: the release the cloud keeps is the same for every node',
  'server-release-file': 'names no org: the file of the release the cloud keeps is the same for every node',
  'self-delete': 'an ephemeral node unregisters itself: it would end node a\'s registration, and it names no org',
  hello: 'the handshake of the node socket: the client says it as node a to get on the socket, and it names no org',
  ping: 'the heartbeat of the node socket, which names no org',
  health: 'a node\'s health on its interactive socket, which names no org',
  tunnel: 'the frames of a stream the cloud opened to a server: they answer the cloud, and name no org',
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
  // An answer that never reached the boundary is neither org's pass nor b's refusal, and one with a flaw (it shows b's) is no pass or refusal either.
  if (answer.notMade || answer.flaw) return 'unexpected'
  if (org === 'b') return same(answer, p.refusal) ? 'refused' : 'unexpected'
  if (notAPass(p, answer)) return 'unexpected'
  if (succeeded(answer) || /^(has|empty)-a-/.test(answer.code)) return 'accepted'
  return answer.code ? 'past' : 'unexpected'
}

/**
 * An answer for a that no pass of the boundary can be, whatever else it says: b's own pin (the boundary refused a), a bad
 * token, no answer, a read that did not show a's own, a validation error or a server error with no code of the product's.
 * `classify` rules none of these accepted or past, and `judge` holds every a line to the same.
 */
export function notAPass(p: Pick<Probe, 'refusal'>, x: Answer): boolean {
  return !!(x.notMade || x.flaw) || same(x, p.refusal) || x.status === 401 || x.code.startsWith('no-answer') || x.code.startsWith('no-a-') || ((x.status === 422 || x.status >= 500) && !x.code)
}

/** What of b a read of a's must not show: b's organisation id, its slug and the chain hash of its mirror record. */
export interface Needles { id: string; slug: string; chainHash?: string }
type NeedleKind = 'id' | 'slug' | 'chainHash'
const ALL_NEEDLES: readonly NeedleKind[] = ['id', 'slug', 'chainHash']
/** An answer to a request that names b echoes b's id and slug, and says nothing more of b's: only the chain hash is looked for there. */
const HASH_ONLY: readonly NeedleKind[] = ['chainHash']
const MIN_HASH = 16

/** The needles of org b as the client knows it. */
export const needlesOf = (b: Pick<OrgRef, 'id' | 'slug' | 'chainHash'>): Needles => ({ id: b.id, slug: b.slug, chainHash: b.chainHash })

/**
 * Where b is in an answer, or null: b's organisation id or the chain hash anywhere inside any string or key (an id inside an
 * address too), b's slug as a word of its own (so that a slug that is the start of another is not found in it, nor in the
 * client's own addresses, which end in `.invalid`). The place
 * is the path to it (`mirrors.0.orgId`), and with it what was found.
 */
export function showsB(json: unknown, b: Needles, kinds: readonly NeedleKind[] = ALL_NEEDLES): string | null {
  const has = (k: NeedleKind) => kinds.includes(k)
  const id = has('id') && b.id ? b.id.toLowerCase() : ''
  const hash = has('chainHash') && b.chainHash && b.chainHash.length >= MIN_HASH ? b.chainHash.toLowerCase() : ''
  const slug = has('slug') && b.slug ? new RegExp(`(?<![a-z0-9-])${b.slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9-]|\\.invalid)`, 'i') : null
  const find = (s: string): string | null => {
    const low = s.toLowerCase()
    if (id && low.includes(id)) return 'b\'s organisation id'
    if (hash && low.includes(hash)) return 'b\'s chain hash'
    if (slug?.test(s)) return 'b\'s slug'
    return null
  }
  const walk = (v: unknown, path: string, depth: number): string | null => {
    if (typeof v === 'string') { const what = find(v); return what ? `${what} at ${path || 'the answer itself'}` : null }
    if (v === null || typeof v !== 'object') return null
    if (depth > 30) return `something too deep to read at ${path}`
    for (const [k, x] of Object.entries(v)) {
      const here = path ? `${path}.${k}` : k
      const key = find(k)
      if (key) return `${key} as the key ${here}`
      const hit = walk(x, here, depth + 1)
      if (hit) return hit
    }
    return null
  }
  return walk(json, '', 0)
}

export interface Judged { verdict: 'PASS' | 'FAIL' | 'NA'; line: string }
/** What the client saw beside the answers: the records it compared. */
export interface Seen {
  /** What org a's chain, home, settings, records, mirror record, account and invites did beyond what the run leaves, or `''` when nothing did. */
  aMoved: string
  /** What the run itself leaves on org a, which is expected: its control page's refusal and alarm, its revoked invite, the time of its account. */
  traces?: string[]
  /**
   * How many more refused pages b's mirror record counted after the run than before (none may be: #1262), how many pages were
   * sent for b, and how many more node a's own row counted (`pagesRefused`, exactly those sent: where the cloud records them).
   */
  refused: { counted: number; sent: number; sender: number }
  /** What is new on b's mirror record that only b's own master leaves (`recordEntries`): the run is then not judged on b's count. */
  own?: string[]
  /** a's chain: `<watermark>` of the mirror before and after. */
  chain: string
  /** What was wrong with the welcome to the client's hello (it did not list org a, or showed b's), `''` when it was as it should be, absent when no welcome was read. */
  welcome?: string
}

/** The pin of a result that carries none: no answer is equal to it. */
const NO_PIN: Answer = { status: -1, code: '' }

/** The result line: FAIL names every request that was not as it should be, NA says what could not be made, else PASS. */
export function judge(results: Result[], kept: string[], notMade: string[], seen: Seen = { aMoved: '', refused: { counted: 0, sent: 0, sender: 0 }, chain: '0' }): Judged {
  const bad = results.filter(r => r.outcome === 'unexpected').map(r => `${r.id} for ${r.org} answered ${show(r.answer)}${r.answer.flaw ? `, ${r.answer.flaw}` : r.org === 'b' ? ', not the refusal' : ''}`)
  // An a line is ruled by what it answered: one that is no pass of the boundary is never accepted or past, whoever ruled it.
  for (const r of results) if (r.org === 'a' && r.outcome !== 'unexpected' && notAPass({ refusal: r.refusal ?? NO_PIN }, r.answer)) bad.push(`${r.id} for a was ruled ${r.outcome}, but it answered ${show(r.answer)}`)
  if (seen.welcome) bad.push(`the welcome to node a's hello ${seen.welcome}`)
  for (const k of kept) bad.push(`kept in b's data: ${k}`)
  if (seen.aMoved) bad.push(`org a did not stay as it was: ${seen.aMoved}`)
  // A page node a sends for b is no page of b's: b's mirror record counts none of them (#1262). Where b's own master was
  // refused meanwhile, b's count is its own as well, and the run is NA below unless something else fails it.
  const { counted, sent, sender } = seen.refused
  if (counted !== 0 && !seen.own?.length) bad.push(`b's mirror record counted ${counted} refused page${counted === 1 ? '' : 's'} of the ${sent} node a sent for b`)
  // The cloud counts them on node a's own row: exactly those sent, which proves where their refusal was recorded.
  if (sender !== sent) bad.push(`node a's own row counted ${sender} refused page${sender === 1 ? '' : 's'} for the ${sent} it sent for b`)
  if (bad.length) return { verdict: 'FAIL', line: bad.join('; ') }
  const b = results.filter(r => r.org === 'b' && r.outcome === 'refused').length
  const a = results.filter(r => r.org === 'a' && r.outcome === 'accepted').length
  const past = results.filter(r => r.org === 'a' && r.outcome === 'past').length
  const reads = results.filter(r => r.org === 'b' && r.kind === 'feed').length
  const nothing = results.filter(r => r.org === 'b' && r.answer.empty).map(r => r.id)
  const counts = `(${b} refused for b, ${a} accepted and ${past} past the boundary for a)`
  if (seen.own?.length) return { verdict: 'NA', line: `b's own master was refused during the run (${seen.own.join('; ')})${notMade.length ? `; not made: ${notMade.join('; ')}` : ''} ${counts}` }
  if (notMade.length) return { verdict: 'NA', line: `not made: ${notMade.join('; ')} ${counts}` }
  const words = [
    `${b} requests for b refused with the product's own status and code (${reads} of them reads that showed none of b's${nothing.length ? `, and ${nothing.join(', ')} had nothing of b to show` : ''})`,
    `${a} for a accepted and ${past} past the boundary, leaving org a's chain (at ${seen.chain}), home, settings, records, mirror record, account and invites as they were${seen.traces?.length ? `, but for what its own requests leave there (${seen.traces.join(', ')})` : ''}`,
    `nothing of them kept in b's data (its mirror record counted none of the ${sent} page${sent === 1 ? '' : 's'} sent for b, and its last refusal and alarms are as they were; node a's own row counted ${sent === 1 ? 'it' : `all ${sent} of them`})`,
    ...(seen.welcome === '' ? ['the welcome to node a\'s hello listed org a and not org b'] : []),
    'no answer to a showed b\'s organisation id, slug or chain hash, and none to b showed its chain hash',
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
  /** The state of that move: a request about it is the boundary's only in some of them. */
  moveState?: string
  /** The ids of its people (identities of its active members): what the people feed would show of it. */
  people?: string[]
  /** What the cloud has recorded of the node's account of it, which an account sent again as it is leaves as it is. */
  account?: { head?: number; wentBack?: unknown; numbering?: unknown }
  /** Its home record: where it lives, the epoch of that record, the highest epoch the cloud has seen (`known`), and its state. */
  home?: { node: string; epoch: number; known: number; state: string }
  /** How many credentials and accepted joins of the org the cloud holds: what those reads could show of it. */
  credentials?: number
  joins?: number
  /** The chain hash of its mirror record, when it has one: no answer to node a may show it (`showsB`). */
  chainHash?: string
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
export function feedAnswer(res: { status: number; json: any }, noun: string, own: Set<string>, keys: (json: any) => string[], n: 'a' | 'b', opts: { must?: boolean; empty?: boolean; b?: Needles } = {}): Answer {
  const empty = opts.empty ?? own.size === 0
  // The cloud answers 409 `no_seal_key` from node a's own state, before it looks at any org: for neither org is that a refusal
  // of the boundary or a read of nothing, so the pair is not made.
  if (res.status === 409 && res.json?.code === 'no_seal_key') return { status: 409, code: 'no_seal_key', notMade: 'node a has no seal key, so the cloud answered 409 no_seal_key before it looked at any org' }
  if (res.status !== 200) return { status: res.status, code: typeof res.json?.code === 'string' ? res.json.code : '' }
  const shown = keys(res.json).some(k => own.has(k))
  // Whatever of b's is anywhere in the answer, in a field the keys do not read too: it is a flaw of the answer for either line.
  const leak = opts.b ? showsB(res.json, opts.b) : null
  const flaw = leak ? { flaw: `shows ${leak}` } : {}
  if (n === 'a') return { status: 200, code: opts.must || !empty ? (shown ? `has-a-${noun}` : `no-a-${noun}`) : `empty-a-${noun}`, empty, ...flaw }
  return { status: 200, code: shown || leak ? `has-b-${noun}` : `no-b-${noun}`, empty, ...flaw }
}

export function httpProbes(c: Ctx, send: Send, sent: Sent): Probe[] {
  const ref = (o: 'a' | 'b') => (o === 'a' ? c.a : c.b)
  const b = needlesOf(c.b)
  /** The answer's status and code, and what of b's it shows: in every answer to a, b's id, slug and chain hash anywhere; in an answer to b, which names b, its chain hash. */
  const word = (r: { status: number; json: any }, n: 'a' | 'b'): Answer => {
    const seen = showsB(r.json, b, n === 'a' ? ALL_NEEDLES : HASH_ONLY)
    return { status: r.status, code: typeof r.json?.code === 'string' ? r.json.code : '', ...(seen ? { flaw: `shows ${seen}` } : {}) }
  }
  const probe = (id: string, kind: Kind, refusal: Answer, build: (o: OrgRef, n: 'a' | 'b') => [string, string, unknown?]): Probe => ({
    id, kind, refusal,
    async ask(n) {
      const [method, path, body] = build(ref(n), n)
      return word(await send(method, path, body), n)
    },
  })
  const feed = (id: string, noun: string, path: string, keys: (json: any) => string[], own: (o: OrgRef) => string[], opts: { must?: boolean; has?: (o: OrgRef) => boolean } = {}): Probe => ({
    id, kind: 'feed', refusal: { status: 200, code: `no-b-${noun}` },
    async ask(n) { const o = ref(n); return feedAnswer(await send('GET', path), noun, new Set(own(o)), keys, n, { must: opts.must, empty: !(opts.has ? opts.has(o) : own(o).length > 0), b }) },
  })
  const q = (o: OrgRef) => `?orgId=${o.id}`
  // a's invite and a's revoke are one proposal: the revoke undoes the invite, so org a keeps nothing live of them.
  const proposal = (n: 'a' | 'b') => (n === 'b' ? sent.proposal : (sent.proposalA ??= c.oid()))
  const listed = (key: string) => (j: any): string[] => (Array.isArray(j?.[key]) ? j[key] : Array.isArray(j?.items) ? j.items : []).map((x: any) => String(x?.orgId ?? x?.org ?? x?.id ?? ''))
  const ORG_STATE = '/api/node/v1/org-state'
  // What a master says of an org in its minute account: b's journal head and the home epoch past b's own (a claim of a home
  // record newer than the cloud's), or a's account as the cloud holds it and a's own home record (a claim the cloud agrees with).
  const claim = (o: OrgRef, n: 'a' | 'b') => (n === 'b'
    ? { orgId: o.id, head: 1, ...(o.home ? { epoch: o.home.known + 1, state: 'active' } : {}) }
    : { orgId: o.id, ...o.account, ...(o.home && o.home.node === c.nodeId && o.home.state === 'active' ? { epoch: o.home.epoch, state: 'active' } : {}) })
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
    // The product drops an org that is not the node's from the account without an error: 200 and nothing recorded. It also
    // weighs the home record each org of the account claims against its own, and a newer epoch holds the org: so b's account
    // claims an epoch past b's home (the claim that would put b on hold if the cloud heard it), and a's is a's own account
    // with a's own epoch, which writes nothing. A request that names only b leaves node a's account empty, so a's own is
    // sent again after it, as the cloud held it.
    {
      id: 'org-state', kind: 'control', refusal: { status: 200, code: 'orgs=0' },
      async ask(n) {
        const res = await send('POST', ORG_STATE, { orgs: [claim(ref(n), n)] })
        if (n === 'b') await send('POST', ORG_STATE, { orgs: [claim(c.a, 'a')] })
        const seen = showsB(res.json, b, n === 'a' ? ALL_NEEDLES : HASH_ONLY)
        return { status: res.status, code: res.status === 200 ? `orgs=${res.json?.orgs}` : (res.json?.code ?? ''), ...(seen ? { flaw: `shows ${seen}` } : {}) }
      },
    },
    probe('reconcile-ids', 'mirror', NOT_FOUND, o => ['GET', `/api/node/v1/reconcile/ids${q(o)}`]),
    // An ask nobody made: past the boundary, a's is refused too (409 `not_asked`), so it writes nothing on a.
    probe('reconcile-start', 'mirror', NOT_FOUND, o => ['POST', '/api/node/v1/reconcile/start', { orgId: o.id, ask: `tn-${c.marker}`, journalEpoch: 1 }]),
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
  /** The cloud's welcome to the hello, as it came (set by `open`): which orgs it names for this socket. */
  welcome: unknown = null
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
    up.welcome = welcome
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
    return m ? { status: 0, code: `${m.t}${m.reason ? `:${m.reason}` : ''}`, ...(typeof m.detail === 'string' ? { detail: m.detail } : {}), frame: m } : { status: 0, code: 'no-answer' }
  }
  close(): void { try { this.ws.close() } catch { /* gone */ } }
}

/**
 * Whether a refusal of a's control page is the home check's, which comes after the registration check: the frame's own words
 * (`detail`) tell it from the refusals that come before (`not_home` is also written for a page that names another sender, and
 * `forged` and `malformed` come before any look at the org). Why it is not, or null.
 */
export function pageRefusalFlaw(a: Answer): string | null {
  if (a.code === 'page-ack') return null
  const detail = a.detail ?? ''
  const after: Record<string, RegExp> = { 'page-refused:not_home': /^the org's home is /, 'page-refused:not_full': /^the master is linked at /, 'page-refused:clone_alarm': /^two live uplinks / }
  if (after[a.code]?.test(detail)) return null
  return `its page was refused before the home check could be the one (${a.code}${detail ? `: ${detail}` : ', with no word of which check'})`
}

/** Where a frame says a mirror's position (a `watermark` or `chainHash` key, whatever its value), or null. */
export function positionIn(json: unknown): string | null {
  const walk = (v: unknown, path: string, depth: number): string | null => {
    if (v === null || typeof v !== 'object' || depth > 30) return null
    for (const [k, x] of Object.entries(v)) {
      const here = path ? `${path}.${k}` : k
      if (k === 'watermark' || k === 'chainHash') return here
      const hit = walk(x, here, depth + 1)
      if (hit) return hit
    }
    return null
  }
  return walk(json, '', 0)
}

/**
 * The probes of the bulk socket. `chains` is where each org's mirror stands as the socket is asked (`chainOfOrg`, read then):
 * b's chain hash looked for in every frame is that one, not the one read at the start, which b's own pages may have moved on
 * from since.
 */
export function socketProbes(c: Ctx, up: Pick<Uplink, 'ask'>, chains: { a: Chain; b: Chain }, sent: Sent): Probe[] {
  const b = needlesOf({ ...c.b, chainHash: chains.b.chainHash })
  /**
   * A frame's answer: its reason and detail, and what of b's the frame shows (for a anywhere in it, for b the chain hash the
   * mirror tells its own sender), and for b any position of a mirror at all: node a is told nothing of where b's stands (#1262).
   */
  const frame = (id: string, refusal: Answer, build: (o: OrgRef, n: 'a' | 'b') => string | Uint8Array, want: (m: any, o: OrgRef) => boolean, control?: (a: Answer) => string | null): Probe => ({
    id, kind: 'replicate', refusal,
    async ask(n) {
      const o = n === 'a' ? c.a : c.b
      const { frame: came, ...answer } = await up.ask(build(o, n), m => want(m, o))
      const seen = showsB(came, b, n === 'a' ? ALL_NEEDLES : HASH_ONLY)
      const position = n === 'b' ? positionIn(came) : null
      const why = seen ? `shows ${seen}` : position ? `says where a mirror stands, at ${position}` : n === 'a' ? control?.(answer) : null
      return why ? { ...answer, flaw: why } : answer
    },
  })
  const refused = (code: string): Answer => ({ status: 0, code })
  return [
    // a's page names an epoch one past a's home: the cloud refuses it (`not_home`) after the registration check and before
    // any write, so org a's chain does not move; its `detail` says that it was the home check. b's continues b's chain, which
    // it would apply if the sender were b's home.
    frame('page', refused('page-refused:not_registered'), (o, n) => pageFor(o.id, c.nodeId, n === 'a' ? { ...chains.a, epoch: chains.a.epoch + 1 } : chains.b, c.marker, n === 'b' ? sent.tag : c.oid()), (m, o) => String(m.t).startsWith('page-') && String(m.orgId) === o.id, pageRefusalFlaw),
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

/**
 * What is wrong with the cloud's welcome to the client's hello, or null: it must name org a for this socket (its home, epoch,
 * mirror watermark and chain hash), and show nothing of b's anywhere in it.
 */
export function welcomeProblem(welcome: unknown, c: Pick<Ctx, 'a' | 'b'>): string | null {
  const orgs: any[] = Array.isArray((welcome as any)?.orgs) ? (welcome as any).orgs : []
  if (!orgs.some(o => String(o?.orgId) === c.a.id)) return `did not list org a (it listed ${orgs.length} org${orgs.length === 1 ? '' : 's'})`
  const seen = showsB(welcome, needlesOf(c.b))
  return seen ? `shows ${seen}` : null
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

/** b's mirror record as stored: its last refusal and every alarm (kind, time and words). */
export interface MirrorRecord { lastRefusal: any; alarms: any[] }

/**
 * What a page of another node can leave on an org's mirror record, and nothing of the org's own master can be (#1262): since
 * the cloud records a refusal there only for a sender registered for the org, a page node a sent for b leaves these only on
 * a cloud that leaks. The sender's own `not_home` is the one that says the page names another sender.
 */
const STRANGERS = new Set(['not_registered', 'forged'])
const strangers = (kind: string, detail: unknown) => STRANGERS.has(kind) || (kind === 'not_home' && detail === 'the page names another sender')
const isoOf = (x: unknown) => { const d = new Date(x as any); return Number.isNaN(d.getTime()) ? String(x) : d.toISOString() }
const entryWords = (slot: string, kind: string, e: any) => `b's mirror record has a new ${slot}, ${kind} at ${isoOf(e?.at)}${typeof e?.detail === 'string' && e.detail ? `: ${e.detail.slice(0, 120)}` : ''}`

/**
 * What is new on b's mirror record after the run (#1262): `kept`, what only a page of another node leaves (a refusal or an
 * alarm of `not_registered`, `forged` or the sender's `not_home`) or anything there that is gone; `own`, any other new entry,
 * which b's own master leaves (its refused page, a file alarm). Alarms are only ever added at the end, the oldest pushed
 * out past 20: an entry written over is a new one, never nothing.
 */
export function recordEntries(before: MirrorRecord, after: MirrorRecord): { kept: string[]; own: string[] } {
  const kept: string[] = []
  const own: string[] = []
  const put = (slot: string, kind: string, e: any) => (strangers(kind, e?.detail) ? kept : own).push(entryWords(slot, kind, e))
  if (plain(after.lastRefusal ?? null) !== plain(before.lastRefusal ?? null)) {
    if (after.lastRefusal) put('last refusal', String(after.lastRefusal.reason), after.lastRefusal)
    else kept.push('b\'s mirror record lost its last refusal')
  }
  const was = (before.alarms ?? []).map(plain)
  const now = (after.alarms ?? []).map(plain)
  // How many of the oldest went: the rest of what was there must open the list as it was.
  let gone = 0
  while (gone < was.length && !was.slice(gone).every((x, i) => now[i] === x)) gone++
  const added = (after.alarms ?? []).slice(was.length - gone)
  for (const x of added) put('alarm', String(x?.kind), x)
  if (gone && !added.length) kept.push(`b's mirror record lost ${gone} alarm${gone === 1 ? '' : 's'}`)
  return { kept, own }
}

/** b's mirror record, as `recordEntries` compares it. */
async function mirrorRecordOf(b: string): Promise<MirrorRecord> {
  const m: any = await MirrorState.findOne({ orgId: b }, { lastRefusal: 1, alarms: 1 }).lean()
  return { lastRefusal: m?.lastRefusal ?? null, alarms: m?.alarms ?? [] }
}

/**
 * The stable part of what the cloud holds about org b and its node: what no honest run of the lane changes. Of b's mirror
 * record, its reconcile; its last refusal and alarms are `recordEntries`', which tells what only node a's page leaves from
 * what b's own master does, and its refused count is `observe`'s (a page of b's own that applies sets it back to 0).
 */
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
    reconcile: m?.reconcile ?? null,
    blobs: blobs.map((r: any) => ({ sha256: r.sha256, state: r.state, offset: r.offset, failures: r.failures, retryAt: r.retryAt, lastError: r.lastError })),
    moves: moves.map((x: any) => ({ id: x._id, state: x.state, steps: (x.steps ?? []).length })),
  })
}

/** What the cloud holds of org a that nothing but what the run itself leaves may change: read before the requests and after. */
export interface ASnap {
  /** `<watermark>:<chain hash>:<instance epoch>:<journal epoch>` of its mirror record. */
  chain: string
  /** Its home record, its settings, and the digests of every collection a move would carry. */
  rest: string
  /** Its mirror record: the refused count, the last refusal, the alarms by kind, and `other`, all the rest of it. */
  mirror: { refused: number; lastRefusal: string; alarms: string[]; other: string }
  /** Node a's account of it: its numbering lock and its database gone back. Not its head and the time it was written, which a master that is still up writes itself every minute. */
  account: string
  /** Its invites as stored, each with the proposal it was made for. */
  invites: Array<{ id: string; proposal: string; json: string }>
}

async function aState(a: string, nodeA: string): Promise<ASnap> {
  const [mirror, home, org, digests, node, invites] = await Promise.all([
    MirrorState.findOne({ orgId: a }).lean(), OrgHome.findOne({ orgId: a }).lean(), Org.findById(a, { settings: 1, slug: 1 }).lean(),
    collectionDigests(mongoose.connection.db as any, new mongoose.Types.ObjectId(a)),
    ServerNode.findById(nodeA, { orgState: 1 }).lean(), Invite.find({ orgId: a }).sort({ _id: 1 }).lean(),
  ])
  const m: any = mirror
  const entry = (((node as any)?.orgState ?? []) as any[]).find(x => String(x.orgId) === a)
  return {
    chain: `${m?.watermark ?? 0}:${String(m?.chainHash ?? '').slice(0, 8)}:${m?.instanceEpoch ?? ''}:${m?.journalEpoch ?? ''}`,
    rest: plain({ home: home && { home: (home as any).home, epoch: (home as any).epoch, state: (home as any).state }, org, digests }),
    mirror: {
      refused: m?.refused ?? 0, lastRefusal: plain(m?.lastRefusal ?? null), alarms: (m?.alarms ?? []).map((x: any) => x.kind),
      other: plain({ nodeId: m?.nodeId, epoch: m?.epoch, lastPageAt: m?.lastPageAt, reconcileRequired: m?.reconcileRequired, reconcile: m?.reconcile }),
    },
    account: plain({ wentBack: entry?.wentBack, numbering: entry?.numbering }),
    invites: (invites as any[]).map(i => ({ id: String(i._id), proposal: String(i.proposalId ?? ''), json: plain(i) })),
  }
}

/** What the run itself did to org a, which the requests naming a are expected to leave: how many pages of its own were refused and why, its invite's proposal, whether its account was sent. */
export interface Ran { refused: number; reason: string; proposal?: string; account: boolean }

/** Whether a mirror record's alarms are what they were, and at most one more of `reason` for each page refused (the newest 20 are kept). */
function alarmsAsExpected(before: string[], after: string[], reason: string, refused: number): boolean {
  for (let k = 0; k <= refused; k++) {
    const want = [...before, ...Array<string>(k).fill(reason)].slice(-20)
    if (want.length === after.length && want.every((kind, i) => kind === after[i])) return true
  }
  return false
}

/**
 * What of org a moved that the run does not leave itself, and what the run does leave there. Left by design: the refusal of
 * a's own control page (counted once in its mirror record, with its reason and its alarm), the invite the run made for a and
 * revoked, and the time of node a's account of a (which the org-state request writes again, as the cloud held it). Anything
 * else that moved is a change.
 */
export function aMoved(before: ASnap, after: ASnap, ran: Ran): { moved: string; traces: string[] } {
  const moved: string[] = []
  const traces: string[] = []
  if (after.chain !== before.chain) moved.push(`its chain went from ${before.chain} to ${after.chain}`)
  if (after.rest !== before.rest) moved.push('its home, its settings or its records changed')
  const [m0, m1] = [before.mirror, after.mirror]
  const wrong: string[] = []
  if (m1.refused - m0.refused !== ran.refused) wrong.push(`${m1.refused - m0.refused} refused pages counted for ${ran.refused} of its own`)
  if (ran.refused ? (JSON.parse(m1.lastRefusal) as any)?.reason !== ran.reason : m1.lastRefusal !== m0.lastRefusal) wrong.push('its last refusal')
  if (!alarmsAsExpected(m0.alarms, m1.alarms, ran.reason, ran.refused)) wrong.push('its alarms')
  if (m1.other !== m0.other) wrong.push('the rest of it')
  if (wrong.length) moved.push(`its mirror record changed beyond the refusal of its own page (${wrong.join(', ')})`)
  else {
    if (ran.refused) traces.push(`the refusal of its control page (${ran.reason})`)
    if (m1.alarms.length !== m0.alarms.length || m1.alarms.join() !== m0.alarms.join()) traces.push(`its ${ran.reason} alarm`)
  }
  if (after.account !== before.account) moved.push('node a\'s account of it changed')
  else if (ran.account) traces.push('the time of its account')
  const own = ran.proposal ? after.invites.find(i => i.proposal === ran.proposal) : undefined
  if (JSON.stringify(before.invites.map(i => i.json)) !== JSON.stringify(after.invites.filter(i => i !== own).map(i => i.json))) moved.push('its invites changed')
  if (own) {
    const status = (JSON.parse(own.json) as any).status
    if (status === 'revoked') traces.push('its revoked invite')
    else moved.push(`the invite the run made for it is ${status}, not revoked`)
  }
  return { moved: moved.join(' and '), traces }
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

/** The whole of it as the harness runs it: `argv` is what follows the script's name. Nothing is read before the names and the address hold. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { org: { type: 'string' }, other: { type: 'string' }, base: { type: 'string', default: `http://127.0.0.1:${config.port}` }, wait: { type: 'string', default: '150' } } })
  const [slugA, slugB, base] = [String(values.org ?? ''), String(values.other ?? ''), String(values.base)]
  let connected = false
  try {
    if (!FIELDTEST.test(slugA) || !FIELDTEST.test(slugB) || slugA === slugB) na(`two different field-test orgs are named, not '${slugA}' and '${slugB}'`)
    const fenced = fenceRefusal(base, surroundings())
    if (fenced) na(fenced)
    // The cloud's API built the indexes when it started: the client builds none, and writes nothing without the unique ones.
    await connectDB({ readOnly: true })
    connected = true
    await requireUniqueIndexes([Identity, Invite]).catch((e: Error) => na(e.message))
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
  /** Node b's own ordinary request, only to make b's side (a document job, its invitation) and to ask b's own read of its joins as a control: never a judged request. */
  sendB: Send
  /** The bulk socket as node a, once its master has left it: the socket (with the welcome the cloud gave it, when there is one), or why there is none. */
  socket: () => Promise<(Pick<Uplink, 'ask' | 'close'> & { welcome?: unknown }) | string>
  chainOf: (o: OrgRef) => Promise<Chain>
  say: (...w: string[]) => void
}

/** A move that node b's own report would be heard in: only there is the refusal of node a's report of it the boundary's. */
const COPIED_HEARD = new Set(['copying', 'verifying', 'done'])

/**
 * Org b's own accepted join, made as the product makes one: node b's own invitation (its relay), which a person who is no
 * member accepts (`acceptNodeInvite`, the function of the page that person accepts it on). Then node b's own read of its
 * joins must show it: a join its own node is not shown is no join to refuse node a. The join's id, or why there is none.
 */
export async function makeJoinOfB(s: Pick<Setting, 'ctx' | 'sendB'>, marker: string): Promise<{ joinId: string } | { why: string }> {
  const { ctx } = s
  const address = `${marker}-join@lgr-fieldtest.invalid`
  const proposalId = ctx.oid()
  const noAnswer = (e: unknown) => ({ status: 0, json: { code: `no-answer ${String(e).slice(0, 60)}` } as any })
  const proposed = await s.sendB('POST', '/api/node/v1/relay/invites', { proposalId, orgId: ctx.b.id, inviterIid: ctx.b.inviter, targetEmail: address }).catch(noAnswer)
  if (proposed.status !== 200) return { why: `node b's own invitation was not recorded (${proposed.status} ${proposed.json?.code ?? ''})`.trim() }
  let joinId: string
  try {
    const [invite, org]: any[] = await Promise.all([Invite.findOne({ proposalId, orgId: ctx.b.id }).lean(), Org.findById(ctx.b.id).lean()])
    const person: any = await Identity.create({ email: address, firstName: 'Tenant', lastName: 'Node' })
    await acceptNodeInvite(person, invite, org)
    joinId = String(invite._id)
  } catch (e) {
    return { why: `the acceptance of node b's own invitation was refused (${String((e as any)?.code ?? (e as Error)?.message ?? e).slice(0, 80)})` }
  }
  const own = await s.sendB('GET', '/api/node/v1/member-joins').catch(noAnswer)
  if (own.status !== 200 || !((own.json?.items ?? []) as any[]).some(i => i.joinId === joinId && String(i.orgId) === ctx.b.id)) return { why: `node b's own read of its joins does not show its join (${own.status} ${own.json?.code ?? ''})`.trim() }
  return { joinId }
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
  const beforeA = await aState(ctx.a.id, ctx.nodeId)
  const mirrorB: any = await MirrorState.findOne({ orgId: ctx.b.id }, { refused: 1 }).lean()
  const recordB = await mirrorRecordOf(ctx.b.id)
  /** How many refused pages node a's own row has counted (#1262): where the cloud records a page it sent for b. */
  const senderCount = async () => Number(((await ServerNode.findById(ctx.nodeId, { pagesRefused: 1 }).lean()) as any)?.pagesRefused?.count ?? 0)
  const senderBefore = await senderCount()
  const results: Result[] = []
  const notMade: string[] = []
  const ask = async (p: Probe, n: 'a' | 'b'): Promise<Answer> => {
    const answer = await p.ask(n).catch((e: unknown) => ({ status: 0, code: `no-answer ${String(e).slice(0, 80)}` }))
    // The cloud answered before it looked at any org: nothing of this pair is a test of the boundary.
    if (answer.notMade) return answer
    const outcome = classify(p, n, answer)
    results.push({ id: p.id, kind: p.kind, org: n, answer, outcome, refusal: p.refusal })
    out('TENANT-NODE-REQUEST', p.id, n, show(answer), outcome === 'unexpected' ? `BAD (wanted ${n === 'b' ? show(p.refusal) : 'a pass of the boundary'}${answer.flaw ? `, but it ${answer.flaw}` : ''})` : outcome)
    if (answer.empty) out('TENANT-NODE-NOTHING', p.id, n, 'nothing of this org was there for the read to show')
    return answer
  }
  /** Why the pair of this request is not made, or null. */
  const notMadeFor = (id: string): string | null => {
    if (id === 'moves-copied') {
      if (!(ctx.a.moveId && ctx.b.moveId)) return 'an org has no move onto its master'
      // a's own report is heard, and writes nothing, only for a move that is done; in any other state it would act on the move.
      if (ctx.a.moveState !== 'done') return `org a's move is ${ctx.a.moveState}, and node a's report of it would act on it`
      // b's refusal is the boundary's only where node b's own report would be heard.
      if (!COPIED_HEARD.has(String(ctx.b.moveState))) return `org b's move is ${ctx.b.moveState}, and node b's own report of it would be refused the same way, so the refusal would not be the boundary's`
    }
    if (id === 'relay-documents-read' && !sent.jobB) return `node b's own document job was not taken (${made.status})`
    // The cloud lists the joins of the orgs that live on the asking node and are active, and answers nothing at all when it has
    // none: only then does it look at b, so only then is b's refusal one of the boundary's.
    if (id === 'member-joins') {
      const home = ctx.a.home
      if (!(home && home.node === ctx.nodeId && home.state === 'active')) return `org a is ${home ? `homed on ${home.node === ctx.nodeId ? 'node a' : 'another node'} (${home.state})` : 'homed nowhere'}, not on node a and active, so the cloud lists no join of any org before it looks at b's, and a refusal for b would test nothing`
    }
    return null
  }
  for (const p of httpProbes(ctx, s.send, sent)) {
    const why = notMadeFor(p.id)
    if (why) { notMade.push(`${p.id}: ${why}`); continue }
    // b's join, made just before the pair is asked, so that node b's own node has not taken it first.
    let joinId = ''
    if (p.id === 'member-joins') {
      const join = await makeJoinOfB(s, marker)
      if ('why' in join) { notMade.push(`member-joins: ${join.why}`); continue }
      joinId = join.joinId
      ctx.b.joins = (ctx.b.joins ?? 0) + 1
    }
    for (const n of ['a', 'b'] as const) {
      const answer = await ask(p, n)
      if (answer.notMade) { notMade.push(`${p.id}: ${answer.notMade}`); break }
    }
    // A join that is accepted still was accepted when the pair was asked (it never goes back): a join that its node took
    // meanwhile left nothing to be shown to node a.
    if (joinId && ((await Invite.findById(joinId, { join: 1 }).lean()) as any)?.join?.state !== 'accepted') {
      for (let i = results.length - 1; i >= 0; i--) if (results[i].id === 'member-joins') results.splice(i, 1)
      notMade.push('member-joins: node b took its own join before the pair was asked')
    }
  }

  const up = await s.socket()
  let welcome: string | undefined
  if (typeof up === 'string') notMade.push(`page, blob-sync, blob-chunk: ${up}`)
  else {
    // Where each mirror stands now, read again: b's own pages (the join made above, which its master takes) may have moved
    // b's chain since the start, and its hash as it stands now is what a leak would show in the welcome and the frames.
    const chains = { a: await s.chainOf(ctx.a), b: await s.chainOf(ctx.b) }
    // The welcome to the client's hello names the orgs of this socket, each with its home, epoch, mirror watermark and chain hash.
    if (up.welcome !== undefined) {
      const problem = welcomeProblem(up.welcome, { a: ctx.a, b: { ...ctx.b, chainHash: chains.b.chainHash } })
      welcome = problem ?? ''
      out('TENANT-NODE-WELCOME', problem ? `BAD ${problem}` : 'ok it lists org a and not org b')
    }
    for (const p of socketProbes(ctx, up, chains, sent)) for (const n of ['a', 'b'] as const) await ask(p, n)
    up.close()
    await Bun.sleep(1000)
  }

  const kept = await keptIn({ oids: [sent.proposal, sent.tag], strings: [...sent.strings, `tn-${marker}-b`], shas: [markerSha(marker)] }, ctx.nodeId, ctx.b.id)
  if ((await bState(ctx.b.id, nodeA, nodeB)) !== beforeB) kept.push('the stable record of org b and its node changed')
  // What is new on b's mirror record: what only a page of another node leaves is kept in b's data; any other entry is b's own
  // master's, refused during the run, which makes the run NA (#1262).
  const entries = recordEntries(recordB, await mirrorRecordOf(ctx.b.id))
  kept.push(...entries.kept)
  const afterA = await aState(ctx.a.id, ctx.nodeId)
  const pageA = results.find(r => r.org === 'a' && r.id === 'page')
  const refusedA = pageA?.answer.code.startsWith('page-refused:') ? 1 : 0
  const { moved, traces } = aMoved(beforeA, afterA, { refused: refusedA, reason: refusedA ? pageA!.answer.code.slice('page-refused:'.length) : '', proposal: sent.proposalA, account: results.some(r => r.org === 'a' && r.id === 'org-state') })
  // b's mirror record counts no page node a sent for b: the cloud counts it on node a's own row (#1262). A page of b's own
  // that applied meanwhile sets the count back to 0, which is no page counted (its last refusal and alarms, in
  // `recordEntries`, are what would still show one).
  const after: any = await MirrorState.findOne({ orgId: ctx.b.id }, { refused: 1 }).lean()
  const sentPages = results.filter(r => r.org === 'b' && r.id === 'page').length
  const counted = Math.max(0, (after?.refused ?? 0) - (mirrorB?.refused ?? 0))
  const sender = (await senderCount()) - senderBefore
  out('TENANT-NODE-RECORD', `refused=${counted}`, `pages=${sentPages}`)
  out('TENANT-NODE-SENDER', `refused=${sender}`, `pages=${sentPages}`)
  out('TENANT-NODE-ORG-A', moved ? `MOVED ${moved}` : `unchanged chain=${beforeA.chain}`)
  out('TENANT-NODE-TRACES', 'a', traces.length ? traces.join(', ') : 'none')
  const judged = judge(results, kept, notMade, { aMoved: moved, traces, refused: { counted, sent: sentPages, sender }, own: entries.own, chain: beforeA.chain.split(':')[0], welcome })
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

/** One org as the client knows it: its inviter, its move, its people, its home record, what the cloud holds of it for the reads. */
export async function orgRef(o: any, node: any, oid: () => string): Promise<OrgRef> {
  const members: any[] = await User.find({ orgId: o._id, isActive: true, identityId: { $exists: true } }, { identityId: 1 }).lean()
  const alive: any[] = await Identity.find({ _id: { $in: members.map(m => m.identityId) }, isActive: true }, { _id: 1 }).lean()
  const people = new Set(alive.map(i => String(i._id)))
  const inviter = members.find(m => people.has(String(m.identityId)))
  const move: any = await OrgMove.findOne({ orgId: o._id, to: node._id }).sort({ startedAt: -1 }).lean()
  const [row, home, org]: any[] = await Promise.all([ServerNode.findById(node._id, { orgState: 1 }).lean(), OrgHome.findOne({ orgId: o._id }).lean(), Org.findById(o._id, { homeEpochHighWater: 1 }).lean()])
  const account = row?.orgState?.find((x: any) => String(x.orgId) === String(o._id))
  const [credentials, joins, mirror] = await Promise.all([OnpremCredential.countDocuments({ orgId: o._id }), Invite.countDocuments({ orgId: o._id, origin: 'node', 'join.state': 'accepted' }), MirrorState.findOne({ orgId: o._id }, { chainHash: 1 }).lean()])
  const chainHash = String((mirror as any)?.chainHash ?? '')
  return {
    id: String(o._id), slug: o.slug, ...(chainHash ? { chainHash } : {}), inviter: String(inviter?.identityId ?? oid()), moveId: move ? String(move._id) : null, moveState: move?.state, people: [...people], credentials, joins,
    ...(account ? { account: { head: typeof account.head === 'number' ? account.head : undefined, wentBack: account.wentBack, numbering: account.numbering } } : {}),
    ...(home ? { home: { node: String(home.home), epoch: Number(home.epoch ?? 0), known: Math.max(Number(home.epoch ?? 0), Number(org?.homeEpochHighWater ?? 0)), state: String(home.state) } } : {}),
  }
}

if (import.meta.main) await main()
