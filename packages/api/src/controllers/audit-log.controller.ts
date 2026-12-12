import { Elysia, t } from 'elysia'
import { AuthService } from '../auth/auth.service.js'
import { grantOf } from 'services/biz/access/evaluate'
import { createAuditEntry, queryAuditLogs, queryDistinctFilters, searchEntitiesByType, searchUsers, queryByCorrelationId } from 'services/biz/audit-log.service'
import { recordIdsOfNumbers, withDocumentKinds } from 'services/biz/audit-log-search'
import { auditTypeFilter, auditTypeOptions, kindSearch, searchableKinds } from 'services/biz/audit-log-kinds'
import { auditReadScope } from 'services/biz/route-permission'
import { AUDIT_SEARCH_MAX_TERMS, auditSearchTerms } from 'config/audit-search'

/**
 * S-29: the whole trail is `admin.audit`'s (the Audit Log page and its search helpers). Anyone else
 * reads the history of ONE record, in a module they read: the history and notes panels on a record.
 */
const WHOLE_TRAIL = { code: 'permission_required', message: 'Reading the audit trail needs admin.audit' } as const

export const auditLogController = new Elysia({ prefix: '/org/:orgId/audit-logs' })
  .use(AuthService)
  .get('/filters', async ({ params: { orgId }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (auditReadScope(user) !== 'all') return status(403, WHOLE_TRAIL)
    const filters = await queryDistinctFilters(orgId)
    // The type filter's catalog: every kind and type, by app, with this org's prefixes; a kind is searched as its type.
    return {
      ...filters,
      types: await auditTypeOptions(orgId, filters.entityTypes),
      searchableEntityTypes: [...filters.searchableEntityTypes, ...searchableKinds(filters.searchableEntityTypes)],
    }
  }, { isSignIn: true })
  .get('/search-entities', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (auditReadScope(user) !== 'all') return status(403, WHOLE_TRAIL)
    if (!query.entityType) return status(400, { message: 'entityType is required' })
    // A kind (`invoice:bill`) searches the records of its type that are of that kind.
    const kind = kindSearch(String(query.entityType))
    const results = await searchEntitiesByType(orgId, kind?.entityType ?? String(query.entityType), (query.q as string) || '', 10, kind ?? undefined)
    return { results }
  }, { isSignIn: true })
  .get('/correlation/:correlationId', async ({ params: { orgId, correlationId }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (auditReadScope(user) !== 'all') return status(403, WHOLE_TRAIL)
    // FR-27.11.C.5: no change of a figure the caller's role does not see.
    const entries = await queryByCorrelationId(orgId, correlationId, grantOf(user as any))
    // Each about a document says which, as the list's entries do: the page opens it where the top bar would.
    return { entries: await withDocumentKinds(orgId, entries) }
  }, { isSignIn: true })
  .get('/search-users', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (auditReadScope(user) !== 'all') return status(403, WHOLE_TRAIL)
    const results = await searchUsers(orgId, (query.q as string) || '', 10)
    return { results }
  }, { isSignIn: true })
  .get('/', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })

    // FR-27.11.C.5: no change of a figure the caller's role does not see.
    const options: Record<string, any> = { viewer: grantOf(user as any) }
    if (query.module) options.module = query.module
    if (query.modules) options.modules = (query.modules as string).split(',').filter(Boolean)
    if (query.entityType) options.entityType = query.entityType
    if (query.entityTypes) options.entityTypes = (query.entityTypes as string).split(',').filter(Boolean)
    // ⚠ The panels on a record send `entityId`, which was dropped: each showed the latest entries
    // of every record of its TYPE, another product's history on this product's page.
    if (query.entityId) options.entityIds = [String(query.entityId)]
    else if (query.entityIds) options.entityIds = (query.entityIds as string).split(',').filter(Boolean)

    const scope = auditReadScope(user)
    if (scope !== 'all') {
      if (!options.entityType || options.entityIds?.length !== 1) {
        return status(403, { code: 'permission_required', message: "Reading the audit trail needs admin.audit; a record's history needs its entityType and entityId" })
      }
      const asked: string[] | null = options.modules ?? (options.module ? [options.module] : null)
      const modules = asked ? asked.filter(m => scope.includes(m)) : scope
      if (!modules.length) return status(403, WHOLE_TRAIL)
      options.modules = modules
      delete options.module
      delete options.entityTypes
    }
    // The page's type filter: plain types and kinds (`invoice:bill:draft`), any of which an entry may be.
    if (options.entityTypes?.length) options.typeCondition = await auditTypeFilter(orgId, options.entityTypes)
    if (query.userId) options.userId = query.userId
    if (query.userIds) options.userIds = (query.userIds as string).split(',').filter(Boolean)
    if (query.action) options.action = query.action
    if (query.actions) options.actions = (query.actions as string).split(',').filter(Boolean)
    if (query.dateFrom) options.dateFrom = query.dateFrom
    if (query.dateTo) options.dateTo = query.dateTo
    // The person's zone: a calendar date is a whole day of theirs (`queryAuditLogs`).
    if (query.timeZone) options.timeZone = String(query.timeZone)
    // The page's search by numbers: separated by commas, semicolons or new lines, at most AUDIT_SEARCH_MAX_TERMS.
    const terms = auditSearchTerms(query.numbers)
    if (terms.length > AUDIT_SEARCH_MAX_TERMS) {
      return status(422, { code: 'too_many_terms', max: AUDIT_SEARCH_MAX_TERMS, message: `At most ${AUDIT_SEARCH_MAX_TERMS} numbers at a time (${terms.length} given)` })
    }
    if (terms.length) {
      options.terms = terms
      options.termIds = await recordIdsOfNumbers(orgId, user, terms)
    }
    options.page = Math.max(0, Math.floor(Number(query.page)) || 0)
    // 0 reads every entry; so does a negative size (the table's "all" is -1), which read one entry from a skip below 0.
    const size = Number(query.size)
    options.size = query.size === undefined || !Number.isFinite(size) ? 25 : Math.max(0, Math.floor(size))

    const found = await queryAuditLogs(orgId, options)
    return { ...found, auditLogs: await withDocumentKinds(orgId, found.auditLogs) }
  }, { isSignIn: true })
  .post('/', async ({ params: { orgId }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    createAuditEntry({
      orgId,
      userId: user.id,
      operatorCode: user.operatorCode,
      action: body.action,
      module: body.module,
      entityType: body.entityType,
      entityId: body.entityId,
      entityName: body.entityName,
      changes: body.changes,
    })
    return { success: true }
  }, {
    isSignIn: true,
    body: t.Object({
      // S-28: any member may post here, and the only thing a client writes is a note on a
      // record (`EntityNotesPanel`). Any other action would be a forged line in the trail an NRA
      // auditor reads; the server writes those itself.
      action: t.Literal('note'),
      module: t.String(),
      entityType: t.String(),
      entityId: t.String(),
      entityName: t.Optional(t.String()),
      changes: t.Optional(t.Array(t.Object({
        field: t.String(),
        oldValue: t.Any(),
        newValue: t.Any(),
      }))),
    }),
  })
