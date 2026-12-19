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
export const NEW_UNIQUE_INDEXES: readonly NewUniqueIndex[] = []

/**
 * The options of a unique index that waits for the version to be settled: Mongoose's own per-index switch keeps
 * `autoIndex` (`Model.init()`) from building it; `verifyIndexes` builds it once the API is told the version is settled.
 */
export function waitsForSettled<T extends Record<string, unknown>>(options: T): T & { _autoIndex: false } {
  return { ...options, _autoIndex: false }
}

/** `Model {"field":1}`: how a unique index is named in {@link UNIQUE_INDEXES_BEFORE_B46}. */
export function uniqueIndexId(model: string, key: Record<string, unknown>): string {
  return `${model} ${JSON.stringify(key)}`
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
  'Desktop {"orgId":1,"installationId":1}',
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
  'FixedAsset {"orgId":1,"importKey":1}',
  'GroupCostOverride {"orgId":1,"analyticId":1,"from":1}',
  'Identity {"email":1}',
  'Identity {"oauthProviders.provider":1,"oauthProviders.providerId":1}',
  'IdpCode {"codeHash":1}',
  'InternalOrder {"orgId":1,"orderNumber":1}',
  'InternalOrder {"orgId":1,"createdFrom.requestId":1}',
  'Invite {"code":1}',
  'Invite {"proposalId":1}',
  'Invoice {"orgId":1,"invoiceNumber":1,"numberClash.withId":1}',
  'Invoice {"orgId":1,"clientKey":1}',
  'Journal {"orgId":1,"code":1}',
  'JournalEntry {"orgId":1,"entryNumber":1}',
  'JournalEntry {"orgId":1,"importKey":1}',
  'JournalEntry {"orgId":1,"postingKey":1}',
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
  'Order {"orgId":1,"createdFrom.requestId":1}',
  'Org {"slug":1}',
  'OrgAddress {"label":1}',
  'OrgAddress {"orgId":1}',
  'OrgApp {"orgId":1,"appId":1}',
  'OrgHome {"orgId":1}',
  'OrgLicence {"orgId":1}',
  'OrgLogo {"orgId":1}',
  'OrgMove {"orgId":1}',
  'POSPaymentMethod {"orgId":1,"code":1}',
  'POSSession {"orgId":1,"clientKey":1}',
  'POSTransaction {"orgId":1,"clientKey":1}',
  'POSTransaction {"orgId":1,"transactionNumber":1}',
  'PaymentOrder {"orgId":1,"orderNumber":1}',
  'PaymentTerm {"orgId":1,"name":1}',
  'PayrollElement {"orgId":1,"code":1}',
  'PayrollParameter {"key":1,"effectiveFrom":1}',
  'PayrollRun {"orgId":1,"periodCode":1,"kind":1}',
  'PersonalDataKey {"orgId":1,"scope":1}',
  'PostingJob {"orgId":1,"postingKey":1}',
  'PostingRule {"orgId":1,"code":1}',
  'PriceList {"orgId":1,"name":1}',
  'PriceUpdateRun {"orgId":1,"clientKey":1}',
  'Product {"orgId":1,"sku":1}',
  'ProductCategory {"orgId":1,"name":1}',
  'ProductGroupMap {"orgId":1,"productId":1}',
  'ProductSupplier {"orgId":1,"productId":1,"supplierId":1}',
  'ProductSupplier {"orgId":1,"productId":1}',
  'RefreshToken {"tokenHash":1}',
  'ReplJournal {"orgId":1,"coll":1,"docId":1}',
  'ReplOrg {"orgId":1}',
  'Reservation {"orgId":1,"reservationNumber":1}',
  'Reservation {"orgId":1,"repeatOf":1}',
  'Role {"orgId":1,"name":1}',
  'Role {"orgId":1,"templateKey":1}',
  'Role {"orgId":1,"legacyKey":1}',
  'Sequence {"orgId":1,"prefix":1,"year":1}',
  'ServerNode {"installationId":1}',
  'StockLevel {"orgId":1,"productId":1,"warehouseId":1}',
  'StockLot {"orgId":1,"name":1,"productId":1}',
  'StockMovement {"orgId":1,"movementNumber":1}',
  'StockMovement {"orgId":1,"requestId":1}',
  'SupplierProductAlias {"orgId":1,"supplierId":1,"aliasNormalized":1}',
  'Tag {"orgId":1,"type":1,"value":1}',
  'TaxReturn {"orgId":1,"kind":1,"periodCode":1,"supersedesId":1}',
  'User {"email":1,"orgId":1}',
  'User {"username":1,"orgId":1}',
  'User {"operatorCode":1,"orgId":1}',
  'User {"identityId":1,"orgId":1}',
  'VatRegisterEntry {"orgId":1,"ledger":1,"period":1,"side":1,"rowNo":1}',
  'VatRegisterEntry {"orgId":1,"ledger":1,"source.orgId":1,"source.id":1}',
  'Warehouse {"orgId":1,"code":1}',
  'Workstation {"orgId":1,"code":1}',
])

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
      const id = uniqueIndexId(model, key)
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
