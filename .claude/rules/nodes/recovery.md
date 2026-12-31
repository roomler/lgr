---
paths:
  - "packages/services/src/biz/home/**"
  - "packages/services/src/biz/move/**"
  - "packages/services/src/biz/sequence.service.ts"
  - "packages/services/src/biz/invoice-numbering.service.ts"
  - "packages/services/src/biz/number-clash.service.ts"
  - "packages/services/src/biz/backup/backup-restore.service.ts"
  - "packages/services/src/biz/replication/pages.ts"
  - "packages/db/src/models/{invoice,org-home,org-move,repl,fenced-export,fenced-import-item,restore-run,promotion-held}.model.ts"
  - "packages/migrations/**"
  - "packages/server/src/{lan_clone,advert,arp,arp_windows,mdns_wire,night_restart,night_restart_windows}.rs"
  - "packages/api/src/controllers/numbering.controller.ts"
  - "packages/api/src/invoicing/controllers/number-clash.controller.ts"
  - "packages/web/src/modules/portal/views/settings/{LastNumbersCard,FencedExports}.vue"
  - "packages/web/src/modules/invoicing/**/NumberClashBanner.vue"
  - "packages/services/src/biz/route-class.ts"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: Lost, restored and fenced servers

Part of [`nodes.md`](../nodes.md), the rule of its area: promoting lgrai.app's copy of a lost server, legal series frozen and locked, a master whose database went back (journal and legal marks, clone on the LAN), re-seeding from lgrai.app's copy, a fenced server's export, the audited import and number clashes
Every section stands here as it stood there. Why each one exists: [`docs/history/nodes.md`](../../../docs/history/nodes.md).

## Promoting lgrai.app's copy of a lost server (2026-10-27, FR-20.81, plan step P3-6d)

- ⚠ **The danger is not lost data, it is a server that is only cut off**: still issuing invoices in
  the shop above the mirror's counters, while lgrai.app issues the same numbers to other customers.
  So a promotion takes EVIDENCE, and freezes the legal series after it:
  - preflight: the home is one of the org's servers, no other move, the server connected on neither
    socket (one that answers is moved back instead), and a mirror to promote;
  - the attestation: the server is off or destroyed, its tills are disconnected, and the slug typed;
  - 24 h of silence (`SILENCE_MS`, from `ServerNode.lastSeenAt`) unless destroyed is attested
    (`not_silent_long_enough`);
  - the dialog states the loss window (`lossFrom` = `mirror_state.lastPageAt`) AND the
    duplicate-number risk, and how many files lgrai.app lacks.
- **The flip** is the move back's. The move is created `verifying` (no copy, no drain; it takes
  whatever files global holds, `allowMissingFiles`), and `moveBackTick` places the files and flips in
  one transaction: epoch + 1, home global, `homeEpochHighWater`, `mirror_state` deleted, and
  `OrgHome.seriesFrozen {since, reason: 'promoted', moveId}`. Then the content store goes, and the
  org's audit trail (here from now on) records the promotion and its evidence.
- **The legal series** (`LEGAL_SERIES`: `SALES_DOC`, `CASH_SALE`, and every `UNP-<device>`, in
  `sequence.service.ts`) stay frozen until a person records the last number the site issued in each,
  read off the last printed documents and the fiscal device's daily report (`GET`/`POST
  /api/org/:orgId/numbering/last-numbers`, on every node since P3-7; the Servers page's card).
  - Every series lgrai.app knows must be given, so none opens by omission (`series_missing`).
  - Each resumes above the higher of the site's number and the mirror's (`ensureSequenceAtLeast`,
    never lowered). Then `seriesFrozen` is unset, and the change audited.
  - `getNextNumber` (legal prefixes) and `generateUNP` refuse while frozen (`SeriesFrozenError` →
    409 `series_frozen`, in `spaErrorHandler`). Drafts, proformas, bills, orders and journal entries
    go on.
  - ⚠ **Every issuing path refuses BEFORE it moves anything** (`issuableRefusal`):
    - `/send` before its claim and its dispatch;
    - `insertRegisterDocument` before the insert (a storno gives its claim back);
    - an invoice for a cash sale before its placeholder;
    - an import's conversion before its number (one carrying its own number goes on).

- **The old server, if it comes back**, learns of the move from its moves (`movesForNode` lists a
  promotion of an org it was home of) and FENCES itself (`move-worker.service.ts#fenceHere`): home
  global at the new epoch, `state: 'fenced'`, `fenceCutoff` = the mirror's watermark at the
  promotion. It writes nothing more of the org and never resumes on its own; what it captured above
  the cutoff is exported to lgrai.app for review (FR-20.84, P3-6e, below). Global's welcome names the
  org `home: 'global'`, so the pump sends nothing of it.

- ⚠ A done promotion stays in `movesForNode` however old (the others drop out after 30 days): a
  server back after a month must still fence.

- ⚠ A REVOKED server is never told: its token is refused, and it goes on selling at the site. Revoke
  a server that was stolen, never one that may come back on its own.

- **Replacing a dead server** is a promotion followed by a move to the new machine (FR-20.79): a new
  node with new keys, its desktops paired again (a dead server re-points nothing). ⚠ A till session
  the lost server left open is in the copy, and the move's `no_till_open` refuses until it is closed
  (an admin closes it without the fiscal device: `closeWithoutFiscal`).

## A master whose database went back locks its legal series (2026-10-27, FR-20.51, plan step P3-7, first slice)

- an in-app **Replace** restore (`applyRestore`), right before its first write, and only on a
  server lgrai.app never knew (below): a restore refused by a check locks nothing, one that fails
  mid-way stays locked. A **Merge** locks nothing: it only inserts what is missing and clamps every
  counter upwards;

- the journal below its own high-water mark (`journalHwmTick`): the per-org `repl_orgs.seq` only
  grows in a database never rewound, and the mark lives OUTSIDE it, in `journal-hwm.json` beside
  the node token. Checked at the API's start, BEFORE it serves, and every minute
  (`series-lock-tick`, masters, its first run at start). ⚠ Only where the master CAPTURES: on an
  Air-gapped one `seq` never grows and it sees nothing (#549);

- **the legal counters below their own mark** (`home/legal-mark.service.ts`, `legalMarkTick`,
  #549, capture or not): per org and legal series (`legalCounters`, the filter `legalSeriesOf`
  uses), the highest counter seen, in `state/legal-mark.json` AND copied to the backup drive
  (`<BACKUP_LOCAL_PATH>/LGR/State/legal-mark-<node>.json`), which a restored system-disk image
  leaves alone. The mark is the max of the two copies; never lowered; an older drive copy is
  brought up, never a lock. Start (before serving) + `series-lock-tick`.
  ⚠ Traps:
  - Only orgs home here AND `active`: a move in (or a re-seed) imports while `frozen`, with the
    counters empty meanwhile, and an earlier stay's mark would lock the org arriving whole.
  - The drive copy follows `pushBundleToLocalPath`'s rule: there, and NOT on the data's disk
    (`localDisk.sameAsData`). The base path is never created.
  - **The drive is BOUNDED** (`onDrive`: 10 s in all, in the backup folder's one turn, #1883). `BACKUP_LOCAL_PATH` may
    be a share, and a share whose server went away blocks a `stat` for good (NFS `hard`, CIFS) or a
    minute (UNC), while the API's start and the minute's other detectors wait on this tick. Past
    the bound, or while an earlier request still hangs, the drive is "not there". The local mark
    and the counters are checked regardless, and no blocked thread piles up each minute.
  - A copy naming another node is ignored.
  - **Damage ≠ an I/O error**, in both copies. No JSON or no mark: renamed `.unreadable-<date>`, never
    overwritten, and a new mark starts. Not READ (an AV or a backup tool holding it, a
    permission): left as it is and not written that minute, with the drive's copy still compared.
    The unlock refuses 503 `mark_unreadable` meanwhile, before it writes anything.
  - **The unlock never goes on without the drive's numbers unasked** (FR-20.154, #1891): a drive that is set and gave none
    is refused, 503 `drive_silent` or 409 `drive_missing`, before anything is written. `withoutDrive: true` goes on, only
    where the refusal said `goOn` (missing, or silent for `driveLimits.stillMs`), and is in the audit. ⚠ `missing` is only `ENOENT`,
    `ENOTDIR`, the data's own disk or no mark of this server there; any other error is `silent`: a share that is down answers
    `EUNKNOWN` on Windows. A copy there that is damaged is no answer either. ⚠ The card asks `quietly()`: a 503 is otherwise said over
    its own words by the client, in English, and stays. ⚠ A new reader of `legalMarkFloor` that lets numbers be issued has to look at `withoutDrive`.
  - **The drive's copy is believed only where it can know more** (FR-20.155, #1907, `knowsMore`): higher than the database, and kept whole since before
    this start. Else 409 `drive_unsure`, with the same yes. ⚠ Never believe a copy for agreeing with the database, nor for its age: the start's check writes
    the put-back numbers onto a drive that holds none, and a second start then finds them "from before". `kept` holds `begun`, never
    moved, `until` and `again`.
    ⚠ Only on the drive: beside the database it would go back with the disk. ⚠ Only while the numbering is locked is anybody asked. ⚠ Servers to 0.1.18 read this file: add beside
    `orgs`, never change it or `v`. A damaged copy on the drive is kept aside, and not written over where that fails.
    ⚠ (#1918) No `begun`, `until` or `again` there is later than now (`notToCome`; a number's own `at` can be), and `thisStart` moves earlier with a clock that is put back, never later:
    else a copy begun in this run looks older than the start and is believed. ⚠ Of the damaged copies the first three and the newest stay
    (`sweepAsides`): only files by `putAside`'s own name are removed, and the check never waits for it.
  - Entries past a real counter's range (УНП > 9 999 999) are damage, dropped, never a floor;
- the journal below **lgrai.app's watermark** (`linkAlarmsTick`; `/self`'s `mirrors`): the other
  mark kept outside, by global. A healthy master is never behind the pages it sent. ⚠ This is the
  one that catches a reverted VM snapshot: its own mark went back with the disk;
- lgrai.app holding pages of the org **past the newest this database ever built** (`buildPage`,
  when the pump asks: `chain_unknown` with `wentBack`): a restored database whose chain the
  master can no longer continue. ⚠ Its pump stops that org WITHOUT telling global, so this is the
  master's own finding; global never records a refusal for it. Below the newest page built here an
  unknown chain concludes nothing (global may be the one restored);
- what lgrai.app says of the master (`linkAlarmsTick`, every minute): a clone alarm, or its pages
  refused as a history that went back (`instance_changed`, `stale_journal`, `diverged`) more
  recently than its last applied page. `GET /api/node/v1/self` carries `cloneAlarm`, `wentBack`
  and `mirrors` (per org with a chain: `watermark`, `lastPageAt`);
- **a clone on the shop's network** (AC 50; `packages/server/src/lan_clone.rs` →
  `state/clone.json` → `lanCloneTick`, at the API's start and every minute). The LAN advert
  carries this start's nonce (`boot`, the uplink's `bootNonce`); every 5 minutes the supervisor
  browses `_lgr-server._tcp` for this node from ANOTHER start at ANOTHER address, and PROBES it: a
  TLS handshake with its LAN ingress that trusts only this server's own LAN CA and checks no name.
  ⚠ The probe is what makes it evidence: an advert is anyone's to send, and a crash leaves this
  machine's own TXT record in caches for up to 75 minutes (RFC 6762), after a DHCP change at another
  address; only a copy of this disk completes that handshake (a clone re-issues its certificate for
  its own address, under the same CA). The record's `at` is renewed at every sighting, so a clone
  still answering after the unlock locks again. Only while the LAN ingress is on (nothing advertises
  otherwise).

- ⚠ **Every resolve is cancelled, the answered ones too** (#784, `advert.rs`). On Windows a
  `DnsServiceResolve` that has answered goes on running until `DnsServiceResolveCancel`, with
  thread-pool workers, handles and memory of its own. Each round resolved this master's own advert
  and left it running: on the soak the supervisor's threads rose after each round, higher each
  time (16 after 8 h, 86 after 44 h), and its private memory about 0.15 MB an hour.

- ⚠ **A history that went back is RECORDED once** (`noteWentBack`, `repl_orgs.wentBack {at, reason,
  detail}`; reason `mirror_ahead` or the mirror's refusal), and numbering locks with the record,
  never with the sign. The pump sends the refused history again on every new session and lgrai.app
  dates each refusal anew, so a sign seen again after a person recorded the numbers must find the
  record and change nothing. The re-seed from the mirror is what clears it.

- **The anchor is never evicted** (`buildPage`): `repl_orgs.pages` keeps the 32 newest pages AND
  the one global last said it stands on, and a page built again with the same rows is recorded once.
  ⚠ Before, 32 retries while global could not apply (it errs every 5 s) pushed the anchor out, and
  the org stopped for good on `chain_unknown`, which now would also read as a database gone back.

- ⚠ **A Replace restore is REFUSED on a master lgrai.app knows** (`replaceRefusedHere`, before
  anything is read or written, no `RestoreRun` row): registered at any link level, capturing, or with
  pages of the org built. Its deletes and rewrites are journaled like any other write, so its pages
  would carry the backup's state to the mirror and delete there what the backup lacks (AC 36's "cannot
  overwrite the mirror"). The way back to a backup is a move to lgrai.app and a restore there; Merge
  stays available.

- each series resumes above the person's reading and, on a master that can ask, the mirror's
  numbers (`GET /api/node/v1/legal-series?orgId=`, `mirrorLegalSeries`; ⚠ a query parameter: a
  path with `:orgId` is a user's org route to the tenant guard); with the link down,
  the person's reading stands alone;

- it records `seriesUnlockedAt` and resets the journal's mark (never the legal mark).

- **Locked by hand** (#549, the runbook after a revert nothing sees, server-install.md):
  `POST /api/org/:orgId/numbering/lock {note?}`, admin, master only (404 on lgrai.app), reason
  `restored`, detail `locked by <name>: <note>`, audited once, idempotent. The UI is
  `web/src/modules/portal/views/settings/LastNumbersCard.vue`, shared by the Servers page (lgrai.app, after a
  promotion) and the master's status page (`on-server`: the lock button, and the record card a
  master never had: its Servers page shows only "not here").

- ⚠ A sign seen again does not lock again: replication stays refused until a re-seed, and the
  journal may stay below its marks a while. The went-back record decides that (above); a clone
  alarm counts only when it is newer than `seriesUnlockedAt`.

- ⚠ An org arriving by a move resets the mark (`activate`): an org that left and came back starts a
  new journal, which its old mark would read as a rewind.

- ⚠ **Evidence, never a lock or a floor.** An Eltrade's 71h counts every document: receipts,
  stornos, text receipts, X and Z reports, and the keyboard's. So a device ahead is normal after a
  Z-report, and no LGR series steps with it. Locking on it wants the device: what its counter
  counts, and whether it moves when the device sells on its own.

- Tests: `legal-mark.flow` (11: written and raised by issuing, УНП included; an Air-gapped
  database-only rollback locked where `journalHwmTick` sees nothing; a whole-disk revert caught by
  the drive copy; no/unplugged/same-disk drive; an older or foreign drive copy; the unlock's floor
  and its audit; not a master / not home / a move still frozen; non-counters and a damaged mark; a
  write that fails; the lock by hand over HTTP, 403/409/404). `series-lock.flow` (7: the mark and the unlock; global's alarms, the mirror's floor, no
  re-lock, a refusal dated anew after the unlock locking nothing; the journal below global's
  watermark, no re-lock until the record is cleared; `nodeSelf`; a Replace locking before its first
  write where lgrai.app never knew the server, a refused one or a Merge locking nothing; a Replace
  refused where it knows the server; the report and what lgrai.app keeps of it; a clone on the LAN
  locking, not again after the unlock, again while it goes on answering); `lan_clone.rs` (4: what is a
  candidate; what is recorded; a real handshake: a copy of this disk completes it with a certificate
  re-issued for its own address, another CA and nothing listening do not);
  `replication-pages.flow` (+2: the anchor through 40 rebuilds and the chain going on from it, a
  mirror past every page built here; `pageFor` recording and locking once).

## Re-seeding a server from lgrai.app's copy (2026-10-27, FR-20.71, AC 36, plan step P3-7)

A server whose database went back underneath the mirror (above) can no longer continue its chain,
and its numbering is locked. The mirror is the newest complete copy there is and knows every delete
made since the backup, so the org admin re-seeds the server FROM it: its copy of the org is REPLACED,
never merged ("only what it lacks or holds older" would bring back what was deleted since).
`org_moves {kind: 'reseed'}`, home and epoch unchanged. Global: `services/biz/move/reseed.service.ts`;
the server: `move-worker.service.ts#reseedHere`.

- **Preflight** (`POST /api/org/:orgId/moves/reseed/preflight`, admin): home the server, active; no
  other move; registered at Full, no clone alarm (decide which machine is real first), its seal key;
  both sockets, healthy, room, no till open, no fiscal command; the mirror has a chain; and the
  server's database WENT BACK: its org-state report says so, or the mirror refused its history since
  its last page. ⚠ Re-seeding a server that did not go back replaces newer data with older.
  ⚠ Both routes are for an org written ELSEWHERE, so the home gate must let them through: the
  preflight is in `READ_ONLY_WRITES`, the start in `GLOBAL_STATE_WRITES` (`route-class.ts`). Missing,
  both answered 409 `org_home_elsewhere`; only the real-process e2e saw it, the services-level tests
  call past the gate (`reseed.flow` has an HTTP test for it now).

- **The server**, whatever global's preflight said, re-seeds only if `repl_orgs.wentBack` is set;
  else it reports `failed`. Then: the org `frozen` (same epoch) and `repl_orgs.pages` cleared, so
  no page continues the old chain; after 2 × `HOME_CACHE_MS`, everything the org holds is KEPT ONCE,
  for good, at `<org>/docs/reseed/<move>.ndjson.zst` (under `docs/`, so its backups carry it: what
  the server wrote that lgrai.app never received exists only there and on paper), with what the copy
  lacks (`notInCopy`: documents only there, issued sales and their numbers); then
  `discardMoveImport` + `importMoveBundle` + the files + `forgetFeedCursors`, and `copied` with
  `replaced`. A failed round is tried again; the org stays frozen. ⚠ A file here with other bytes than lgrai.app's is kept as a move
  keeps it (`backups/moves/move-<id>.kept`, #1804), and an abort gives it back with the rows (`giveFilesBack`).

- **The flip** (`reseedCopied`): the server's digests are compared with the COPY's (`m.digests`),
  never with the mirror's as it is now (global's own fields of a split document may change
  meanwhile); equal, one transaction claims the move and deletes `mirror_state`, and the server's
  bulk socket is welcomed again. Its pages start a new chain from 0: what the mirror holds, re-sent
  unchanged, and tombstones only for what it never held, so nothing on the mirror is deleted.

- **Done** on the server: unfrozen, the went-back record cleared, the mark reset, the re-seed in the
  org's trail. ⚠ Legal numbering STAYS LOCKED: what the server issued between its last page and the
  failure is on paper and in the fiscal device only, so a person still records the last numbers.

- ⚠ **Master data only when named.** Nothing in the app hard-deletes it, so a named one is new
  work. An unnamed one might be something a raw script deleted after the restore point, so it is
  counted in `keptOnly` and never resurrected.

- **Never touched:** what the copy holds.

- **Bookkeeping.** Rows in `fenced_import_items` with the re-seed's id as the run, state in
  `NodeState` `kept-import:<moveId>` (lease 10 min), audited. Numbering continues above every
  number brought in (no lock check: it is a raw counter bump, never an issue).

## What a fenced server did after the cutoff (2026-10-27, FR-20.84, plan step P3-6e)

- ⚠ also every row of another journal epoch than the cutoff's (`OrgMove.fenceJournalEpoch`, from
  the mirror at the promotion): a lost history journaled them again, and whether global saw them
  is unknown;

- ⚠ It is built once, so never before the journal holds everything the org wrote here (`move/export-wait.ts`, #1681): what the
  journal lacks then is in no export. After half an hour of rounds (a time the server is off does not count), and at once
  with the capture off, it takes every document instead (`everything`), and the review on lgrai.app says that a deletion may be missing.
  ⚠ With the capture off never ask the journal: a clock that stood ahead makes it look read past the fence.

- ⚠ It is sent by itself at the Control level too. "No business data leaves the building" (FR-20.54) has this ONE exception, a replaced server's export.
  Whatever makes that promise says the exception with it, or `unit/control-promise.test.ts` fails; the promotion's dialog says it at Control.

- The review lists the LAST 5,000 sales by id and, wherever it stands, each that needs a person (#1694), and calls one changed only when its `updatedAt` differs from lgrai.app's.

- **Built once and kept** under the org's `docs/fenced/fenced-<moveId>.ndjson.zst`, on the master and
  on global alike, so both sides' backups carry it. ⚠ Never discarded, whatever its state: it is the
  evidence the audited import keeps (Прил. 42: full, unchanged, with source and time).

- Global writes at the offset and NEVER truncates: a slow retry of an earlier chunk must not cut off
  the ones after it.

- ⚠ One org's (AC 38): a document of another org, a collection a move does not carry, or a file path
  outside the org's tree refuses the bundle.

- `collision`: lgrai.app gave its number to another document, which the import will resolve by a
  credit note and a re-issue (FR-20.51), never by an edit.

## The audited import (second half)

- `deletion` (never applied);

- ⚠ **Deleted here since the promotion** (#1691): the flip keeps the ids lgrai.app held (`promotion_held`; read only the list `OrgMove.held.list` names), and
  the import lists what of them is gone (`deleted_here`), never inserts it. A kind the import starts to insert goes into `HELD_COLLECTIONS` too.
  ⚠ `canStillGo` says what lgrai.app may delete. When a new path deletes a sale or a movement in another state, change it there: a
  document the site finished since must come in.

- ⚠ **A reason needs nobody only when something shows that nothing is missing** (`fenced-judge.ts#sideOf`, #1694, the one answer for the
  numbers and for the lists: never a second rule beside it). Stock of a sale that was here
  before the import is a person's (`stock_not_here`): the import makes stock only of the sales it brings in. A new reason needs its words in four
  languages (`servers.fenced.reason`), and `unit/fenced-exports-page.test.ts` its name.

- ⚠ **Compare a document of an export by `unchanged` (`homeLine`), never field for field**: lgrai.app derives `numberHead` and `numberSeq`, which no export carries.

- ⚠ **Never answer a server's export with an error it can do nothing about** (#1690): it asks again every 10 seconds, for good. `refused` with a row is what
  every version stops at. A `tooLarge` row held nothing, so only that one is ever replaced.

- ⚠ **An export's files are read once** (`fenced-files.ts#putApart`, #1690): into a folder beside it, named by its sha256, from which every pass takes them.
  zstd has no way into its middle, so a pass that looked for a file in the export read gigabytes from the start: one document a pass, for days. `fencedLines`
  with `files` belongs to that reading alone. A file goes to its place by a rename, never by a write: a full disk or a kill leaves no cut file.
- ⚠ **A rename is not on the disk, and neither are the bytes under it**: sync the file before its name, the folder before its `whole` mark, a file's place before its row
  (`disk.sync`, `disk.syncDir`). A cut had left 299 empty files that passed for whole. Only `intoPlace` puts one in its place: it checks size and hash first.
- ⚠ **What lgrai.app has of a file is asked of its disk by hash** (`hereOf`), never by "something is at that path" or by a row's checksum: a row can be ahead of its file.
- ⚠ **A full disk says nothing of a document or of an export** (`isNoRoom`): the import waits (`import.error: 'no_room'`), a chunk stays uncounted (507 `no_room`, said on both pages), a check is made
  again. Ask for the room before the first write. ⚠ `fh.write` on a disk that fills takes a part and reports no error: `writeAll`.
- ⚠ The first export of a replaced server (`….zst.whole`) is evidence: nothing is ever renamed onto it.
- ⚠ **An import that waits says so by a code** (`import.error`: `no_room`, `elsewhere`; `fenced-exports.ts#importError` has the words) and lets go for 10 minutes. The unpacked
  files go only once the organisation's home is a server, never while a move is on its way: one that is aborted goes on from them (#1766).

- ⚠ **Every write of the import goes through `write(ctx, …)`** (`fenced-import.service.ts`): a transaction that first writes the import's own row under
  this process's name, so one that lost the import changes nothing. A check before the write is no substitute: another process takes over in between.
- ⚠ **A sale, its stock and the entries it owes are that one transaction**, and an entry is owed (`enqueuePosting`), never made inside it. What stays
  outside must be harmless to lose. A sale in the books whose entry fails is `booked_in_part`, never "not booked", or somebody enters it again.
- ⚠ **An error that says nothing of the document is no outcome** (`saysNothing`): a movement held by a confirm, a lost commit, a broken connection. The
  pass ends without a row, and a later one goes on. Recorded, it would stand for good.
- ⚠ `import.at` counts the documents of a phase: a change to `PHASES`, or to what `fencedLines` yields, moves every import that is running.
- ⚠ **An import ends between two documents when its server stops** (#1756), and the stop waits for the one in hand: whatever of an import writes runs in
  `scheduler/registry.ts#pieceOfRun`, and a long read asks `endIfStopping` as it goes. A write outside a piece is cut by the exit, and its open transaction
  holds MongoDB's rows for up to a minute. ⚠ `ServerStopsError` says nothing of a document (`saysNothing`): never a row, never `import.error`.

- **Resumable**: a document already ours (`importedFrom.exportId`) is booked on, never inserted
  again, and every booking checks what it would create first: a stock movement for the sale, its
  `journalEntryId`, each payment's, the session's.

- ⚠ `postInvoiceJournal`/`postPosSessionJournal` are the event handlers' bodies, exported unchanged
  (refactor only). `invoice.posted` itself is NOT idempotent: the import checks `journalEntryId` first.

- ⚠ The repository's invoice carries its payments WITHOUT their `_id`s or entries:
  `postPaymentJournal` reads the invoice raw and stamps the one payment with a positional `$set`.

- ⚠ `confirmMovement` leaves `completed`, not `confirmed`: test for both.

- ⚠ **The unique key is `{orgId, invoiceNumber, numberClash.withId}`** (`INVOICE_NUMBER_KEY`,
  migration `0010-invoice-number-clash`, which replaced `orgId_1_invoiceNumber_1`). Every
  ordinary invoice has no `numberClash` and the key reads it as null, so `(org, number)` stays
  exactly as unique for them. The pair's second fits; a third never does.

- ⚠ **`numberClash` is a SINGLE NESTED SUBDOCUMENT**, like `cashSaleRef`. A nested-path object
  would be materialised on every invoice (as `stockSource` is), and the key would no longer read
  null for ordinary documents.

- ⚠ **A partial index cannot do this:** `partialFilterExpression` takes no `$exists: false`.

- **Remedy** (spec §5.5, ЗДДС чл. 116): the LATER of the pair is annulled by a credit note and
  re-issued under a new number, never edited or deleted. "Prepare the correction"
  (`POST /org/:orgId/invoicing/number-clashes/:id/prepare`, `invoicing.write`; listed by
  `GET …/number-clashes`) makes two DRAFTS for a person to issue:
  - a credit note (`relatedInvoiceId` = the later document) and its re-issue;
  - both carry `stockSource.marker` `number_clash:<id>`, so neither moves stock;
  - neither copies the lines' `orderRef`;
  - payments stay on the annulled document, for a person to allocate.
- Only an outgoing invoice is prepared. A cash sale's legal number is its УНП, so a cash-sale pair
  is corrected by a person.
- The Sales invoices list shows the banner and the dialog (`NumberClashBanner.vue`, ×4).
- Rollout: `bun run migrate` on prod after the deploy. Until it runs, the old key refuses the
  pair and the imports leave it `number_taken`, as before.

## What a Windows server says of its address and of a waiting restart (2026-12-26, FR-20.130, B34, #1103)

- **The address watch reads Windows' own detection and sends nothing** (`arp_windows.rs`): the address
  table's Duplicate state and the conflict events of two logs (the TCP/IP driver's in the System log, the
  DHCP client's 1005 in `Microsoft-Windows-Dhcp-Client/Admin`), into the same record and status as on
  Linux. ⚠ `SendARP` for our own address is no use: Windows answers it itself with its own MAC, or with error 1231
  while the address is Duplicate, and sends nothing (no frame of it in the guest's capture).
- ⚠ **It sees a conflict only when Windows takes the address: at a start, when one is set, when one is leased.** So the
  status says `by: "windows"` and the page says what was looked for, never "watched". **Do not build on "Windows
  defends its address".** Shown on a Windows 11 guest (build 26200, 2026-12-26), whose address, held and in use, another
  machine took in seven ways, 12 s each, with every ARP frame of the network captured:
  - a question for the address (RFC 5227's probe, 4 frames) was answered to the asker, and an announcement (4) to everybody;
  - **ordinary traffic was answered by nothing**: a request sent from the address, a Linux machine that put the address on its
    card and pinged, an unasked reply (to all, and to the guest alone), a request to the guest alone. The gateway then took the
    other machine for the guest: it asked that MAC whether it still had the address, and got yes;
  - meanwhile nothing in Windows said so: 63 looks found the address in use (`Preferred`), its neighbour table and every log
    named nobody. An earlier run, 27 announcements at a fixed address held, showed the same.
- ⚠ **A leased address that is taken comes and goes** (`Taken`): about every 13.5 s no address, then 169.254, then Duplicate for
  some 3 s, once `Preferred` for a moment before Windows' check had ended. One conflict, and the server's address stays
  what it was, until the card has an address in use at two looks running or none was Duplicate for 15 minutes. Its other machine's MAC is
  told nowhere: seven declined leases wrote neither the DHCP client's 1005 nor the driver's 4199.
- ⚠ **A FIXED address that Windows found taken does not come back by itself** (#1701): `Duplicate` at every look for 3 minutes after the
  other machine had gone, `Preferred` at the first look after a restart (a Windows 11 guest, 2026-12-27). So the status carries
  `notUsed` (the address) for as long as the table says fixed and Duplicate (`Watch::refused`), with what to do: turn the other
  device off, then restart this computer.
  - ⚠ `notUsed` is of now, `conflict` a record: never derive the one from the other. The record's `at` is renewed while the address is
    Duplicate, so it says nothing of the other device, and no text beside `notUsed` may call it "last seen".
  - A table that is not read, or a look that hangs, leaves `notUsed` as the last look that read it had it.
  - The words are three: `arp_windows.rs#ADVICE` (status line and log), `serverStatus.addressNotUsed*` (the page), the guide.
  - Nobody but a person at the server's own screen reads them: the tills and lgrai.app are behind the address that is gone. The till's side
    is LGR Desktop's (`unreachable.html`, `proxy.rs#silent_page`) and the sale page's.
- ⚠ **`on` means all three were read.** A table, a log or one event that cannot be read is `on: false` with
  its reason, never "no conflict". An event is recorded at ITS time, not at the look's: a start reads the
  log back to the boot, and an old conflict must not raise today's alarm. One dated ahead of the clock is
  recorded once (`ahead` in the record).
  - ⚠ The DHCP client writes an address as a NUMBER, its lowest octet first, and `EvtRender`'s XML keeps it:
    a test's sample is a real event's form, never what a manifest's `win:IPv4` suggests. (1005 itself was not seen on the guest.)
  - An event that names 0.0.0.0 claims nothing and is skipped.
- **Only the server's LAN address counts** (`Watch::lan_address`). ⚠ `if_addrs` lists no address Windows does
  not use, so while another machine holds the server's, `certs::lan_ip` gives another card's: the address known
  before stays, and at a start it is the one held on the card that reaches the internet.
  - ⚠ A look before Windows' check ended, or with the cable out, is told a virtual card's address. So the address known
    gives way to a Duplicate one on the card that reaches the internet, and to any until a look found it on that
    card (`Watch::sure`). A second card Windows goes on naming as the way out keeps the server's address, and the
    conflict on the other is not said: which card `GetBestInterface` names beside a second one was not shown on a guest.
- **A conflict without a MAC is told from the one before by time alone:** `firstSeen` begins anew once the last sighting is 15
  minutes old (`given_up`), since every declined lease is recorded with zeros.
- **A Windows without the DHCP client's log** (error 15007) is `on: true` with `notLookedAt`, which names the part. A log that is there
  and cannot be read stays `on: false`.
- ⚠ **A look has a thread of its own, never `spawn_blocking`** (`watching`): dropping the runtime waits for
  every blocking task, so a call of Windows that hangs would hold the service's stop.
- **The server restarts nothing on Windows** (`night_restart_windows.rs`), neither itself nor the machine.
  It says that a restart waits (two registry keys), and whose active hours Windows holds.
  - ⚠ A marker that cannot be read is `pending: true` with `unread`: the health frame and the page show
    only what is pending, so `false` there would be silence. It counts no night.
  - The nights are kept with the wait in `state/night-restart.json` (`Waiting::waited`) and end with it: a start of the server, or
    of a computer that Fast Startup only put to sleep, goes on with them; a restart of the machine that was taken ends both.
- **Only an elevated install writes the active hours**, never over a policy and never when it cannot tell
  whether there is one (one of its two hours alone is such a case): `service install`, and the MSI's `update
  install-bundle` (`package_sets`: a first install, no record, or a window that changed while the hours are
  still the recorded ones). ⚠ A later MSI leaves a change made since alone. The update helper never does.
- ⚠ **Anybody signed in may change the hours**, without an administrator's rights: `Users` may set the values of
  `UX\Settings`, and the service's own account may too. So the record beside the service, which only an administrator writes,
  is what tells the server's hours from another's.
- **`SmartActiveHoursState`** as Windows 11's Settings page writes it: 0 for *Manually* (what an install writes), 1 for
  *Automatically*. It shows a 2 as *Manually*, and a Windows that holds no value as *Automatically*: so 1 or none is "Windows may
  move them".
- ⚠ **`UserChoiceActiveHoursStart/End` stand beside the hours.** The Settings page writes both, always the same, and shows the
  hours beside them where they are missing. Which Windows follows where the two differ is not known: the status says then
  that it is not certain, never that the window is kept, and an install does not write them.
- ⚠ No text advises `service install` on a server that is set up: it sets the rights of the whole data
  directory again. The texts name the hours to set.
- What it wrote is recorded in the registry beside the service, never in the data directory: the service
  account may change that one, and an elevated process does not write where it can lead it elsewhere.
- ⚠ **Each fact of Windows stands behind one small function.** Shown on a guest: 4199's form, `is_duplicate`, `internet` while
  the only address is Duplicate, both logs and the hours read by a service's own account, `RebootPending`, `SMART_OFF`. **Not yet:**
  `RebootRequired` (it takes a real update), 1005, 4198, and which of the two settings of the hours wins. The functions: `conflict_query`,
  `claim_of_event`, `is_duplicate`, `internet`, `read`, `MARKERS`, `USER_HOURS`, `CHOICE_START`, `SMART_OFF`. In CI
  `windows-test` of `server-release.yml` alone runs the real calls, and only it writes to a registry.
