---
paths:
  - "packages/server/**"
  - "packages/desktop/**"
  - "packages/desktop-ui/**"
  - "packages/db/src/home/**"
  - "packages/db/src/replication/**"
  - "packages/services/src/biz/home/**"
  - "packages/services/src/biz/node/**"
  - "packages/services/src/biz/move/**"
  - "packages/services/src/biz/replication/**"
  - "packages/services/src/biz/relay/**"
  - "packages/services/src/biz/licence/**"
  - "packages/services/src/biz/idp/**"
  - "packages/services/src/biz/desktop/**"
  - "packages/api/src/front/**"
  - "packages/api/src/controllers/desktop*"
  - "packages/tests/src/two-node/**"
  - "packages/migrations/**"
  - "scripts/build-server.ts"
  - "scripts/check-package.ts"
  - "scripts/lib/server-package.ts"
  - "scripts/seed-fieldtest.ts"
  - "scripts/data-scan.ts"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops

Every ⚠ and every never/always rule of this area's history, copied whole with the bullet it sits in, by section.
Why each one exists, and what was built around it: [`docs/history/nodes.md`](../../docs/history/nodes.md).
`unit/claude-md.test.ts` fails when a ⚠ of that history is in neither this file nor `CLAUDE.md`.

## Parts

Each sub-area's rules are in a part of their own, so a session loads the sub-area it works on and not the whole area. A part loads by itself when a session reads or edits a file it names, inside the folder the session started in. **Working anywhere else (another worktree), read the part before you change its sub-area.**

| Part | What is in it | Loads with |
|---|---|---|
| [`nodes/supervisor.md`](nodes/supervisor.md) | lgr-server supervisor: backoff, API environment, update helper, mongod, oplog retention, featureCompatibilityVersion, LAN ingress and CA, setup console, egress, address conflicts, desktop pinning and window proxy, the API behind the front | `packages/server/src/**`, `packages/server/Cargo.toml`, `packages/server/runtime.lock.json`, … (8 in all) |
| [`nodes/lan-ca.md`](nodes/lan-ca.md) | the LAN CA's rotation with a week's notice: the next CA served beside the current one, the resumable switch, `state/lan.json` | `packages/server/src/{certs,ingress}.rs`, `packages/desktop/src-tauri/src/{trust,proxy}.rs`, `packages/services/src/biz/desktop/desktop.service.ts` |
| [`nodes/packages.md`](nodes/packages.md) | server bundle build, MSI and .deb installers, preflight floors, static CRT, PDF Chrome lock and sandbox, desktop updates through the master, desktop local mode retired | `packages/server/{packaging,wix}/**`, `packages/server/{Cargo.toml,Cargo.lock,rust-toolchain.toml,pdf-browser.lock.json,runtime.lock.json}`, `packages/server/src/{preflight,msi,install,service,config,main,desktop_releases,build_kind}.rs`, … (12 in all) |
| [`nodes/master-services.md`](nodes/master-services.md) | masters registered with global, node tokens and revocation, the uplink and clone check, licences, mail and VAT relays through lgrai.app, Sign in with LGR, the identity feed, till PINs, a master's own backups | `packages/services/src/biz/node/**`, `packages/services/src/biz/licence/**`, `packages/services/src/biz/idp/**`, … (23 in all) |
| [`nodes/mirror.md`](nodes/mirror.md) | mirror capture, pages, chain hash, the apply, dead letters, bulk pacing, the mirror's files and blobs, reconciling lgrai.app's copy, kept sales | `packages/services/src/biz/replication/**`, `packages/db/src/replication/**`, `packages/db/src/models/{repl,mirror-state,mirror-blob,mirror-dead-letter,node-instance}.model.ts`, … (7 in all) |
| [`nodes/homes-moves.md`](nodes/homes-moves.md) | moving an org to its master and back, home holds (higher_epoch, home_claimed), node alarms, SUPTO version, org addresses and the tunnel, a master's status page and Прил. 32 declaration, re-pointing desktops, read-only where the org is not written | `packages/services/src/biz/move/**`, `packages/services/src/biz/home/**`, `packages/services/src/biz/home-gate.ts`, … (23 in all) |
| [`nodes/recovery.md`](nodes/recovery.md) | promoting lgrai.app's copy of a lost server, legal series frozen and locked, a master whose database went back (journal and legal marks, clone on the LAN), re-seeding from lgrai.app's copy, a fenced server's export, the audited import and number clashes | `packages/services/src/biz/home/**`, `packages/services/src/biz/move/**`, `packages/services/src/biz/sequence.service.ts`, … (15 in all) |

## A unique index a migration builds (B46, FR-20.123)

- ⚠ **A migration that builds a unique index** (`createIndex` or `createIndexes` naming `unique`, in
  `packages/migrations/src/migrations/`) builds it at the start that runs it, while a master's way back
  is still open: make it a contract step (`registry.ts#CONTRACT`, held until settled) or declare it with
  its class in `db/indexes/unique-indexes.ts#MIGRATION_UNIQUE_INDEXES`;
  `unit/migration-unique-indexes.test.ts` fails one that is neither. 0010 and 0025 are the settled
  baseline, which never grows, and a released migration is never edited. Spell the options where you
  call: a `unique` passed through a variable is not seen. `uniqueIndexId` keys on
  `partialFilterExpression`, `collation` and `sparse` too, so a baseline index whose options change
  counts as new.

## The way back at the server (B47, FR-20.126)

- ⚠ **A person's way back is marked in `UpdateState.going_back` BEFORE it is made** (`helper.rs#back_with`):
  the version left goes on the failed list and STAYS `last_known_good`, so its helper runs and it stays on disk
  (`UpdateState::keep`) until the mark ends. Every run takes the watch up (`Resumed::Back`, `helper.rs#back_watch`);
  the mark ends when the version gone back to passes (`back_made`: it is known good and settled again) or with the
  return (`returned_to_left`), which is saved before the pointers move, so it is made once.
- ⚠ **A person's way back is watched by the update's FULL numbers** (`helper.rs#back_numbers`: five clean minutes,
  three crashes in ten) and is never confirmed before the crash window has passed (`Watch::at_least`): a confirmation
  settles it, drops `previous` and prunes the version left, and a version before that crashes at minute 6 would then
  leave nothing to return to. Never cap it as `watch_after_a_way_back` does.
- ⚠ **A return is judged by its own watch, and taken up until it is** (`Returned.verdict`,
  `UpdateState::return_pending`, `helper.rs#return_watch`): its save is not its making. `reconcile` restarts only a
  service that ran, so `Turn::Return` carries `Reconciled.restarted`, NEVER `moved`: a pointer moved while nothing
  ran starts nothing (mend 4). A run that finds nothing running starts the version returned to at once, counted (no
  supervisor runs to wake a later run); one that finds another version answering (`World::answering`) restarts it
  `return_restart_wait` after the last (16 min at most), the count saved BEFORE the restart.
- ⚠ **A refused or lost restart NEVER judges a return**: no cap, retried with no end, `Returned.seen` saying what
  runs instead; with nothing running and the restart refused the run itself waits and tries again
  (`ReturnEnd::NothingRuns`, `BackEnd::ReturnWaits`, `wait_to_retry`). Only the version's own start failing its watch
  judges it failed: the status says both failed and a person must act (`Returned::said`, `update status`'s
  `WAY BACK AND RETURN FAILED`), and the helper is woken no more for it until a start after that verdict.
- ⚠ **A person's command NEVER stops the service (mend 7, F1)**: `update back` (`helper.rs#back_with`) and `update
  apply` while the service runs (`switch_by_hand`) ask, make the person's waits (60 s in flight, called off; the
  silent API's second yes) BEFORE the mark, write the mark under the lock, let it go, start the helper (a service of
  its own) and then only follow it, read only (`helper.rs#follow`). ⚠ Never hand over under the update lock: the
  helper's run takes it at its first turn, and could take nothing up meanwhile (`update apply` let `apply`'s lock
  go only since #1414's W2: `switch_by_hand`'s `lock`). The helper makes it by its resume path
  (`reconcile`, then `back_watch` or the attempt's watch). Never add a stop to a CLI path: on Windows the stop waits up
  to `HELPER_STOP_WAIT`, and a console that dies in it left nothing running and nothing to start it. A way back's
  mark is woken for by the version left's supervisor; since #1414 `update apply`'s attempt is too
  (`updates.rs#apply_wake_due`), but ONLY while the service still names the version that runs (the switch not
  made): never once it names the attempt's version, whose lost restart would take `restart_lost`'s backup at every
  wake, never for a pointer that cannot be read, a package's or the helper's own attempt, or a pointing fault.
  `update install-bundle --start` hands over the same way (#1414 F5, `package_steps`: no `Step::Stop` exists).
- ⚠ **After ANY stop or restart of the helper's own, ONE step makes the state's version serve:
  `helper.rs#ensure_serving`** (mend 6), under the update lock. Never handle "after the stop" in a path of its own;
  call it (`reconcile`, `turn`, `switch_to_offered`, `go_back`, `restart_lost`, `back_watch` at its start, its lost
  restart and its return, `return_watch`, `switch_by_hand` with nothing running). It reads what the state names, what the pointer names and
  what runs (`stays_down`, 15 s; `!running()` only right after a stop the caller waited for); nothing runs: it starts
  what the pointer names; another version runs: it restarts ONLY when the pointer names the state's version
  (`restart_other`), never on an unmoved pointer. A refused start and a failed pointing are counted on the state
  (`UpdateState.serving`, `install::ServingFault`: `POINTING FAILED n time(s)`, `THE SERVICE DOES NOT RUN`,
  `RESTART REFUSED` in `update status`), never returned as an error, and retried at `return_restart_wait` (a minute,
  doubled, 16 min at most): the run waits with nothing running (`Turn::Waits`, `BackEnd::StartRefused`,
  `ReturnEnd::NothingRuns`, each with `note_retry_end`), and a pointing waits with no stop and no wake
  (`updates.rs#mark_wake_due_at`). Words say what runs: on Linux a refused `systemctl restart` stops nothing; on
  Windows a firewall rule failed after `install_at` leaves the service on the new version (`back_said`). The pointer
  is still tried twice (`point_twice`), and `data_dir()` is read BEFORE the stop. `count_today` counts no day while
  a return says a person must act. Nothing written before a start stops it (mend 7, N3): a state that cannot be read
  or saved is said loudly, and the service is started all the same.
- ⚠ **`ServingFault.pointing` means the pointer names ANOTHER version** (mend 7, F3): `reconcile` drops it once the
  pointer names `current` (never a wait, never a turn's fault: an attempt is watched at once), and `update status`
  reads the pointer (`said_at`). A pointing that moved the pointer and failed after it (Windows' firewall rule) is
  `rest`, retried once due with no stop and no restart. A new decision keeps only `ServingFault::decided_again()` (a
  refused start while nothing runs): the mark, `update apply`'s mark, a switch not made, a package's switch.
- ⚠ **A restart accepted and then lost is OWED** (mend 7, F2, `helper.rs#owed_restart`, `ServingFault.restarted`):
  a `Resumed::Nothing` turn that finds another version answering while the pointer names `current` restarts it
  through `ensure_serving` (`After.lost`), the first at once, then a minute doubled to 16 minutes, and the wake waits
  for it. Never when nothing answers (a person's stop), while a pointing fault stands, or after a return judged failed.
- ⚠ **`wait_to_retry` ends with the helper's unit on Linux** (`TimeoutStartSec`, 10 h, 45 min on older packages;
  no timer, the path unit is touched only by a supervisor): the status says until when (`Returned.retried_until`,
  `pointer::helper_run_limit`) and that after it only the service's next start takes it up. Never claim "no end"
  while that holds; since #1414 it does not while the helper's own restart is in force
  (`pointer::helper_restart_in_force`, `turns`'s `until`): systemd starts the run again a minute after its limit.
- A person's stop during a watch is NOT told from a failure (mend 5, F4): systemd and the SCM tell a clean stop from a
  crash, but the helper's own stop with a refused start looks the same, and the helper now starts the service then.
- ⚠ The return's record ends (`Returned.ended`, kept as history) when a later version is confirmed
  (`install::confirmed`, `back_made`), or when after a failed verdict a start AFTER it runs clean through the full
  watch (`helper.rs#return_started_again`). ⚠ **Never "it serves now"** (mend 5, F1): the supervisor judged runs on,
  its API restarted forever, and serves between crashes. `ReturnVerdict.judged` records that run
  (`install::SupervisorRun`: pid and start, `now - uptimeSecs`); the wake (`mark_wake_due`, given its own run) and the
  helper take only another run; a later start that fails too is recorded the same way. `update status`, the
  API's `wayBack.returned`, `person_needed` and the wake read `UpdateState::return_live`, never `returned` itself.
  `settle` and `back_to` refuse while a return is not judged.
- ⚠ The first start after a return names the version left among the failed versions (`migration_hold.rs#decide_after`,
  `Returned.steps_again`) until the helper's watch of that start CONFIRMS it (`return_judged`: never a watch that
  failed, nor a start that never came), or until the supervisor
  has recorded that start's API serving with the steps applied again (`<data>/state/steps-again.json`,
  `migration_hold.rs#AgainDone`, keyed on the return's `at`). The record is what ends it: a return whose watch never
  ends (a restart of the machine, the helper ended, a failure after its save) leaves `steps_again` in the state, and
  no later run has a mark to clear it by. A respawn of the API within one supervisor run has the same environment
  and applies them again (idempotent steps).
- ⚠ The supervisor that runs during the mark is the version gone back to's: only a B47 supervisor wakes the
  helper for a mark (`updates.rs#mark_wake_due`, every 15 s, a minute apart); an older one leaves it to the
  helper's own restart (#1414, below) or the service's next start. The wake is spawned at the supervisor's own start (`updates.rs#spawn_wake`, `main.rs`
  BEFORE `mongod::bootstrap`, which loops while a mongod does not come up), never inside `Updates::run`, which
  needs the HTTPS client, the boot nonce and valid update settings. It wakes too while, with no attempt, the state
  names another version than the one that runs (a return saved and not made), and while a return is not judged;
  never for a return judged failed, unless a supervisor started after that verdict runs the version returned to.
- ⚠ **A run of the helper that ends abnormally while the state `needs_a_run` is started again by its OWN service
  manager** (#1414 F1, `helper.rs#keep_restart`, at each turn and at the run's end): a drop-in beside its unit
  (`Restart=on-failure`, `RestartSec=60`, `pointer::HELPER_RESTART_DROPIN`) or the SCM's failure actions (three
  restarts a minute apart, the non-crash flag on), on while a switch, a way back, a return not judged or a start
  owed with nothing running is marked, off otherwise; never a timer or a task, which would need a unit of its own
  kept in step with the version the helper's pointer names. A person's stop (`systemctl stop`, `Stop-Service`,
  the MSI's, a shutdown) is never restarted, on either platform, and `back_word` says so when the version gone
  back to predates the wake (`MARK_WAKE_SINCE`, 0.1.17). Each holds it its own way: systemd never restarts a unit
  after a stop it was asked, whatever its exit; the SCM restarts on ANY `STOPPED` with an error (the non-crash
  flag), so ⚠ the Windows service reports 0 whenever a stop was asked, whatever its run then returned
  (`helper.rs#service_exit`, #1414 W2): never report the run's error after `STOP` as `ServiceSpecific`. ⚠ Never
  write `Restart=` for the oneshot below systemd 244 (`pointer::SYSTEMD_ONESHOT_RESTART`): an older one refuses to
  load the unit, and the helper never runs again. The drop-in goes with `service uninstall` and the postrm on a
  removal.
- Known limit (#1414 W2): **a run that fails at once restarts a minute apart, with no back-off, while the mark
  stands** (an unreadable `state.json`; an attempt marked while `point_helper` keeps failing), a failure line in the
  journal or `helper.log` each time. Not backed off: systemd 249 (Ubuntu 22.04) has no `RestartSteps`, and a
  `StartLimitBurst` would refuse the supervisor's wake too until a `reset-failed`. The mark's cause is a person's to
  fix; `update status` says it.
- ⚠ **A start of the helper is checked** (#1414 F2, `World::hand_over`, `helper.rs#handed_over`): a start asked
  while a run ends merges into it (systemd's oneshot) or finds it running (the SCM), and nothing takes the mark up.
  A run seen holding its mark for `HAND_OVER_HOLD` (10 s), or the mark taken up, counts; a run seen and gone, or
  none in `HAND_OVER_GRACE` (15 s), is started once more; then `not_taken_word` says nothing makes it yet, that
  nothing was stopped, and what wakes the helper (the supervisor that runs, when it wakes for marks; else a
  person or the service's next start, never "the supervisor" while the service does not run, F3), and the command
  ends in `NOT_TAKEN_UP` (3) without following. A run that looked for an update while a way back was marked takes
  it up before it ends (`marked_meanwhile`, `Turn::Done`). Each caller's `taken` (`back_with`, `switch_by_hand`,
  `install_package`'s `Step::HandOver`) is under test: the tests' `Recorded.helper_run` scripts what the run did,
  and the hand-over then answers by `taken` alone (#1414 W2); a test that sets only `not_taken` never reads it.
- **The same version again with `--start` restarts nothing** (#1414 F5, intended): `package_steps` hands over
  (`Save, PointHelper, HandOver`), `taken` holds at once (no attempt), and the helper's `reconcile` points the
  service again only where its pointer is apart from the state. Nothing new is on disk to restart into; a person
  who wants a restart asks it (`systemctl restart lgr-server`, `Restart-Service LGRServer`). On Windows the MSI
  stops the service before and starts it after anyway.
- ⚠ **An unreadable `HOME.json` refuses** the way back, `update apply` and `update status`'s answer for `update back`,
  naming the file (`ReleaseLines::read(...)?`), and closes the gate as busy (`updates.rs#desktop_line` returns
  `Err`): never `unwrap_or_default()` or a fallback to the kept line, which read it as a release that says nothing.
- ⚠ The five lines of a release are written by `scripts/assemble-server-home.ts` from `packages/server/release.json`
  (`readsBack`, `oldestDesktop`, read whole or refused: a release is never cut without them) and read by the helper
  as `install.rs#ReleaseLines`, never by `HomeManifest`, whose test literals other blocks hold. Bump `readsBack` with
  the release: `unit/release-lines.test.ts` fails one that is not older than `Cargo.toml`'s version.
- ⚠ **A release whose `oldestDesktop` is set is kept from masters before 0.1.17 (B47's first release) by two
  checks**, since such a master never reads the line: lgr-deploy's `promote-server-release.sh` reads it from the
  signed bundles and refuses while `NODE_MIN_MASTER_VERSION` is below 0.1.17, and writes it as
  `SERVER_RELEASE_OLDEST_DESKTOP`; global's `/server-release` then offers it only to a master whose User-Agent says
  `lgr-server/<version>` 0.1.17 or later (`server-release.service.ts#offeredTo`, fails closed; a pre-release is read
  by its base version). Never drop the second
  because the minimum is raised: a master below the minimum stays connected for updates and still asks for the offer.
  ⚠ 0.1.17, not 0.1.16: master said 0.1.16 from #1073 on, before B47, so #1410 set `Cargo.toml` to 0.1.17 (mend 7,
  N7). This repo bumps the server's version in its own commit ahead of a cut, never at it: name a threshold only
  for a version whose every build carries the feature.
- ⚠ The gate reads the fifth line from the newest version on disk above the one that runs and not failed, and keeps
  it for its offer (`state/update-desktop-need.json`); a till with no reported `appVersion` counts as below it.
  `update apply` asks the tills only when the release has the line, and with no API answer switches.
- ⚠ The backup before an update is restored by a Replace only when nothing in its sections is newer than it
  (`services/biz/backup/restore-newer.ts`, the restore's own audit entries not counted); a Merge and a night's backup
  are never refused for it. It counts from the manifest's `startedAt`, taken before the first section is read, never
  from `createdAt`, stamped after the last: a sale booked during the backup is in no section; and from a
  transaction's lifetime before it (`TRANSACTION_LIMIT_MS`, 60 s), since Mongoose stamps a document when it is built,
  before its transaction commits. It knows the backup by
  the manifest's `reason: 'pre-update'`, not its file name; a bundle with neither field (older) named `pre-update-`
  is refused, since it says not when it began. A model of a bundle section that says when a document was written
  under another name is in `WRITTEN_AT` (`AuditLog.timestamp`, `Notification`'s `createdAt` and `readAt`: it has no
  `updatedAt`); node state (`NODE_STATE_MODELS`) is no section. ⚠ A section whose model cannot say when it wrote
  refuses the Replace, fail-closed (`uncountedSections`, mend 6): a new model with no `timestamps` needs its line
  in `WRITTEN_AT`, or such a backup can no longer be restored over the data.

## The turn (B56, #1287)

The protocol a shell aligns to, whole: [`docs/architecture/the-turn-protocol.md`](../../docs/architecture/the-turn-protocol.md).
⚠ A change of a question, answer, code, word or wait changes that page in the same PR (`PROTOCOL CHANGED in #<n>`).

- ⚠ **The turn is the rollout's record, never a process's memory** (`DesktopRollout`, one per org and version, class
  N, only the org's home writes it): ask and confirm are compare-and-sets on `rev`, so of two tills one wins (row 47).
  A turn taken back after 2 minutes, or a legacy hold run out, is read free by everyone (`turnFree`) and written so
  by the next write: never add a sweep that frees it, and never free one whose `installing` was acknowledged.
- ⚠ **One turn per org, whatever its version** (mend 2): the turn lives on its version's record, and the unique
  `one_turn_per_org` (`{orgId: -1}`, partial on `turn.name`) lets one record of an org keep one. Every way to take a
  turn (`askTurn`, `legacyManifestTurn`, the cloud's at its start) refuses while another record keeps a turn not
  free (`turnsElsewhere`), and clears a free one there first (`clearFree`): a free turn still holds the index. A clash
  (11000) is a lost compare-and-set (`writeIf`). A new way to take a turn goes through the same two steps.
- ⚠ **Go on without it is the server's to refuse** (`goOnFrom`): 409 `holder_not_silent` unless the holder is silent
  (`holderSilent`: at `installing` 15 minutes from `installingAt`, at `going_back` 15 minutes from `wayBackAt`, the
  verdict that failed, and in both NOT heard from (`holderHeard`: `lastSeenAt` within `HEARD_MS`, 90 s, on the
  version it installs from, `turn.from`, or at `going_back` the turn's version); at `started` 15 minutes from
  `startedAt`) or the first till waits; the write is conditioned on the turn's name and step (`turn_changed`). A till
  heard under the NEW version without saying `started` (row 88) stays silent: never count every word as "heard".
- ⚠ **Only the turn passes on**: a holder whose printing was refused is kept in `silentRefused`, refused at the device
  and the doors until it speaks again: `started`, `give_back` or a verdict naming that turn (`heardAgain`;
  `installing` is not), or any word of a LATER turn of that till acted on (`heardInLaterTurn`, mend 3). Besides those,
  only `releaseSilentRefused` clears it: the till revoked, a device moved off it (that device only), or the Desktops
  page's "release its devices" (`POST …/desktops/rollout/tills/:desktopId/release-devices`, audited). Never clear it
  any other way, and never by a sweep or an age: a till switched off mid-install may still hold a receipt's port when
  it comes back. `rolloutsOf` returns every record that keeps one, and the page shows it, whatever its version.
- ⚠ **The yes is kept inside one budget** (mend 3, F1): `confirmTurn` notes the time before the first part and runs
  the parts, their reads and hops and the record's write inside `YES_BUDGET_MS` (7 s, well inside a part's 15 s and the shell's 10 s wait,
  `YES_PART_MS`), each bounded by what is left (`maxTimeMS`, the hop's signal). A write that comes back after it is
  ended on its own confirm's name (`turn.confirmId`), the parts given back, and the answer is `busy`; otherwise a
  second write seals it (`turn.sealed`) and only then is yes said. A confirm that meets a `confirmed` turn, sealed or
  not, ends it and says `busy` (#1427 mend 1): a yes is said once. `installing` is acknowledged from `confirmed` only
  when sealed. Never move the budget's start after the first part, and never answer yes before the seal.
- ⚠ **A part of the yes is its confirm's own** (`device-turn.ts#giveYesPart`): named by the confirm, several per
  device, and given back only by name, so one confirm never gives back another's part while that one still counts on
  it.
- ⚠ **A device with no live presence row is granted its part in the asking process only when no OTHER process's row
  went stale within `STALE_HOLDER_MS`** (twice `DEAD_MS`, 40 s; mend 3, F5): otherwise `busy`. A read or hop that runs
  past its deadline is `busy` too; `receipt_open` is said only when the process that holds the device said no.
- ⚠ **One deadline for the whole confirm** (#1425; `till-turn-confirm.service.ts`): answered within
  `CONFIRM_ANSWER_MS` (8 s) of the request's arrival, noted by the route before the window's word, inside the shell's
  10 s wait. Every read, hop and write on its path is bounded in the process (`within`, the hop's signal) as well as on
  the server (`maxTimeMS`), the steps before the parts too; a compare-and-set that lost restarts neither the deadline
  nor the yes's budget, which leaves `SEAL_MS` of the deadline to the seal. Past it the answer is `busy` at once, and
  the turn's end and the parts given back run on unawaited (`fire`; a part left behind dies at its 15 s). Once the
  record refuses, the parts are given back unawaited too. Never await a step there without `within`, and never note the
  arrival inside the loop. The arrival is noted by the desktop's guard before the token's check, whose read on this
  route is bounded by the deadline (`maxTimeMS` and `within`; past it 503 `busy`; #1427 mend 1).
- ⚠ **A `busy` names its path, and its wait is `busyWait(path)`** (#1427 mend 1): `retryAfterSec: 0` (at once) only
  where the till's devices may stay refused until it asks again (`deadline` once the turn was read, a late seal
  included; `late_keep`; `kept_yes_met`), else `BUSY_AGAIN_SEC` (10 s: `parts_held`, `device_moved`,
  `ended_meanwhile`, `out_of_tries`, `before_read`), so a shell never loops its notice. A new `busy` takes a path
  there, never a bare `no('busy')`. A `busy` whose `ending()` may not have landed waits 0 whatever its path
  (`busyWait(path, ended)`, #1434 N2). Once the confirm read the turn, a `busy` ends it: on its name at `asked` (the turn last read, a read after a compare-and-set that lost included), or this
  confirm's own yes, SEALED OR NOT (`ours`): a seal that lands before that end is taken by it, one after it matches
  nothing. Left to the till's next ask: a deadline before the record was read (the turn at `asked`, which the re-ask
  answers with the same turn) and an end that does not land. Never end only an unsealed yes on `busy`.
- ⚠ **A yes the shell did not hear is never trusted** (#1427 mend 1, replacing #1425's same yes): at its ask, the
  till's own turn at `confirmed`, sealed or not, of ANY version, and its own turn of another version at `asked`, are
  ended by name (`endedOwn`, the parts given back by `ctx.takeBack`) and a turn is given afresh through every check:
  a sale taken since the lost yes is seen (row 39). Safe because the installer starts only on `installing`'s `ack:
  true`, which an ended turn never gets. Never answer a re-ask with the old yes, and never `turn_held` with itself as
  the holder: at `installing` and after it is kept, and answered `own_turn` by name (#1434).
- ⚠ **`started` is acted on from `confirmed` only when sealed** (#1425), as `installing` is: an unsealed yes was never
  said, and a word that names it is acknowledged and acted on in nothing.
- ⚠ **The part of a yes is in the record before any process is asked for its own** (#1425, item 3): `turn.parts`
  (the confirm's name, its devices, `until` = `RECORD_PART_MS`, 15 s, the hub's clock), read by `deviceRefusedBy` and
  `tillRefusedBy`; the keeping write pulls it, the turn's end takes it. A device's process writes its presence row
  before it prints, and the confirm writes the part before it reads that row, so a bridge that comes back on another
  process in the confirm's seconds is either seen there (its process is asked) or refused by the record. Never swap
  either order.
- ⚠ **No turn for the version the till runs** (#1425): `askTurn` answers `runs_version` only when the ask's own
  `runs` (#1427 mend 1) equals the version, never from the row's `appVersion`, which lags the shell (a way back not
  reported yet) and would refuse that version for good; an ask without `runs` never gets it. `from` is `runs` too.
- ⚠ **No device is moved onto a till in its turn** (#1425, item 5): `updateDesktop` refuses (409 `till_updating`, our
  own words) before anything is written while the till holds a live turn that is not a legacy hold (`liveTurnOf`), and
  after its write looks again: a yes kept meanwhile, past `asked`, takes the device off again and refuses. The confirm
  reads the till's devices again after its keeping write and answers `busy` for one it did not cover. Of the move and
  the yes, the later reader sees the other's write. A device moved OFF a till in its turn stays refused until the turn
  ends.
- ⚠ **#1434.** (1) A till's own turn at `installing`/`started`/`going_back`, of any version, is answered at its ask
  `own_turn` with its name, version and step (`ownTurn`, read before `runs_version`), so the shell ends it by its word;
  an own legacy hold ends at an ask whose `runs` IS its version (mend 1, F3), else `own_turn` + `legacy`; `give_back` ends it. (2) A device
  registered here is this process's only while its LIVE presence row is this process's (`holderElsewhere`,
  `receiptOpenOn`): never shortcut on `isDeviceConnected`. (N1) A failed bounded step (`maxTimeMS`, the network) in the
  confirm is `busy`, never a 500 (`boundedStepFailed`). (N5) A move refused after its write undoes the whole request
  (`undoUpdate`). (N6) The device turn's read of the record has its deadline (`REFUSAL_READ_MS`) and fails closed in our
  words (`DeviceRefusalUnreadError`).
- ⚠ **#1434 mend 1.** The hub trusts `give_back`/`verdict: back`: the protocol page (section 6) lets a shell say one
  only once no installer of that turn runs or can start (F1). An own unheard yes is ended at the ask BEFORE any check
  (P3). `own_turn` carries `backTo`; `installing` said again is `ack: true, acted: false`, `installingAt` kept (P6). A
  way back refuses printing (`going_back` in `turnRefuses`/`refusingFilter`, `refusing` set by `failed`; F6). A
  step-down, a write concern, a client not connected are `busy` (F5). `undoUpdate` undoes only what still holds the
  request's values, and puts a device back only while no other till carries it (F4). `REFUSAL_READ_MS` 10 s (F7).
- A part's life in its own process runs on `performance.now()` (#1425, item 7), never the wall clock; the record's
  `until` is the hub's wall clock, read by every process.
- ⚠ **A way back counts as an install** (mend 3, F4): at `going_back` the gate's 15 minutes (`tillTurnForGate`) and
  the holder's silence run from `wayBackAt`, never from the install it goes back from.
- ⚠ **The record is class N** (mend 3, F6): after an org moves home, its `stopped` rollouts and `silentRefused`
  entries stay on the home it left, and the new home starts with none: a rollout stopped there is open on the new
  home, and a till refused there prints. A known limit, not a bug to work around with a replicated copy.
- ⚠ **A shell from before the turn has begun nothing at `asked`**: the gate's `installSince` is null for its whole
  hold (20 minutes from its last manifest), and its report of the version times it. A report of the version that
  carries `seq` ENDS its turn, as passed (`noteReportedVersion`): a B56 shell never says the verdict with no turn
  (B57's), so waiting for it would hold the shop for ever. B57 may move that end to its verdict.
- ⚠ **Every word of the holder is matched by the turn's name, and its version** (`takeTurnWord`): a word of an
  earlier turn, or of a version the turn has left, is acknowledged and acted on in nothing (row 90), but a verdict,
  which is kept under the version it names. `installing` is acknowledged (`ack: true`) only to the holder of the turn
  it names, while that turn is not taken back: the shell starts its installer on nothing else.
- ⚠ From that yes until `started`, or until the turn comes back, nothing prints on the till's devices: at the device's
  turn, and sooner at the doors of a sale, a storno, a counter receipt and a counter refund, before anything is written,
  by the device and by the till's token (`till_updating`, 409). From `failed` until `started` again too (mend 1, F6).
- ⚠ A turn is taken back after 2 minutes without a word, only while `installing` is not acknowledged; `installing` is
  acknowledged only to the holder, and written only while `turn.lastWordAt` is within the 2 minutes by a clock read
  for that write (mend 2, N1). A word of an earlier turn or of a version the turn has left is acknowledged and acted
  on in nothing; a verdict of one is kept under its version (row 90).
- ⚠ `sells`, `server_on_trial` and `receipt_open` at the second question END the turn: the till asks again from the
  first question. The confirm is never repeated after a no.
- ⚠ A verdict `back` (the shell already went back, a crash loop's way back included) is acted on from `installing`,
  `started` and `going_back`: kept, the rollout stopped, the turn ENDED. `failed` (only from `started`) keeps the turn
  at `going_back` until `started` under the version gone back to.
- ⚠ **`desktop:update` says who asked** (`by`, the row's `updateRequestedBy`): `admin` (*Update now*/*Update all*,
  installs even where automatic updates are off) or `turn` (the turn is free). A turn's notice never overwrites an
  admin's request still being delivered (`markUpdateRequested`); a new sender says `by`, and absent reads `admin`.
- ⚠ **`GET /api/desktop/v1/update` writes** (it gives a shell from before the turn the turn, row 71): listed in
  `route-class.ts#GET_WRITERS`. A shell of the turn says `turn=1` there, and is served as always.
- ⚠ **The gate's `tillTurn`**: absent or null is "cannot say", and the gate stays shut, as busy
  (`updates.rs#till_turn_from`). An API and its supervisor ship together, so a supervisor of B56 under an API
  without it is shut until the API is too.

## An API that stands by (B51, FR-20.125)

The supervisor starts the next version's API as a standby with `LGR_API_MODE=standby` (`api/src/front/standby.ts`);
what it leaves out of the start is each `standby` in `unified.ts`; `LGR_API_MODE=serve`, or no word, is the start as
before. What it writes, and why the version before lives with it: [`docs/history/nodes.md`](../../docs/history/nodes.md),
"An API that stands by".

- ⚠ **Every migration step is on ONE of the three lists of `registry.ts`**: `CONTRACT`, `BESIDE` or `AT_A_RESTART`,
  put there when it is written. `unit/migration-kinds.test.ts` fails a step on none, on two, or a list naming a step
  that is not released. When in doubt, `AT_A_RESTART`: it costs a restart at the quiet gate, never a misread.
- ⚠ **A step marked `BESIDE` adds and never changes** what the version before reads, and its run again is bounded by
  `ctx.since`: it finds its documents by an index that holds the time field, never by a scan of the collection, and its
  own writes do not move that field (a raw driver write stamps no `updatedAt`). A step whose documents have no such
  index is not marked. `unit/migration-kinds.test.ts` fails a marked step whose file never reads `since`.
- ⚠ **A standby writes nothing at its start but what a marked step needs**: a new write at the start (a start-up
  task, a check that may lock, a scheduler, an index build) goes behind `standby` in `unified.ts`, or the serve's word
  (B51 step 3). `integration/standby-start.flow.test.ts` fails any write, collection or index a standby makes.
- ⚠ **A standby's run never re-records or accepts a checksum** (`runner.ts#checkSums`): the version that serves reads
  those records too. A changed one stops it as it stops any run.
- ⚠ **A standby's control socket has no handler that writes**: `backup`, `replication` and `migrations` are given only
  to an API that serves (`unified.ts#serving`). The handlers are read at each ask: the serve adds them to the same
  object.

Told to serve (`POST /serve`, `front/standby.ts#serve`, B51 step 3):
[`docs/history/nodes.md`](../../docs/history/nodes.md), "An API told to serve".

- ⚠ **A marked step is finished only when an API carrying it begins to serve** (`finishedAt`, written after the word,
  `start.ts#finishMarkedSteps`, or by a normal run, whose API serves next). Any run takes a record with `ranFrom` and no
  `finishedAt` again from `ranFrom`, and none runs one with it. Never write the mark before the word: an API ended
  before it must leave the steps for the restart to fill what the version before wrote meanwhile.
- ⚠ **A standby's run takes the marked steps' own lock** (`__beside_lock__`), never the migrations' lock, which the
  version that serves takes at every start of its API.
- ⚠ **A step is marked `BESIDE` only if every write path of the version before stamps the time field it reads by**, and
  no write of it outside a transaction lasts longer than `WRITE_LAG_MS` from its stamp to its commit. Its author checks
  each writer of the collection in the version before (a raw driver write stamps nothing; a `bulkWrite` stamps every
  document at its start), and reads by `ctx.sinceFilter(field)`, which catches an insert that stamped nothing by its
  `_id`. An update that stamps nothing is caught by neither: such a collection is not marked.
- ⚠ **Nothing that writes, holds or opens runs before the serve's word, but what the serve itself needs**: no scheduler
  (no lease), no device opened, no bridge. A new part of the start that does goes after the word (`afterWord` in
  `unified.ts`), and the answer's `atWord` must stay `{ schedulers: 0, devicesOpen: 0 }`.

## The two-node harness (FR-20 plan Part F.2, step T-1)

- ⚠ WebSocket close codes 1005/1006/1015 are only ever REPORTED: passing one to `close()` throws, and
  in the front's close handler that broke the next upgrade. `tls-front.ts#sendable` maps them.

- ⚠ Lifting a blackhole closes the connections that went silent, or a client's pooled connection
  hangs its next request: a blackholed TCP connection is dead to its client.

## The synthetic field-test org (FR-20.112/113, plan step T-2)

- ⚠ Nothing real: names from word lists, ЕИКs with a deliberately WRONG check digit, every e-mail
  under `.invalid`. A new org has no accounting defaults (`settings.accounting`), so the event
  handlers journal nothing: no entries, as for an org that only invoices.

- `scripts/data-scan.ts`: `--export` against production (native driver, so no index builds) lists
  every org but the synthetic ones (field-test, `acme-corp`, `beta-inc`); `--denylist <file>` against
  a throwaway refuses on any of their ids (as ObjectIds or inside strings) or slugs (as words).
  ⚠ The DEMO seed creates an org with the slug `regal`, a real customer's: never run it on a
  throwaway, the scan rightly flags it.
