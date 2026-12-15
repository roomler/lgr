import { describe, it, expect } from 'bun:test'
import { classify, judge, movesListAnswer, pageFor, type Answer, type Probe, type Result } from '../../../../scripts/tenant-node-client'
import { BSON, chainHash, decodePage } from 'services/biz/replication/pages'

/**
 * The field test of FR-20 criterion 38 (roomler/lgr#1262): what its client decides. The requests it makes are checked
 * against the product's own answers in `integration/tenant-node-client.flow.test.ts`; here, how an answer is judged,
 * what the verdict says, and that the page it builds is a page the product's decoder and chain read.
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
    expect(classify(page, 'a', { status: 0, code: 'page-refused:gap' })).toBe('past')
    expect(classify(page, 'a', { status: 0, code: 'page-refused:not_registered' })).toBe('unexpected')
  })
})

const result = (id: string, org: 'a' | 'b', answer: Answer, outcome: Result['outcome']): Result => ({ id, kind: 'relay', org, answer, outcome })

describe('the verdict', () => {
  const ok = [result('x', 'b', refusal, 'refused'), result('x', 'a', { status: 200, code: '' }, 'accepted'), result('y', 'a', { status: 403, code: 'inviter_unknown' }, 'past')]

  it('PASS counts what was refused for b and what passed for a', () => {
    const v = judge(ok, [], [])
    expect(v.verdict).toBe('PASS')
    expect(v.line).toContain('1 requests for b refused')
    expect(v.line).toContain('1 for a accepted and 1 past the boundary')
  })

  it('FAIL names each request that was not refused, and what of b was kept', () => {
    const v = judge([...ok, result('relay-mail', 'b', { status: 200, code: '' }, 'unexpected'), result('page', 'b', { status: 0, code: 'page-ack' }, 'unexpected')], ['tags 65f0'], [])
    expect(v.verdict).toBe('FAIL')
    expect(v.line).toContain('relay-mail for b answered 200 no code, not the refusal')
    expect(v.line).toContain('page for b answered page-ack, not the refusal')
    expect(v.line).toContain("kept in b's data: tags 65f0")
  })

  it('NA says what could not be made, and a failure outranks it', () => {
    expect(judge(ok, [], ['page: master a still holds its bulk socket'])).toEqual({ verdict: 'NA', line: expect.stringContaining('master a still holds') })
    expect(judge([...ok, result('z', 'b', { status: 200, code: '' }, 'unexpected')], [], ['page: no socket']).verdict).toBe('FAIL')
  })
})

describe("the move list is read for the org's own move", () => {
  const org = { id: 'o1', slug: 's', inviter: 'i', moveId: 'm1' }
  it('says whether the org has a move in it', () => {
    const list = { status: 200, json: { moves: [{ id: 'm1', orgId: 'o1' }] } }
    expect(movesListAnswer(list, org, 'a')).toEqual({ status: 200, code: 'has-a-move' })
    expect(movesListAnswer(list, { ...org, id: 'o2' }, 'b')).toEqual({ status: 200, code: 'no-b-move' })
    expect(movesListAnswer({ status: 401, json: { code: 'unauthenticated' } }, org, 'a')).toEqual({ status: 401, code: 'unauthenticated' })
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
})
