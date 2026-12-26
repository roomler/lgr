import type { Migration, MigrationContext } from '../types.js'

type Db = MigrationContext['db']

/**
 * #1485 (owner, 2026-12-21): "Line item without article should be a per org config, and for pz and sf off (not allowed
 * any more)." The setting is `Org.settings.invoicing.allowTypedLines`; unset reads as allowed, what every org did
 * before. This turns it off on the two shops and their test copies, on this node's orgs only (`orgFilter`): a sales
 * document there takes only articles of the catalogue, for every role.
 *
 * It writes that one key, `false`, by its dotted path, on an org where it is unset: a value somebody chose since is
 * theirs. A node without those orgs (a master, a fresh database) finds none and writes nothing. Each org turned off
 * gets an audit entry (the system's, `migration 0036-…`) naming the field, from unset to `false`. Undo: unset the key
 * on the orgs those entries name, or switch it on in Settings → Organization.
 *
 * The test copies are named because the daily copy job (`lgr-org-sync`, `services/biz/org-clone`) does not carry an
 * org's settings over: a copy takes them once, when it is created.
 *
 * Idempotent: an org written once is no longer unset; the write is conditional on that. Expand only: the release
 * before reads no such key.
 */

/** The orgs, named here: a released file never changes with the code. */
const SLUGS = ['regal-pz', 'regal-sf', 'test-regal-pz', 'test-regal-sf']
const KEY = 'settings.invoicing.allowTypedLines'
const ACTOR = 'migration 0036-regal-sales-lines-need-an-article'

/** `orgFilter` names the org in `orgId`, for tenant data. On `orgs` it is the document's own id. */
const homeOrgs = (orgFilter: Record<string, unknown>): Record<string, unknown> => ('orgId' in orgFilter ? { _id: orgFilter.orgId } : {})

async function orgsToTurnOff(db: Db, orgFilter: Record<string, unknown>): Promise<Array<{ _id: unknown; slug?: string }>> {
  return db.collection('orgs').find(
    { ...homeOrgs(orgFilter), slug: { $in: SLUGS }, [KEY]: { $exists: false } },
    { projection: { slug: 1 } },
  ).toArray()
}

export const regalSalesLinesNeedAnArticle: Migration = {
  id: '0036-regal-sales-lines-need-an-article',
  description: 'A sales document of regal-pz, regal-sf and their test copies takes no line without an article: settings.invoicing.allowTypedLines goes off where it is unset (#1485)',
  async preview({ db, orgFilter }: MigrationContext) {
    const orgs = await orgsToTurnOff(db, orgFilter)
    return orgs.length ? orgs.map(o => `off: ${o.slug ?? ''} (${String(o._id)})`) : ['nothing to change']
  },
  async up({ db, log, orgFilter }) {
    const orgs = await orgsToTurnOff(db, orgFilter)
    let written = 0
    for (const org of orgs) {
      // The filter says it again: only what is still unset, whatever was read above.
      const r = await db.collection('orgs').updateOne({ _id: org._id, [KEY]: { $exists: false } }, { $set: { [KEY]: false } })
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
        changes: [{ field: KEY, oldValue: null, newValue: false }],
        timestamp: new Date(),
      })
      log(`lines without an article off: ${String(org._id)} (${org.slug ?? ''}); undo: unset ${KEY}`)
    }
    log(`orgs whose sales documents now need an article on every line: ${written} of ${orgs.length}`)
  },
}
