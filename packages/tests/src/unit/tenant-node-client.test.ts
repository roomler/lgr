import { describe, it, expect } from 'bun:test'
import { FIELD_REQUESTS, NOT_ASKED, classify, feedAnswer, fenceRefusal, httpProbes, judge, pageFor, socketProbes, type Answer, type Ctx, type Probe, type Result, type Seen, type Sent } from '../../../../scripts/tenant-node-client'
import { BSON, chainHash, decodePage } from 'services/biz/replication/pages'

/**
 * The field test of FR-20 criterion 38 (roomler/lgr#1262): what its client decides. The requests it makes are checked
 * against the product's own answers in `integration/tenant-node-client.flow.test.ts`, and what the node API does for
 * another node in `integration/node-api-other-node.flow.test.ts`; here, how an answer is judged, what the verdict says,
 * which requests the client asks, where it may run, and that the page it builds is a page the product's decoder reads.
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

  it('a read of nothing is said to be one, and a server with no seal key is delivered no credentials', () => {
    expect(feedAnswer(list(), 'move', new Set(), keys, 'b')).toEqual({ status: 200, code: 'no-b-move', empty: true })
    expect(feedAnswer({ status: 409, json: { code: 'no_seal_key' } }, 'credentials', own, keys, 'b')).toEqual({ status: 200, code: 'no-b-credentials', empty: true })
    expect(feedAnswer({ status: 409, json: { code: 'no_seal_key' } }, 'credentials', own, keys, 'a')).toEqual({ status: 200, code: 'empty-a-credentials', empty: true })
    expect(feedAnswer({ status: 401, json: { code: 'node_revoked' } }, 'move', own, keys, 'a')).toEqual({ status: 401, code: 'node_revoked' })
  })
})

const result = (id: string, org: 'a' | 'b', answer: Answer, outcome: Result['outcome'], kind: Result['kind'] = 'relay'): Result => ({ id, kind, org, answer, outcome })
const seen = (over: Partial<Seen> = {}): Seen => ({ aMoved: '', refused: { counted: 1, sent: 1 }, chain: '7', ...over })

describe('the verdict', () => {
  const ok = [result('x', 'b', refusal, 'refused'), result('x', 'a', { status: 200, code: '' }, 'accepted'), result('y', 'a', { status: 403, code: 'inviter_unknown' }, 'past'), result('moves-list', 'b', { status: 200, code: 'no-b-move', empty: true }, 'refused', 'feed')]

  it('PASS counts what was refused for b and what passed for a, and says what a kept and what b counted', () => {
    const v = judge(ok, [], [], seen())
    expect(v.verdict).toBe('PASS')
    expect(v.line).toContain('2 requests for b refused')
    expect(v.line).toContain('1 of them reads that showed none of b\'s, and moves-list had nothing of b to show')
    expect(v.line).toContain('1 for a accepted and 1 past the boundary, leaving org a\'s chain (at 7), numbering and records as they were')
    expect(v.line).toContain('its mirror counted 1 refused page for 1 sent')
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

  it('FAIL when b\'s refused count did not rise by exactly the pages sent for b', () => {
    expect(judge(ok, [], [], seen({ refused: { counted: 2, sent: 1 } })).line).toContain("b's mirror record counted 2 refused pages for 1 sent")
    expect(judge(ok, [], [], seen({ refused: { counted: 0, sent: 1 } })).verdict).toBe('FAIL')
    expect(judge(ok, [], [], seen({ refused: { counted: 0, sent: 0 } })).verdict).toBe('PASS')
  })

  it('NA says what could not be made, and a failure outranks it', () => {
    expect(judge(ok, [], ['page: master a still holds its bulk socket'], seen())).toEqual({ verdict: 'NA', line: expect.stringContaining('master a still holds') })
    expect(judge([...ok, result('z', 'b', { status: 200, code: '' }, 'unexpected')], [], ['page: no socket'], seen()).verdict).toBe('FAIL')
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
    expect(Object.keys(NOT_ASKED).sort()).toEqual(['blob-unavailable', 'fenced-export', 'idp-redeem', 'member-joins-ack', 'moves-bundle', 'moves-copied-live', 'moves-drained', 'moves-failed', 'moves-files'])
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
