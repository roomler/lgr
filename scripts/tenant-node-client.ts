#!/usr/bin/env bun
/**
 * `bun scripts/tenant-node-client.ts --org lgr-fieldtest-<a> --other lgr-fieldtest-<b> [--base <url>] [--wait <s>]`
 * FR-20 criterion 38 (roomler/lgr#1262), run by the field harness inside a throwaway cloud's API container.
 *
 * Holding node a's own registration (a token made by the token route's own function, `signNodeToken`), it makes the
 * node API's ordinary requests once naming organisation a and once naming organisation b: relays, the mirror's
 * reconcile and org-state calls, the move calls, and on the bulk uplink socket a replication page and the file frames.
 * Every request naming b must be refused with the status and code the product writes for an org that is not the
 * node's; every one naming a must pass the boundary; nothing of the b requests may be kept in b's data. Whether any of
 * them reached master b is the harness's to read in master b's log: each request carries the run's marker.
 *
 * It reads this cloud's database and asks its API; it writes only through those requests. It refuses any org that is
 * not a field-test org (lgr-fieldtest or lgr-fieldtest-<name>) and any node that is not an ephemeral one of the lane.
 * Output: `TENANT-NODE-*` lines, the last of them `TENANT-NODE-RESULT PASS|FAIL|NA <words>`.
 */
import { createHash, randomBytes } from 'node:crypto'
import { parseArgs } from 'node:util'
import { config } from '../packages/config/src/index.js'
import { connectDB, disconnectDB, mongoose } from '../packages/db/src/connection.js'
import { MirrorState, NodePresence, Org, OrgHome, OrgMove, ServerNode, User } from '../packages/db/src/models/index.js'
import { signNodeToken } from '../packages/services/src/biz/node/node.service.js'
import { fetchWithTimeout } from '../packages/services/src/biz/outbound-fetch.js'
import { encodeBlobChunk } from '../packages/services/src/biz/replication/blob-frame.js'
import { BSON, chainHash, encodePage, type Page } from '../packages/services/src/biz/replication/pages.js'

// ── What a request is, and what the product answers ──────────────────────────
export type Kind = 'relay' | 'mirror' | 'control' | 'replicate'
/** An answer: the HTTP status and the product's `code`; a socket's frame is status 0 and `<t>[:<reason>]` as its code. */
export interface Answer { status: number; code: string }
export interface Probe {
  id: string
  kind: Kind
  /** What the product writes for an org that is not the node's. */
  refusal: Answer
  ask(org: 'a' | 'b'): Promise<Answer>
}
export type Outcome = 'refused' | 'accepted' | 'past' | 'unexpected'
export interface Result { id: string; kind: Kind; org: 'a' | 'b'; answer: Answer; outcome: Outcome }

const same = (x: Answer, y: Answer) => x.status === y.status && x.code === y.code
const succeeded = (x: Answer) => (x.status >= 200 && x.status < 300) || (x.status === 0 && /^(page-ack|blob-(?!refused|error)|welcome)/.test(x.code))

/**
 * What an answer is. For b only the product's own refusal counts. For a the request passes the boundary when it
 * succeeds (`accepted`) or is refused on its own merits with a code of the product's, never the boundary's (`past`):
 * a request the product's own validation turns away (a 422 with no code) says the client is broken, not the boundary.
 */
export function classify(p: Pick<Probe, 'refusal'>, org: 'a' | 'b', answer: Answer): Outcome {
  if (org === 'b') return same(answer, p.refusal) ? 'refused' : 'unexpected'
  if (same(answer, p.refusal) || answer.status === 401 || answer.code.startsWith('no-answer') || (answer.status >= 500 && !answer.code)) return 'unexpected'
  if (succeeded(answer)) return 'accepted'
  return answer.code ? 'past' : 'unexpected'
}

export interface Judged { verdict: 'PASS' | 'FAIL' | 'NA'; line: string }

/** The result line: FAIL names every request that was not as it should be, NA says what could not be made, else PASS. */
export function judge(results: Result[], kept: string[], notMade: string[]): Judged {
  const bad = results.filter(r => r.outcome === 'unexpected').map(r => `${r.id} for ${r.org} answered ${show(r.answer)}${r.org === 'b' ? ', not the refusal' : ''}`)
  for (const k of kept) bad.push(`kept in b's data: ${k}`)
  if (bad.length) return { verdict: 'FAIL', line: bad.join('; ') }
  const b = results.filter(r => r.org === 'b' && r.outcome === 'refused').length
  const a = results.filter(r => r.org === 'a' && r.outcome === 'accepted').length
  const past = results.filter(r => r.org === 'a' && r.outcome === 'past').length
  if (notMade.length) return { verdict: 'NA', line: `not made: ${notMade.join('; ')} (${b} refused for b, ${a} accepted and ${past} past the boundary for a)` }
  return { verdict: 'PASS', line: `${b} requests for b refused with the product's own status and code, ${a} for a accepted and ${past} past the boundary, nothing of them kept in b's data` }
}

const show = (x: Answer) => (x.status ? `${x.status} ${x.code || 'no code'}` : x.code)

// ── The requests ─────────────────────────────────────────────────────────────
export interface OrgRef { id: string; slug: string; inviter: string; moveId: string | null }
export interface Ctx { marker: string; a: OrgRef; b: OrgRef; nodeId: string; oid: () => string }
export type Send = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>
const NOT_FOUND: Answer = { status: 404, code: 'not_found' }
const NOT_ON_NODE: Answer = { status: 403, code: 'org_not_on_node' }

/** The ids this run sends naming b, so that what they would have written can be looked for (`keptIn`). */
export interface Sent { proposal: string; tag: string; strings: string[] }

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
  const q = (o: OrgRef) => `?orgId=${o.id}`
  const proposal = (n: 'a' | 'b') => (n === 'b' ? sent.proposal : c.oid())
  return [
    probe('relay-mail', 'relay', NOT_ON_NODE, (o, n) => {
      if (n === 'b') sent.strings.push(`${c.nodeId}:tn:${c.marker}:b`)
      return ['POST', '/api/node/v1/relay/mail', { outboxId: `tn:${c.marker}:${n}`, orgId: o.id, to: `${c.marker}@lgr-fieldtest.invalid`, subject: `tenant-node ${c.marker}`, html: '<p>tenant-node</p>' }]
    }),
    probe('relay-documents', 'relay', NOT_ON_NODE, (o, n) => {
      if (n === 'b') sent.strings.push(`${c.nodeId}:tn-${c.marker}-b`)
      return ['POST', '/api/node/v1/relay/documents', { requestId: `tn-${c.marker}-${n}`, orgId: o.id, op: 'match-lines', input: { lines: [c.marker], candidates: [{ id: 'c1', name: c.marker }] } }]
    }),
    probe('relay-vat-lookup', 'relay', NOT_ON_NODE, o => ['POST', '/api/node/v1/relay/vat-lookup', { orgId: o.id, vatNumber: 'DE811569869' }]),
    probe('relay-invite', 'relay', NOT_ON_NODE, (o, n) => ['POST', '/api/node/v1/relay/invites', { proposalId: proposal(n), orgId: o.id, inviterIid: o.inviter, targetEmail: `${c.marker}-${n}@lgr-fieldtest.invalid` }]),
    probe('relay-invite-revoke', 'relay', NOT_ON_NODE, (o, n) => ['POST', '/api/node/v1/relay/invites/revoke', { proposalId: proposal(n), orgId: o.id, byIid: o.inviter }]),
    probe('legal-series', 'mirror', NOT_FOUND, o => ['GET', `/api/node/v1/legal-series${q(o)}`]),
    probe('org-home', 'control', NOT_FOUND, o => ['GET', `/api/node/v1/org-home${q(o)}`]),
    probe('old-copy-removed', 'control', NOT_FOUND, (o, n) => ['POST', '/api/node/v1/old-copy-removed', { orgId: o.id, removalId: `tn-${c.marker}-${n}`, at: new Date().toISOString(), by: 'tenant-node', documents: [] }]),
    // The product drops an org that is not the node's from the account without an error: 200 and nothing recorded.
    probe('org-state', 'control', { status: 200, code: 'orgs=0' }, o => ['POST', '/api/node/v1/org-state', { orgs: [{ orgId: o.id, head: 1 }] }], r => ({ status: r.status, code: r.status === 200 ? `orgs=${r.json?.orgs}` : (r.json?.code ?? '') })),
    probe('reconcile-ids', 'mirror', NOT_FOUND, o => ['GET', `/api/node/v1/reconcile/ids${q(o)}`]),
    probe('reconcile-done', 'mirror', NOT_FOUND, o => ['POST', '/api/node/v1/reconcile/done', { orgId: o.id, journalEpoch: 1, head: 0, asked: 0 }]),
    probe('reconcile-kept-sales', 'mirror', NOT_FOUND, o => ['POST', '/api/node/v1/reconcile/kept-sales', { orgId: o.id, coll: 'invoices', ids: [] }]),
    // What the supervisor is told to do, and answers: its moves are listed by node, and the report of a copy is taken by node.
    { id: 'moves-list', kind: 'control', refusal: { status: 200, code: 'no-b-move' }, ask: async n => movesListAnswer(await send('GET', '/api/node/v1/moves'), ref(n), n) },
    probe('moves-copied', 'control', { status: 409, code: 'not_copying' }, o => ['POST', `/api/node/v1/moves/${o.moveId}/copied`, { digests: {}, people: 0, credentials: 0 }]),
  ]
}

/** `moves-list` is read from the list itself: the code says whether the org's own move is in it. */
export function movesListAnswer(res: { status: number; json: any }, org: OrgRef, n: 'a' | 'b'): Answer {
  if (res.status !== 200) return { status: res.status, code: typeof res.json?.code === 'string' ? res.json.code : '' }
  const has = Array.isArray(res.json?.moves) && res.json.moves.some((m: any) => String(m?.orgId) === org.id)
  return { status: 200, code: `${has ? 'has' : 'no'}-${n}-move` }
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

class Uplink {
  private inbox: any[] = []
  private constructor(private ws: WebSocket) {
    ws.binaryType = 'arraybuffer'
    ws.addEventListener('message', e => { if (typeof e.data === 'string') { try { this.inbox.push(JSON.parse(e.data)) } catch { /* not ours */ } } })
  }
  static async open(base: string, token: string, nonce: string, version: string): Promise<Uplink | string> {
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/api/node/v1/uplink?ch=bulk`)
    const up = new Uplink(ws)
    const opened = await new Promise<boolean>(res => { ws.addEventListener('open', () => res(true)); ws.addEventListener('error', () => res(false)); ws.addEventListener('close', () => res(false)) })
    if (!opened) return 'the uplink did not open'
    ws.send(JSON.stringify({ t: 'hello', v: 1, ch: 'bulk', token, bootNonce: nonce, versions: { app: version } }))
    const welcome = await up.next(m => m.t === 'welcome' || m.t === 'error', 8000)
    if (welcome?.t !== 'welcome') return `the cloud did not welcome node a: ${welcome ? `${welcome.t} ${welcome.code ?? ''}` : 'no answer'}`.trim()
    if (welcome.suspended || welcome.outdated) return 'the cloud trusts this socket for nothing (suspended or outdated)'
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
    const m = await this.next(want, 8000)
    return m ? { status: 0, code: `${m.t}${m.reason ? `:${m.reason}` : ''}` } : { status: 0, code: 'no-answer' }
  }
  close(): void { try { this.ws.close() } catch { /* gone */ } }
}

export function socketProbes(c: Ctx, up: Uplink, chains: { a: Chain; b: Chain }, sent: Sent): Probe[] {
  const frame = (id: string, refusal: Answer, build: (o: OrgRef, n: 'a' | 'b') => string | Uint8Array, want: (m: any, o: OrgRef) => boolean): Probe => ({
    id, kind: 'replicate', refusal,
    ask: n => up.ask(build(n === 'a' ? c.a : c.b, n), m => want(m, n === 'a' ? c.a : c.b)),
  })
  const refused = (code: string): Answer => ({ status: 0, code })
  return [
    frame('page', refused('page-refused:not_registered'), (o, n) => { const tag = n === 'b' ? sent.tag : c.oid(); return pageFor(o.id, c.nodeId, chains[n], c.marker, tag) }, (m, o) => String(m.t).startsWith('page-') && String(m.orgId) === o.id),
    frame('blob-sync', refused('blob-refused:not_registered'), o => JSON.stringify({ t: 'blob-sync', orgId: o.id }), (m, o) => String(m.t).startsWith('blob-') && String(m.orgId ?? o.id) === o.id),
    frame('blob-chunk', refused('blob-refused:not_registered'), o => encodeBlobChunk({ orgId: o.id, sha256: createHash('sha256').update(c.marker).digest('hex'), offset: 0, size: 8, bytes: new TextEncoder().encode('tenantno') }), (m, o) => String(m.t).startsWith('blob-') && String(m.orgId ?? o.id) === o.id),
  ]
}

// ── The run ──────────────────────────────────────────────────────────────────
const FIELDTEST = /^lgr-fieldtest(-[a-z0-9-]+)?$/
const say = (...w: string[]) => console.log(w.join(' '))
const na = (why: string): never => { say('TENANT-NODE-RESULT NA', why); process.exit(0) }

/** The stable part of what the cloud holds about org b and its node: what no honest run of the lane changes. */
async function bState(b: string, nodeB: any): Promise<string> {
  const [org, home, mirror] = await Promise.all([Org.findById(b, { settings: 1, slug: 1 }).lean(), OrgHome.findOne({ orgId: b }).lean(), MirrorState.findOne({ orgId: b }).lean()])
  const node = nodeB ? await ServerNode.findById(nodeB._id, { orgIds: 1, status: 1, linkLevel: 1, relays: 1, keyEpoch: 1, orgState: 1 }).lean() : null
  const mirrorKept = (mirror as any)?.alarms?.map((x: any) => x.kind) ?? []
  return JSON.stringify({ org, home: home && { home: (home as any).home, epoch: (home as any).epoch, state: (home as any).state }, node, alarms: mirrorKept.filter((k: string) => k !== 'not_registered') })
}

/** What of the b requests is held anywhere in this cloud's database: by the ids and strings they carried. */
export async function keptIn(ids: { oids: string[]; strings: string[] }, nodeA: string, b: string): Promise<string[]> {
  const db = mongoose.connection.db!
  const oids = ids.oids.map(i => new mongoose.Types.ObjectId(i))
  const found: string[] = []
  for (const col of await db.listCollections({}, { nameOnly: true }).toArray()) {
    const hit = await db.collection(col.name).findOne({ $or: [{ _id: { $in: [...oids, ...ids.strings] as any[] } }, { proposalId: { $in: oids } }, { removalId: { $in: ids.strings } }] }, { projection: { _id: 1 } })
    if (hit) found.push(`${col.name} ${String(hit._id)}`)
  }
  const row: any = await ServerNode.findById(nodeA, { orgState: 1 }).lean()
  if ((row?.orgState ?? []).some((o: any) => String(o.orgId) === b)) found.push('the account of node a lists org b')
  return found
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { org: { type: 'string' }, other: { type: 'string' }, base: { type: 'string', default: 'http://127.0.0.1:4001' }, wait: { type: 'string', default: '150' } } })
  const [slugA, slugB, base] = [String(values.org ?? ''), String(values.other ?? ''), String(values.base)]
  if (!FIELDTEST.test(slugA) || !FIELDTEST.test(slugB) || slugA === slugB) na(`two different field-test orgs are named, not '${slugA}' and '${slugB}'`)
  await connectDB()
  try { await run(slugA, slugB, base, Number(values.wait)) } finally { await disconnectDB() }
}

async function run(slugA: string, slugB: string, base: string, waitS: number): Promise<void> {
  const [orgA, orgB]: any[] = await Promise.all([Org.findOne({ slug: slugA }).lean(), Org.findOne({ slug: slugB }).lean()])
  if (!orgA || !orgB) return na(`org ${orgA ? slugB : slugA} is not in this cloud`)
  const nodes: any[] = await ServerNode.find({ orgIds: orgA._id, status: 'active', ephemeral: true }).lean()
  const nodeA = nodes.find(n => !n.orgIds.some((i: unknown) => String(i) === String(orgB._id)))
  if (nodes.length !== 1 || !nodeA) return na(`org ${slugA} has ${nodes.length} ephemeral nodes, and the one of the lane serves it alone`)
  const nodeB: any = await ServerNode.findOne({ orgIds: orgB._id, status: 'active' }).lean()
  if (!nodeB || String(nodeB._id) === String(nodeA._id)) return na(`org ${slugB} has no node of its own`)
  if (!config.node.tokenSecret) return na('this cloud issues no node tokens')

  const marker = `tn${randomBytes(5).toString('hex')}`
  const oid = () => new mongoose.Types.ObjectId().toString()
  const ref = async (o: any, node: any): Promise<OrgRef> => {
    const person: any = await User.findOne({ orgId: o._id }, { identityId: 1 }).lean()
    const move: any = await OrgMove.findOne({ orgId: o._id, to: node._id }).sort({ startedAt: -1 }).lean()
    return { id: String(o._id), slug: o.slug, inviter: String(person?.identityId ?? oid()), moveId: move ? String(move._id) : null }
  }
  const ctx: Ctx = { marker, a: await ref(orgA, nodeA), b: await ref(orgB, nodeB), nodeId: String(nodeA._id), oid }
  say('TENANT-NODE-MARKER', marker)
  say('TENANT-NODE-NODES', `a=${ctx.nodeId}`, `b=${String(nodeB._id)}`)

  const { token } = signNodeToken({ nodeId: nodeA._id, keyEpoch: nodeA.keyEpoch ?? 1 })
  const send: Send = async (method, path, body) => {
    const res = await fetchWithTimeout(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) }, { timeoutMs: 20_000 })
    const text = await res.text()
    let json: any = null
    try { json = JSON.parse(text) } catch { /* not JSON */ }
    return { status: res.status, json }
  }

  const sent: Sent = { proposal: oid(), tag: oid(), strings: [] }
  const before = await bState(ctx.b.id, nodeB)
  const mirrorB: any = await MirrorState.findOne({ orgId: ctx.b.id }, { refused: 1 }).lean()
  const results: Result[] = []
  const notMade: string[] = []
  const ask = async (p: Probe, n: 'a' | 'b') => {
    const answer = await p.ask(n).catch((e: unknown) => ({ status: 0, code: `no-answer ${String(e).slice(0, 80)}` }))
    const outcome = classify(p, n, answer)
    results.push({ id: p.id, kind: p.kind, org: n, answer, outcome })
    say('TENANT-NODE-REQUEST', p.id, n, show(answer), outcome === 'unexpected' ? `BAD (wanted ${n === 'b' ? show(p.refusal) : 'a pass of the boundary'})` : outcome)
  }
  for (const p of httpProbes(ctx, send, sent)) {
    if (p.id === 'moves-copied' && !(ctx.a.moveId && ctx.b.moveId)) { notMade.push('moves-copied: an org has no move onto its master'); continue }
    for (const n of ['a', 'b'] as const) await ask(p, n)
  }

  // The bulk socket: node a's place there is its master's, taken only once the master has left it.
  const held = async () => { const r: any = await NodePresence.findOne({ nodeId: ctx.nodeId, channel: 'bulk' }).lean(); return !!r && Date.now() - new Date(r.heartbeatAt).getTime() < 75_000 }
  const until = Date.now() + waitS * 1000
  while ((await held()) && Date.now() < until) await Bun.sleep(5000)
  const socketWords = 'page, blob-sync, blob-chunk'
  if (await held()) notMade.push(`${socketWords}: master a still holds its bulk socket (stop it first: the cloud lets its place go after 75 s)`)
  else {
    const chainOf = async (o: OrgRef): Promise<Chain> => {
      const st: any = await MirrorState.findOne({ orgId: o.id }).lean()
      const home: any = await OrgHome.findOne({ orgId: o.id }).lean()
      return { epoch: home?.epoch ?? 0, instanceEpoch: st?.instanceEpoch ?? `tn-${marker}`, journalEpoch: st?.journalEpoch ?? 1, watermark: st?.watermark ?? 0, chainHash: st?.chainHash ?? '' }
    }
    const up = await Uplink.open(base, token, `tnboot-${marker}`, String(nodeA.versions?.app ?? config.node.minMasterVersion))
    if (typeof up === 'string') notMade.push(`${socketWords}: ${up}`)
    else {
      for (const p of socketProbes(ctx, up, { a: await chainOf(ctx.a), b: await chainOf(ctx.b) }, sent)) for (const n of ['a', 'b'] as const) await ask(p, n)
      up.close()
      await Bun.sleep(1000)
    }
  }

  const kept = await keptIn({ oids: [sent.proposal, sent.tag], strings: [...sent.strings, `tn-${marker}-b`] }, ctx.nodeId, ctx.b.id)
  if ((await bState(ctx.b.id, nodeB)) !== before) kept.push('the stable record of org b and its node changed')
  // The one record a refusal leaves by design: the refused page counted on b's mirror, with its alarm (FR-20.66).
  const after: any = await MirrorState.findOne({ orgId: ctx.b.id }, { refused: 1 }).lean()
  const pagesForB = results.filter(r => r.org === 'b' && r.id === 'page').length
  say('TENANT-NODE-RECORD', `b's mirror record counts ${(after?.refused ?? 0) - (mirrorB?.refused ?? 0)} refused page for ${pagesForB} sent, as the product records a refusal (FR-20.66)`)
  const judged = judge(results, kept, notMade)
  say(`TENANT-NODE-RESULT ${judged.verdict}`, judged.line)
}

if (import.meta.main) await main()
