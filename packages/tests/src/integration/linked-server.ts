import { Elysia } from 'elysia'
import { randomBytes } from 'crypto'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { createApiApp } from '../../../api/src/api.js'
import { Identity, OrgHome, ServerNode } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode } from 'services/biz/node/node.service'

/**
 * FR-20.42 (B29): the linked server that the invitation suites share. `linked-invite.flow` proposes
 * and revokes through it, `linked-join.flow` accepts what it proposed.
 */

const ENROLL = 'https://lgrai.app/api/node/v1/enroll'
const TOKEN = 'https://lgrai.app/api/node/v1/token'

/**
 * A server registered for a new org and home of it, the way the mirror's suites make one. The cloud's
 * copy of the org's people is made first: once the org lives on the server, the cloud writes none of
 * its users.
 */
export async function aLinkedServer() {
  const org = await createTestOrg({ name: 'Shop Co' } as any)
  const person = (first: string, extra: Record<string, unknown> = {}) => Identity.create({
    email: `${first.toLowerCase()}-${randomBytes(3).toString('hex')}@shop.test`, firstName: first, lastName: 'Shop',
    password: '$argon2id$v=19$m=65536,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA', ...extra,
  }) as Promise<any>
  const member = (who: any, extra: Record<string, unknown> = {}) =>
    createTestUser(org._id, { role: 'admin', identityId: who._id, email: who.email, firstName: who.firstName, lastName: 'Shop', ...extra } as any) as Promise<any>
  const ana = await person('Ana')
  const anaMember = await member(ana)
  // An active person whose membership was ended, a person deactivated on the cloud, and a member of another org.
  const cleo = await person('Cleo')
  await member(cleo, { isActive: false, deactivatedAt: new Date() })
  const dora = await person('Dora', { isActive: false })
  await member(dora)
  const stranger = await person('Stranger')
  const elsewhere = await createTestOrg({ name: 'Other Co' } as any)
  await createTestUser(elsewhere._id, { identityId: stranger._id, email: stranger.email } as any)

  const stub = makeNodeStub()
  const { code } = await mintNodeEnrollmentCode(String(org._id), String(anaMember._id))
  await enrollNode({ ...nodeEnrollBody(stub, ENROLL, { linkLevel: 'full' }), code } as any, [ENROLL])
  const nodeToken = (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN }), [TOKEN])).token
  await OrgHome.collection.insertOne({ orgId: org._id, home: stub.nodeId, epoch: 1, state: 'active', since: new Date() } as any)
  forgetAllHomes()
  return {
    orgId: String(org._id), oid: org._id as any, otherOrgId: String(elsewhere._id),
    ana, anaMember, cleo, dora, stranger,
    nodeId: stub.nodeId, nodeToken, app: new Elysia().use(createApiApp()),
  }
}
export type LinkedServer = Awaited<ReturnType<typeof aLinkedServer>>

/** A second org on the same server, homed there, with Ana a member of it on the cloud. */
export async function aSecondOrgOn(s: LinkedServer) {
  const org = await createTestOrg({ name: 'Second Co' } as any)
  await createTestUser(org._id, { role: 'admin', identityId: s.ana._id, email: s.ana.email } as any)
  await ServerNode.updateOne({ _id: s.nodeId }, { $addToSet: { orgIds: org._id } })
  await OrgHome.collection.insertOne({ orgId: org._id, home: s.nodeId, epoch: 1, state: 'active', since: new Date() } as any)
  forgetAllHomes()
  return String(org._id)
}
