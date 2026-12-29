---
paths:
  - "packages/server/src/**"
  - "packages/server/Cargo.toml"
  - "packages/server/runtime.lock.json"
  - "packages/api/src/front/**"
  - "packages/api/src/auth/node-auth.service.ts"
  - "packages/services/src/biz/public-routes.ts"
  - "packages/desktop/src-tauri/**"
  - "packages/fiscal/src/in-flight.ts"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: The supervisor, lgr-server

Part of [`nodes.md`](../nodes.md), the rule of its area: lgr-server supervisor: backoff, API environment, update helper, mongod, oplog retention, featureCompatibilityVersion, LAN ingress and CA, setup console, egress, address conflicts, desktop pinning and window proxy, the API behind the front
Every section stands here as it stood there. Why each one exists: [`docs/history/nodes.md`](../../../docs/history/nodes.md).

## The API behind the supervisor (FR-20 plan step P1-3)

- `Host` on the list, else 403. Any IP literal and `localhost` are on it, since DNS rebinding
  always arrives under a name;

- ⚠ A registration stamped `console` on a master makes the founder ACTIVE, with no activation
  mail (FR-20.17, #350). The console exists only during setup, on loopback, behind the one-time
  token. An invite through it still needs the email. Gated on `nodeRole() === 'master'` AND
  `frontSource()`, which is `undefined` with no front, so a forged header on global does nothing.

- **Setup is the supervisor's** (`packages/server/src/setup.rs`, its page `setup_page.html`, served
  at `/__lgr/setup/app` on the console, never by the API). It chooses the link level, opens the LAN,
  sets the backup copy, then writes `state/setup-complete`, which closes the console and opens the
  tunnel. Its choices live in `state/setup.json`, UNDER `config/api.env` (the operator's line wins,
  and setup never edits that file). It applies them by restarting the supervisor IN ITS OWN PROCESS
  (`supervisor::RELOAD`), so the service manager counts no restart (#369). The control socket's
  `GET /setup` tells it which orgs are homed here (their owners become `BACKUP_SYS_ADMINS`) and how
  many desktops are paired. `lgr-server setup reset` reopens it with a new token.

- ⚠ A console session is derived from the token (`front::setup_session`) so that it survives
  that restart. Never the token itself in the cookie.

- ⚠ Never run `cargo fmt` in `packages/server`. There is no rustfmt config, CI runs only clippy,
  and the crate is written in long lines: fmt rewrites all 36 files.

- ⚠ This is the one `X-LGR-*` header the LAN ingress carries over from the client. It is a
  credential the API verifies, never a stamp it trusts.

- ⚠ Bun 1.4.4 on Windows serves HTTP on an AF_UNIX path, but not on a named pipe (ENOENT). A
  path longer than 108 bytes fails with ENAMETOOLONG.

⚠ On Windows, CTRL_BREAK ends Bun at once with `0xC000013A` and runs no handler. Under the
supervisor, the socket is the only graceful stop.

- a POS sale's and a storno's whole print sequence is one `fiscalOperation`, so a stop never lands
  between "open receipt" and "close receipt".
- ⚠ **Never wait for requests by `pendingRequests` alone** (#1283): Bun drops a request from it as its client's
  connection closes, while the handler runs on and writes. `front/handlers-in-flight.ts` counts the handlers, its
  `wrap` the first thing of `unified.ts`'s app, and the stop waits for both: Bun's holds a stream still being read.
- ⚠ **Work that goes on after its answer is counted** (`background/work-in-flight.ts#countWork`), or `GET /work`
  (`front/at-work.ts`) says that nothing is at work, and a handover will cut it.

## The supervisor, `lgr-server` (FR-20 plan step P1-1)

- **Backoff** (`backoff.rs`, roomler's numbers): 2 s doubling to 60 s, reset after 30 s up. Exit
  **7** (configuration) and **8** (refused on purpose) are never retried, by it or by systemd
  (`RestartPreventExitStatus=7 8`); a clean `0` is a failure like any other.

- **The API's environment is built, never inherited** (`config.rs`): OS basics, then `HOST`/`PORT`
  /`UPLOAD_DIR` defaults, then `<data>/config/api.env`, then the API's own keys
  (`<data>/keys/api-secrets.env`, made on first boot, never rotated here), then what nobody
  overrides: `NODE_ENV=production`, `LGR_NODE_ROLE=master`, `LGR_UI_ROOT`. A master never gets the
  cloud's secrets (D-12).

- **Children run in a Job Object (Windows) / their own session (Unix)**, so Chrome's helpers die with
  the API. ⚠ A test child must die of an ordinary stop: `ping` takes Ctrl+Break as "print
  statistics" and carries on (the tests re-run their own binary as `child_sleeps`).

Both are clean on every OS, console or not, and a signal is the fallback. ⚠ Under the SCM there is
no console, so CTRL_BREAK cannot be sent and that fallback is the job, at once. Stopping
everything at once let `mongod` go first, under the API's last writes.

- ⚠ A bare tmp + rename survives a crash, not a power cut. ext4 (delayed allocation) and NTFS put
  the rename on disk before the data, so a cut seconds after a first start left an empty
  `node.json` or a half `api-secrets.env`, and either is exit 7 for good.

- It goes in `state/address-conflict.json` and the status, NEVER `clone.json`. That one locks legal
  numbering, and only the TLS proof may write it.

- Detection only: the supervisor never announces the address.

- ⚠ **A copy at THIS address is read off the wire** (#380, `mdns_wire.rs`).

- Its mDNS comes from this machine's own address, which the kernel drops as a martian
  (`accept_local=0`) before any socket of the IP stack. `advert::browse` can never hear it.

- A new conflict makes the DNS-SD advert announce again (`advert::announce_again`, mdns-sd's
  re-`register`). A copy never hears a query from here (martian both ways), so only an
  announcement tells it who this server is.

- ⚠ The veth tests need `lo` up in the far namespace. mdns-sd binds its signal socket on
  127.0.0.1, and does not start without it.

- ⚠ `CAP_NET_RAW` is a FILE capability of the binary, never the unit's. Root writes it as it
  installs a version or a home (`arp::grant_file_capability`, in `install_bundle_checked` and
  `service install`).

- ⚠ The INSTALLING version writes it. A 0.1.5 installed by 0.1.4's `update apply` or helper has
  none. Applying the same bundle again with its own `update apply` writes it
  (`Installed::Already`, no switch, no restart), and the watch comes on at the next start.

- ⚠ It is `cap_net_raw=p`, NEVER `+ep`: with the effective flag the kernel refuses to EXECUTE the
  binary wherever the bounding set lacks `CAP_NET_RAW` (a pod that drops ALL, `--cap-drop
  NET_RAW`), so the server would not start at all.

- **The update helper watches a switch for CRASHES, never restarts** (`helper.rs` `Watch`, #369, 0.1.4).

- Linux counts systemd's `NRestarts`. A `systemctl restart` (an administrator's, or needrestart's after
  every library unattended-upgrades installs on Ubuntu) never moves it.

- Windows counts a process only when it was seen STOPPED with an error, which the SCM's recovery
  (5/30/60 s) holds long enough for a once-a-second look. Never "an orderly stop was seen": our stop
  lasts about a second and is easy to miss.

- Before #369 any new PID counted. The first update lane lost a good 0.1.3 to needrestart, and it
  was then never switched to again on that machine.

- ⚠ The helper runs the LAST KNOWN GOOD version, never the one it watches. A fix to the helper
  guards only switches made after it is the last known good version: the lanes proved #369 with a
  test-only 0.1.5 over 0.1.4.

- ⚠ **The helper asks for room before it downloads** (`helper.rs#room_for`, IPC `update-room`, #1799), and what it unpacked for a switch that
  was not made goes at once (`drop_not_switched`). ⚠ That removes by `prune` alone, under the update lock: never a version the state keeps, the
  one before (B46) first of all. A supervisor or an API from before the question gives an error, which is no answer: the helper goes on as before.

- ⚠ **Every call to global's `/api/node/v1` carries the node's token, a download too.** `NodeAuth`
  runs before every route there, and only `public-routes.ts` lets one out. Until #949 the helper
  asked for the offer with the token and downloaded the bundle with none: global answered 401, and
  no release up to server-v0.1.12 could take global's offer. The linked lane's `version-skew` found it.
  `Https::download` takes the bearer as an argument, so a new caller has to choose.

- ⚠ **The helper trusts the CA the server SERVICE is configured with, read from the OS, never from
  the supervisor** (#965, `service_env.rs`). Its unit is not the service's, so a CA named on
  `lgr-server.service` never reached it, and behind a TLS-inspecting middlebox no master updated:
  the helper's calls cross the same middlebox through the supervisor's egress.
  - Linux reads `systemctl show` (`Environment=` with its drop-ins, then each `EnvironmentFile=`,
    which overrides it). Windows reads the `LGRServer` service's `Environment` value.
  - Never `/proc/<pid>/environ`, nor anything the supervisor answers over IPC: the service account
    must not choose what root trusts.
  - `version-skew` proves it: since #965 its lane names the CA on the service alone.

- It reads `api.ok` and `api.uptimeSecs` from the API's `/status` over its control socket, which
  exists only once the API serves. It never reads whether the API child's process runs.

- The first 0.1.4 rollback lane's helper reported "the previous version runs" while that API sat
  behind a migration lock, alive and serving nothing. A version whose API never answers is now
  never confirmed: it reaches the 20-minute deadline instead.

- **The watch sees the API** (B44): it also reads the supervisor's `apiWatch` (`supervisor.rs#ApiWatch`)
  and fails a version on 3 exits of the API in 10 minutes or 3 minutes with no API that serves,
  under a supervisor that runs. `underWatch` there is the word the tills' turn reads (B56).
  - ⚠ `notServingSecs` counts only after the API first served in this process: its first start
    runs the migrations of every release skipped, and only the 20-minute deadline judges those.
  - ⚠ No `apiWatch` (a supervisor from before B44) is unknown, never clean: read it with
    `helper::under_watch`, and never count an exit twice (the helper keeps the count it has seen
    per supervisor PID).
  - ⚠ The counts and `underWatch` start again at every start of the process, not only at a switch:
    a reboot, a crash's or an operator's restart, and on Linux the night's re-exec in place. A
    reload in place (setup) keeps them (`process_api_watch`).
  - ⚠ Once clean the supervisor asks the API nothing more (each `/status` is about seven reads of
    the database): `notServingSecs` is then what the asks of others saw, from the first that found
    it not serving to the latest. `status_with_api` counts its ask before it reads the status.
  - ⚠ The helper that watches a switch is the last known good version's (`pointer::point_helper`):
    the first switch to a B44 build is watched by a helper that ignores `apiWatch`. B44 protects a
    switch only once a B44 version is the known good one.
  - A way back by a restart (`go_back`, `reconcile`) first waits, five minutes at most, until the
    API says no `fiscalInFlight` and no `backgroundTasks` (`helper::wait_for_quiet`, asked over
    `Status` each second). ⚠ No answer within 5 s is NOTHING in flight there, the opposite of the
    update's gate, which reads it as busy: keep both. ⚠ `go_back` marks the way back in the state
    BEFORE the wait: a helper stopped during it keeps the verdict.
  - ⚠ The watch counts nothing while the service is stopping (`Observed::stopping`: `deactivating`,
    STOP_PENDING), up to `LONGEST_STOP_SECS`, which must stay above every limit of a whole stop
    (`helper::whole_stop`, tested): a longer grace for the API raises it. On Windows, sooner: up to
    the wait hint the service reports, from its checkpoint's last move, keyed on the process that
    stops too (`Watch::within_hint`, B44 W5, W6).
    An asked stop of the API child (`restart api`, a reload, the service's stop) stands
    `notServingSecs` still until the API serves again or exits unasked (`stopAskedSecs`): while the
    stop runs, the child's `longest_stop` of its `longest_grace` at most; once `Running::stop` returned
    (`ApiWatch::stop_ended`), the down rule's time after that end (`stopAskedLimitSecs`); then it
    counts from the ask. A look whose ask began before the latest stop asked or ended is dropped, and
    an ok while the stop runs clears nothing (`ApiWatch::looked_since`, B44 W4).
  - B44 W4: the API's stop waits for each fiscal operation in flight, up to 1710 s from its start, only
    on a master whose supervisor systemd or the Windows SCM runs (`config.rs#service_manager_runs_this`:
    `pointer::has_systemd`, as the helper and `updates.rs#Elsewhere` test; on Windows the service's own
    start): the supervisor then gives the API `LGR_FISCAL_STOP_WAIT_MS` (1710 s, never the operator's)
    and keeps its long grace (`api_fiscal_grace`), and the API takes it on a master only
    (`graceful-stop.ts#fiscalStopWaitMs`, B44 W6, W6m). Everywhere else both are the stop's own wait,
    `LGR_STOP_WAIT_MS`, as before B44: global's pods (no supervisor; SIGKILLed at their 200 s grace),
    the server image (its runtime SIGKILLs the container at its 30 s, `compose.yaml`, `k8s.yaml`), a
    Linux with no systemd, a console's `run`. ⚠ `unified.ts` sets neither `role` nor `fiscalWaitMs` in
    the stop's deps: the defaults decide (`unit/graceful-stop.test.ts` holds both) (`FISCAL_STOP_WAIT_MS` =
    `config.rs#API_FISCAL_WAIT` = `CLOSE_LEASE_MS` = `in-flight.ts#FISCAL_OPERATION_MAX_MS`, a unit
    test holds them equal). ⚠ A CAP, not the longest a
    turn can hold: a Z over a fiscal bridge can take 1980 s, a void left open 540 s more; those are
    cut at it, and an operation older than it is no longer counted in flight. The supervisor keeps
    its long grace (`api_fiscal_grace`, 1725 s) only while the API says fiscal work is in flight on
    `GET /fiscal` (the count in memory, never `/status`, which reads the database; `child::StopGrace`,
    asked each second, each ask cut at 2 s and at the wait's deadline): else today's grace, counted
    from the wait's start or the last answer that said fiscal work, whichever is later. A slow answer
    after one that said fiscal work counts as fiscal work; a socket gone is no answer.
  - A second asked stop while the first's pause runs keeps the first ask's time and pauses for its own
    stop (`ApiWatch::asked_to_stop`). The update helper's watch stands still for an asked stop of the
    API alone as for a service's stop, while `stopAskedSecs` < `stopAskedLimitSecs`, up to
    `LONGEST_STOP_SECS` (`helper.rs#Watch::step`, the fresh review of #1370, F8).
  - B44 W5: the limits of a whole stop, each above the one before (`helper.rs`'s
    `the_longest_stop_is_above_every_limit_of_a_whole_stop`). Ubuntu: the whole stop 3520 s < the
    unit's `TimeoutStopSec` 3600 s (`service::UNIT_STOP_LIMIT`) < `LONGEST_STOP_SECS` 3660 s. Windows:
    the whole stop under the SCM 1765 s (no grace after a signal it cannot send) < the limit the
    service reports, `service::SCM_STOP_LIMIT` 1800 s (STOP_PENDING with a new checkpoint every 5 s,
    its wait hint the time left, `service::report_stop`) < the helper's own wait for a stop it asked,
    `pointer::HELPER_STOP_WAIT` 1860 s < 3660 s. ⚠ A unit reaches a master only with its package:
    the helper writes `TimeoutStopSec` (and `LimitNOFILE`, #1421) at each of its starts in
    `/etc/systemd/system/lgr-server.service.d/stop-limit.conf` and runs `daemon-reload` when the file
    says otherwise (`service::keep_stop_limit`, from `helper::begin`). It sorts after an operator's
    `override.conf` and so wins over it: a master has no operator, and the limit protects a fiscal
    operation. The service runs as `lgr` and cannot write it: at its start on Linux under systemd
    (`stop_limit::wanted`: none in the image) it wakes the helper (`stop_limit::run`) while the file
    says otherwise and its version is the known good one, so the drop-in is there from the
    confirmation of the first W5 version, not from its helper's next run (B44 W6). ⚠ Only while the
    helper's unit is idle, and never again after a run it woke ended without the drop-in (another
    `InvocationID`): each run also looks for an update, which #952 keeps to one an hour; a wake that
    started no run is made again, a minute apart, 10 at most (B44 W6m). `service uninstall` and the package's `postrm`
    take it away (an operator's drop-ins stay). ⚠ The operator's `LGR_STOP_WAIT_MS` is counted up to
    1710 s at most (`config.rs#api_stop_wait`), and the API is given that counted value, never the
    raw one (`config::api_spec`): the limits are fixed. ⚠ The first update INTO a W5 version is
    governed by the old helper's limits (2 minutes on Windows, the old unit's 30 s on Ubuntu):
    confirm a W5 build first, then switch to a second.
  - A run of the helper ended after it marked a way back and before it made it (its wait for what is
    in flight) is followed by a run whose `reconcile` makes it and which watches the version gone
    back to (`helper::resumed_watch`, B44 W5). One ended inside the watch AFTER a way back leaves
    nothing marked, and that watch is not taken up again; a person's way back is marked (B47, `nodes.md`).

- ⚠ A switch back to a version from before FR-20.15 gives up the oplog's thirty days: that version
  starts mongod without `--oplogMinRetentionHours`, and its first writes cut the oplog back to its
  2 GB (the oplog entry below).

- The .deb's conffile `/etc/needrestart/conf.d/lgr-server.conf` tells needrestart never to restart
  lgr-server.

- ⚠ It execs `/proc/self/exe`, NEVER `current`. A version a package switched to must run from the
  service's next START, where the update helper watches it.

- The main PID stays, so `NRestarts` never moves. The unit's user `lgr` may not `systemctl restart`
  anything.

- **`mongod` (P1-2, FR-20.15, `mongod.rs`):** started first, on 127.0.0.1 only (port 27118, never
  27017, which another MongoDB may own), `--replSet rs0`, `--keyFile keys/mongo.keyfile`, cache
  0.5/1/2 GB by RAM (<8 / <16 / more GB), oplog 2 GB. The API is listed `pending` until the
  bootstrap returns its URI. `MONGODB_URI` in `config/api.env` means "my own database": no `mongod`.

- **The oplog keeps thirty days (FR-20.15, `oplog_retention.rs`).** mongod's own minimum retention,
  not a size: `--oplogMinRetentionHours 720` at EVERY start, whatever the disk says, and a routine
  that holds the rule against what mongod keeps NOW (`serverStatus().oplogTruncation.oplogMinRetentionHours`,
  absent while 0) with `replSetResizeOplog {minRetentionHours}` (no `size`: the 2 GB cap stays): its
  first pass as soon as mongod answers, then every 15 s (5 s while mongod does not answer or did not
  take a change). While the run has never read the free space, each pass first reads it up to three
  times, 5 s apart (10 s more per pass, only on a disk whose free space cannot be read). Under max(10 GiB, 10 %) free on the data's volume it gives them up (0: the oplog is
  cut back to its cap as it is next written); it takes them up again only at max(20 GiB, 20 %). It
  asks through `mongod::Admin`, ONE `Arc` that main.rs shares with `fcv.rs`. The status carries
  `oplogRetention` (`kept`, `reason`: `checking` | `disk_low` | `disk_unknown` | `command_failed` |
  `unreadable`, the disk the rule read, `error`); the health frame carries it without `error`, and
  lgrai.app keeps none of it (`sanitizeHealth` is an allow-list): its alarm under 7 days still reads
  `oplogWindowSecs`.
  - ⚠ mongod FORGETS a run-time minimum at a restart, and `getCmdLineOpts` names only the start's
    flag: the live value is `serverStatus`'s, never what was sent or what the command line says.
  - ⚠ `mongod::Admin`'s client is kept across mongod's restarts, and a kept client sends back the
    cluster time the last mongod signed. A mongod that cannot verify it (restarted moments ago and
    still loading its signing keys, or another database in its place) refuses EVERY command from
    it with 211 KeyNotFound: #1068's test met it once on a Windows runner. `Admin::command` then
    replaces the client and sends the command once more, which is safe because mongod refuses
    before the command runs, and each command sent there gives the same result twice (keep both
    true for a new one). Send each admin command through `Admin::command`, never through a client
    taken from it. `OplogWindow` still keeps a client of its own, without this (#1070).
  - ⚠ Never make the start's flag depend on the disk. The supervisor respawns mongod (a crash,
    `lgr-server restart mongod`) from the ONE spec made at boot: without the flag, the first writes
    after a restart cut everything past the cap before the next pass, and the status still read
    kept (review finding of #1068). With it, a restart comes back keeping: a give-up still due is
    applied again within one pass, and a restart with more than the floor free takes the thirty days
    up again (the live 720 reads as in force, and in force holds down to the floor). Never remember
    the decision on disk: a restored disk would contradict it.
  - ⚠ Free space that cannot be read keeps the minimum only while a reading THIS run made, at most
    15 minutes old (`STANDS`), left room above the floor; otherwise it is given up (`disk_unknown`).
    The reading lives in memory only, so a start whose disk cannot be read gives up at its first
    answered pass, after `FIRST_TRIES` (3) reads `SOON` (5 s) apart (`read_disk`). A give-up cuts the
    history at the next write, for good: one failed `statvfs` / `GetDiskFreeSpaceExW` must not do
    it, at a start either, and keeping with no reading is unbounded growth. The run's wiring of the
    reading into the rule is `step`, tested at exact times. `run` adds the pause it hands
    `read_disk` (`SOON`), the clock it hands `step`, the one `Readings` it keeps across passes and
    the sleep between passes, all pinned by a test on tokio's paused clock. ⚠ That is why the module
    takes `Instant` from tokio, never from std: std's ignores a paused clock.
  - ⚠ `checking` is a start mongod has not answered yet: neutral on the page, never "did not answer"
    (`unreadable`, once it answered before). A give-up mongod refused or timed out stays `kept: true`
    with its disk reason and `error` (the history may still grow; retried every 5 s); a raise it
    refused with room is `command_failed`, the driver's words only in `error`. The page is red for
    `kept !== true`, any other `reason`, or any `error`, and never says "at least" while the measured
    `oplogWindowSecs` is under thirty days: it says how far the history reaches so far.
  - ⚠ `disk_low` is not "under the floor": given up, it stays so until the margin, with
    `freeBytes` over `floorBytes`. A text built on it must hold for both (the page names both lines).
  - ⚠ Going back to a version from before FR-20.15 (the helper's switch back, `update undo`) gives
    the thirty days up: its supervisor starts mongod without the flag and runs no routine, so the
    first writes cut the oplog back to its 2 GB. The update helper's entry above says it too.
  - ⚠ mongod cuts nothing a stable checkpoint has not covered (one a minute) and looks again only
    when a write starts a new truncation marker: a test that must see a cut runs `--syncdelay 1` and
    writes after the checkpoint.
  - ⚠ The captured collections keep pre-images with no expiry (FR-20.61), and mongod keeps each as
    long as its oplog entry: thirty days of oplog are thirty days of pre-images, often the larger
    part (the whole document per update, against the oplog's delta).
  - ⚠ A cut frees no disk: the files keep their size and are reused. Giving up stops the growth.

- ⚠ The bootstrap is idempotent and crash-safe: the passwords go into `keys/mongo.env` BEFORE the
  users exist, then `replSetInitiate` + the admin user via the localhost exception, then the API's
  user as admin. Users that `keys/mongo.env` does not open (keys lost or replaced) are a REFUSAL,
  exit 8, never a reset: only restoring the keys brings the data back.

- ⚠ mongod exits 1 at once, saying so only on its console, when its `--logpath` directory is
  missing. Its console goes to `logs/mongod.console.log`.

- ⚠ Cookies ignore ports: any other server on 127.0.0.1 receives `lgr_setup` too. That is
  acceptable for a session that only opens setup on loopback, never for a longer-lived credential.

- It serves the master's own certificate: a CA made once at first start, ECDSA P-256 for 20 years
  (`keys/lan-ca.*`, what desktops pin, so never replaced here), signing a server certificate for
  397 days (`keys/lan-server.*`).

- The CA's name derives from its own key (the digest's first 6 bytes, hex), so later certificates
  are signed from the key alone. rcgen, rustls and ring throughout: never aws-lc-rs, which needs cmake.

- ⚠ A port the bind cannot get is a loud error, never a fatal one: the console and the API stay
  up for whoever fixes it. On Windows, PID 4 (System, http.sys reservations) can hold a port.

- With the LAN ingress open, the API is given `LGR_LAN_URL` and `LGR_LAN_CA_FINGERPRINT`.
  `LGR_LAN_URL` is the default route's source address (`certs::default_route_v4`, a UDP `connect`
  that sends nothing). ⚠ Not the first private address: here a Hyper-V switch, 192.168.128.1,
  sorts before the real LAN.

- `GET /__lgr/ca.pem` on the LAN ingress answers the CA itself, never the API, with no desktop
  credential. A pairing desktop fetches it untrusted, checks it against `fp` (or a person checks the
  words), then trusts that CA alone.

- lgrai.app: native-tls, the OS store and the system proxy, as before. A paired master: rustls
  with a root store holding only its CA, never a proxy, and `X-LGR-Desktop-Token` on every request
  and WebSocket upgrade.

- ⚠ **A pin applies only to a name no public CA can certify** (`trust::may_pin`): a private,
  loopback, link-local or shared (100.64/10) address, a single label, `.local`, `.home.arpa`,
  `.internal`, `.localhost`. A deep link is attacker-controlled, and
  `server=https://lgrai.app&fp=<theirs>` plus someone in the middle of the shop's network would
  otherwise pin the cloud's own name to their CA, while the window still showed the real site.

- ⚠ `tungstenite`'s `MaybeTlsStream` is `non_exhaustive`, so every match on it needs one arm per
  transport. The bridge's read-timeout match fell to `_ => {}` for rustls: a loop blocked in `read`
  for ever, past `stop` and past revocation.

- Only the window gets in. `Host` must be exactly `127.0.0.1:<port>`, `Origin` (when sent) the
  proxy's, and a per-launch secret must ride in the `HttpOnly; SameSite=Strict` cookie
  `lgr_launch`. The window gets it from `/__lgr/boot#<secret>`: the page posts the fragment and
  drops it from the address. ⚠ It is never forwarded and never logged (`web::loggable` strips it
  from the "opened url=" line).

- The port is the installation's, so the SPAs' per-origin storage survives a restart.
  `settings.webServer` records whose session that storage holds; a window opened for another
  server clears it first. ⚠ An empty value (every install before this) clears nothing: wiping it
  on an update would sign out every till at once.

- A master never opens in the system browser: a browser would send the launch cookie to every
  server on 127.0.0.1 (cookies ignore ports).

- ⚠ Found on the way: the unreachable page's Retry and Diagnostics were refused on Windows, whose
  bundle is `http://tauri.localhost` (read as a remote page). `act_on_shell_request` now asks
  `is_bundled_host`.

- ⚠ Windows answers address queries for the machine's own name ONLY: an advert pointing at a
  name of its own never resolves (the resolve waits until cancelled, status 1223). And it answers
  that name with whichever interface the query came in on: measured, the WireGuard overlay's
  100.65.0.5, not the LAN's 192.168.8.115. Hence `ip` in TXT, which the shell prefers.

- ⚠ An advert proves nothing. A chosen server is probed and pinned as a typed one is. A server
  whose certificate is not the one its advert claimed is refused, with no tick to override it.

- `NODE_EXTRA_CA_CERTS`: the OS's trusted roots, exported at each start (`run/os-roots.pem`,
  rustls-native-certs), so a TLS-inspecting middlebox whose root came by GPO is trusted, plus the
  CA the service's `LGR_SERVER_EXTRA_CA` names: ⚠ the API calls global ITSELF (the feeds, the
  outbox, a move), so a root only the supervisor trusted left the API's calls failing.

CONNECT only: plain HTTP is a 501, never sent direct behind its back. The egress stops LAST, after
the API, which may still need it while it finishes. ⚠ Not yet: Negotiate (Kerberos/NTLM) proxy
authentication, and PAC off Windows.

- **`status`** carries `front` (port, socket, names, console, `lan` with the CA's SPKI fingerprint,
  `egress`; never a secret), and `api`, the API's own `/status`: schedulers, `fiscalInFlight`,
  `posOpen`.

- **The database's compatibility version** (plan step P1-2, `fcv.rs`; `docs/architecture/nodes.md`
  has both decision tables). mongod's featureCompatibilityVersion is the one step of an update a
  rollback cannot take back: raised, the version to go back to has a database that refuses its data.
  - ⚠ `setFeatureCompatibilityVersion` is sent from ONE place (`mongod::Admin::raise`), which
    `fcv::pass` alone calls: never from a migration, the API or a script.
  - ⚠ It is raised only when the state reads `current == last_known_good ==` this version with
    nothing being watched AND this start has run cleanly for 5 minutes (a first install is written
    as known good at once), to the release of the binaries that run. ANY attempt in flight withholds
    it, the next version's too; so does a state that cannot be read, and an install nothing watches
    (an image, a home that is not versioned) is never raised by itself.
  - ⚠ **Confirmed is not settled** (B46, FR-20.123): the raise, the release of the contract steps
    (`migration_hold.rs#settled`) and a unique index that waits (`db/indexes/unique-indexes.ts`) wait for
    `UpdateState::way_back` = `Settled`: seven dates it ran on (the helper's `count_today`, woken by
    `updates.rs#day_to_count`), or `update settle`, refused before the confirmation. ⚠ A state with no
    `confirmation` (a helper from before B46) reads as settled. ⚠ A record of another version is open,
    never settled. ⚠ `LGR_MIGRATIONS_CONTRACT=hold` is also the API's word that its version is not settled
    (`verify.ts#toldSettled`); a waiting index is built at a start told `try`, not at the release (B51),
    and no code may rely on one.
  - ⚠ **Fail closed while the way back is open** (B46-W2): `decide` holds EVERY start, whatever version;
    `plan` refuses any version but current, even over a damaged home; `apply(First)` settles only where no
    version is known good. ⚠ A missing `state.json` beside a version on disk is `StateMissing`: held as
    unreadable, the status says `stateMissing`; the package's own version alone on disk, unpacked or found
    whole (a first install cut before its save), reads it empty (`load_for_install`). Migrations: `nodes.md`.
  - ⚠ **`update settle` is a person's act, logged and recorded as `settledBy: "person:<OS user>"`** (B46-W3).
    It refuses, writing nothing: another update holds the lock or a helper run holds `helper-run.lock` (its
    watch runs outside the update lock; 30 s of patience); the version is not confirmed; the API that serves
    is not `current`'s. On a missing state also: no API serves, the pointer is unreadable or names another
    version, the home is not whole, or the version has not passed the watch's own test (`ran_clean`). It is
    then settled `unproven`: no watch confirmed it, and the status says so.
  - The days are one machine's local dates: a zone difference between helper and supervisor costs hourly
    wakes, never a wrong count.
  - ⚠ Nothing is remembered between passes: that is what makes a raise safe to repeat and heals a
    crash between `last_known_good` and the raise. `state/compatibility.json` is for the status
    page's "since when", and no decision may read it.
  - ⚠ A bundle is judged in all three apply paths of `helper.rs`, BEFORE the backup and before the
    state is saved: another release of mongod must open what the data says now AND the release that
    runs. The data's version comes from the running supervisor's status (`database.compatibility`);
    not known means refused, never guessed. A new way to apply a version has to ask `fcv::refusal`.
    A server that says it supervises no database (`database.state` is `external`, the operator's
    own `MONGODB_URI`) is not judged: it never starts the bundle's mongod. Only a running server
    says so: stopped, it is refused another release like any stopped server.
  - ⚠ A refused plan is followed by nothing (`helper::package_steps`): no state saved, no pointer
    written, nothing stopped, restarted or started, with `--start` too. `update install-bundle`
    still exits 0, on purpose: the package IS installed, and a failing maintainer script leaves dpkg
    half-configured or rolls a whole MSI back. `update apply` and the automatic update end in an
    error. A package's and `update apply`'s refusal is recorded (`LastAttempt.refused`), and the
    status says it as `updateRefused`, with or without an offer. The automatic update's is its
    offer's failure, never a refusal on record: the line would go on being said after the offer.
  - ⚠ The automatic update judges under the update lock, on the state it then acts on, before the
    gate is asked again and before the backup. Judged on a state read earlier, a package confirmed
    in between would cost an attempt that goes back and a version marked failed for good.
  - ⚠ The way back is never judged: the switch back, `reconcile` and `undo` ask nothing of the
    database. A refusal must never stand between a server and the version it goes back to.
  - ⚠ A test of the helper never reaches the real `pointer::*`: on a Windows runner that is the real
    service manager, with administrator rights. What follows a plan goes through `helper::World`
    (`Live` is the real one), and a test hands it `Recorded`, a double that records.
  - ⚠ A bump of `runtime.lock.json`'s mongod to another release fails the tripwire in `mongod.rs`,
    which lists what it has to bring. `opens` in the lock travels in every `HOME.json` as
    `mongodOpens`, and is what an OLDER helper admits or refuses the bundle by.

- CI: clippy + `cargo test` on Linux (`ci.yml`), and `cargo test` on Windows in the release
  workflow's `windows-test` job, against the `mongod.exe` the lock pins (`sign` needs it). The
  real-`mongod` tests run wherever
  `LGR_SERVER_TEST_MONGOD` names a binary (mongodb-memory-server's cache has one). ⚠ Since the
  driver (rustls → `ring`) needs a C compiler for its target, clippy with `--target` from Windows no
  longer works: Linux is checked by CI natively. Installing the service for real is a vmtest cell
  (T-3), not CI.

## The ingresses hold a request while the API is away (2026-12-19, FR-20.124, B49)

- Every ingress reaches the API through `ingress::Way`: `forward` (the LAN and the console) by its steps
  (`Way::enter`, `Held::now`, `Held::read_whole`, `Held::wait`), the tunnel's `http_stream` and `ws_stream` by
  `Way::dial`. A refused port or a hold keeps the request waiting, unsent, up to 10 s from `Way::enter`, then 503
  with `Retry-After`; over the cap (256, of which the tunnel takes 192 at most, so the LAN and the console always keep
  64) at once. A request the port took keeps the 502 of today. Never dial the API's port elsewhere for a request.
- ⚠ **A dial gives an `OnTheWay` beside the stream, dropped as the answer begins** (B52), before anything else is
  awaited: a count that stays up calls every handover off. It is taken before the look at the hold, never after it.
- ⚠ **Every connect to the API's port is bounded (`ingress::CONNECT_BOUND`, 250 ms: longer is a refusal), and a
  request is counted against the cap before its first connect (`Way::enter`)**: on Windows a refused connect to
  loopback takes about 2 s, and a request counted only after it let a full cap answer 2 s late.
- ⚠ **The way is found by the API's first port and secret** (`ingress::ways`), never kept in `Upstream`: `main.rs`
  builds one `Upstream` for the LAN and the console and another for the tunnel, so only a shared key gives them one
  hold and one cap. Read where a request goes from `way().place()`, never from `Upstream.port` or `.secret`.
- ⚠ **A held request's body is read whole on the LAN and the console (`Held::read_whole`, at most 256 KiB, within the
  budget), or a client that goes is not seen**: hyper (1.12) watches a connection for its client's close only once it
  has reached the end of the request's body, and it reads a body only as it is taken (one piece in its body channel
  after a first read of 8 KB; a chunked body's last chunk and an `Expect: 100-continue` body not at all). Left unread,
  a held sale of about 12 KB whose page closed could go to the API after the hold (measured before the fix: 6 of a
  declared 100 000 bytes sent, and 300 000 of 400 000, each went on cut short). Read whole, the close ends the
  connection (`half_close(false)`) and the request waiting in it. A body over 256 KiB is answered 503 at once, one
  that does not end within the budget 503 at its end, neither sent. `Expect: 100-continue` is let continue during the
  hold, so the client is seen as any other. A request that is not held (the API there, no hold on) streams its body
  as before.
  While it is collected a held body takes about twice its size in memory: about 2 × 256 KiB at most, per request.
- ⚠ **A held request's client is watched below hyper (`ingress::ClientWatch`, #1404)**: hyper (1.12,
  `mid_message_detect_eof`) looks for the close only while its read buffer is empty, and a pipelined request or a stray
  CRLF stays in it. From the hold's start until the API's port took it (`forward`'s `Watching`), the socket is asked,
  never read: Linux `poll` for `POLLRDHUP`, woken by a duplicate on the reactor (`AsyncFd`, edge-triggered); Windows
  `WSAPoll` for `POLLHUP` every 50 ms (AFD's readiness wakes for unread data without end). Both see a FIN behind unread
  bytes. Gone, `serve_connection` drops the connection: the request unsent, nothing behind it read. Never `peek` for
  it: a peek sees the data, not the FIN behind it. A client that half-closes (`shutdown(SHUT_WR)`) while held and
  still reads is taken for gone and gets nothing, as hyper's `half_close(false)` does; no LGR client half-closes. On
  Linux each held request keeps a second descriptor: `LimitNOFILE=65536` (`service::UNIT_OPEN_FILES`) is its room,
  in the unit and in the helper's `stop-limit.conf` (#1421); it holds from the service's next start.
- ⚠ **The log line the node lane reads is `ingress::DROPPED_WORDS`, at info**: "a held request was dropped, never
  sent: its client went". `ingress.rs#the_log_says_at_info_that_a_held_request_was_dropped_never_sent` pins both;
  change neither without the lane. ⚠ It is logged for more than a client gone: for a chunked body that is malformed,
  and for every request still held when a round ends (`Connections::close` ends their connections). The lane reads
  it only from a window that excludes a round's end.
- ⚠ The 503's code (`HOLD_CODE`) says never sent, to JSON readers only: `web-app.md`, FR-20.134.
- Through the tunnel the body waits unread (global sends no more than the stream's window), global's `tun-cancel`
  aborts the stream's task, and a `tun-ws-close` read while an upgrade is held (`tunnel.rs#gone`) ends it. A held
  WebSocket answered 503 reaches the browser as a close with code 1011: lgrai.app answered its upgrade 101 already.
