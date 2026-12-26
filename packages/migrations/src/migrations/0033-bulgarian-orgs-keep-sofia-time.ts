import type { Migration, MigrationContext } from '../types.js'

type Db = MigrationContext['db']

/**
 * A Bulgarian org keeps Bulgarian time (#1402).
 *
 * `Org.settings.timezone` defaulted to `Europe/Berlin` (the model, and every path that creates an org,
 * `defaultOrgSettings`), an hour behind Sofia. An org's day, its documents' default dates and its numbers' year are
 * counted in that zone, so from 00:00 to 01:00 Sofia time such an org's day was still the day before, and on
 * 1 January its year the year before. From this release the default is `Europe/Sofia`; this moves the orgs that took
 * Berlin from the default and are Bulgarian.
 *
 * An org moves when ALL of these hold, on this node's orgs only (`orgFilter`):
 * - its zone is `Europe/Berlin`;
 * - it is Bulgarian: an address's country names Bulgaria; or no address names a country, and its ЕИК (`taxNumber`, or
 *   the digits of its VAT number) passes the ЕИК's check digit, or its VAT number is `BG…`, or an address is written as
 *   a Bulgarian one (Cyrillic city or street with a four-digit postal code);
 * - no person ever set its zone: no audit entry of it, other than the system's, names a `timezone` or
 *   `settings.timezone` field among its changes. A save of the settings page is no such entry: the page never sends the
 *   zone (`org-save-payload.ts`), and its audit row names no field, so it says nothing of the zone.
 * Any other org is left as it is, a German one above all.
 *
 * Each move writes, for the undo, an audit entry on the org (the system's, `migration 0033-…`, field
 * `settings.timezone`, from and to) and a log line naming the org's id. Undo: set `settings.timezone` back to
 * `Europe/Berlin` on the orgs those entries name.
 *
 * Idempotent: a moved org is no longer on Berlin; the write is conditional on the zone it read. Expand only: the release
 * before reads `Europe/Sofia` as it reads any zone. On production on 2026-12-20, 0 of the 82 Berlin orgs met it: none
 * names a country, an ЕИК, a VAT number or an address.
 */

/** The zones, named here: a released file never changes with the code. */
const FROM = 'Europe/Berlin'
const TO = 'Europe/Sofia'
const ACTOR = 'migration 0033-bulgarian-orgs-keep-sofia-time'

/** The names a country field gives Bulgaria: its codes, and its name in the languages an address is written in. */
const BULGARIA = new Set(['bg', 'bgr', 'bulgaria', 'република българия', 'българия', 'bulgarien', 'bulgarie', 'bulgaria (bg)'])

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const namesBulgaria = (country: unknown): boolean => BULGARIA.has(text(country).toLowerCase())

/** An ЕИК / БУЛСТАТ of 9 or 13 digits whose check digits hold (the Registry Agency's algorithm). */
export function isBulgarianEik(value: unknown): boolean {
  const d = text(value).replace(/^BG/i, '')
  if (!/^(\d{9}|\d{13})$/.test(d)) return false
  const n = d.split('').map(Number)
  const check = (digits: number[], first: number[], second: number[]): number => {
    let r = digits.reduce((s, x, i) => s + x * first[i], 0) % 11
    if (r === 10) {
      r = digits.reduce((s, x, i) => s + x * second[i], 0) % 11
      if (r === 10) r = 0
    }
    return r
  }
  if (check(n.slice(0, 8), [1, 2, 3, 4, 5, 6, 7, 8], [3, 4, 5, 6, 7, 8, 9, 10]) !== n[8]) return false
  if (n.length === 9) return true
  return check(n.slice(8, 12), [2, 7, 3, 5], [4, 9, 5, 7]) === n[12]
}

const CYRILLIC = /[Ѐ-ӿ]/

/** Whether an org is Bulgarian by what it stores. Exported for its test. */
export function isBulgarianOrg(org: { addresses?: any[]; taxNumber?: unknown; vatNumber?: unknown }): boolean {
  const addresses = Array.isArray(org.addresses) ? org.addresses : []
  const countries = addresses.map(a => text(a?.country)).filter(Boolean)
  if (countries.length) return countries.some(namesBulgaria)
  if (isBulgarianEik(org.taxNumber) || isBulgarianEik(org.vatNumber)) return true
  if (/^BG\s*\d{9,10}$/i.test(text(org.vatNumber))) return true
  return addresses.some(a => /^\d{4}$/.test(text(a?.postalCode)) && (CYRILLIC.test(text(a?.city)) || CYRILLIC.test(text(a?.street))))
}

/** `orgFilter` names the org in `orgId`, for tenant data. On `orgs` it is the document's own id. */
const homeOrgs = (orgFilter: Record<string, unknown>): Record<string, unknown> => ('orgId' in orgFilter ? { _id: orgFilter.orgId } : {})

async function orgsToMove(db: Db, orgFilter: Record<string, unknown>): Promise<Array<{ _id: unknown; slug?: string }>> {
  const berlin = await db.collection('orgs').find(
    { ...homeOrgs(orgFilter), 'settings.timezone': FROM },
    { projection: { slug: 1, addresses: 1, taxNumber: 1, vatNumber: 1 } },
  ).toArray()
  const bulgarian = berlin.filter((o: any) => isBulgarianOrg(o))
  if (!bulgarian.length) return []
  // A zone a person set is theirs: a row a person wrote whose changes name the zone. ⚠ Not any save of the org: the
  // settings page never sends a zone (`org-save-payload.ts`), so its row (`org.controller.ts`, which names no field)
  // says nothing of it, and counting it skipped the very orgs this is for.
  const setByPerson = new Set((await db.collection('auditlogs').distinct('orgId', {
    orgId: { $in: bulgarian.map((o: any) => o._id) },
    'actor.kind': { $ne: 'system' },
    'changes.field': { $in: ['timezone', 'settings.timezone'] },
  })).map(String))
  return bulgarian.filter((o: any) => !setByPerson.has(String(o._id))).map((o: any) => ({ _id: o._id, slug: o.slug }))
}

export const bulgarianOrgsKeepSofiaTime: Migration = {
  id: '0033-bulgarian-orgs-keep-sofia-time',
  description: 'A Bulgarian org whose time zone is the old default Europe/Berlin, and which no person set, keeps Bulgarian time (Europe/Sofia): its day and its numbers\' year are counted there (#1402)',
  async preview({ db, orgFilter }: MigrationContext) {
    const orgs = await orgsToMove(db, orgFilter)
    return orgs.length ? orgs.map(o => `${FROM} → ${TO}: ${o.slug ?? ''} (${String(o._id)})`) : ['nothing to change']
  },
  async up({ db, log, orgFilter }) {
    const orgs = await orgsToMove(db, orgFilter)
    let moved = 0
    for (const org of orgs) {
      // The filter says it again: only what is still on Berlin, whatever was read above.
      const r = await db.collection('orgs').updateOne({ _id: org._id, 'settings.timezone': FROM }, { $set: { 'settings.timezone': TO } })
      if (!r.modifiedCount) continue
      moved++
      await db.collection('auditlogs').insertOne({
        orgId: org._id,
        actor: { kind: 'system', name: ACTOR },
        action: 'update',
        module: 'admin',
        entityType: 'organization',
        entityId: org._id,
        entityName: org.slug ?? '',
        changes: [{ field: 'settings.timezone', oldValue: FROM, newValue: TO }],
        timestamp: new Date(),
      })
      log(`moved to ${TO}: ${String(org._id)} (${org.slug ?? ''}); undo: set settings.timezone back to ${FROM}`)
    }
    log(`orgs moved from ${FROM} to ${TO}: ${moved} of ${orgs.length}`)
  },
}
