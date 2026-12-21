import { GUARD_INDEXES, sameKey, type GuardIndex } from './guard-indexes.js'

/**
 * B46 (FR-20.123): every NEW unique index says which of three it is, because a master's way back stays open for
 * seven days after its update is confirmed, and the version before may run on the data again until it is settled.
 *
 * - `same-rule`: the version before keeps the same rule (it never writes two rows the index refuses). Built at once,
 *   like every other index.
 * - `guard-new-field`: a guard index (`./guard-indexes.ts`) on a field only the new version writes, holding only the
 *   documents where that field is set (`partialFilterExpression: { <field>: { $exists: true } }`). The version before
 *   never sets the field, so nothing it writes can clash. Built at once, as a plain index is.
 * - `waits`: neither. Built only once the version is settled, when the API is told so (`./verify.ts`), as it runs the
 *   contract steps then. Its schema declares it with {@link waitsForSettled}, so `autoIndex` never builds it.
 *
 * ⚠ No code relies on an index that waits: it may be absent for seven days, and longer. A guard on a field the version
 * before writes too comes over two releases: the index in the first, and the code that relies on it in the second. So
 * a guard index never waits (`unit/unique-indexes.test.ts` fails one declared so).
 *
 * The unique indexes declared up to B46 ({@link UNIQUE_INDEXES_BEFORE_B46}) are on every master's data already and need
 * no class. Every other one is listed in {@link NEW_UNIQUE_INDEXES}, or the test fails. Import-pure: names and keys.
 */
export type UniqueIndexRelease = 'same-rule' | 'guard-new-field' | 'waits'

export interface NewUniqueIndex {
  model: string
  key: Record<string, 1 | -1>
  release: UniqueIndexRelease
  /** Why it is that one, in a line. */
  why: string
}

/** Every unique index a release adds from B46 on, each with its class. */
export const NEW_UNIQUE_INDEXES: readonly NewUniqueIndex[] = [
  {
    model: 'DesktopRollout',
    key: { orgId: 1, version: 1 },
    release: 'same-rule',
    why: 'a collection the version before never writes (B56, the turn): nothing it writes can clash',
  },
  {
    model: 'DesktopRollout',
    key: { orgId: -1 },
    release: 'same-rule',
    why: 'one turn per org over the records that keep one (B56 mend 2): a collection the version before never writes',
  },
  // FR-35: deliveries and their certificates are collections the version before never writes.
  { model: 'Delivery', key: { orgId: 1, number: 1 }, release: 'same-rule', why: 'one delivery per DEL number: a collection the version before never writes' },
  { model: 'Delivery', key: { orgId: 1, pppNumber: 1 }, release: 'same-rule', why: 'one delivery per PPP: a collection the version before never writes' },
  {
    model: 'Delivery',
    key: { orgId: 1, invoiceId: 1, migrated: 1 },
    release: 'same-rule',
    why: 'one delivery made from a document\'s old companion numbers (R7): a collection the version before never writes',
  },
  { model: 'DeliveryCertificate', key: { orgId: 1, number: 1 }, release: 'same-rule', why: 'one certificate per CERT number: a collection the version before never writes' },
]

/**
 * The options of a unique index that waits for the version to be settled: Mongoose's own per-index switch keeps
 * `autoIndex` (`Model.init()`) from building it; `verifyIndexes` builds it once the API is told the version is settled.
 */
export function waitsForSettled<T extends Record<string, unknown>>(options: T): T & { _autoIndex: false } {
  return { ...options, _autoIndex: false }
}

/** The options that change which documents a unique index holds or how it compares them. */
export const UNIQUE_SCOPE_OPTIONS = ['partialFilterExpression', 'collation', 'sparse'] as const

/** A scope option set to what MongoDB does without it, read as absent: `sparse: false` is no sparse index (B46-W3). */
const UNIQUE_SCOPE_DEFAULTS: ReadonlySet<string> = new Set(['sparse=false'])

/**
 * `Model {"field":1}`, and its {@link UNIQUE_SCOPE_OPTIONS} after it when it has any: how a unique index is named in
 * {@link UNIQUE_INDEXES_BEFORE_B46}. Keyed on those options too, because they change what is unique: a baseline index
 * whose filter, collation or sparseness changes is a new rule, and counts as new.
 */
export function uniqueIndexId(model: string, key: Record<string, unknown>, options: Record<string, unknown> = {}): string {
  const scope: Record<string, unknown> = {}
  for (const o of UNIQUE_SCOPE_OPTIONS) if (options[o] !== undefined && !UNIQUE_SCOPE_DEFAULTS.has(`${o}=${JSON.stringify(options[o])}`)) scope[o] = options[o]
  return `${model} ${JSON.stringify(key)}${Object.keys(scope).length ? ` ${JSON.stringify(scope)}` : ''}`
}

/** The unique indexes the models declared when B46 was built: on every master's data already. Never grows. */
export const UNIQUE_INDEXES_BEFORE_B46: ReadonlySet<string> = new Set([
  'Account {"orgId":1,"code":1}',
  'AccountingAnalytic {"orgId":1,"path":1}',
  'ArchiveUnit {"orgId":1,"fiscalYearId":1}',
  'AuthToken {"tokenHash":1}',
  'BackupRun {"orgId":1,"kind":1,"date":1,"claimKey":1}',
  'BankAccount {"orgId":1,"accountNumber":1}',
  'CashOrder {"orgId":1,"orderNumber":1}',
  'Desktop {"orgId":1,"installationId":1} {"partialFilterExpression":{"status":{"$in":["active"]}}}',
  'DesktopAssertion {"desktopId":1,"jti":1}',
  'DesktopEnrollmentCode {"codeHash":1}',
  'DesktopEnrollmentKey {"keyHash":1}',
  'DigestRun {"orgId":1,"date":1}',
  'DinCatalog {"din":1}',
  'DocFile {"orgId":1,"docType":1,"docNumber":1}',
  'Employee {"orgId":1,"employeeNumber":1}',
  'FencedExport {"moveId":1}',
  'FencedImportItem {"exportId":1,"coll":1,"docKey":1}',
  'FiscalDevice {"orgId":1,"deviceNumber":1}',
  'FiscalPeriod {"orgId":1,"fiscalYearId":1,"number":1}',
  'FiscalPosition {"orgId":1,"name":1}',
  'FiscalPresence {"orgId":1,"deviceNumber":1}',
  'FiscalYear {"orgId":1,"startDate":1}',
  'FixedAsset {"orgId":1,"code":1}',
  'FixedAsset {"orgId":1,"importKey":1} {"partialFilterExpression":{"importKey":{"$type":"string"}}}',
  'GroupCostOverride {"orgId":1,"analyticId":1,"from":1}',
  'Identity {"email":1}',
  'Identity {"oauthProviders.provider":1,"oauthProviders.providerId":1} {"partialFilterExpression":{"oauthProviders.providerId":{"$exists":true}}}',
  'IdpCode {"codeHash":1}',
  'InternalOrder {"orgId":1,"orderNumber":1}',
  'InternalOrder {"orgId":1,"createdFrom.requestId":1} {"partialFilterExpression":{"createdFrom.requestId":{"$type":"string"}}}',
  'Invite {"code":1}',
  'Invite {"proposalId":1} {"partialFilterExpression":{"proposalId":{"$exists":true}}}',
  'Invoice {"orgId":1,"invoiceNumber":1,"numberClash.withId":1}',
  'Invoice {"orgId":1,"clientKey":1} {"partialFilterExpression":{"clientKey":{"$type":"string"}}}',
  'Journal {"orgId":1,"code":1}',
  'JournalEntry {"orgId":1,"entryNumber":1}',
  'JournalEntry {"orgId":1,"importKey":1} {"partialFilterExpression":{"importKey":{"$type":"string"}}}',
  'JournalEntry {"orgId":1,"postingKey":1} {"partialFilterExpression":{"postingKey":{"$type":"string"}}}',
  'LeaveBalance {"orgId":1,"employeeId":1,"year":1}',
  'LocalCredential {"identityId":1,"kind":1}',
  'LoginThrottle {"key":1}',
  'MirrorBlob {"orgId":1,"sha256":1}',
  'MirrorDeadLetter {"orgId":1,"coll":1,"docId":1}',
  'MirrorState {"orgId":1}',
  'NodeAssertion {"nodeId":1,"jti":1}',
  'NodeEnrollmentCode {"codeHash":1}',
  'NodeEnrollmentKey {"keyHash":1}',
  'NodePresence {"nodeId":1,"channel":1}',
  'OAuthHandoff {"codeHash":1}',
  'OAuthPendingRegistration {"codeHash":1}',
  'OnpremCredential {"identityId":1,"orgId":1,"kind":1}',
  'OperationType {"orgId":1,"code":1}',
  'Order {"orgId":1,"orderNumber":1}',
  'Order {"orgId":1,"createdFrom.requestId":1} {"partialFilterExpression":{"createdFrom.requestId":{"$type":"string"}}}',
  'Org {"slug":1}',
  'OrgAddress {"label":1} {"partialFilterExpression":{"state":{"$in":["requested","active","retired"]}}}',
  'OrgAddress {"orgId":1} {"partialFilterExpression":{"state":{"$in":["requested","active"]}}}',
  'OrgApp {"orgId":1,"appId":1}',
  'OrgHome {"orgId":1}',
  'OrgLicence {"orgId":1}',
  'OrgLogo {"orgId":1}',
  'OrgMove {"orgId":1} {"partialFilterExpression":{"state":{"$in":["freezing","copying","verifying","flipped"]}}}',
  'POSPaymentMethod {"orgId":1,"code":1}',
  'POSSession {"orgId":1,"clientKey":1} {"partialFilterExpression":{"clientKey":{"$type":"string"}}}',
  'POSTransaction {"orgId":1,"clientKey":1} {"partialFilterExpression":{"clientKey":{"$type":"string"}}}',
  'POSTransaction {"orgId":1,"transactionNumber":1}',
  'PaymentOrder {"orgId":1,"orderNumber":1}',
  'PaymentTerm {"orgId":1,"name":1}',
  'PayrollElement {"orgId":1,"code":1}',
  'PayrollParameter {"key":1,"effectiveFrom":1}',
  'PayrollRun {"orgId":1,"periodCode":1,"kind":1} {"partialFilterExpression":{"source":"imported"}}',
  'PersonalDataKey {"orgId":1,"scope":1}',
  'PostingJob {"orgId":1,"postingKey":1}',
  'PostingRule {"orgId":1,"code":1}',
  'PriceList {"orgId":1,"name":1}',
  'PriceUpdateRun {"orgId":1,"clientKey":1}',
  'Product {"orgId":1,"sku":1}',
  'ProductCategory {"orgId":1,"name":1}',
  'ProductGroupMap {"orgId":1,"productId":1}',
  'ProductSupplier {"orgId":1,"productId":1,"supplierId":1}',
  'ProductSupplier {"orgId":1,"productId":1} {"partialFilterExpression":{"preferred":true}}',
  'RefreshToken {"tokenHash":1}',
  'ReplJournal {"orgId":1,"coll":1,"docId":1}',
  'ReplOrg {"orgId":1}',
  'Reservation {"orgId":1,"reservationNumber":1}',
  'Reservation {"orgId":1,"repeatOf":1} {"partialFilterExpression":{"repeatOf":{"$exists":true}}}',
  'Role {"orgId":1,"name":1}',
  'Role {"orgId":1,"templateKey":1} {"partialFilterExpression":{"isBuiltin":true}}',
  'Role {"orgId":1,"legacyKey":1} {"partialFilterExpression":{"legacyKey":{"$type":"string"}}}',
  'Sequence {"orgId":1,"prefix":1,"year":1}',
  'ServerNode {"installationId":1} {"partialFilterExpression":{"status":{"$in":["active"]}}}',
  'StockLevel {"orgId":1,"productId":1,"warehouseId":1}',
  'StockLot {"orgId":1,"name":1,"productId":1}',
  'StockMovement {"orgId":1,"movementNumber":1}',
  'StockMovement {"orgId":1,"requestId":1} {"partialFilterExpression":{"requestId":{"$type":"string"}}}',
  'SupplierProductAlias {"orgId":1,"supplierId":1,"aliasNormalized":1}',
  'Tag {"orgId":1,"type":1,"value":1}',
  'TaxReturn {"orgId":1,"kind":1,"periodCode":1,"supersedesId":1} {"partialFilterExpression":{"kind":{"$exists":true}}}',
  'User {"email":1,"orgId":1}',
  'User {"username":1,"orgId":1}',
  'User {"operatorCode":1,"orgId":1} {"partialFilterExpression":{"operatorCode":{"$type":"string"}}}',
  'User {"identityId":1,"orgId":1} {"partialFilterExpression":{"identityId":{"$exists":true}}}',
  'VatRegisterEntry {"orgId":1,"ledger":1,"period":1,"side":1,"rowNo":1} {"partialFilterExpression":{"frozen":true}}',
  'VatRegisterEntry {"orgId":1,"ledger":1,"source.orgId":1,"source.id":1} {"partialFilterExpression":{"source.id":{"$type":"objectId"}}}',
  'Warehouse {"orgId":1,"code":1}',
  'Workstation {"orgId":1,"code":1}',
])

/**
 * B46-W2 (FR-20.123): a unique index a migration builds (`createIndex` with `unique`) is declared too, because it is
 * built at the start that runs the migration, while the way back is open. Either the migration is a contract step
 * (`packages/migrations/src/registry.ts#CONTRACT`: held until the version is settled, as an index that waits), or it is
 * listed here with its class, `same-rule` or `guard-new-field` (built at once). A migration that builds one is never
 * edited once released (its checksum), so the list names a migration by its id.
 */
export interface MigrationUniqueIndex {
  migration: string
  release: Exclude<UniqueIndexRelease, 'waits'>
  /** Why it is that one, in a line. */
  why: string
}

/** Every migration from B46 on that builds a unique index and is no contract step, with the class of its index. */
export const MIGRATION_UNIQUE_INDEXES: readonly MigrationUniqueIndex[] = []

/**
 * The migrations that built a unique index before B46, released and run on every master long ago: settled, so they
 * need no class. Never grows. (0025 is a contract step too.)
 */
export const MIGRATION_UNIQUE_INDEXES_BEFORE_B46: ReadonlySet<string> = new Set([
  '0010-invoice-number-clash',
  '0025-leave-balance-year-key',
])

/**
 * Whether a migration's source builds a unique index: a `createIndex(...)` or `createIndexes(...)` call whose
 * arguments name `unique`. Raw text, comments included, so a call is never hidden by one. ⚠ Options passed through a
 * variable named elsewhere are not seen: a migration spells its options where it calls.
 */
export function buildsUniqueIndex(source: string): boolean {
  const call = /\.createIndex(?:es)?\s*\(/g
  for (let m = call.exec(source); m; m = call.exec(source)) {
    let depth = 1
    let i = m.index + m[0].length
    const from = i
    for (; i < source.length && depth > 0; i++) {
      if (source[i] === '(') depth++
      else if (source[i] === ')') depth--
    }
    if (/\bunique\b/.test(source.slice(from, i))) return true
  }
  return false
}

/**
 * What is wrong with the unique indexes the migrations build: one in a migration that is no contract step, is not
 * declared in {@link MIGRATION_UNIQUE_INDEXES} and is not in the baseline; and a declaration or a baseline entry whose
 * migration builds none (or does not exist). Empty when all is well.
 */
export function migrationUniqueIndexProblems(
  migrations: ReadonlyArray<{ id: string, source: string }>,
  contract: ReadonlySet<string>,
  declared: readonly MigrationUniqueIndex[] = MIGRATION_UNIQUE_INDEXES,
  before: ReadonlySet<string> = MIGRATION_UNIQUE_INDEXES_BEFORE_B46,
): string[] {
  const problems: string[] = []
  const building = new Set(migrations.filter(m => buildsUniqueIndex(m.source)).map(m => m.id))
  for (const id of building) {
    if (contract.has(id) || before.has(id) || declared.some(d => d.migration === id)) continue
    problems.push(`${id}: builds a unique index while the way back is open: make it a contract step (registry.ts CONTRACT), or declare it in MIGRATION_UNIQUE_INDEXES (same-rule or guard-new-field)`)
  }
  for (const d of declared) if (!building.has(d.migration)) problems.push(`${d.migration}: declared in MIGRATION_UNIQUE_INDEXES, and it builds no unique index`)
  for (const id of before) if (!building.has(id)) problems.push(`${id}: in MIGRATION_UNIQUE_INDEXES_BEFORE_B46, and it builds no unique index`)
  return problems
}

/** A model's declared indexes, as `schema.indexes()` gives them. */
export interface DeclaredIndexes {
  model: string
  indexes: Array<[Record<string, unknown>, Record<string, unknown> | undefined]>
}

/**
 * What is wrong with the unique indexes `models` declare: a new one that does not say which of the three it is, a guard
 * that waits, a `waits` that `autoIndex` would build, one that nothing would build, a `guard-new-field` that is no guard
 * or holds documents without its field, and a declaration no model makes. Empty when all is well.
 */
export function uniqueIndexProblems(
  models: readonly DeclaredIndexes[],
  declared: readonly NewUniqueIndex[] = NEW_UNIQUE_INDEXES,
  before: ReadonlySet<string> = UNIQUE_INDEXES_BEFORE_B46,
  guards: readonly GuardIndex[] = GUARD_INDEXES,
): string[] {
  const problems: string[] = []
  const found = new Set<NewUniqueIndex>()
  for (const { model, indexes } of models) {
    for (const [key, options = {}] of indexes) {
      if (!options.unique) continue
      const id = uniqueIndexId(model, key, options)
      const waits = options._autoIndex === false
      const d = declared.find(x => x.model === model && sameKey(x.key, key))
      if (d) found.add(d)
      if (!d) {
        if (before.has(id)) {
          if (waits) problems.push(`${id}: declared to wait, and it is no new index: nothing would build it`)
          continue
        }
        problems.push(`${id}: a new unique index that does not say which it is (same-rule, guard-new-field or waits): list it in NEW_UNIQUE_INDEXES`)
        continue
      }
      const guard = guards.some(g => g.model === model && sameKey(g.key, key))
      if (d.release === 'waits') {
        if (guard) problems.push(`${id}: a guard index never waits: code relies on it, and a waiting index may be absent for days`)
        if (!waits) problems.push(`${id}: declared to wait, and autoIndex builds it at once: declare it with waitsForSettled(...)`)
        continue
      }
      if (waits) problems.push(`${id}: declared ${d.release}, and its schema keeps autoIndex from building it: nothing would`)
      if (d.release === 'guard-new-field') {
        if (!guard) problems.push(`${id}: declared guard-new-field, and it is not in GUARD_INDEXES`)
        const partial = (options.partialFilterExpression ?? {}) as Record<string, { $exists?: unknown } | undefined>
        if (!Object.keys(key).some(f => partial[f]?.$exists === true)) {
          problems.push(`${id}: declared guard-new-field, and it does not hold only the documents where its new field is set (partialFilterExpression { <field>: { $exists: true } })`)
        }
      }
    }
  }
  for (const d of declared) if (!found.has(d)) problems.push(`${uniqueIndexId(d.model, d.key)}: declared in NEW_UNIQUE_INDEXES, and no model declares it as a unique index`)
  return problems
}
