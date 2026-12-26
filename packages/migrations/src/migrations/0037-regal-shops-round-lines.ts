import type { Migration, MigrationContext } from '../types.js'

type Db = MigrationContext['db']

/**
 * #1537 (owner, 2026-12-22): "rounding per line item needs to be config per org, default=on for pz and sf". The setting
 * is `Org.settings.invoicing.roundLines`; unset reads as no, what every org did before. This turns it on for the two
 * shops and their test copies, on this node's orgs only (`orgFilter`): a new document there rounds each line's net to
 * the cent before it sums them (`config/line-rounding`).
 *
 * It writes that one key, `true`, by its dotted path, on an org where it is unset: a value somebody chose since is
 * theirs. No document is touched: each keeps the rule it was made with. A node without those orgs (a master, a fresh
 * database) finds none and writes nothing. Each org turned on gets an audit entry (the system's, `migration 0037-…`)
 * naming the field, from unset to `true`. Undo: unset the key on the orgs those entries name, or switch it off in
 * Settings → Organization.
 *
 * The test copies are named because the daily copy job (`lgr-org-sync`, `services/biz/org-clone`) does not carry an
 * org's settings over: a copy takes them once, when it is created.
 *
 * Idempotent: an org written once is no longer unset; the write is conditional on that. Expand only: the release
 * before reads no such key.
 */

/** The orgs, named here: a released file never changes with the code. */
const SLUGS = ['regal-pz', 'regal-sf', 'test-regal-pz', 'test-regal-sf']
const KEY = 'settings.invoicing.roundLines'
const ACTOR = 'migration 0037-regal-shops-round-lines'

/** `orgFilter` names the org in `orgId`, for tenant data. On `orgs` it is the document's own id. */
const homeOrgs = (orgFilter: Record<string, unknown>): Record<string, unknown> => ('orgId' in orgFilter ? { _id: orgFilter.orgId } : {})

async function orgsToTurnOn(db: Db, orgFilter: Record<string, unknown>): Promise<Array<{ _id: unknown; slug?: string }>> {
  return db.collection('orgs').find(
    { ...homeOrgs(orgFilter), slug: { $in: SLUGS }, [KEY]: { $exists: false } },
    { projection: { slug: 1 } },
  ).toArray()
}

export const regalShopsRoundLines: Migration = {
  id: '0037-regal-shops-round-lines',
  description: 'A new document of regal-pz, regal-sf and their test copies rounds each line to the cent before the sum: settings.invoicing.roundLines goes on where it is unset (#1537)',
  async preview({ db, orgFilter }: MigrationContext) {
    const orgs = await orgsToTurnOn(db, orgFilter)
    return orgs.length ? orgs.map(o => `on: ${o.slug ?? ''} (${String(o._id)})`) : ['nothing to change']
  },
  async up({ db, log, orgFilter }) {
    const orgs = await orgsToTurnOn(db, orgFilter)
    let written = 0
    for (const org of orgs) {
      // The filter says it again: only what is still unset, whatever was read above.
      const r = await db.collection('orgs').updateOne({ _id: org._id, [KEY]: { $exists: false } }, { $set: { [KEY]: true } })
      if (!r.modifiedCount) continue
      written++
      await db.collection('auditlogs').insertOne({
        orgId: org._id,
        actor: { kind: 'system', name: ACTOR },
        action: 'update',
        module: 'admin',
        entityType: 'organization',
        entityId: org._id,
        entityName: org.slug ?? '',
        changes: [{ field: KEY, oldValue: null, newValue: true }],
        timestamp: new Date(),
      })
      log(`lines rounded: ${String(org._id)} (${org.slug ?? ''}); undo: unset ${KEY}`)
    }
    log(`orgs whose new documents now round each line: ${written} of ${orgs.length}`)
  },
}
