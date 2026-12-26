/**
 * What a master's health frame says of its orgs, beside the machine (FR-20.98–20.101, plan step
 * P3-8): read by the supervisor through the control socket's status, once a minute, and carried to
 * lgrai.app, which raises the alarms (`node-alarms.ts`).
 *
 * - `lastBackupAt`: the newest completed backup of any org written here. FR-20.101: older than 26
 *   hours is an alarm.
 * - `fenced`: the orgs this server is fenced for (a promotion made lgrai.app their home while it was
 *   away, P3-6d). FR-20.101: a fenced master is an alarm, until a person deals with what it holds.
 * - `outboxQueued`: what waits to go to the internet (mail, documents to read, FR-20.100).
 * - `orgAdmins` (#1445): for each org whose home is this server, the identity ids of its active Administrators, and the
 *   org's name, language and time zone: what lgrai.app's grace mail reads at link level Control, where its own copy of
 *   the org's people and settings is as old as the move. The supervisor sends it when it changes, and once an hour.
 *   ⚠ It fails alone: a failure to read it leaves the field out (lgrai.app then keeps the last list it heard), never
 *   the backup, fencing and outbox figures, which raise the alarms.
 */
import { nodeRole } from 'config'
import { BackupRun, GRACE_HOME_MAX_ADMINS, Org, OrgHome, Outbox, Role, User } from 'db/models'
import { thisNode } from 'db/home/home'
import { logger } from '../../logger/logger.js'

export interface MasterHealth {
  lastBackupAt: string | null
  fenced: number
  outboxQueued: number
  /** Absent when it could not be read this time (it fails alone): the supervisor then sends none. */
  orgAdmins?: OrgAdmins[]
}

/**
 * #1445: one org homed here, as lgrai.app's grace mail needs it. ⚠ Identity ids ONLY of the people: never a name, an
 * address or anything else about a person leaves the server this way (lgrai.app holds the addresses, `Identity`).
 */
export interface OrgAdmins {
  orgId: string
  /** The identity ids of the org's active Administrators (role `all`), sorted, at most {@link GRACE_HOME_MAX_ADMINS}. */
  identityIds: string[]
  /** The org's display name, language and time zone, as the org set them here. */
  name?: string
  locale?: string
  timezone?: string
}

/** The most orgs one frame names: a server homes a handful. */
export const ORG_ADMINS_MAX_ORGS = 100

export async function masterHealth(): Promise<MasterHealth | null> {
  if (nodeRole() !== 'master') return null
  const homes: any[] = await OrgHome.find({ home: thisNode() }, { orgId: 1, state: 1 }).lean()
  const [last, outboxQueued, orgAdmins]: [any, number, OrgAdmins[] | undefined] = await Promise.all([
    homes.length
      ? BackupRun.findOne({ orgId: { $in: homes.map(h => h.orgId) }, status: 'completed', completedAt: { $exists: true } }, { completedAt: 1 }).sort({ completedAt: -1 }).lean()
      : null,
    Outbox.countDocuments({ state: { $in: ['queued', 'sending'] } }),
    // A fenced org's home is lgrai.app now (a promotion): this server is not its home, and says nothing of it.
    // It fails alone (#1456 mend 1): no field, so lgrai.app keeps the last list, and the figures above still go.
    orgAdminsOf(homes.filter(h => h.state !== 'fenced').map(h => h.orgId)).catch((err: unknown) => {
      logger.warn({ err: String(err) }, 'The org admins could not be read for the health frame; it goes without them')
      return undefined
    }),
  ])
  return {
    lastBackupAt: last?.completedAt ? new Date(last.completedAt).toISOString() : null,
    fenced: homes.filter(h => h.state === 'fenced').length,
    outboxQueued,
    ...(orgAdmins ? { orgAdmins } : {}),
  }
}

/**
 * #1445: the identity ids of each org's active Administrators (the role's `all`, FR-27; an active membership), and the
 * org's name, language and time zone. A person with no identity id (not linked to lgrai.app) is not listed: lgrai.app
 * could not reach them. ⚠ Each query reads only the fields it names: no email or name of a person is read here.
 */
export async function orgAdminsOf(orgIds: readonly unknown[]): Promise<OrgAdmins[]> {
  const ids = orgIds.slice(0, ORG_ADMINS_MAX_ORGS)
  if (!ids.length) return []
  const [orgs, roles]: [any[], any[]] = await Promise.all([
    Org.find({ _id: { $in: ids } }, { name: 1, 'settings.locale': 1, 'settings.timezone': 1 }).lean(),
    Role.find({ orgId: { $in: ids }, all: true }, { _id: 1 }).lean(),
  ])
  const people: any[] = roles.length
    ? await User.find(
      { orgId: { $in: ids }, roleId: { $in: roles.map(r => r._id) }, isActive: { $ne: false }, identityId: { $exists: true, $ne: null } },
      { orgId: 1, identityId: 1 },
    ).lean()
    : []
  const byOrg = new Map<string, Set<string>>()
  for (const p of people) {
    const set = byOrg.get(String(p.orgId)) ?? new Set<string>()
    set.add(String(p.identityId))
    byOrg.set(String(p.orgId), set)
  }
  return orgs
    .map(o => {
      const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
      const out: OrgAdmins = { orgId: String(o._id), identityIds: [...(byOrg.get(String(o._id)) ?? [])].sort().slice(0, GRACE_HOME_MAX_ADMINS) }
      const name = text(o.name)
      const locale = text(o.settings?.locale)
      const timezone = text(o.settings?.timezone)
      return { ...out, ...(name ? { name } : {}), ...(locale ? { locale } : {}), ...(timezone ? { timezone } : {}) }
    })
    .sort((a, b) => a.orgId.localeCompare(b.orgId))
}
