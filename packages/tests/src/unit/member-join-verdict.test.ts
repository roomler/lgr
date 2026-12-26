import { describe, it, expect } from 'bun:test'
import { joinVerdict, type JoinFacts, type JoinVerdict } from 'services/biz/identity/member-join-verdict'
import { JOIN_REFUSALS } from 'services/biz/identity/member-join.service'

/**
 * FR-20.42 (B29): what a linked server does with one join the cloud lists (message 3). One pure decision
 * from the join and what the server holds: TAKE (make the person and the membership), PRESENT (the
 * membership is already this person's: acknowledge again), REFUSE with one of the four reasons, or WAIT
 * (nothing written, nothing acknowledged, a later round decides). The order of the rules is their
 * precedence, and every row where two apply is here.
 */

const ORG = 'a00000000000000000000001'
const OTHER_ORG = 'a00000000000000000000002'
const PERSON = 'b00000000000000000000001'
const SOMEONE = 'b00000000000000000000002'
const JOIN = { orgId: ORG, person: { iid: PERSON, email: 'lena@shop.test' } }

/** A linked server where the org lives, holding nothing of this join: TAKE. */
const clear: JoinFacts = { linked: true, homeHere: true, item: null, memberRow: null, otherMembership: false, addressHeldBy: null, addressInOrg: false }
const facts = (over: Partial<JoinFacts>): JoinFacts => ({ ...clear, ...over })

const TAKE: JoinVerdict = { verdict: 'take' }
const PRESENT: JoinVerdict = { verdict: 'present' }
const refuse = (reason: (typeof JOIN_REFUSALS)[number]): JoinVerdict => ({ verdict: 'refuse', reason })
const wait = (why: Extract<JoinVerdict, { verdict: 'wait' }>['why']): JoinVerdict => ({ verdict: 'wait', why })

const mine = { orgId: ORG, identityId: PERSON }
const withdrawn = { state: 'withdrawn' }
const heldKnown = { iid: SOMEONE, cloudKnows: true }
const heldUnknown = { iid: SOMEONE, cloudKnows: false }
const heldUntold = { iid: SOMEONE, cloudKnows: null }

// B40: the membership the item named (`held`), its local person, and what the adoption is checked against.
const ADOPT: JoinVerdict = { verdict: 'adopt' }
const LOCAL = 'b00000000000000000000003'
const named = { orgId: ORG, identityId: LOCAL }
const asInvited = { personKnown: false, address: 'lena@shop.test', invited: 'lena@shop.test', shared: false }
const b40 = (over: Partial<JoinFacts> = {}, member: Partial<typeof asInvited> = {}): Partial<JoinFacts> => ({ held: true, memberRow: named, heldMember: { ...asInvited, ...member }, addressProven: true, ...over })

const ROWS: Array<[string, Partial<JoinFacts>, JoinVerdict]> = [
  ['nothing of the join is here: take', {}, TAKE],

  // The server is not linked: it takes nothing and refuses nothing.
  ['a server that is not linked waits', { linked: false }, wait('not_linked')],
  ['a server that is not linked waits, even for a withdrawn item', { linked: false, item: withdrawn }, wait('not_linked')],
  ['a server that is not linked waits, even for a membership that is present', { linked: false, memberRow: mine }, wait('not_linked')],

  // The organisation does not live here in the active state.
  ['an org that does not live here, active, waits', { homeHere: false }, wait('not_home')],
  ['an org that does not live here waits, even for a withdrawn item', { homeHere: false, item: withdrawn }, wait('not_home')],
  ['an org that does not live here waits, even when the id is taken', { homeHere: false, memberRow: { orgId: ORG, identityId: SOMEONE } }, wait('not_home')],
  ['an org that does not live here waits, even when the address is held by a person the cloud does not know', { homeHere: false, addressHeldBy: heldUnknown }, wait('not_home')],

  // The row under the membership's id: what exists is acknowledged, whatever the item says.
  ['the membership is this person\'s, in this org: present', { memberRow: mine }, PRESENT],
  ['present, even when the person has another membership here', { memberRow: mine, otherMembership: true }, PRESENT],
  ['present, even when the address is held by a person the cloud does not know', { memberRow: mine, addressHeldBy: heldUnknown }, PRESENT],
  ['present, whatever the item\'s state', { memberRow: mine, item: { state: 'sent' } }, PRESENT],
  ['present, even when the item is withdrawn', { memberRow: mine, item: withdrawn }, PRESENT],
  ['the id is another person\'s, in this org: refused', { memberRow: { orgId: ORG, identityId: SOMEONE } }, refuse('member_id_taken')],
  ['the id is this person\'s, in another org: refused', { memberRow: { orgId: OTHER_ORG, identityId: PERSON } }, refuse('member_id_taken')],
  ['the id is a membership without a person: refused', { memberRow: { orgId: ORG, identityId: null } }, refuse('member_id_taken')],
  ['the id is taken, even when the person is a member already', { memberRow: { orgId: ORG, identityId: SOMEONE }, otherMembership: true }, refuse('member_id_taken')],
  ['the id is taken, even when the address is held by a person the cloud knows', { memberRow: { orgId: OTHER_ORG, identityId: SOMEONE }, addressHeldBy: heldKnown }, refuse('member_id_taken')],
  ['the id is this person\'s in another org: member_id_taken, even when the item is withdrawn', { item: withdrawn, memberRow: { orgId: OTHER_ORG, identityId: PERSON } }, refuse('member_id_taken')],
  ['the id is another person\'s: member_id_taken, even when the item is withdrawn', { item: withdrawn, memberRow: { orgId: ORG, identityId: SOMEONE } }, refuse('member_id_taken')],
  ['the id is a membership without a person: member_id_taken, even when the item is withdrawn', { item: withdrawn, memberRow: { orgId: ORG, identityId: null } }, refuse('member_id_taken')],

  // The item for this proposalId.
  ['a withdrawn item refuses', { item: withdrawn }, refuse('withdrawn')],
  ['a withdrawn item refuses, even when the person is a member already', { item: withdrawn, otherMembership: true }, refuse('withdrawn')],
  ['a withdrawn item refuses, even when the address is held by a person the cloud knows', { item: withdrawn, addressHeldBy: heldKnown }, refuse('withdrawn')],
  ['a withdrawn item refuses, even when the address is held by a person the cloud does not know', { item: withdrawn, addressHeldBy: heldUnknown }, refuse('withdrawn')],
  ['a waiting item does not refuse', { item: { state: 'queued' } }, TAKE],
  ['an item being sent does not refuse', { item: { state: 'sending' } }, TAKE],
  ['a recorded item does not refuse', { item: { state: 'sent' } }, TAKE],
  ['a failed item does not refuse (given up after 45 days, or refused)', { item: { state: 'failed' } }, TAKE],

  // Another membership of that person in this org.
  ['the person is a member here already: refused', { otherMembership: true }, refuse('already_member')],
  ['a member already, even when the address is held by a person the cloud does not know', { otherMembership: true, addressHeldBy: heldUnknown }, refuse('already_member')],
  ['a member already, even when the address is held by a person the cloud knows', { otherMembership: true, addressHeldBy: heldKnown }, refuse('already_member')],

  // The address is held here by another person.
  ['the address is held by a person the cloud knows: wait for the identity feed', { addressHeldBy: heldKnown }, wait('address_governed')],
  ['the address is held by a person the cloud does not know: refused', { addressHeldBy: heldUnknown }, refuse('address_held')],
  ['the address is held by a person nothing here says the cloud knows or not: wait', { addressHeldBy: heldUntold }, wait('address_untold')],
  ['the address held by a person the cloud does not know, the item waiting: refused', { addressHeldBy: heldUnknown, item: { state: 'queued' } }, refuse('address_held')],

  // Another membership of this org (another person's, or no person's) has the address: the take would fail on it.
  ['a membership of this org has the address: wait', { addressInOrg: true }, wait('address_member')],
  ['a membership of this org has the address, the item recorded: wait', { addressInOrg: true, item: { state: 'sent' } }, wait('address_member')],
  ['a server that is not linked waits, even when a membership of this org has the address', { linked: false, addressInOrg: true }, wait('not_linked')],
  ['an org that does not live here waits, even when a membership of this org has the address', { homeHere: false, addressInOrg: true }, wait('not_home')],
  ['present, even when a membership of this org has the address', { memberRow: mine, addressInOrg: true }, PRESENT],
  ['the id is taken, even when a membership of this org has the address', { memberRow: { orgId: ORG, identityId: SOMEONE }, addressInOrg: true }, refuse('member_id_taken')],
  ['a withdrawn item refuses, even when a membership of this org has the address', { item: withdrawn, addressInOrg: true }, refuse('withdrawn')],
  ['a member already, even when a membership of this org has the address', { otherMembership: true, addressInOrg: true }, refuse('already_member')],
  ['the address held by a person the cloud knows, and in this org: wait for the identity feed', { addressHeldBy: heldKnown, addressInOrg: true }, wait('address_governed')],
  ['the address held by a person the cloud does not know, and in this org: refused', { addressHeldBy: heldUnknown, addressInOrg: true }, refuse('address_held')],
  ['the address held by a person nothing here tells of, and in this org: wait', { addressHeldBy: heldUntold, addressInOrg: true }, wait('address_untold')],

  // B40: the membership the item named is adopted only as it was invited.
  ['B40: the membership the item named, as invited: adopt', b40(), ADOPT],
  ['B40: one that names no person, at its own address: adopt', b40({ memberRow: { orgId: ORG, identityId: null } }), ADOPT],
  ['B40: its own local person holds the address: adopt', b40({ addressHeldBy: { iid: LOCAL, cloudKnows: null } }), ADOPT],
  ['B40: a membership of another org under the id: member_id_taken', b40({ memberRow: { orgId: OTHER_ORG, identityId: LOCAL } }), refuse('member_id_taken')],
  ['B40: an item that named a membership which is gone: refused, never taken', b40({ memberRow: null, heldMember: undefined }), refuse('member_changed')],
  ['B40: nothing read of the membership: refused', b40({ heldMember: undefined }), refuse('member_changed')],
  ['B40: its person is one the cloud knows: refused', b40({}, { personKnown: true }), refuse('member_changed')],
  ['B40: its address is no longer the join\'s: refused', b40({}, { address: 'moved@shop.test' }), refuse('member_changed')],
  ['B40: the item invited another address: refused', b40({}, { invited: 'old@shop.test' }), refuse('member_changed')],
  ['B40: its person holds another membership here: refused', b40({}, { shared: true }), refuse('member_shared')],
  // Mend 3: an address the cloud did not say is proven adopts nothing; an older cloud says nothing.
  ['B40: the cloud does not say the address is proven: refused', b40({ addressProven: false }), refuse('address_unproven')],
  ['B40: the cloud says nothing of the address (an older one): refused', b40({ addressProven: undefined }), refuse('address_unproven')],
  ['B40: an unproven address of a membership that names no person: refused', b40({ memberRow: { orgId: ORG, identityId: null }, addressProven: undefined }), refuse('address_unproven')],
  ['B40: a membership already this person\'s needs no proof: present', b40({ memberRow: { orgId: ORG, identityId: PERSON }, addressProven: undefined }), { verdict: 'present' }],
  ['B40: a plain join needs no proof: take', { addressProven: undefined }, TAKE],
  ['B40: a withdrawn item refuses first', b40({ item: withdrawn }, { shared: true }), refuse('withdrawn')],
  ['B40: the person holds another membership of the org: already_member', b40({ otherMembership: true }), refuse('already_member')],
  ['B40: another person holds the address: wait', b40({ memberRow: { orgId: ORG, identityId: null }, addressHeldBy: heldUntold }), wait('address_untold')],
]

describe('what a linked server does with a join (joinVerdict)', () => {
  for (const [name, over, expected] of ROWS) {
    it(name, () => {
      expect(joinVerdict(JOIN, facts(over))).toEqual(expected)
    })
  }

  it('refuses only with a reason of the cloud\'s list', () => {
    const reasons = ROWS.map(([, over]) => joinVerdict(JOIN, facts(over))).flatMap(v => (v.verdict === 'refuse' ? [v.reason] : []))
    // #1412 mend 1 (N5): `member_accounts_differ` is the round's own (`member-join-take.service.ts#decideTogether`), never
    // one join's verdict: it is on the cloud's list all the same.
    expect([...new Set(reasons)].sort()).toEqual(JOIN_REFUSALS.filter(r => r !== 'member_accounts_differ').sort())
    expect(JOIN_REFUSALS).toContain('member_accounts_differ')
  })

  it('reads no other field of the join than its org and its person', () => {
    // A join of another org whose id row is this person's in OUR org is not present: the org is the join's.
    expect(joinVerdict({ orgId: OTHER_ORG, person: { iid: PERSON } }, facts({ memberRow: mine }))).toEqual(refuse('member_id_taken'))
    expect(joinVerdict({ orgId: ORG, person: { iid: SOMEONE } }, facts({ memberRow: { orgId: ORG, identityId: SOMEONE } }))).toEqual(PRESENT)
  })
})
