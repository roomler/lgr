import { User } from 'db/models'

/**
 * #1729: one inspection or restore at a time in this server. The next one waits for its turn, and is told how many are before it.
 *
 * A person has one place, whatever organisations they are in, and an organisation has one. Each has a time ({@link timeFor}).
 */
interface Place { orgId: string; person: string; go: () => void; moved: (ahead: number) => void }
/** The first one works, the others wait. */
const line: Place[] = []
/** As many as may stand in it. With each one's time bounded, so is the wait of the last. */
const LINE_MAX = 10

const refusal = (code: string, message: string) => Object.assign(new Error(`${message}. Nothing was changed`), { code })

/**
 * Does `work` when its turn comes. A second one of the same organisation or the same person is refused in words. `moved` hears how
 * many are before it: when it begins to wait, and whenever the line moves; 0 when it begins to work.
 */
export async function inTurn<T>(of: { orgId: string; person: string; moved?: (ahead: number) => void }, work: () => Promise<T>): Promise<T> {
  if (line.some(p => p.orgId === of.orgId)) throw refusal('restore_in_line', 'an inspection or a restore of this organisation is working or waiting its turn already. Wait until it has ended')
  if (line.some(p => p.person === of.person)) throw refusal('restore_person_in_line', 'you have an inspection or a restore of another organisation that is working or waiting its turn. Wait until it has ended')
  if (line.length >= LINE_MAX) throw refusal('restore_line_full', 'too many inspections and restores are waiting on this server. Try again later')
  let me!: Place
  const turn = new Promise<void>(go => { me = { orgId: of.orgId, person: of.person, go, moved: of.moved ?? (() => { /* nobody asked */ }) } })
  line.push(me)
  const waits = line.length > 1
  if (waits) me.moved(line.length - 1)
  else me.go()
  try {
    await turn
    if (waits) me.moved(0)
    return await work()
  } finally {
    line.splice(line.indexOf(me), 1)
    line[0]?.go()
    line.slice(1).forEach((p, i) => p.moved(i + 1))
  }
}

/** Who a run's place belongs to: the person, who may be a member of many organisations. With nobody named, the organisation. */
export async function personOf(orgId: string, actor?: { userId?: string }): Promise<string> {
  if (!actor?.userId) return `org:${orgId}`
  const member = await User.findById(actor.userId, { identityId: 1 }).lean().exec()
  return String(member?.identityId ?? actor.userId)
}

/**
 * How long one inspection or restore may take from when its bundle is unpacked, in ms. About six times what the shops' take
 * (307 MiB in 219,000 rows: 2 minutes), and three times what FR-13 §2.3 expects after ten years.
 */
export const timeFor = (bundle: { bytes: number; rows: number }): number => 5 * 60_000 + 700 * (bundle.bytes / 1024 / 1024) + bundle.rows
