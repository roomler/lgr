---
paths:
  - "packages/api/src/front/standby.ts"
  - "packages/server/src/standby.rs"
  - "packages/api/src/unified.ts"
  - "packages/migrations/src/{runner,registry,start,types}.ts"
  - "packages/db/src/connection.ts"
  - "packages/db/src/indexes/verify.ts"
  - "packages/api/src/websocket/fiscal-server-holds.ts"
  - "packages/services/src/biz/fiscal-presence.service.ts"
  - "packages/api/src/controllers/fiscal-device.controller.ts"
  - "packages/fiscal/src/device-turn.ts"
  - "packages/tests/src/integration/{standby-start,migrations-standby,fiscal-server-held,declared-indexes,device-wait-handover}.flow.test.ts"
  - "packages/tests/src/unit/migration-kinds.test.ts"
  - "packages/tests/src/two-real/**"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: An API that stands by

Part of [`nodes.md`](../nodes.md), the rule of its area: an API that stands by beside the one that serves (B51), told to serve, and the devices the server held over TCP
Every section stands here as it stood there. Why each one exists: [`docs/history/nodes.md`](../../../docs/history/nodes.md).

## An API that stands by (B51, FR-20.125)

The supervisor starts the next version's API as a standby with `LGR_API_MODE=standby` (`api/src/front/standby.ts`);
what it leaves out of the start is each `standby` in `unified.ts`; `LGR_API_MODE=serve`, or no word, is the start as
before. What it writes, and why the version before lives with it: [`docs/history/nodes.md`](../../../docs/history/nodes.md),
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

Told to serve (`POST /serve`, `front/standby.ts#serve`, B51 step 3) and the devices the server holds over TCP (step 4):
[`docs/history/nodes.md`](../../../docs/history/nodes.md), "An API told to serve".

- ⚠ **A marked step is finished only when an API carrying it begins to serve** (`finishedAt`, written after the word,
  `start.ts#finishMarkedSteps`, or by a normal run, whose API serves next). Any run takes a record with `ranFrom` and no
  `finishedAt` again from `ranFrom`, and none runs one with it. Never write the mark before the word: an API ended
  before it must leave the steps for the restart to fill what the version before wrote meanwhile.
- ⚠ **A standby's run takes the marked steps' own lock** (`__beside_lock__`), never the migrations' lock, which the
  version that serves takes at every start of its API. The lock is in `_migrations` while a run holds it, and after a
  run that was killed until its 10 minutes lapse: a version from before B51 lists it in `--status` meanwhile as a step
  it does not know (cosmetic: nothing reads it).
- ⚠ **A step is marked `BESIDE` only if every write path of the version before stamps the time field it reads by**
  with the time of the write, and no write of it outside a transaction lasts longer than `WRITE_LAG_MS` from its stamp
  to its commit. Its author checks each writer of the collection in the version before (a raw driver write stamps
  nothing; a `bulkWrite` stamps every document at its start), and reads by `ctx.sinceFilter(field)`, which catches an
  insert that stamped nothing by its `_id` only when that is an `ObjectId` built at the write (a string `_id` carries no
  time). An update that stamps nothing is caught by neither, and so is a write that carries an older stamp (a document
  replayed or replicated with the `updatedAt` or `_id` of where it was first written): such a collection is not marked.
- ⚠ **A standby's check fails on a declared index its serve would have to build**: one missing from a collection that
  holds documents, which no marked step built (`db/indexes/verify.ts#missingDeclaredIndexes`, the check's
  `indexes.missing`). The serve's `buildDeclaredIndexes` is bounded only by that check: over a shop's documents one
  build takes seconds to minutes, and the serve has 30 s (row 10). A new version's plain index on such a collection is
  built by a marked step, or that version is switched to by a restart (row 7). #1448: an index is there when ANY index
  has its key and every option that changes what it enforces (`declaredIndexThere`: `unique`, `sparse`,
  `partialFilterExpression`, `expireAfterSeconds`, a declared collation), never by the key alone (a key declared twice,
  plain and unique-partial, was there for both once one was) and never by its name (MongoDB refuses the same key and
  options under another name, error 85, and builds nothing). The serve reads it again itself (`indexCheck`, before
  `markLost`). A new option that changes what an index enforces joins `ENFORCING`.
- ⚠ **Only an index a build would make refuses** (#1448 mend 1, `declaredIndexGaps`): `wouldBuild`, not there and its
  name free, is what the standby's check and the serve refuse on. A `conflict`, its name held by an index of another key
  or other options (a TTL with another expiry, a unique index built plain), refuses nothing: `createIndex` fails at once
  and builds nothing, and a restart would find it the same. Mend 2: so is an index under ANOTHER name that is the
  declared one but for its `expireAfterSeconds` (another, or missing on one side; `differsOnlyInExpiry`): MongoDB 7.0
  calls it "an equivalent index" (error 85) and builds nothing. Any other option that differs (`unique`, `sparse`, a
  partial filter, a collation) makes a second index, which it builds: `wouldBuild`. A new option is put on one side or
  the other only after a probe of what MongoDB does with it (review 2 of #1450, `rv2-options`). It stays in the verification's `failures` (`conflict`, "needs
  an operator: drop it") and `conflicts`, beside `wouldBuild`, in `/status` and `GET /api/admin/nodes/health`.
- ⚠ **Nothing that writes, holds or opens runs before the serve's word, but what the serve itself needs**: no scheduler
  (no lease), no device opened, no bridge. A new part of the start that does goes after the word (`afterWord` in
  `unified.ts`), and the answer's `atWord` must stay `{ schedulers: 0, devicesOpen: 0 }`. A serve that is refused writes
  nothing of its own: the devices are marked lost (`markLost`) only after the marked steps' run found none waiting and
  the serve's own index check none missing. A new check that refuses goes before `markLost`.
- ⚠ **The rows of a process that is gone are freed before the word, or before the port of a start that is no standby opens, and
  only there** (FR-20.136, B50, `fiscal-server-holds.ts#devicesOfTheGoneAreLost`): no bridge reaches this API yet, so none can
  claim one meanwhile. In the serve it stands in `markLost`, after every check that may refuse it. Which process is gone is asked of the system (`holderIsGone`: this machine's, its number no process's), never
  taken from `isOurs`, which is true of the row of an API that still prints. The device is marked lost first, then its row
  goes, by its connection as it was read: the other way round, an API that ends in between leaves a sale that waits for nothing.
  A device its till was told to let go (`evict`) is not marked, nor one of an org whose home is elsewhere.
- ⚠ **A device the server held over TCP is opened again only from its mark** (`serverHeldAt`), and every path that ends
  the server's hold removes it: a start opens again only what a stop let go. A device that does not open keeps its mark
  and is never marked `error`. The open may come 20 s after the list was read: each device is read again once held
  (marked, active, over TCP, its org's home here, `reopenServerHeld`), and one changed meanwhile is let go (`gone`).
  The reopen checks more than the Connect route, which does not refuse an inactive device. #1448: the write that says
  it is `online` is made only if it is still all four (one write, `updateInOrg` with them as its filter); else what was
  opened is closed and let go (`gone`): another process's Disconnect or deactivation takes no turn here.
- ⚠ **What opens or closes the server's connection to a device takes the device's turn** (#1448,
  `deviceTurn(id, run, { printsNothing: true })`): a person's Connect and Disconnect, a deactivation (DELETE, and an
  edit that deactivates, moves off TCP or changes the manufacturer), and the reopen's read again, open and `online`
  write. So none lands between another's open and its write (a Disconnect that found nothing open yet, then wrote after
  the reopen's `online`, left a connection nothing said was open), and none inside a document printing. A
  `printsNothing` turn is refused by no till's update (#1287) and runs no opener (#1349); at the routes it waits 30 s
  behind a print, then 409 `device_busy`, nothing changed. A new path that opens or closes a device does the same.
- ⚠ **A holder of kind `server` in another process is the API before, waited for, never forgotten** (#1448): its
  device keeps its mark and is opened once that row goes, up to `SERVER_HOLDER_WAIT_MS` (1765 s: that API's stop waits
  up to 1710 s for a fiscal operation, its supervisor ends it 15 s later, its row lapses 20 s after that, and 20 s more
  for the stop being asked after this API's word). Past it, left to it with its mark. Another holder still there after
  the 20 s (`DEAD_MS`) is a person's: left to them, its mark removed. A stop of this process ends the wait (`stopping`).
  One whose process is known to be gone (`holderIsGone`: this machine's, its number no process's) is not waited for: its
  row is taken away. Never by `isOurs` alone there: an API that still prints would lose its printer.
  A person's Connect refused by a holder of kind `server` answers 409 and keeps the mark too (mend 1): removed, the
  reopen would find the device `gone` once that API let go.
- ⚠ **The supervisor asks the API before to stop no later than 20 s after this API's word** (mend 1). As built it stops it
  before the word (`handover.rs`). `SERVER_HOLDER_WAIT_MS` counts one `DEAD_MS` (20 s) for that ask: a supervisor
  that asks later leaves a device the API before still holds past the wait, left to it with its mark, and no printer
  opened until the next start or a person's Connect. A supervisor that needs longer raises the constant with it.

Known limits (the review of steps 3 and 4):
- A standby's run killed mid-step leaves `__beside_lock__` until its 10 minutes lapse. A normal run of that version with
  a marked step to run (the restart route, once the standby is ended) waits for it while it holds the migrations' lock,
  and a respawn of the API that serves, which takes that lock at every start, waits behind both.
- A normal run takes the migrations' lock, then the marked steps'. Waiting for a live standby's run, it holds the first
  for up to 15 minutes: never start a version normally while its own standby runs.
- An API before whose presence row lapsed while it still ran (stalled past 20 s), and whose next heartbeat finds the row
  taken, removes the mark itself (its `heartbeatServerHolds`): before the reopen's `online` write, the reopen closes what
  it opened (`gone`); after it, the device stays open but unmarked, and the next start does not open it again. Either
  way it waits for a person's Connect, as before B51.
- ⚠ **Never spawn while a file on a backup folder is open with bytes unwritten** (#1883): a started process closes its copies of the API's open
  files before it runs. On a share that is gone that close never ends, and the API waits for the start: nobody is answered again, and what is left
  holds its port. Nobody who spawns can know it, so the copy keeps the rule: it never waits for the folder with a file open for writing
  (`backup-destinations.service.ts#copyInPieces`, `unit/backup-copy.test.ts`). A close waits after its descriptor is gone.
- A Disconnect or a deactivation behind a document printing waits for it (the turn, 30 s at the route): a print that
  hangs on a dead printer is no longer cut by a Disconnect; it ends at its own command's timeout, and the Disconnect
  answers 409 meanwhile.

## The supervisor's side of a standby (B52, `packages/server/src/standby.rs`)

Nothing asks for it yet: `Supervisor::stand_by` and `Supervisor::hand_over` (`handover.rs`) are for the helper (B53).

- ⚠ **What starts the API before again is a value, `Halted`, and it goes with the new API's process** (`Taken::hold_back`): let go
  before that process is gone, two serve; kept past it, nobody does. Never hand it on another way, nor forget it.
- ⚠ **The hold ends by `handover.rs#Hold`'s drop**, never by a call on the good way alone: a way out that forgets it holds every
  till's request to its ten seconds, for good.
- ⚠ **A drain ends on two empty answers in a row**, each asked anew, with the ingresses' count at zero and `paused` true. A failed
  or late ask is no empty answer.
- ⚠ **The API before is stopped in a handover by `POST /stop?onlyIfIdle=1`**, whose look and stop stand in one turn of its loop
  (`control-socket.ts`): an `await` put between them lets a print begin that the stop's short grace would cut.
- ⚠ **The 5 s are a handover's grace only until fiscal work is seen** (`child.rs#StopGrace::in_a_handover`): from then on the API's
  own, as at any stop. A receipt cut in two is worse than a shop that waits. An answer of `/fiscal` that does not come or does not
  say gives the API's own grace once, 40 s for the whole stop, the wait after the signal with it: an API that hangs never says, and
  only one that said "fiscal" is waited for longer. The end of a new API that was told to serve goes by the same.
- ⚠ **How a handover ended is judged by who serves** (`serving.rs`, the status's `apiVersion`), never by an answer that was lost. A
  stop of the server never cuts a switch that has begun (`handover.rs#stops`).
- ⚠ **A phase added to a move goes into `moves-in-work.ts`**, in one of its two lists: one in neither would let a handover stop the
  API in the middle of a copy, which is a move failed for good.
- ⚠ **What an API ended hard leaves behind is taken over only by its name** (`instance.rs`, `dead-holders.ts`): drawn at each start,
  carried by its leases and its database connections, and said to the next API once its exit was read. Never by a process number,
  which comes again, never on global, and never while the database still shows a connection of that name: a write of a
  process that is gone can land seconds later. A new client of the database in the API takes `appNameOf` too, or its writes are
  not seen by that look. The look covers the database only: what the process had sent to another server goes on. A write
  still at work has 1 s to land (it may be a sale's `printed`), then it is ended; a transaction left open is ended
  (`killSessions`) once none of its connections is there. 2 s in all, and 1 s for the write of the leases.
- ⚠ **An API that ended by itself within 10 min of its start is not named** (`instance.rs#SOON`): a job that ends its own API
  would get its lease back at each start and end the next one too, and the shop sold for seconds at a time. Its leases
  lapse. One the supervisor ended or asked to stop is always named.
- ⚠ **After a power cut the names come from a file** (`data/state/apis`, `instance.rs#known_from`): those gone before, and one
  that ran once it had run 10 min, by the same guard. Read only after this supervisor's own `mongod`, started on a free
  port, has answered: no connection of before outlives that. Never with a database that is not its own.
- ⚠ **What an API writes of an owed Z it tried to print names that try** (`owed-z.ts#onTheTryOf`): a late "did not
  print" of one that is gone would clear the newer try's record, and the next look would print a second Z. Only "it
  printed" is written whatever the try. ⚠ A try is known by its time AND its id (`zOwed.attemptedAt`, `attemptId`), never the
  id alone: a version before the id records and clears the time only, and leaves another try's id on the row.
- ⚠ **The till's 2 minutes to come back count from the word to serve** (`front/standby.ts#servedForMs`), never from
  `process.uptime()`: a standby may have waited longer than that. A new grace after a start asks the same.
- ⚠ **On a master a presence row of another process is one that is gone** (`fiscal-presence.service.ts#isOurs`): ask it, never compare
  `POD_ID` or an address yourself. The API after a handover has another port, so a sale was sent to the dead one's and got a 501.
  ⚠ But `getFiscalContext` refuses on ANY live row: "ours" there reads as "no device", and the sale is finished without its receipt.
- ⚠ **The update state is the helper's to write**: the handover reads the attempt's mark, which stands until the helper has moved
  the pointer.

- ⚠ **Which API serves has one owner, `serving.rs#Serving`, read at each use**: its version, its front, whether its
  start held the contract steps. Keep no copy of its port, socket, secret or version past one use, and never judge an API
  by `running_version(&paths)`, the supervisor's own: after a handover the copy names an API that has ended. Only three
  rules are the supervisor's own version's: its home, the raise of its `mongod`'s data (`fcv.rs`) and its unit's stop
  limit (`stop_limit.rs`).
- ⚠ **The API changes only through `Supervisor::switch_to`**, which gives the process and its spec to the keeper of the
  one before: a second keeper beside it would start the version before again beside the new one. What changes with it is
  done by the keeper (`Adopted::take_over`), never before the keeper has it: a switch that fails changes nothing.
- ⚠ **Every start of a version handed over to holds its contract steps until that version is settled**
  (`migration_hold.rs#hold_until_settled`, one rule for the switch and a reload in place): never by the attempt's mark
  alone, which may be gone, or say that the version failed, while its API still serves.

- ⚠ **The API's port is its own, and is looked at before each start** (#1642, `supervisor.rs#take_a_free_port`): Elysia shares a port
  unless told `reusePort: false`, and two servers on one then both start and split its requests, on Linux and Windows. An API that finds
  its port taken exits 1; its keeper picks another one, with another secret, and says it to who serves and to the ingresses' way. So `main.rs` says both before `sup.add(api)`.
  The look binds and never listens (a waiting request would get in), and "permission denied" is a taken port on Windows.
- ⚠ **A standby is never in the supervisor's list of children**: `keep` starts again what exits and counts its exits
  against the version that serves. Every way out of `standby.rs#tend` but a taken one ends the process first; a new way
  out does the same, or a second API is left running with its memory and its port.
- ⚠ **Its control socket opens before the database** (`unified.ts`, `startingHandlers`), and only a standby's does. What
  it answers there reads memory only. A new handler that needs the database goes in the full ones, put over these in the
  same object; `/serve` stays refused (`standby_starting`) until they are.
- ⚠ **In doubt the attempt is at fault, never the version** (`standby.rs#Fault`): a version on the failed list is never
  tried again by itself. Only a standby that says it is another version is the version's fault, and the API only repeats
  what it was told: `Plan::spec` refuses a home whose version cannot be read, which would tell it the supervisor's own.
- ⚠ **A version is started as a standby only when its `HOME.json` says `apiKnowsStandby: true`** (`Plan::prepare`): one
  that knows none builds its indexes and migrates before anything can be asked of it. Every build says it
  since 2026-12-24 (`scripts/assemble-server-home.ts`). And only when that version's `oldestSupervisor` is no newer than the
  supervisor that runs, and this one's `oldestApi` no newer than that version; a line that is missing is a no
  (`install.rs#ReleaseLines::unknown_to`, the helper's rule too: [`switch-by-handover.md`](switch-by-handover.md)). `apiKnowsStandby` is never true without `packages/tests/src/two-real` green, two real APIs
  under the real supervisor (`LGR_TWO_REAL=1`). It lets a helper ask; none does yet (B53).
- ⚠ **What is kept of a standby that serves is `Taken::spec_to_keep`**, asked once the switch is recorded, never the spec
  it was started by: its `LGR_API_MODE=standby` would bring the only API back from its first crash as a standby.
- ⚠ **`steps` is said only while a marked step runs** (`migrations/runner.ts#RunOptions.markedStep`): never while the
  records are read or the lock is waited for, whose time counts in the three minutes.
- ⚠ **Nothing looks at a proven standby again**, so the serve asks the database first, and once more right before its
  word (`front/standby.ts#databaseAnswers`, 5 s): the checks between go on past one that went away.
- ⚠ **A supervisor that is killed takes the standby with it as it takes the API**: by the job on Windows, by the
  service's cgroup on Linux (`KillMode=mixed`). Never start one outside `child.rs#spawn`.
