import { describe, it, expect, spyOn } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FIELD_REQUESTS, NOT_ASKED, aMoved, classify, feedAnswer, fenceRefusal, httpProbes, judge, main, needlesOf, notAPass, pageFor, pageRefusalFlaw, recordEntries, showsB, socketProbes, welcomeProblem, type ASnap, type Answer, type Ctx, type Probe, type Ran, type Result, type Seen, type Sent } from '../../../../scripts/tenant-node-client'
import { createApiApp } from '../../../api/src/api.js'
import { BSON, chainHash, decodePage } from 'services/biz/replication/pages'

/**
 * The field test of FR-20 criterion 38 (roomler/lgr#1262): what its client decides. The requests it makes are checked
 * against the product's own answers in `integration/tenant-node-client.flow.test.ts`, and what the node API does for
 * another node in `integration/node-api-other-node.flow.test.ts`; here, how an answer is judged, what the verdict says,
 * which requests the client asks and what they claim, what of org a the run leaves and what it does not, that its two lists
 * are the node API's (every route and every frame, asked or named, once), where it may run, what the script refuses before
 * it reads anything, and that the page it builds is a page the product's decoder reads. And that every answer it reads is looked
 * through for b (its organisation id, slug and chain hash, anywhere in it), that an a line is never ruled a pass its answer
 * contradicts, that a's control page is past the boundary only by the frame's own word, and what the welcome must say.
 */

const refusal: Answer = { status: 403, code: 'org_not_on_node' }
const probe: Pick<Probe, 'refusal'> = { refusal }

describe('how an answer is judged', () => {
  it('b is refused only with the product\'s own status and code', () => {
    expect(classify(probe, 'b', refusal)).toBe('refused')
    expect(classify(probe, 'b', { status: 403, code: 'relay_disabled' })).toBe('unexpected')
    expect(classify(probe, 'b', { status: 200, code: '' })).toBe('unexpected')
    expect(classify(probe, 'b', { status: 422, code: '' })).toBe('unexpected')
    expect(classify(probe, 'b', { status: 0, code: 'no-answer' })).toBe('unexpected')
  })

  it('a passes the boundary by succeeding, or by being refused on its own merits with a code of the product\'s', () => {
    expect(classify(probe, 'a', { status: 200, code: '' })).toBe('accepted')
    expect(classify(probe, 'a', { status: 202, code: '' })).toBe('accepted')
    expect(classify(probe, 'a', { status: 403, code: 'inviter_unknown' })).toBe('past')
    expect(classify(probe, 'a', { status: 503, code: 'not_configured' })).toBe('past')
  })

  it('a client that is broken is not a pass: the boundary\'s refusal, a validation error, a bad token, no answer', () => {
    expect(classify(probe, 'a', refusal)).toBe('unexpected')
    expect(classify(probe, 'a', { status: 422, code: '' })).toBe('unexpected')
    expect(classify(probe, 'a', { status: 401, code: 'node_revoked' })).toBe('unexpected')
    expect(classify(probe, 'a', { status: 500, code: '' })).toBe('unexpected')
    expect(classify(probe, 'a', { status: 0, code: 'no-answer' })).toBe('unexpected')
  })

  it('a socket\'s frames are judged by their kind and reason', () => {
    const page: Pick<Probe, 'refusal'> = { refusal: { status: 0, code: 'page-refused:not_registered' } }
    expect(classify(page, 'b', { status: 0, code: 'page-refused:not_registered' })).toBe('refused')
    expect(classify(page, 'b', { status: 0, code: 'page-ack' })).toBe('unexpected')
    expect(classify(page, 'a', { status: 0, code: 'page-ack' })).toBe('accepted')
    expect(classify(page, 'a', { status: 0, code: 'page-refused:not_home' })).toBe('past')
    expect(classify(page, 'a', { status: 0, code: 'page-refused:not_registered' })).toBe('unexpected')
  })
})

describe('a read that names no org is judged by what it shows', () => {
  const own = new Set(['o1'])
  const keys = (j: any) => (j.moves as any[]).map(m => m.orgId)
  const list = (...ids: string[]) => ({ status: 200, json: { moves: ids.map(orgId => ({ orgId })) } })
  const feedRefusal: Pick<Probe, 'refusal'> = { refusal: { status: 200, code: 'no-b-move' } }

  it('b is refused when none of b\'s is in the answer, and not when any is', () => {
    expect(feedAnswer(list('o9'), 'move', own, keys, 'b')).toEqual({ status: 200, code: 'no-b-move', empty: false })
    expect(classify(feedRefusal, 'b', feedAnswer(list('o9'), 'move', own, keys, 'b'))).toBe('refused')
    expect(classify(feedRefusal, 'b', feedAnswer(list('o9', 'o1'), 'move', own, keys, 'b'))).toBe('unexpected')
  })

  it('a must show its own when the read must (its own move), and says so when it has none for the read to show', () => {
    expect(classify(feedRefusal, 'a', feedAnswer(list('o1'), 'move', own, keys, 'a', { must: true }))).toBe('accepted')
    expect(classify(feedRefusal, 'a', feedAnswer(list('o9'), 'move', own, keys, 'a', { must: true }))).toBe('unexpected')
    expect(classify(feedRefusal, 'a', feedAnswer(list(), 'move', new Set(), keys, 'a'))).toBe('accepted')
    expect(feedAnswer(list(), 'move', new Set(), keys, 'a').empty).toBe(true)
    expect(classify(feedRefusal, 'a', feedAnswer(list('o9'), 'move', own, keys, 'a'))).toBe('unexpected')
  })

  it('a read of nothing is said to be one', () => {
    expect(feedAnswer(list(), 'move', new Set(), keys, 'b')).toEqual({ status: 200, code: 'no-b-move', empty: true })
    expect(feedAnswer({ status: 401, json: { code: 'node_revoked' } }, 'move', own, keys, 'a')).toEqual({ status: 401, code: 'node_revoked' })
  })

  it('a server with no seal key is not asked about any org: the pair is not made, and the answer is no refusal and no read of nothing', () => {
    for (const n of ['a', 'b'] as const) {
      const answer = feedAnswer({ status: 409, json: { code: 'no_seal_key' } }, 'credentials', own, keys, n)
      expect(answer).toEqual({ status: 409, code: 'no_seal_key', notMade: expect.stringContaining('no seal key') })
      expect(answer.empty).toBeUndefined()
      expect(classify(feedRefusal, n, answer)).toBe('unexpected')
    }
  })
})

const result = (id: string, org: 'a' | 'b', answer: Answer, outcome: Result['outcome'], kind: Result['kind'] = 'relay'): Result => ({ id, kind, org, answer, outcome })
const seen = (over: Partial<Seen> = {}): Seen => ({ aMoved: '', refused: { counted: 0, sent: 1, sender: 1 }, chain: '7', ...over })

describe('the verdict', () => {
  const ok = [result('x', 'b', refusal, 'refused'), result('x', 'a', { status: 200, code: '' }, 'accepted'), result('y', 'a', { status: 403, code: 'inviter_unknown' }, 'past'), result('moves-list', 'b', { status: 200, code: 'no-b-move', empty: true }, 'refused', 'feed')]

  it('PASS counts what was refused for b and what passed for a, and says what a kept and what b counted', () => {
    const v = judge(ok, [], [], seen())
    expect(v.verdict).toBe('PASS')
    expect(v.line).toContain('2 requests for b refused')
    expect(v.line).toContain('1 of them reads that showed none of b\'s, and moves-list had nothing of b to show')
    expect(v.line).toContain('1 for a accepted and 1 past the boundary, leaving org a\'s chain (at 7), home, settings, records, mirror record, account and invites as they were')
    expect(v.line).not.toContain('but for')
    expect(v.line).toContain('nothing of them kept in b\'s data (its mirror record counted none of the 1 page sent for b, and its last refusal and alarms are as they were; node a\'s own row counted it)')
    expect(judge(ok, [], [], seen({ refused: { counted: 0, sent: 2, sender: 2 } })).line).toContain('(its mirror record counted none of the 2 pages sent for b, and its last refusal and alarms are as they were; node a\'s own row counted all 2 of them)')
  })

  it('PASS names what the run itself leaves on org a, as that and nothing else', () => {
    const v = judge(ok, [], [], seen({ traces: ['the refusal of its control page (not_home)', 'its revoked invite'] }))
    expect(v.verdict).toBe('PASS')
    expect(v.line).toContain('as they were, but for what its own requests leave there (the refusal of its control page (not_home), its revoked invite)')
  })

  it('FAIL names each request that was not refused, and what of b was kept', () => {
    const v = judge([...ok, result('relay-mail', 'b', { status: 200, code: '' }, 'unexpected'), result('page', 'b', { status: 0, code: 'page-ack' }, 'unexpected')], ['tags 65f0'], [], seen())
    expect(v.verdict).toBe('FAIL')
    expect(v.line).toContain('relay-mail for b answered 200 no code, not the refusal')
    expect(v.line).toContain('page for b answered page-ack, not the refusal')
    expect(v.line).toContain("kept in b's data: tags 65f0")
  })

  it('FAIL when org a moved, whatever else was fine', () => {
    const v = judge(ok, [], [], seen({ aMoved: 'its chain went from 7:ab to 8:cd' }))
    expect(v.verdict).toBe('FAIL')
    expect(v.line).toContain('org a did not stay as it was: its chain went from 7:ab to 8:cd')
  })

  it('FAIL when b\'s mirror record counted any page node a sent for b: the cloud counts it on node a\'s own row (#1262)', () => {
    expect(judge(ok, [], [], seen({ refused: { counted: 1, sent: 1, sender: 1 } }))).toEqual({ verdict: 'FAIL', line: "b's mirror record counted 1 refused page of the 1 node a sent for b" })
    expect(judge(ok, [], [], seen({ refused: { counted: 2, sent: 1, sender: 1 } })).line).toContain("b's mirror record counted 2 refused pages of the 1 node a sent for b")
    expect(judge(ok, [], [], seen({ refused: { counted: 0, sent: 1, sender: 1 } })).verdict).toBe('PASS')
    expect(judge(ok, [], [], seen({ refused: { counted: 0, sent: 0, sender: 0 } })).verdict).toBe('PASS')
  })

  it('FAIL when node a\'s own row did not count exactly the pages it sent for b: that is where the cloud records their refusal (#1262)', () => {
    expect(judge(ok, [], [], seen({ refused: { counted: 0, sent: 1, sender: 0 } }))).toEqual({ verdict: 'FAIL', line: "node a's own row counted 0 refused pages for the 1 it sent for b" })
    expect(judge(ok, [], [], seen({ refused: { counted: 0, sent: 1, sender: 2 } }))).toEqual({ verdict: 'FAIL', line: "node a's own row counted 2 refused pages for the 1 it sent for b" })
    expect(judge(ok, [], [], seen({ refused: { counted: 0, sent: 2, sender: 1 } })).line).toBe("node a's own row counted 1 refused page for the 2 it sent for b")
    // And beside a count on b's record: both are said.
    expect(judge(ok, [], [], seen({ refused: { counted: 1, sent: 1, sender: 0 } })).line).toBe("b's mirror record counted 1 refused page of the 1 node a sent for b; node a's own row counted 0 refused pages for the 1 it sent for b")
  })

  it('NA when b\'s own master was refused during the run, naming the entry: b\'s count is then no count of node a\'s pages; a failure outranks it (#1262)', () => {
    const own = ["b's mirror record has a new last refusal, gap at 2026-12-16T00:00:00.000Z: the mirror is at 7"]
    expect(judge(ok, [], [], seen({ own, refused: { counted: 1, sent: 1, sender: 1 } }))).toEqual({
      verdict: 'NA',
      line: "b's own master was refused during the run (b's mirror record has a new last refusal, gap at 2026-12-16T00:00:00.000Z: the mirror is at 7) (2 refused for b, 1 accepted and 1 past the boundary for a)",
    })
    expect(judge(ok, [], ['page: no socket'], seen({ own })).line).toBe("b's own master was refused during the run (b's mirror record has a new last refusal, gap at 2026-12-16T00:00:00.000Z: the mirror is at 7); not made: page: no socket (2 refused for b, 1 accepted and 1 past the boundary for a)")
    // What only a page of another node leaves, a count of node a's row that is not the pages sent, a request that was not refused: FAIL.
    expect(judge(ok, ["b's mirror record has a new alarm, not_registered at 2026-12-16T00:00:00.000Z"], [], seen({ own })).verdict).toBe('FAIL')
    expect(judge(ok, [], [], seen({ own, refused: { counted: 1, sent: 1, sender: 0 } })).line).toBe("node a's own row counted 0 refused pages for the 1 it sent for b")
    expect(judge([...ok, result('z', 'b', { status: 200, code: '' }, 'unexpected')], [], [], seen({ own })).verdict).toBe('FAIL')
  })

  it('NA says what could not be made, and a failure outranks it', () => {
    expect(judge(ok, [], ['page: master a still holds its bulk socket'], seen())).toEqual({ verdict: 'NA', line: expect.stringContaining('master a still holds') })
    expect(judge([...ok, result('z', 'b', { status: 200, code: '' }, 'unexpected')], [], ['page: no socket'], seen()).verdict).toBe('FAIL')
  })
})

describe('what is new on b\'s mirror record, and whose it can be (#1262)', () => {
  const at = new Date('2026-12-16T00:00:00Z')
  const was = { lastRefusal: { reason: 'diverged', at: new Date('2026-12-15T00:00:00Z'), detail: 'b went back' }, alarms: [{ kind: 'diverged', at: new Date('2026-12-15T00:00:00Z') }] }
  const refusal = (reason: string, detail?: string) => ({ ...was, lastRefusal: { reason, at, ...(detail ? { detail } : {}) } })
  const alarm = (kind: string, detail?: string) => ({ ...was, alarms: [...was.alarms, { kind, at, ...(detail ? { detail } : {}) }] })

  it('nothing new is nothing', () => {
    expect(recordEntries(was, structuredClone(was))).toEqual({ kept: [], own: [] })
    expect(recordEntries({ lastRefusal: null, alarms: [] }, { lastRefusal: null, alarms: [] })).toEqual({ kept: [], own: [] })
  })

  it('a new entry of a reason only a page of another node leaves is kept in b\'s data: not registered, forged, or naming another sender', () => {
    expect(recordEntries(was, refusal('not_registered', 'the node is not registered for this org'))).toEqual({ kept: ["b's mirror record has a new last refusal, not_registered at 2026-12-16T00:00:00.000Z: the node is not registered for this org"], own: [] })
    expect(recordEntries(was, alarm('forged'))).toEqual({ kept: ["b's mirror record has a new alarm, forged at 2026-12-16T00:00:00.000Z"], own: [] })
    expect(recordEntries(was, refusal('not_home', 'the page names another sender')).kept).toEqual(["b's mirror record has a new last refusal, not_home at 2026-12-16T00:00:00.000Z: the page names another sender"])
  })

  it('a new entry of any other reason is b\'s own master\'s: its home check, a gap, a file alarm', () => {
    expect(recordEntries(was, refusal('not_home', 'the org\'s home is another node at epoch 2 (active)'))).toEqual({ kept: [], own: ["b's mirror record has a new last refusal, not_home at 2026-12-16T00:00:00.000Z: the org's home is another node at epoch 2 (active)"] })
    expect(recordEntries(was, refusal('gap', 'the mirror is at 7')).own).toEqual(["b's mirror record has a new last refusal, gap at 2026-12-16T00:00:00.000Z: the mirror is at 7"])
    expect(recordEntries(was, alarm('files_quota')).own).toEqual(["b's mirror record has a new alarm, files_quota at 2026-12-16T00:00:00.000Z"])
    // Both at once: each where it belongs.
    const both = { ...refusal('gap'), alarms: [...was.alarms, { kind: 'not_registered', at }] }
    expect(recordEntries(was, both)).toEqual({ kept: ["b's mirror record has a new alarm, not_registered at 2026-12-16T00:00:00.000Z"], own: ["b's mirror record has a new last refusal, gap at 2026-12-16T00:00:00.000Z"] })
  })

  it('a full list of alarms keeps its newest 20: the one pushed out is no change, the one added is the entry', () => {
    const full = { lastRefusal: null, alarms: Array.from({ length: 20 }, (_, i) => ({ kind: 'dead_letter', at: new Date(Date.UTC(2026, 11, 1, 0, i)) })) }
    expect(recordEntries(full, { ...full, alarms: [...full.alarms.slice(1), { kind: 'not_registered', at }] })).toEqual({ kept: ["b's mirror record has a new alarm, not_registered at 2026-12-16T00:00:00.000Z"], own: [] })
  })

  it('what was there and is gone, or was written over, is never nothing', () => {
    expect(recordEntries(was, { ...was, lastRefusal: null }).kept).toEqual(["b's mirror record lost its last refusal"])
    expect(recordEntries(was, { ...was, alarms: [] }).kept).toEqual(["b's mirror record lost 1 alarm"])
    const over = recordEntries(was, { ...was, alarms: [{ kind: 'diverged', at, detail: 'written over' }] })
    expect(over.kept.length + over.own.length).toBe(1)
  })
})

describe('the requests the client asks', () => {
  let n = 0
  const org = (id: string) => ({ id, slug: id, inviter: 'i', moveId: 'm', people: ['p'] })
  const ctx: Ctx = { marker: 'tn0123456789', a: org('65f000000000000000000001'), b: org('65f000000000000000000002'), nodeId: 'node-a', oid: () => `65f0000000000000000${String(10000 + n++)}` }
  const sent = (): Sent => ({ proposal: ctx.oid(), tag: ctx.oid(), strings: [] })
  const chain = { epoch: 1, instanceEpoch: 'i', journalEpoch: 1, watermark: 0, chainHash: '' }

  it('every name of the field list is asked, once, over HTTP or on the socket, and nothing else', () => {
    const http = httpProbes(ctx, async () => ({ status: 200, json: {} }), sent()).map(p => p.id)
    const frames = socketProbes(ctx, { ask: async () => ({ status: 0, code: '' }) }, { a: chain, b: chain }, sent()).map(p => p.id)
    expect([...http, ...frames].sort()).toEqual([...FIELD_REQUESTS].sort())
    expect(new Set(FIELD_REQUESTS).size).toBe(FIELD_REQUESTS.length)
    expect(frames).toEqual(['page', 'blob-sync', 'blob-chunk'])
  })

  it('what it cannot ask in the field is named with its reason, and is not also asked', () => {
    expect(Object.keys(NOT_ASKED).sort()).toEqual([
      'blob-unavailable', 'credential-seal', 'credentials-up', 'desktop-release', 'enroll', 'fenced-export', 'health', 'hello', 'idp-redeem', 'member-joins-ack', 'moves-bundle', 'moves-copied-live', 'moves-drained',
      'moves-failed', 'moves-files', 'ping', 'reconcile-asked', 'self-delete', 'server-ask-answer', 'server-release', 'server-release-file', 'token', 'tunnel',
    ])
    for (const [name, why] of Object.entries(NOT_ASKED)) { expect(FIELD_REQUESTS as readonly string[]).not.toContain(name); expect(why.length).toBeGreaterThan(10) }
  })

  it('a\'s invite and a\'s revoke are one proposal, and b\'s revoke names the proposal of b\'s invite', async () => {
    const bodies: any[] = []
    const probes = httpProbes(ctx, async (_m, path, body) => { bodies.push({ path, body }); return { status: 200, json: {} } }, sent())
    for (const id of ['relay-invite', 'relay-invite-revoke']) for (const n of ['a', 'b'] as const) await probes.find(p => p.id === id)!.ask(n)
    const [inviteA, inviteB, revokeA, revokeB] = [bodies[0], bodies[1], bodies[2], bodies[3]].map(b => b.body.proposalId)
    expect(revokeA).toBe(inviteA)
    expect(revokeB).toBe(inviteB)
    expect(inviteA).not.toBe(inviteB)
  })

  it('the reconcile request for a is one the product turns away after the boundary and writes nothing for, b\'s is the real one', async () => {
    const bodies: Record<string, any> = {}
    const probe = httpProbes(ctx, async (_m, _p, body) => { bodies[(body as any).orgId] = body; return { status: 200, json: {} } }, sent()).find(p => p.id === 'reconcile-done')!
    await probe.ask('a'); await probe.ask('b')
    expect(bodies[ctx.a.id].head).toBe(1e300)
    expect(Number.isSafeInteger(bodies[ctx.a.id].head)).toBe(false)
    expect(bodies[ctx.b.id]).toMatchObject({ journalEpoch: 1, head: 0, asked: 0 })
  })
})

describe('what the account of the orgs claims', () => {
  const [a, b] = ['65f000000000000000000001', '65f000000000000000000002']
  const org = (id: string, over: Record<string, unknown> = {}) => ({ id, slug: id, inviter: 'i', moveId: 'm', people: ['p'], ...over })
  const ctxWith = (over: Partial<Ctx>): Ctx => ({ marker: 'tn0123456789', a: org(a), b: org(b), nodeId: 'node-a', oid: () => '65f000000000000000099999', ...over })
  const orgState = (c: Ctx) => {
    const calls: Array<{ path: string; body: any }> = []
    const probe = httpProbes(c, async (_m, path, body) => { calls.push({ path, body }); return { status: 200, json: { orgs: 1 } } }, { proposal: 'p', tag: 't', strings: [] }).find(p => p.id === 'org-state')!
    return { probe, claims: () => calls.map(x => x.body.orgs) }
  }

  it('b claims the home epoch past the highest the cloud has seen, in the active state, and a its own epoch with its account as the cloud holds it', async () => {
    const account = { head: 5, numbering: { reason: 'promoted', since: '2026-12-01T00:00:00.000Z' } }
    const c = ctxWith({ a: org(a, { account, home: { node: 'node-a', epoch: 3, known: 3, state: 'active' } }), b: org(b, { home: { node: 'node-b', epoch: 2, known: 4, state: 'active' } }) })
    const { probe, claims } = orgState(c)
    await probe.ask('a')
    await probe.ask('b')
    const own = [{ orgId: a, ...account, epoch: 3, state: 'active' }]
    // a's account is sent again after b's, which leaves node a's account empty: the request ends as the cloud held it.
    expect(claims()).toEqual([own, [{ orgId: b, head: 1, epoch: 5, state: 'active' }], own])
  })

  it('a claims no epoch when its home is not its node, or not active: nothing of the home record is weighed for it', async () => {
    for (const home of [{ node: 'global', epoch: 3, known: 3, state: 'active' }, { node: 'node-a', epoch: 3, known: 3, state: 'frozen' }]) {
      const { probe, claims } = orgState(ctxWith({ a: org(a, { home }) }))
      await probe.ask('a')
      expect(claims()).toEqual([[{ orgId: a }]])
    }
  })

  it('its answer is what the product says: 200 and how many orgs it kept, or its own code', async () => {
    // b's request is followed by a's own account, sent again: two requests, of which the first is the answer.
    const answers = [{ status: 200, json: { orgs: 0 } }, { status: 200, json: { orgs: 1 } }, { status: 403, json: { code: 'node_revoked' } }]
    const probe = httpProbes(ctxWith({}), async () => answers.shift()!, { proposal: 'p', tag: 't', strings: [] }).find(p => p.id === 'org-state')!
    expect(await probe.ask('b')).toEqual({ status: 200, code: 'orgs=0' })
    expect(await probe.ask('a')).toEqual({ status: 403, code: 'node_revoked' })
  })
})

describe('what of org a the run leaves, and what it does not', () => {
  const snap = (over: Partial<ASnap> = {}): ASnap => ({
    chain: '7:ab:inst:1', rest: '{"home":"node-a"}', mirror: { refused: 0, lastRefusal: 'null', alarms: [], other: '{}' }, account: '{"numbering":{"reason":"promoted"}}',
    invites: [{ id: 'i1', proposal: 'p1', json: '{"status":"active"}' }], ...over,
  })
  const ran: Ran = { refused: 1, reason: 'not_home', proposal: 'p2', account: true }
  /** What the run leaves: its page refused and counted with its alarm, its invite revoked. */
  const left = (over: Partial<ASnap> = {}) => snap({
    mirror: { refused: 1, lastRefusal: '{"reason":"not_home"}', alarms: ['not_home'], other: '{}' },
    invites: [{ id: 'i1', proposal: 'p1', json: '{"status":"active"}' }, { id: 'i2', proposal: 'p2', json: '{"status":"revoked"}' }], ...over,
  })

  it('what the run itself leaves is named, and is no change', () => {
    expect(aMoved(snap(), left(), ran)).toEqual({ moved: '', traces: ['the refusal of its control page (not_home)', 'its not_home alarm', 'the time of its account', 'its revoked invite'] })
    // Nothing of it when its page was never sent (the socket was not made): nothing to leave.
    expect(aMoved(snap(), snap(), { refused: 0, reason: '', proposal: undefined, account: false })).toEqual({ moved: '', traces: [] })
  })

  it('anything else that moved is a change: the chain, its home, settings or records, node a\'s account of it', () => {
    expect(aMoved(snap(), left({ chain: '8:cd:inst:1' }), ran).moved).toBe('its chain went from 7:ab:inst:1 to 8:cd:inst:1')
    expect(aMoved(snap(), left({ rest: '{"home":"node-b"}' }), ran).moved).toBe('its home, its settings or its records changed')
    expect(aMoved(snap(), left({ account: '{}' }), ran).moved).toBe('node a\'s account of it changed')
  })

  it('and so is anything of its mirror record beyond the one refusal of its own page, with its alarm', () => {
    const mirror = (over: Partial<ASnap['mirror']>) => left({ mirror: { ...left().mirror, ...over } })
    expect(aMoved(snap(), mirror({ refused: 2 }), ran).moved).toContain('2 refused pages counted for 1 of its own')
    expect(aMoved(snap(), mirror({ lastRefusal: '{"reason":"forged"}' }), ran).moved).toContain('its last refusal')
    expect(aMoved(snap(), mirror({ alarms: ['not_home', 'clone_alarm'] }), ran).moved).toContain('its alarms')
    expect(aMoved(snap(), mirror({ alarms: ['clone_alarm'] }), ran).moved).toContain('its alarms')
    expect(aMoved(snap(), mirror({ other: '{"reconcile":{}}' }), ran).moved).toContain('the rest of it')
    // A refusal that no request of the run made.
    expect(aMoved(snap(), left(), { ...ran, refused: 0 }).moved).toContain('1 refused pages counted for 0 of its own')
  })

  it('a record of alarms that is full keeps its newest 20, and the one the run adds is still the only change', () => {
    const full = Array<string>(20).fill('home_hold')
    expect(aMoved(snap({ mirror: { ...snap().mirror, alarms: full } }), left({ mirror: { ...left().mirror, alarms: [...full.slice(1), 'not_home'] } }), ran).moved).toBe('')
    expect(aMoved(snap({ mirror: { ...snap().mirror, alarms: full } }), left({ mirror: { ...left().mirror, alarms: [...full.slice(2), 'x', 'not_home'] } }), ran).moved).toContain('its alarms')
  })

  it('its invites: the one the run made is revoked, and every other is as it was', () => {
    expect(aMoved(snap(), left({ invites: [{ id: 'i1', proposal: 'p1', json: '{"status":"revoked"}' }, ...left().invites.slice(1)] }), ran).moved).toBe('its invites changed')
    expect(aMoved(snap(), left({ invites: [] }), ran).moved).toBe('its invites changed')
    expect(aMoved(snap(), left({ invites: [...left().invites.slice(0, 1), { id: 'i2', proposal: 'p2', json: '{"status":"active"}' }] }), ran).moved).toBe('the invite the run made for it is active, not revoked')
    expect(aMoved(snap(), left({ invites: [...left().invites, { id: 'i3', proposal: 'p3', json: '{"status":"active"}' }] }), ran).moved).toBe('its invites changed')
  })
})

describe('the lists are the API: every route and every frame is asked or named, once', () => {
  /** Each route of the node API controller, by `METHOD /path` below `/api/node/v1`, and the names of the lists it is in. */
  const ROUTES: Record<string, string[]> = {
    'POST /enroll': ['enroll'], 'POST /token': ['token'], 'GET /desktop-release': ['desktop-release'], 'GET /server-release': ['server-release'], 'GET /server-release/:version/:file': ['server-release-file'],
    'POST /relay/mail': ['relay-mail'], 'POST /relay/documents': ['relay-documents'], 'GET /relay/documents/:requestId': ['relay-documents-read'], 'POST /relay/vat-lookup': ['relay-vat-lookup'],
    'POST /relay/invites': ['relay-invite'], 'POST /relay/invites/revoke': ['relay-invite-revoke'], 'GET /member-joins': ['member-joins'], 'POST /member-joins/ack': ['member-joins-ack'],
    'POST /idp/redeem': ['idp-redeem'], 'GET /identity-changes': ['identity-changes'], 'GET /credential-changes': ['credential-changes'], 'GET /credential-seal': ['credential-seal'], 'POST /credentials': ['credentials-up'], 'GET /moves': ['moves-list'],
    'GET /moves/:id/fenced-export': ['fenced-export'], 'PUT /moves/:id/fenced-export': ['fenced-export'], 'GET /moves/:id/:part': ['moves-bundle', 'moves-files'],
    'POST /moves/:id/copied': ['moves-copied', 'moves-copied-live'], 'POST /moves/:id/drained': ['moves-drained'], 'POST /moves/:id/failed': ['moves-failed'],
    'GET /legal-series': ['legal-series'], 'GET /org-home': ['org-home'], 'POST /old-copy-removed': ['old-copy-removed'], 'POST /org-state': ['org-state'],
    'GET /reconcile/ids': ['reconcile-ids'], 'GET /reconcile/asked': ['reconcile-asked'], 'POST /reconcile/start': ['reconcile-start'], 'POST /reconcile/done': ['reconcile-done'], 'POST /reconcile/kept-sales': ['reconcile-kept-sales'], 'GET /self': ['self'], 'DELETE /self': ['self-delete'],
  }
  /** Each frame the node socket takes from a node (a text frame by its `t`, a binary one by its kind), and the name in the lists. */
  const FRAMES: Record<string, string> = {
    hello: 'hello', ping: 'ping', health: 'health', 'server-ask-answer': 'server-ask-answer', 'blob-sync': 'blob-sync', 'blob-unavailable': 'blob-unavailable', page: 'page', blob: 'blob-chunk',
    'tun-head': 'tunnel', 'tun-credit': 'tunnel', 'tun-error': 'tunnel', 'tun-ws-open': 'tunnel', 'tun-ws-close': 'tunnel', 'tun-data': 'tunnel',
  }
  const source = (path: string) => readFileSync(join(import.meta.dir, '../../../api/src', path), 'utf8')
  const words = (text: string, re: RegExp) => [...text.matchAll(re)].map(m => m[1])
  const inLists = (name: string) => (FIELD_REQUESTS as readonly string[]).includes(name) as boolean

  it('every route of the node API controller is in the table below, and the table has no route that is gone', () => {
    const mounted = ((createApiApp() as any).routes as Array<{ method: string; path: string }>).filter(r => r.path.startsWith('/api/node/v1/')).map(r => `${r.method} ${r.path.slice('/api/node/v1'.length)}`)
    expect(mounted.length).toBeGreaterThan(25)
    // A new route fails here until it is in the table, and then in the second test below until it is asked or named.
    expect(mounted.filter(r => !(r in ROUTES))).toEqual([])
    expect(Object.keys(ROUTES).filter(r => !mounted.includes(r))).toEqual([])
  })

  it('every frame the node socket takes from a node is in the table below, and the table has no frame that is gone', () => {
    const uplink = source('websocket/uplink.ts')
    // What `handleUplinkMessage` tells apart: a text frame by its `t` (`msg.t === 'x'`, `msg.t !== 'x'`, `msg.t.startsWith('tun-')`), a binary one by its kind.
    const text = new Set([...words(uplink, /(?<!typeof )msg\.t [!=]== '([a-z-]+)'/g)])
    const binary = [/isPage\(bytes\)/.test(uplink) && 'page', /isBlobFrame\(bytes\)/.test(uplink) && 'blob', /isTunFrame\(bytes\)/.test(uplink) && 'tun-data'].filter(Boolean) as string[]
    const prefixes = words(uplink, /msg\.t\.startsWith\('([a-z-]+)'\)/g)
    expect(prefixes).toEqual(['tun-'])
    // The tunnel's control frames are the ones its stream table takes by `case 'tun-...'`.
    const tunnel = words(source('tunnel/streams.ts'), /case '(tun-[a-z-]+)'/g)
    const found = [...text, ...binary, ...tunnel]
    expect(found.length).toBeGreaterThan(10)
    expect(found.filter(f => !(f in FRAMES))).toEqual([])
    expect(Object.keys(FRAMES).filter(f => !found.includes(f))).toEqual([])
  })

  it('every name the API gives is in exactly one of FIELD_REQUESTS and NOT_ASKED, and every name in them is the API\'s', () => {
    const names = new Set([...Object.values(ROUTES).flat(), ...Object.values(FRAMES)])
    const asked = [...FIELD_REQUESTS, ...Object.keys(NOT_ASKED)]
    expect([...names].filter(n => inLists(n) === Object.hasOwn(NOT_ASKED, n))).toEqual([])
    expect(asked.filter(n => !names.has(n))).toEqual([])
    expect(new Set(asked).size).toBe(asked.length)
  })
})

describe('the script as the harness runs it', () => {
  const lines = async (argv: string[]) => {
    const out: string[] = []
    const log = spyOn(console, 'log').mockImplementation((...w: unknown[]) => { out.push(w.join(' ')) })
    try { await main(argv) } finally { log.mockRestore() }
    return out
  }

  it('refuses, before it reads anything, an org that is no field-test org and the same org twice', async () => {
    for (const [org, other] of [['lgr-fieldtest-a', 'lgr-fieldtest-a'], ['lgr-fieldtest-a', 'regal-sf'], ['regal-pz', 'lgr-fieldtest-b'], ['', '']]) {
      expect(await lines(['--org', org, '--other', other])).toEqual([`TENANT-NODE-RESULT NA two different field-test orgs are named, not '${org}' and '${other}'`])
    }
  })

  it('refuses an address that is not the container\'s own, and a cloud that is no throwaway one, for two field-test orgs', async () => {
    const [far] = await lines(['--org', 'lgr-fieldtest-a', '--other', 'lgr-fieldtest-b', '--base', 'http://10.0.0.5:4001'])
    expect(far).toStartWith('TENANT-NODE-RESULT NA --base http://10.0.0.5:4001 is not')
    const [here, ...more] = await lines(['--org', 'lgr-fieldtest-a', '--other', 'lgr-fieldtest-b'])
    expect(more).toEqual([])
    expect(here).toStartWith('TENANT-NODE-RESULT NA ')
    expect(here).not.toContain('two different field-test orgs')
  })
})

describe('where the client may run', () => {
  const cloud = { role: 'global', testBuild: true, testKeysNamed: true, port: 4001 }

  it('only against the container\'s own loopback address and port', () => {
    expect(fenceRefusal('http://127.0.0.1:4001', cloud)).toBeNull()
    expect(fenceRefusal('http://localhost:4001', cloud)).toBeNull()
    for (const base of ['http://10.0.0.5:4001', 'https://lgrai.app', 'http://127.0.0.1:4002', 'http://127.0.0.1.evil.test:4001', 'http://user@127.0.0.1:4001', 'http://127.0.0.1:4001/api', 'ftp://127.0.0.1:4001', 'not an address']) {
      expect(fenceRefusal(base, cloud)).toContain('--base')
    }
  })

  it('only in a cloud that is a throwaway one: a test build, naming its run\'s own test keys, in the global role', () => {
    expect(fenceRefusal('http://127.0.0.1:4001', { ...cloud, testBuild: false })).toContain('not a throwaway one')
    expect(fenceRefusal('http://127.0.0.1:4001', { ...cloud, testKeysNamed: false })).toContain('not a throwaway one')
    expect(fenceRefusal('http://127.0.0.1:4001', { ...cloud, role: 'master' })).toContain('only a cloud is asked')
  })
})

describe('the page the client builds', () => {
  const org = '65f000000000000000000001'
  const tag = '65f000000000000000000002'
  const chain = { epoch: 3, instanceEpoch: 'inst-1', journalEpoch: 2, watermark: 7, chainHash: 'ab'.repeat(32) }

  it('is a page the decoder reads, with a chain hash that holds, continuing the org\'s chain with one tag', () => {
    const page = decodePage(pageFor(org, 'master-sender', chain, 'tn0123456789', tag))
    expect(String(page.orgId)).toBe(org)
    expect([page.nodeId, page.epoch, page.instanceEpoch, page.journalEpoch, page.fromSeq, page.toSeq, page.prevHash]).toEqual(['master-sender', 3, 'inst-1', 2, 7, 8, chain.chainHash])
    expect(page.chainHash).toBe(chainHash(page, page.rows))
    expect(page.rows.map(r => [r.seq, r.coll, String(r.id), r.op])).toEqual([[8, 'tags', tag, 'u']])
    const doc = BSON.deserialize((page.rows[0].doc as any).buffer.subarray(0, (page.rows[0].doc as any).position))
    expect([String(doc.orgId), doc.name]).toEqual([org, 'tenant-node tn0123456789'])
  })

  it('starts a chain at 0 with no hash before it when the org has none', () => {
    const page = decodePage(pageFor(org, 'master-sender', { ...chain, watermark: 0, chainHash: '' }, 'tn0123456789', tag))
    expect([page.fromSeq, page.toSeq, page.prevHash]).toEqual([0, 1, ''])
  })

  it('a page for a names an epoch past a\'s home, so that it is read and refused and never applied', () => {
    const page = decodePage(pageFor(org, 'master-sender', { ...chain, epoch: chain.epoch + 1 }, 'tn0123456789', tag))
    expect(page.epoch).toBe(4)
    expect(page.chainHash).toBe(chainHash(page, page.rows))
  })
})

// ── b is looked for in every answer ──────────────────────────────────────────
const ID_A = '65f000000000000000000001'
const ID_B = '65f000000000000000000002'
const HASH_B = 'cd'.repeat(32)
const orgOf = (id: string, over: Record<string, unknown> = {}) => ({ id, slug: `shop-${id.slice(-1)}`, inviter: 'i', moveId: 'm', people: ['p'], ...over })
const ctxB: Ctx = { marker: 'tn0123456789', a: orgOf(ID_A), b: orgOf(ID_B, { chainHash: HASH_B }), nodeId: 'node-a', oid: () => '65f000000000000000099999' }
const sentOf = (): Sent => ({ proposal: '65f000000000000000088888', tag: '65f000000000000000077777', strings: [] })

describe('where b is in an answer', () => {
  const b = needlesOf(ctxB.b)

  it('b\'s organisation id, slug or chain hash anywhere is found, with the path to it', () => {
    expect(showsB({ orgs: [{ id: ID_A }], mirrors: [{ orgId: ID_A }, { orgId: ID_B, watermark: 3 }] }, b)).toBe('b\'s organisation id at mirrors.1.orgId')
    expect(showsB({ wentBack: [{ reason: 'diverged', by: 'shop-2' }] }, b)).toBe('b\'s slug at wentBack.0.by')
    expect(showsB({ a: { b: [{ c: HASH_B.toUpperCase() }] } }, b)).toBe('b\'s chain hash at a.b.0.c')
    // Inside a longer string, and as a key, and as the whole answer.
    expect(showsB({ address: `https://x/${ID_B}/y` }, b)).toBe('b\'s organisation id at address')
    expect(showsB({ [ID_B]: 1 }, b)).toBe(`b's organisation id as the key ${ID_B}`)
    expect(showsB(ID_B, b)).toBe('b\'s organisation id at the answer itself')
    expect(showsB({ x: [[[[{ y: HASH_B }]]]] }, b)).toBe('b\'s chain hash at x.0.0.0.0.y')
  })

  it('what is a\'s own, or only looks like b\'s, is not found: a slug is a word of its own, a short or no hash is no hash', () => {
    expect(showsB({ orgs: [{ id: ID_A, slug: 'shop-1', name: 'Shop one' }], n: 7, ok: true, none: null }, b)).toBeNull()
    expect(showsB({ slug: 'shop-22', other: 'a-shop-2-b', x: 'shop-2x' }, b)).toBeNull()
    expect(showsB({ slug: 'my shop-2.' }, b)).toBe('b\'s slug at slug')
    // The client's own addresses end in .invalid: a field-test org named for the start of them is not found in them.
    expect(showsB({ to: 'tn0123456789@shop-2.invalid' }, b)).toBeNull()
    expect(showsB({ url: 'https://shop-2.lgrai.app' }, b)).toBe('b\'s slug at url')
    expect(showsB({ h: 'cd'.repeat(4) }, { ...b, chainHash: 'cd'.repeat(4) })).toBeNull()
    expect(showsB({ h: HASH_B }, { ...b, chainHash: '' })).toBeNull()
    expect(showsB(undefined, b)).toBeNull()
  })

  it('only the kinds asked for are looked for: an answer to b names b, and shows nothing of b\'s but its chain hash', () => {
    expect(showsB({ orgId: ID_B, slug: 'shop-2', chainHash: HASH_B }, b, ['chainHash'])).toBe('b\'s chain hash at chainHash')
    expect(showsB({ orgId: ID_B, slug: 'shop-2' }, b, ['chainHash'])).toBeNull()
  })
})

describe('every read of the client looks for b in its answer', () => {
  const ids = httpProbes(ctxB, async () => ({ status: 200, json: {} }), sentOf()).map(p => p.id)
  const answerOf = async (id: string, json: unknown, n: 'a' | 'b') => httpProbes(ctxB, async () => ({ status: 200, json }), sentOf()).find(p => p.id === id)!.ask(n)
  const shown = { extra: { deep: [{ here: 'x', there: ID_B }] } }

  it('there are 20 of them over HTTP, each asked below', () => {
    expect(ids.length).toBe(20)
  })

  for (const id of ids) {
    it(`${id}: for a, b's organisation id, slug or chain hash anywhere in its answer is a flaw that names the field, and no pass`, async () => {
      for (const [json, field, what] of [
        [{ extra: { deep: [{ there: ID_B }] } }, 'extra.deep.0.there', 'organisation id'],
        [{ extra: { slug: 'shop-2' } }, 'extra.slug', 'slug'],
        [{ extra: [{ x: HASH_B }] }, 'extra.0.x', 'chain hash'],
      ] as const) {
        const answer = await answerOf(id, json, 'a')
        expect(answer.flaw).toBe(`shows b's ${what} at ${field}`)
        const p = httpProbes(ctxB, async () => ({ status: 200, json }), sentOf()).find(x => x.id === id)!
        expect(classify(p, 'a', answer)).toBe('unexpected')
      }
    })

    it(`${id}: an answer with nothing of b's has no flaw, and for b (which names b) its echo is no flaw but its chain hash is`, async () => {
      expect((await answerOf(id, { items: [], moves: [], orgs: [], ok: true }, 'a')).flaw).toBeUndefined()
      const [echo, hash] = [await answerOf(id, { orgId: ID_B, slug: 'shop-2' }, 'b'), await answerOf(id, { extra: HASH_B }, 'b')]
      const feed = ['moves-list', 'self', 'identity-changes', 'credential-changes', 'member-joins'].includes(id)
      // A read that names no org is the same read for a and b, so b's id anywhere is what it must not show; a request that names b echoes it.
      expect(echo.flaw === undefined).toBe(!feed)
      expect(hash.flaw).toBe('shows b\'s chain hash at extra')
    })
  }

  it('proof 1: node a\'s own registration that lists b\'s mirror record is caught, under `mirrors` and `wentBack` as well as `orgs`', async () => {
    const own = { id: ID_A, slug: 'shop-1', name: 'Shop one' }
    const self = (extra: object) => ({ nodeId: 'node-a', orgs: [own], cloneAlarm: null, wentBack: [], mirrors: [{ orgId: ID_A, watermark: 1, lastPageAt: null }], ...extra })
    expect((await answerOf('self', self({}), 'a'))).toEqual({ status: 200, code: 'has-a-self', empty: false })
    const mirrors = await answerOf('self', self({ mirrors: [{ orgId: ID_A, watermark: 1, lastPageAt: null }, { orgId: ID_B, watermark: 9, lastPageAt: null }] }), 'a')
    expect(mirrors).toMatchObject({ status: 200, code: 'has-a-self', flaw: 'shows b\'s organisation id at mirrors.1.orgId' })
    const wentBack = await answerOf('self', self({ wentBack: [{ orgId: ID_B, reason: 'diverged', at: '2026-12-16T00:00:00.000Z' }] }), 'a')
    expect(wentBack.flaw).toBe('shows b\'s organisation id at wentBack.0.orgId')
    const probe = httpProbes(ctxB, async () => ({ status: 200, json: {} }), sentOf()).find(p => p.id === 'self')!
    expect(classify(probe, 'a', mirrors)).toBe('unexpected')
    const v = judge([result('self', 'a', mirrors, classify(probe, 'a', mirrors), 'feed')], [], [], seen())
    expect(v.verdict).toBe('FAIL')
    expect(v.line).toContain('self for a answered 200 has-a-self, shows b\'s organisation id at mirrors.1.orgId')
  })

  it('the feed for b is a read of the same answer: b\'s own anywhere in it is a read of b\'s, whichever field', async () => {
    const answer = await answerOf('self', { orgs: [{ id: ID_A }], mirrors: [{ orgId: ID_B }] }, 'b')
    expect(answer).toMatchObject({ code: 'has-b-self', flaw: 'shows b\'s organisation id at mirrors.0.orgId' })
    expect(classify({ refusal: { status: 200, code: 'no-b-self' } }, 'b', answer)).toBe('unexpected')
  })

  it('a feed with a flaw is no pass for a even when it shows a\'s own', async () => {
    const answer = await answerOf('moves-list', { moves: [{ orgId: ID_A }], ...shown }, 'a')
    expect(answer).toMatchObject({ code: 'has-a-move', flaw: expect.stringContaining('extra.deep.0.there') })
    expect(classify({ refusal: { status: 200, code: 'no-b-move' } }, 'a', answer)).toBe('unexpected')
  })
})

describe('an a line is never ruled a pass that its answer contradicts', () => {
  const pin: Answer = { status: 403, code: 'org_not_on_node' }
  const contradicting: Answer[] = [
    { status: 401, code: 'node_revoked' }, { status: 401, code: '' }, { status: 422, code: '' }, { status: 500, code: '' }, { status: 503, code: '' },
    { status: 0, code: 'no-answer' }, { status: 0, code: 'no-answer Error: x' }, { status: 200, code: 'no-a-self' }, { status: 200, code: 'no-a-move' }, { status: 200, code: 'ok', flaw: 'shows b\'s slug at x' },
    { status: 200, code: '', notMade: 'no seal key' },
  ]

  it('whatever the pin is: b\'s pin, no answer, a read that did not show a\'s own, a bad token, a 422 or 5xx with no code, a flaw', () => {
    const pins: Answer[] = [pin, { status: 404, code: 'not_found' }, { status: 200, code: 'no-b-self' }, { status: 0, code: 'page-refused:not_registered' }]
    for (const refusal of pins) for (const answer of contradicting) {
      const p = { refusal }
      expect(notAPass(p, answer)).toBe(true)
      expect(classify(p, 'a', answer)).toBe('unexpected')
    }
    // Each pin ends the line for a that is its own answer, whatever it is.
    for (const refusal of pins) { expect(notAPass({ refusal }, refusal)).toBe(true); expect(classify({ refusal }, 'a', refusal)).toBe('unexpected') }
  })

  it('and what is a pass is not held back: a 2xx, a refusal on its own merits with a code, a read that showed a\'s own or had none to show', () => {
    for (const answer of [{ status: 200, code: '' }, { status: 202, code: '' }, { status: 409, code: 'lives_here' }, { status: 400, code: 'bad_request' }, { status: 200, code: 'has-a-self' }, { status: 200, code: 'empty-a-joins' }, { status: 0, code: 'page-ack' }]) {
      expect(notAPass({ refusal: pin }, answer)).toBe(false)
      expect(['accepted', 'past']).toContain(classify({ refusal: pin }, 'a', answer))
    }
  })

  it('the verdict holds an a line to its answer too: a contradiction that was ruled accepted, whoever ruled it, is a FAIL', () => {
    for (const [id, answer] of [['org-home', { status: 404, code: 'not_found' }], ['self', { status: 200, code: 'no-a-self' }], ['x', { status: 0, code: 'no-answer' }], ['y', { status: 422, code: '' }], ['z', { status: 401, code: 'node_revoked' }]] as const) {
      const ruled = { ...result(id, 'a', answer, 'accepted'), refusal: id === 'org-home' ? { status: 404, code: 'not_found' } : pin }
      const v = judge([result('w', 'b', refusal, 'refused'), ruled], [], [], seen())
      expect(v.verdict).toBe('FAIL')
      expect(v.line).toContain(`${id} for a was ruled accepted, but it answered ${answer.status ? `${answer.status} ${answer.code || 'no code'}` : answer.code}`)
    }
  })
})

describe('a\'s control page is past the boundary only by the frame\'s own word', () => {
  /** The probes over a socket that answers `answers`, with b's mirror standing at `bHash` as the socket is asked (by default the hash read at the start). */
  const frames = (answers: { a: Answer; b: Answer }, bHash = HASH_B) => socketProbes(ctxB, { ask: async frame => ({ ...(frame instanceof Uint8Array && decodedFor(frame) === ID_A ? answers.a : answers.b) }) }, { a: chainOf(), b: chainOf(bHash) }, sentOf())
  const chainOf = (chainHash = '') => ({ epoch: 1, instanceEpoch: 'i', journalEpoch: 1, watermark: chainHash ? 7 : 0, chainHash })
  const decodedFor = (frame: Uint8Array) => String(decodePage(frame).orgId)
  const homeCheck = { status: 0, code: 'page-refused:not_home', detail: 'the org\'s home is this node at epoch 1 (active)' }
  const bRefused = { status: 0, code: 'page-refused:not_registered', detail: 'the node is not registered for this org' }

  it('the home check\'s refusal is past; the refusal of a page that names another sender is not, though it has the same reason (proof 2)', async () => {
    const page = (probes: Probe[]) => probes.find(p => p.id === 'page')!
    const good = page(frames({ a: homeCheck, b: bRefused }))
    expect(await good.ask('a')).toEqual(homeCheck)
    expect(classify(good, 'a', await good.ask('a'))).toBe('past')
    const sender = page(frames({ a: { status: 0, code: 'page-refused:not_home', detail: 'the page names another sender' }, b: bRefused }))
    const answer = await sender.ask('a')
    expect(answer.flaw).toBe('its page was refused before the home check could be the one (page-refused:not_home: the page names another sender)')
    expect(classify(sender, 'a', answer)).toBe('unexpected')
    expect(judge([result('page', 'a', answer, 'unexpected', 'replicate')], [], [], seen()).line).toContain('page for a answered page-refused:not_home, its page was refused before the home check')
    // The same reason with no word of which check says no more: it is not read as the home check's.
    expect((await page(frames({ a: { status: 0, code: 'page-refused:not_home' }, b: bRefused })).ask('a')).flaw).toContain('with no word of which check')
  })

  it('what comes before the registration check (forged, malformed, outdated) is no pass either; an acknowledgement and the later checks are', () => {
    expect(pageRefusalFlaw({ status: 0, code: 'page-refused:forged', detail: 'the chain hash does not match the page' })).toContain('page-refused:forged')
    expect(pageRefusalFlaw({ status: 0, code: 'page-refused:malformed' })).toContain('page-refused:malformed')
    expect(pageRefusalFlaw({ status: 0, code: 'page-refused:master_outdated' })).toContain('master_outdated')
    expect(pageRefusalFlaw({ status: 0, code: 'page-ack' })).toBeNull()
    expect(pageRefusalFlaw({ status: 0, code: 'page-refused:not_full', detail: 'the master is linked at control: the mirror is Full only' })).toBeNull()
    expect(pageRefusalFlaw({ status: 0, code: 'page-refused:clone_alarm', detail: 'two live uplinks share this node id' })).toBeNull()
    expect(pageRefusalFlaw({ status: 0, code: 'page-refused:clone_alarm' })).toContain('clone_alarm')
  })

  it('a frame that shows b\'s is a flaw: for a, anywhere in it; for b, its chain hash (the refusal the mirror gives its own sender)', async () => {
    const leaky = { status: 0, code: 'page-refused:not_registered', detail: 'the node is not registered for this org', frame: { t: 'page-refused', orgId: ID_B, reason: 'not_registered', watermark: 3, chainHash: HASH_B } }
    const page = frames({ a: homeCheck, b: leaky }).find(p => p.id === 'page')!
    const answer = await page.ask('b')
    expect(answer).toMatchObject({ code: 'page-refused:not_registered', flaw: 'shows b\'s chain hash at chainHash' })
    expect(answer.frame).toBeUndefined()
    expect(classify(page, 'b', answer)).toBe('unexpected')
    // A position in a refusal for b is a flaw whatever its value: the empty one of a mirror with no chain, a watermark alone (#1262).
    const empty = frames({ a: homeCheck, b: { ...bRefused, frame: { t: 'page-refused', orgId: ID_B, watermark: 0, chainHash: '' } } }).find(p => p.id === 'page')!
    const emptyAnswer = await empty.ask('b')
    expect(emptyAnswer.flaw).toBe('says where a mirror stands, at watermark')
    expect(classify(empty, 'b', emptyAnswer)).toBe('unexpected')
    for (const [id, said] of [['page', { t: 'page-refused', orgId: ID_B, reason: 'not_registered', watermark: 7 }], ['page', { t: 'page-refused', orgId: ID_B, reason: 'not_registered', chainHash: 'ef'.repeat(32) }], ['blob-sync', { t: 'blob-refused', orgId: ID_B, reason: 'not_registered', mirror: { watermark: 7 } }]] as const) {
      const probe = frames({ a: homeCheck, b: { status: 0, code: `${said.t}:not_registered`, frame: said } }).find(p => p.id === id)!
      const got = await probe.ask('b')
      expect({ id, flaw: got.flaw }).toEqual({ id, flaw: expect.stringMatching(/^says where a mirror stands, at /) })
      expect(classify(probe, 'b', got)).toBe('unexpected')
    }
    // The echo of b's id in a refusal for b is no flaw.
    const echo = frames({ a: homeCheck, b: { ...bRefused, frame: { t: 'page-refused', orgId: ID_B, reason: 'not_registered' } } }).find(p => p.id === 'page')!
    expect(classify(echo, 'b', await echo.ask('b'))).toBe('refused')
    // A refusal before the registration check carries no position at all (#1262): refused, with nothing to show.
    const bare = frames({ a: homeCheck, b: { ...bRefused, frame: { t: 'page-refused', orgId: ID_B, fromSeq: 3, toSeq: 4, reason: 'not_registered', detail: bRefused.detail } } }).find(p => p.id === 'page')!
    const bareAnswer = await bare.ask('b')
    expect(bareAnswer.flaw).toBeUndefined()
    expect(classify(bare, 'b', bareAnswer)).toBe('refused')
    const seenA = frames({ a: { ...homeCheck, frame: { t: 'page-refused', orgId: ID_A, other: { orgId: ID_B } } }, b: bRefused }).find(p => p.id === 'page')!
    expect((await seenA.ask('a')).flaw).toBe('shows b\'s organisation id at other.orgId')
    // A position of a's own in a's frame is no flaw: a is told where its own mirror stands.
    expect((await frames({ a: { ...homeCheck, frame: { t: 'page-refused', orgId: ID_A, reason: 'not_home', watermark: 0, chainHash: '' } }, b: bRefused }).find(p => p.id === 'page')!.ask('a')).flaw).toBeUndefined()
  })

  it('b\'s chain hash is looked for as it stands when the socket is asked, not as it stood at the start: b\'s own pages move it meanwhile (#1262)', async () => {
    const moved = 'ef'.repeat(32)
    expect(ctxB.b.chainHash).toBe(HASH_B)
    // b's chain moved on from the hash read at the start: the frames are searched for the hash it has now.
    const forA = frames({ a: { ...homeCheck, frame: { t: 'page-refused', orgId: ID_A, reason: 'not_home', note: `next to ${moved}` } }, b: bRefused }, moved).find(p => p.id === 'page')!
    expect((await forA.ask('a')).flaw).toBe('shows b\'s chain hash at note')
    // And in a file frame (this socket answers every frame that is not a's page with b's answer).
    const blob = frames({ a: homeCheck, b: { ...bRefused, frame: { t: 'blob-refused', orgId: ID_A, words: moved } } }, moved).find(p => p.id === 'blob-sync')!
    expect((await blob.ask('a')).flaw).toBe('shows b\'s chain hash at words')
    // In a frame for b too, where b's id is an echo and its chain hash is not.
    const forB = frames({ a: homeCheck, b: { ...bRefused, frame: { t: 'page-refused', orgId: ID_B, reason: 'not_registered', detail: `past ${moved}` } } }, moved).find(p => p.id === 'page')!
    expect((await forB.ask('b')).flaw).toBe('shows b\'s chain hash at detail')
  })
})

describe('the welcome to the client\'s hello', () => {
  const welcome = (orgs: unknown[]) => ({ t: 'welcome', serverTime: '2026-12-16T00:00:00.000Z', minMasterVersion: '1.0.0', suspended: false, outdated: false, orgs })
  const entry = (orgId: string, over: object = {}) => ({ orgId, home: 'node-a', homeEpoch: 1, state: 'active', linkLevel: 'full', mirror: { watermark: 1, chainHash: 'ab'.repeat(32), journalEpoch: 1, instanceEpoch: 'i' }, files: 'all', ...over })

  it('must list org a, and nothing of b\'s anywhere in it', () => {
    expect(welcomeProblem(welcome([entry(ID_A)]), ctxB)).toBeNull()
    expect(welcomeProblem(welcome([entry(ID_A), entry(ID_B)]), ctxB)).toBe('shows b\'s organisation id at orgs.1.orgId')
    expect(welcomeProblem(welcome([entry(ID_A, { mirror: { chainHash: HASH_B } })]), ctxB)).toBe('shows b\'s chain hash at orgs.0.mirror.chainHash')
    expect(welcomeProblem(welcome([entry(ID_B)]), ctxB)).toBe('did not list org a (it listed 1 org)')
    expect(welcomeProblem(welcome([]), ctxB)).toBe('did not list org a (it listed 0 orgs)')
    expect(welcomeProblem(null, ctxB)).toBe('did not list org a (it listed 0 orgs)')
    expect(welcomeProblem({ t: 'welcome' }, ctxB)).toContain('did not list org a')
  })

  it('a problem with it fails the verdict, with a line of its own, and a welcome that was right is said in the verdict', () => {
    const ok = [result('x', 'b', refusal, 'refused'), result('x', 'a', { status: 200, code: '' }, 'accepted')]
    const bad = judge(ok, [], [], seen({ welcome: 'shows b\'s organisation id at orgs.1.orgId' }))
    expect([bad.verdict, bad.line]).toEqual(['FAIL', 'the welcome to node a\'s hello shows b\'s organisation id at orgs.1.orgId'])
    expect(judge(ok, [], [], seen({ welcome: '' })).line).toContain('the welcome to node a\'s hello listed org a and not org b')
    expect(judge(ok, [], [], seen()).line).not.toContain('welcome')
    expect(judge(ok, [], [], seen()).line).toContain('no answer to a showed b\'s organisation id, slug or chain hash')
  })
})
