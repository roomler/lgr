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
| [`nodes/the-turn.md`](nodes/the-turn.md) | the turn (B56): one till of a shop installs at a time, its two questions, the holder's words, the refusal of its printing, the way back's own second question, the Desktops page's actions on it (Go on without it, release its devices, End this till's turn) | `packages/services/src/biz/desktop/till-turn*.ts`, `packages/api/src/lib/till-turn.ts`, `packages/fiscal/src/device-turn.ts`, … (9 in all) |
| [`nodes/standby.md`](nodes/standby.md) | an API that stands by beside the one that serves (B51): the three kinds of migration step, what a standby writes, its check of itself (no step waiting, no index to build), the serve's word and its order, the marked steps' lock and finish, the devices the server held over TCP | `packages/api/src/front/standby.ts`, `packages/api/src/unified.ts`, `packages/migrations/src/{runner,registry,start,types}.ts`, … (9 in all) |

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

Its rules are in the part [`nodes/the-turn.md`](nodes/the-turn.md) (#1434 mend 2 moved them there); the protocol a shell
aligns to, whole: [`docs/architecture/the-turn-protocol.md`](../../docs/architecture/the-turn-protocol.md).

## The two-node harness (FR-20 plan Part F.2, step T-1)

- ⚠ WebSocket close codes 1005/1006/1015 are only ever REPORTED: passing one to `close()` throws, and
  in the front's close handler that broke the next upgrade. `tls-front.ts#sendable` maps them.

- ⚠ Lifting a blackhole closes the connections that went silent, or a client's pooled connection
  hangs its next request: a blackholed TCP connection is dead to its client.

## The turn, the shell's side (B56, #1287)

- ⚠ **The installer starts only on the hub's acknowledgement of `installing`**, of that very word and turn
  (`update.rs#take_turn`, `TurnWord::acknowledged_by`), within 50 seconds (row 89). Anything else after a yes gives
  the turn back as a kept word and releases the bridge: never install on "no answer".
- ⚠ **Any `no` at the second question ends the turn** (`sells`, `server_on_trial` and `receipt_open` too): the shell
  never confirms a turn again, and asks after `retryAfterSec`.
- ⚠ **The built wait is a look that holds** (`bridge.rs#hold_when_idle`): the look, the hold and a command's start
  (`begin_command`) share the bridge's `gate`, so no command begins between the wait's true answer and the installer;
  each is answered `till_updating`. `wait_until_idle` stays the quit's wait and the as-built path's.
- ⚠ **A kept word (`started`, the verdict, `give_back`) is forgotten only on its own acknowledgement**
  (`TurnState::heard`), said again every 15 seconds, and the turn is asked again only once none is kept
  (`request_step`'s `word_kept`). A word never acknowledged in a day is dropped, logged. ⚠ **`acted` is never read:**
  after *Go on without it* every word of the turn passed on is answered `ack: true, acted: false`, and that answer is
  what frees the till's devices (#1416 mend 2); waiting for `acted: true` would keep the word and block every later
  turn.
- ⚠ **`handing_over` is written BEFORE `installing` is said** (`take_turn`): from its acknowledgement the hub refuses
  the till's printing until `started`, `give_back` or a verdict of that turn, and *Go on without it* does not lift it.
  A shell that dies before its installer must find the handover at its start (`TurnState::at_start`: `give_back`).
  On every way out, the word is kept first, then the handover forgotten, then the bridge released.
- ⚠ **A crash loop's way back says `back`, then `started` of the version gone back to** (`at_start` with the start
  guard's `refused`, or with `verdict_due` of another version; `started_back` carries `backTo`), never `give_back`:
  `back` is acted on from `installing` too, stops the rollout in the shop and ends the turn; `give_back` would leave
  the rollout going, and the next till would install the version that crash-looped here.
- ⚠ **`desktop:update` carries `by`** (`UpdateBy::of_message`; none, or a word this build does not know, is `admin`).
  `admin` checks now and installs what it finds with automatic updates off too, as a press of Install
  (`on_check` → `Origin::Button`; `Pending::ask_now` makes a waiting promise the person's). `turn` only wakes a
  promise that waits (`checks_now` is false for it). `check_now` keeps the stronger of two requests not yet taken.
- ⚠ **The report counter `seq` lives in `turn-state.json`** beside `update-state.json`, taken before every report, the
  start guard's too: never reset it (row 93).
- ⚠ **The manifest is asked with `turn=1`** (`install.rs`): without it the hub takes the shell for one from before
  the turn, and that request takes the turn (row 71).
- ⚠ **"Waits for its turn" is `UpdateAction::Wait`** (`Pending::waits`): neither a deferral nor a failure, it counts
  neither. A hub with no turn (`POST /turn` 404, or `no_turn`) is answered by the install as built.
- ⚠ `shell_ready` settles the kept installers once a run, so a reload of the shell's page keeps a fetched candidate.
  The next START discards it (`rollback.rs#Kept::settle`, a candidate not of the running version): fetch once holds
  within a run only, until a block that owns `rollback.rs` (B57, B59, B60, B61) keeps an upgrade's candidate.

## The synthetic field-test org (FR-20.112/113, plan step T-2)

- ⚠ Nothing real: names from word lists, ЕИКs with a deliberately WRONG check digit, every e-mail
  under `.invalid`. A new org has no accounting defaults (`settings.accounting`), so the event
  handlers journal nothing: no entries, as for an org that only invoices.

- `scripts/data-scan.ts`: `--export` against production (native driver, so no index builds) lists
  every org but the synthetic ones (field-test, `acme-corp`, `beta-inc`); `--denylist <file>` against
  a throwaway refuses on any of their ids (as ObjectIds or inside strings) or slugs (as words).
  ⚠ The DEMO seed creates an org with the slug `regal`, a real customer's: never run it on a
  throwaway, the scan rightly flags it.
