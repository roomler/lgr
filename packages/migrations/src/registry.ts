import type { Migration } from './types.js'
import { baseline } from './migrations/0000-baseline.js'
import { unpPerDevice } from './migrations/0001-unp-per-device.js'
import { fileSha256 } from './migrations/0002-file-sha256.js'
import { relativeFilePaths } from './migrations/0003-relative-file-paths.js'
import { fileRowsFollowTheirBytes } from './migrations/0004-file-rows-follow-their-bytes.js'
import { granularPermissions } from './migrations/0005-granular-permissions.js'
import { posOutRecordOnly } from './migrations/0006-pos-out-record-only.js'
import { cashSaleLineTotalsGross } from './migrations/0007-cash-sale-line-totals-gross.js'
import { cashRegisterCopy } from './migrations/0008-cash-register-copy.js'
import { cashRegisterFreeze } from './migrations/0009-cash-register-freeze.js'
import { invoiceNumberClash } from './migrations/0010-invoice-number-clash.js'
import { cashSaleLineTotalsGrossLate } from './migrations/0011-cash-sale-line-totals-gross-late.js'
import { printerGateOff } from './migrations/0012-printer-gate-off.js'
import { accountingFilePermission } from './migrations/0013-accounting-file-permission.js'
import { sellerPermissionSets } from './migrations/0014-seller-permission-sets.js'
import { rolesFromSets } from './migrations/0015-roles-from-sets.js'
import { dropUnreadTextIndexes } from './migrations/0016-drop-unread-text-indexes.js'
import { rolesBeforeTheArchive } from './migrations/0016-roles-before-the-archive.js'
import { legacyAccessArchive } from './migrations/0017-legacy-access-archive.js'
import { productSearchField } from './migrations/0018-product-search-field.js'
import { dropUnusedIndexes } from './migrations/0019-drop-unused-indexes.js'
import { legacyAccessArchiveDrop } from './migrations/0020-legacy-access-archive-drop.js'
import { relayReceiptsKept60Days } from './migrations/0021-relay-receipts-kept-60-days.js'
import { dropUnusedIndexesFr305 } from './migrations/0022-drop-unused-indexes-fr30-5.js'
import { importedLineTotalsGross } from './migrations/0023-imported-line-totals-gross.js'
import { invoiceNumberParts } from './migrations/0024-invoice-number-parts.js'
import { leaveBalanceYearKey } from './migrations/0025-leave-balance-year-key.js'
import { movementPartyFollowsDocument } from './migrations/0026-movement-party-follows-document.js'
import { receiptPartyFollowsDocument } from './migrations/0027-receipt-party-follows-document.js'
import { productSearchWithoutCategory } from './migrations/0028-product-search-without-category.js'
import { movementPriceSnapshot } from './migrations/0029-movement-price-snapshot.js'
import { stockLevelCrumbs } from './migrations/0030-stock-level-crumbs.js'
import { reportCapabilities } from './migrations/0031-report-capabilities.js'
import { issueDateIsADay } from './migrations/0032-issue-date-is-a-day.js'
import { bulgarianOrgsKeepSofiaTime } from './migrations/0033-bulgarian-orgs-keep-sofia-time.js'
import { deliveriesFromCompanionNumbers } from './migrations/0034-deliveries-from-companion-numbers.js'
import { movementReversalNamesItsOriginal } from './migrations/0035-movement-reversal-names-its-original.js'
import { regalSalesLinesNeedAnArticle } from './migrations/0036-regal-sales-lines-need-an-article.js'
import { regalShopsRoundLines } from './migrations/0037-regal-shops-round-lines.js'
import { contactTaxNumber } from './migrations/0038-contact-tax-number.js'
import { contactTaxIdDrop } from './migrations/0039-contact-tax-id-drop.js'
import FINGERPRINTS from './fingerprints.json' with { type: 'json' }

/**
 * Every migration, in the order they run. Append only: a new migration goes at the end with the
 * next number, and a released one is never removed, reordered or edited (the runner refuses a
 * changed checksum). The list is explicit rather than discovered from the file system, so a
 * bundled build carries exactly these and nothing a stray file adds.
 *
 * ⚠ One exception, `0016-roles-before-the-archive`, sits before 0017. A master skips releases, and
 * the step it had to come before was already released: placed at the end it would run after 0020,
 * when what it reads is gone. The runner runs what `_migrations` lacks in this order, so a node that
 * ran 0017 already runs it after 0017, and an exception like it must then find nothing to do.
 *
 * A new migration also gets its line in `fingerprints.json`:
 * `bun run packages/migrations/src/fingerprint.ts --write`.
 */
export const RELEASED: Migration[] = [
  baseline,
  unpPerDevice,
  fileSha256,
  relativeFilePaths,
  fileRowsFollowTheirBytes,
  granularPermissions,
  posOutRecordOnly,
  cashSaleLineTotalsGross,
  cashRegisterCopy,
  cashRegisterFreeze,
  invoiceNumberClash,
  cashSaleLineTotalsGrossLate,
  printerGateOff,
  accountingFilePermission,
  sellerPermissionSets,
  rolesFromSets,
  dropUnreadTextIndexes,
  rolesBeforeTheArchive,
  legacyAccessArchive,
  productSearchField,
  dropUnusedIndexes,
  legacyAccessArchiveDrop,
  relayReceiptsKept60Days,
  dropUnusedIndexesFr305,
  importedLineTotalsGross,
  invoiceNumberParts,
  leaveBalanceYearKey,
  movementPartyFollowsDocument,
  receiptPartyFollowsDocument,
  productSearchWithoutCategory,
  movementPriceSnapshot,
  stockLevelCrumbs,
  reportCapabilities,
  issueDateIsADay,
  bulgarianOrgsKeepSofiaTime,
  deliveriesFromCompanionNumbers,
  movementReversalNamesItsOriginal,
  regalSalesLinesNeedAnArticle,
  regalShopsRoundLines,
  contactTaxNumber,
  contactTaxIdDrop,
]

/**
 * #980: the CONTRACT steps, which remove what an earlier release reads, declares or writes. Named here
 * and not in their files, because a released file never changes.
 *
 * A master's update runs, in one start, every step the master skipped, and goes back to the version
 * before if the update fails its confirmation (FR-20.20). Expand-then-contract keeps that safe only
 * when the version gone back to is the release before, and a master skips releases: from 0.1.12, the
 * update to 0.1.13 removes the legacy access fields 0.1.12 reads (0017, 0020), and indexes it
 * declares, which it then builds again at its first start. So while an update is watched its contract
 * steps are HELD: the new code reads none of what they remove, and they run once the update is
 * confirmed (`runner.ts`, `start.ts`).
 *
 * ⚠ What belongs here: a step that drops a field, a collection or an index. Not a change of meaning
 * the new code needs at once (0023's line totals): held, the new code would misread the data for as
 * long as it is watched. What such a step did is applied again by the next update when the one that
 * applied it failed (`failedVersions`). Nothing that is not listed may depend on a step that is: the
 * runner goes on past a held one. `0016-roles-before-the-archive` reads what 0017 archives, and runs
 * before it, held or not.
 *
 * `0025-leave-balance-year-key` is here by the letter: no server release ever declared the key it drops
 * or wrote the rows it archives (the module that did was removed before the first), so a master has
 * neither, and held or not it finds nothing to do there.
 */
export const CONTRACT: ReadonlySet<string> = new Set([
  '0016-drop-unread-text-indexes',
  '0017-legacy-access-archive',
  '0019-drop-unused-indexes',
  '0020-legacy-access-archive-drop',
  '0022-drop-unused-indexes-fr30-5',
  '0025-leave-balance-year-key',
  '0039-contact-tax-id-drop',
])

/**
 * B51 (FR-20.20, `docs/architecture/updates-without-a-gap.md`, "The database across the handover"): the steps MARKED AS
 * SAFE BESIDE THE VERSION BEFORE. For a while two versions of the API are connected to one database, the one that
 * serves and the next one standing by. A step on this list runs in the standby (`runner.ts#RunOptions.standby`), and
 * once more as the new API begins to serve, over what the version before wrote in the old shape meanwhile.
 *
 * ⚠ What belongs here: a step that adds and never changes what the version before reads: a field, a collection, a
 * plain index, a fill that can be applied again. Its run again is bounded by what was written since its last run
 * (`MigrationContext.since`): it finds those documents by an index that holds the time field, never by a scan of the
 * collection, so it takes seconds of the handover's hold however long its first run took. A step whose documents have
 * no such index cannot be marked: it goes on {@link AT_A_RESTART}. A unique index is marked only as the design says
 * (a guard on a field only the new version writes); one the version before could break waits for settled, a contract
 * step. Every step built before B51 is unmarked.
 */
export const BESIDE: ReadonlySet<string> = new Set<string>([])

/**
 * B51: every other step, the third kind. NEVER run in a handover: one such step that waits makes the update a restart
 * at the quiet gate (the design's row 7), where it runs as before B51, with the version before stopped, right after
 * the backup. A standby says it waits (`RunResult.waiting`) and runs it not. Two reasons: such a step may change what
 * the data means (0007's line totals: the version before would misread them while it still served), and a shop sells
 * between the backup and the handover, so nothing may run in one that a failure would need the backup to undo.
 *
 * ⚠ A new step goes on ONE of the three lists ({@link CONTRACT}, {@link BESIDE}, this one) when it is written:
 * `unit/migration-kinds.test.ts` fails a step that is on none, or on two. When in doubt, here: it costs a restart.
 */
export const AT_A_RESTART: ReadonlySet<string> = new Set([
  '0000-baseline',
  '0001-unp-per-device',
  '0002-file-sha256',
  '0003-relative-file-paths',
  '0004-file-rows-follow-their-bytes',
  '0005-granular-permissions',
  '0006-pos-out-record-only',
  '0007-cash-sale-line-totals-gross',
  '0008-cash-register-copy',
  '0009-cash-register-freeze',
  '0010-invoice-number-clash',
  '0011-cash-sale-line-totals-gross-late',
  '0012-printer-gate-off',
  '0013-accounting-file-permission',
  '0014-seller-permission-sets',
  '0015-roles-from-sets',
  '0016-roles-before-the-archive',
  '0018-product-search-field',
  '0021-relay-receipts-kept-60-days',
  '0023-imported-line-totals-gross',
  '0024-invoice-number-parts',
  '0026-movement-party-follows-document',
  '0027-receipt-party-follows-document',
  '0028-product-search-without-category',
  '0029-movement-price-snapshot',
  '0030-stock-level-crumbs',
  '0031-report-capabilities',
  '0032-issue-date-is-a-day',
  '0033-bulgarian-orgs-keep-sofia-time',
  // FR-35 R7: it reads the documents' companion numbers by no time index, and the version before still prints new ones.
  '0034-deliveries-from-companion-numbers',
  // #1467: it reads the movements by no time index, and the version before writes reversal entries that name nothing.
  '0035-movement-reversal-names-its-original',
  // #1485: four orgs by their slug, written once; nothing the version before reads.
  '0036-regal-sales-lines-need-an-article',
  // #1537: the same four orgs, one setting; nothing the version before reads.
  '0037-regal-shops-round-lines',
  // #1588: it reads the contacts by no time index.
  '0038-contact-tax-number',
])

/**
 * {@link RELEASED}, each carrying its file's fingerprint, which the runner checksums, and its {@link CONTRACT} and
 * {@link BESIDE} marks.
 */
export const MIGRATIONS: Migration[] = RELEASED.map(m => ({
  ...m,
  fingerprint: (FINGERPRINTS as Record<string, string | undefined>)[m.id],
  ...(CONTRACT.has(m.id) ? { contract: true } : {}),
  ...(BESIDE.has(m.id) ? { beside: true } : {}),
}))
