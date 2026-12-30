---
paths:
  - "packages/services/src/biz/backup/**"
  - "packages/api/src/controllers/backup*"
  - "packages/web/src/modules/portal/views/admin/Backup*"
  - "packages/web/src/modules/portal/store/{backup.store,restore-follow}.ts"
  - "packages/db/src/models/{backup-run,restore-run}.model.ts"
  - "packages/tests/src/**/*{backup,restore,bundle}*"
  - "packages/e2e/tests/backup*"
  - "scripts/backup*"
  - "scripts/configure-backup.ts"
---

# Rules and traps: Files: Backups and restores

Part of [`files.md`](../files.md), the rule of its area: the nightly backup and its mail, what a bundle carries, the backup screen, a restore.
What was built, release by release: [`docs/history/files.md`](../../../docs/history/files.md).

## A backup is written in pieces (2026-12-29, #1744)

- ⚠ **A backup's file has its name only once it is whole** (`whole-file.ts#writeZstdFile`): it is `.<id>.part` until its bytes are on the
  disk. Whatever writes a file of a backup goes through it; `pruneUploads` takes what a dead server left.
- ⚠ **What makes a backup holds no list of an organisation's rows and no file whole.** The rows go to a file beside the bundle first,
  since the header says each section's count and checksum; a file over 8 MiB is read twice, for its checksum and then for its content.
- ⚠ **The bytes a bundle unpacks to are its format** (`backup-in-pieces.flow.test.ts` holds them): servers of older releases read it.
- ⚠ **A `running` BackupRun may be dead** (`backup-runner.service.ts#toldRuns`): an hour after its start a page reads it as failed. It is
  told so and never written so, and the next try of a night takes a night over. The digest reads it the same way (`readOrgBackupRun`).
- ⚠ **What a dead run left goes before the next one begins** (`pruneUploads` in `runBackupForOrg`), once it is an
  hour old, or a full disk fails every later night.

## The files come back in pieces, and a backup counts once (2026-12-29, #1744)

- ⚠ **A restore holds no file whole, and none has its name before it is whole** (`whole-file.ts#openPart`): it waits as `.<id>.part` in the
  organisation's `backups/`, which no backup packs and `pruneUploads` sweeps. Never a `writeFile` onto a place in `docs/`.
- ⚠ **The runtime unpacks a zstd file that was cut and says nothing**: it gives what is there and ends. Ask `whole-file.ts#hasItsEnd`; a cut
  between two entries shows nowhere else. The page says a cut in its own words, by `RestoreRun.filesCut`.
- ⚠ **Room for the files is asked before the rows are written** (`assertRoomForFiles`, `restore_files_no_room`), once more by a move.
- ⚠ **Retention counts backups, not files** (`backup-retention.ts#bundlesPastKeeping`): a night's two files stay and go together, a bundle before an update takes
  no night's place. **It deletes: a change to it is proven by the table and the random folders of `unit/backup-retention.test.ts`**, never
  fewer nights than before in any row.
- ⚠ A shop's own server needs twice the room for its backups that it took: it packs its files every night. Where there is less, fewer nights stay (below).
- The files bundle is downloaded by who is Administrator and may restore, both: on a master it holds the whole upload tree.

- ⚠ **No backup and no move carries a name of our own** (`backup-files.service.ts#walk`, `isOwnName`, #1812): a stopped server left it. One in an older
  backup comes back as it did.

## A merge only adds files, and a Replace keeps those it writes over (2026-12-29, #1804)

- ⚠ **A merge never writes over a file that stands** (`merge-places.ts`, `onlyMissing`). Where a file goes is asked of the rows of its checksum, once
  the bundle's rows are in: never of its path alone, which another document can have by now.
- ⚠ **A file whose place is taken gets the next name, and every row of these bytes there follows** (`follow`), each only while it is as it was read. A
  damaged file is told by its row: it is not of the checksum the row names. It stays on the disk, and the row names the backup's from then on.
- ⚠ **A row can have come with an uploaded backup**: none leads a file into `backups/` or out of the organisation's folder (`placeFor`).
- A new model with a stored path and a checksum belongs in `MergePlaces.of`, or its lost file comes back only where nothing else is.
- ⚠ **The safety copy of a Replace has a files bundle** where files are written over: only those (`assertRoomForFiles`' `keepsReplaced`), made and read
  back before the first write. A list of the `safety/` folder counts `.ndjson.zst` without `.files.ndjson.zst`; `pruneSafety` takes both.
- What the report says of files (`filesLeft`, `filesOwnName`, `filesReplaced`, `filesDamaged`, `filesStopped`) is said by the page, never as a server's sentence in `warnings`.
- ⚠ **That a year's archive is on the disk says nothing of what is in it** (#1812). Ask `papersOnce` (one for a restore: it reads each archive once), and
  give the same one to the merge and to `countDangling`, or the two judge differently.
- ⚠ **A file that is damaged in the backup never goes over one that stands** (#1812). Only a move's branch (`keepDiffering`) writes it: it kept the other first and begins again.
- ⚠ **`incomplete` is not `completed`** (#1812): the rows are the backup's and the files are not all. Whatever reads `RestoreRun.status` says so or
  treats it as unfinished; `pruneSafety` keeps its safety copy, and the copy that a failed restore was made from.
- A safety copy is chosen on the page like any source (`safetyCopies`, only for `requireRestorer`). ⚠ No way round the inspection for it, and no mode chosen for the person.

## A backup leaves the database its room (2026-12-29, #1790)

On a shop's own server the database and the backups stand on one disk, and a database whose disk is full stops, and the till with it.

- ⚠ **Whatever writes to the uploads' disk at length leaves `upload-disk.ts#leftForDatabase` free**: 2 GiB, or a tenth of a disk under 20 GiB.
  A backup asks `backup-room.ts#roomForBackup` first, and gives its `beforeWriting` to `writeZstdFile`, which asks again as it writes.
  Only what belongs to an update may go to half of that (`leftForUpdate`, #1799): the version is on the disk by then.
- ⚠ **An older backup goes only when the disk needs its room, and only for one that is being written** (`makeRoom`), one at a time. Never one
  before it is known that the new one can fit at all: a disk that something else filled costs no backup.
- ⚠ **None goes for nothing** (#1799): each time only where all that may go gives what is still to be written, for the margin (the room of one
  more backup of the rows) only where they give that too, and no other in a run after one whose room did not come free (`stuck`). A look
  ahead is never a need: eleven nights went for 4 MB that nobody was about to write.
- ⚠ **An update asks for its room before its download** (`pre-update-backup.service.ts#roomForUpdate`, the control socket's `POST /backup/room`):
  the version unpacked and its backup. No room is recorded as a failed run of its own, `pre-update-room`, one a day, which the page and the mail read.
- ⚠ **The helper asks for room before it downloads** (`helper.rs#room_for`, IPC `update-room`, #1799), and what it unpacked for a switch that
  was not made goes at once (`drop_not_switched`). ⚠ That removes by `prune` alone, under the update lock: never a version the state keeps, the
  one before (B46) first of all. A supervisor or an API from before the question gives an error, which is no answer: the helper goes on as before.
- What is said of missing room names how much to free (`upload-disk.ts#toFree`, the same in the web's `backup-room-line.ts`), rounded up.
- ⚠ **What may go is `backup-retention.ts#mayGiveWay` alone**: the oldest nights, never the newest three whole ones; then what stands from
  before updates and by hand, never the newest of each. Add a name to it and `unit/backup-retention.test.ts` has to say why.
- ⚠ **Only a night and a backup before an update take from others** (`olderGiveWay`). A press of the button, a restore's safety copy and an
  upload are refused, with the numbers. On a master the organisation whose backups take the most gives first; on lgrai.app only one's own.
- ⚠ **A night of rows alone is no night where nights have files**: it is what a failed night left. On lgrai.app no night has files, and the
  rule is what it was.
- What is said of it is `backup-status.service.ts#roomTold` (the page, This server, the digest), only on a master. lgrai.app gives no
  number of its disk.
- ⚠ **Every call on the second drive goes through the `there` of `atTheBackupFolder`, one call each** (#1883, `backup-folder.ts`), the mark of the
  legal numbers too: a share whose server is gone blocks a call for good, nothing ends it, and it keeps a thread. The folder has one turn, so it
  keeps one. What a visit opens is closed in a `finally`, as `'cleanup'`: any other `there` throws once the visit was given up.
- ⚠ **A step must not grow with the file**: a share takes writes into memory and waits for them in the close, so a copy is closed and opened again
  every 16 MB (`PIECE_BYTES`). A healthy copy is else given up while its bytes flow. ⚠ Never a flush in place of that close: it waits with the
  file open, and a process started then stops the API for good ([`nodes/standby.md`](../nodes/standby.md)).
- On the second drive (`BACKUP_LOCAL_PATH`) an organisation's own older copies give way before a copy, by `mayGiveWay` too (`roomForCopy`).
- Open (#1799): the supervisor gives up the oplog's thirty days under 10 GiB (`oplog_retention.rs#floor`), so a small disk that works as it should
  keeps that alarm. That floor is the only bound of the oplog's growth: lowering it is a decision about the mirror's history, not about words.

## One mail for one backup (2026-12-27, #1684)

- ⚠ **A run is tried again after a cut, so its mail has an id** (`backup-runner.service.ts#backupMailId`:
  `backup:<org>:<date>:<kind>:<claimKey>[:<forcedKey>]`), given to `sendEmail` as `outboxId`. Nothing that may differ on
  the second try belongs in it (the recipient, the bundle's checksum). `BackupRun.forcedKey` is new with each `force` and
  stays through a takeover: a forced run has a mail of its own, and one that is cut keeps it.
- ⚠ **Any scheduled job that mails gives an `outboxId` and an `orgId`.** On a master the outbox keeps one item per id; on
  lgrai.app `email.service.ts#sendOnce` keeps a `RelayReceipt` of the node `global`, written before the send. An item
  that failed for good is queued again under its id; a receipt goes when the provider refused the mail or was never
  reached. ⚠ A send cut or unanswered may have gone: it is not sent again (`uncertain`; the run says
  `emailed: false`, `mail_may_have_gone`).

## What no read shows is in a backup all the same (2026-12-29)

A bundle reads its rows with `bundledRows`, which names each `select: false` path of the model. ⚠ Never a plain
`find().lean()` for a bundle or for what is compared with one: it leaves those fields out in silence, and a Replace then
takes them from the live rows. A new `select: false` field fails `backup-hidden-fields.flow.test.ts` until it is listed
there; a secret's model stays out of a bundle (`bundleExclusion`). A bundle made before that day has none of them.

## The backup screen: the org's admin backs up, an operator restores (2026-11-15)

- ⚠ **A bundle holds no one-time code or token** (#1411 mend 3): an org's administrator downloads it, and an activation
  code in it let them prove a waiting member's address with a password of their own. `Code` (activation) and
  `OAuthHandoff` are operational (`backup-bundle.service.ts#OPERATIONAL_COLLECTIONS`, never bundled or restored);
  every invitation's code is withheld (`withoutInviteCodes`: a restored invitation admits nobody, the org invites
  again); the mail log's bodies lose their one-time links (`withoutMailedLinks`; a mail sent since logs none,
  `email.service.ts#withoutLink`). A new model holding a one-time secret is hashed and operational, or global;
  `backup-identities.flow.test.ts` (probe A) tries every 43-character string of a built bundle as a code. Both
  stand-ins are deterministic (`bundledRow`), because an org drop proves the bundle holds the live rows by comparing
  each live row as the bundle holds it (`org-drop.service.ts#planOrgDrop`): a random stand-in reads as a changed row.
- ⚠ **A bundle this server did not make restores no invitation** (#1411 mend 3, `restore-bounds.ts#UNTRUSTED_RESTORE_SKIPS`),
  nor its join records. After a total loss of the database every bundle is such a bundle (`BackupRun` and `RestoreRun`
  went with it): people prove their address by a reset, and the org invites again (`access.md`, #1411). Its inspection
  and report name the people it adds (count; addresses in `admits.addresses`, shown only to a system administrator)
  and the roles it adds (#1411 mend 4, `restore-bounds.ts#untrustedAdmits`).
- ⚠ **A restored invitation never takes the bundle's stand-in as its code** (#1411 mend 4, probe F): any restore,
  trusted or not, writes each with a fresh random code (`restore-bounds.ts#restoredInvites`; a live row keeps its own),
  `inviteDao.findByCode` refuses a `withheld-` code, and the administrator's list never shows one. A fresh code rather
  than a revoked row: the row's history, role and a server's join under it stay, read by `_id` and `proposalId`.

- **A role-holder restores too** (owner, 2026-12-13, FR-13.26 P2): `backup.restore`, owner-granted (`access.md`),
  admits to every §5.7 route beside the allow-list (`backup.controller#requireRestorer`), and `/runs` to pick a run.
  ⚠ Its restore is BOUNDED (`restore-bounds.ts`, `bounded: true`): an uploaded bundle re-seals, so its checksums say
  nothing of whose rows it holds; a role-holder's is refused for another org's bundle (remap or not), a row of another
  org, a section that is not an org's data, and writes no person. An operator's stays unbounded.
  Inside the org it writes business data only (2026-12-13): memberships, roles, invites, apps, every credential and the
  audit log stay as they are live (`BOUNDED_RESTORE_KEEPS`), skipped and named in one warning. ⚠ A new model with an
  `orgId` takes a side there or in `BOUNDED_RESTORE_DATA`, or `unit/restore-bounds-classes.test.ts` fails; when in
  doubt it is kept, and unclassified it is kept.
  On lgrai.app a file of their own is not theirs to restore: an uploaded backup is the platform administrator's, on
  request (`backup.controller#uploadsAreTheOperators`). ⚠ A route that names a bundle asks `isOwnBundle`, which judges
  the file (where it lies, and that this server recorded its bytes), never the `type` the request gives it.

- ⚠ Anyone can found an org and be its admin, so an org admin's create is bounded where an
  operator's is not: the `data` variant only (`full` answers 403), `offsite: false` and
  `mail: false` on the run, one at a time (409 `backup_running`) and `BACKUP_MANUAL_PER_DAY` (3)
  per org in 24 hours (429 `backup_daily_limit`). The count is over `claimKey` starting
  `manual-`, so a master's `pre-update-…` bundles and the nights are not in it.

- ⚠ **Why not off-site:** every destination counts its generations in ONE folder, so each press
  would push a night out of Drive. The row's empty `destinations` is what the screen shows as
  "no off-site copy".

- `pruneBundles` keeps the bundles a person asked for in a class of their own
  (`BACKUP_KEEP_MANUAL_PER_ORG`, 5). ⚠ `isManualBundle` reads the END of the filename
  (`…-<date>-manual-<variant>-<HHMMSS>.ndjson.zst`): the slug comes first and is the org's own
  text, so looking for `-manual-` anywhere would misfile an org named `acme-manual-co`.

- ⚠ **A restored row is the row that was backed up, what is empty in it too** (#1730): Mongoose's `castObject` leaves out every
  `null` and every empty nested object, and `restore-cast.ts#keepEmpty` puts them back (`unit/restore-keeps-empty.test.ts`).

- ⚠ **A restore reads its bundle in a process of its own, in pieces** (#1729, `bundle-rows.ts#openBundle` starts `bundle-reader.ts`), with
  a limit of memory (768 MiB, `ulimit -d`; on Windows and macOS a thread that looks) and of time (`restore-queue.ts#timeFor`). Past either it
  is ended, and the restore hears a `ReaderEndedError`. **Read, cast and rewrite a bundle's rows through `batches`, `whole`, `hashes`, `cast`
  and `remap` only**, which keep to both limits.
  - ⚠ `ulimit -d` counts what is reserved, not what is used. Unless `BUN_JSC_jitMemoryReservationSize` is small the engine has no room
    for its compiler and reads fifty times slower, in silence. **Measure a restore again when Bun is raised.**
  - ⚠ It gets no secret (`readerEnv`): a file it imports may read no config that production demands, and its stdout carries the frames.
  - ⚠ Long lists are cast in pieces (`castInPieces`), and long rows one at a time with a full collection after each: a cast's memory must
    not grow with the row. The safety copy's long rows are cast once before the first write (`rehearse`).
  - A server package has it as `app/bundle-reader.js` (`scripts/lib/server-package.ts`).
  - `whole` is for the people, the roles and the numbering, and refuses more than an organisation has.
  - ⚠ What a `RestoreRun` keeps goes through `restore-report.ts#asKept`, and a page reads runs by `shownRuns`: each text has a length.
- An inspection counts the invoices with a cost of their lines live and none in the bundle (`costsLacking`, #1773): said before a Replace.
- **One inspection or restore at a time in a server** (`restore-queue.ts`): the next waits, and its row says how many are `ahead`. One place
  for an organisation and one for a person; ten in all.
- ⚠ **The way back is opened before the first write** (`takeSafetyBundle`'s `copy`), so it needs no more room; the copy itself is made within the room there is
  (`withinSafetyRoom`, `restore_safety_no_room`). The bundle's own rows take at most half of the free disk. An organisation keeps its newest five safety copies (`pruneSafety`), and
  five more that a restore which failed or stopped still needs.
- **An organisation keeps its newest three uploads for three days** (`backup-uploads.ts`), pruned by the next upload and by the nightly
  backup, with what a dead server left. An upload leaves the disk its
  reserve.
- ⚠ **An inspection or a restore outlives its connection** (255 s at lgrai.app, 30 s through an org's address): the page follows
  its `RestoreRun` to the end (`restore-follow.ts`), told from older ones by the ids it read before it asked, never by a clock.
- ⚠ **A way back that failed is `failed` with a `rollbackDetail`**, which nothing else leaves: the page and the history then name the
  safety copy (`restore-follow.ts#adviceFor`, `restore_way_back_failed`).
- ⚠ **A field of bytes stands in a bundle as base64** (#1744), and the model's own cast takes the letters for the bytes:
  `restore-cast.ts#withBytes` reads it back first, at the top level of a row. One inside a list or a sub-row needs more, and
  `unit/restore-keeps-bytes.test.ts` fails until it is listed.
- ⚠ **A files bundle a person uploaded is read only past `assertUploadedSidecar`** (#1744): its organisation, its room.
  `backup-uploads.ts#filesBundlesOf` finds it by the backup's name without the time before it; a role-holder's only adds (`onlyMissing`).
- ⚠ **A lost connection is not "nothing refused"** (`restore-insert.ts`): the driver throws the same `MongoBulkWriteError` for both, with
  no `writeErrors` for the first. Only a unique index's refusal is counted; anything else ends the restore (`putBack` is the way back).
- ⚠ **A `running` RestoreRun may be dead** (`restore-alive.ts`): the run writes `aliveAt` every 5 s, and one silent for 90 s is told as
  `stopped` (`asTold`), never written so: a server that was only cut off from the database finishes it, and the old one of a rollout
  still works. A second restore of an org is refused while one is alive (`assertOnlyRestore`).
