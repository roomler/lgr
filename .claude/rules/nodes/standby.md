---
paths:
  - "packages/api/src/front/standby.ts"
  - "packages/api/src/unified.ts"
  - "packages/migrations/src/{runner,registry,start,types}.ts"
  - "packages/db/src/connection.ts"
  - "packages/db/src/indexes/verify.ts"
  - "packages/api/src/websocket/fiscal-server-holds.ts"
  - "packages/api/src/controllers/fiscal-device.controller.ts"
  - "packages/tests/src/integration/{standby-start,migrations-standby,fiscal-server-held}.flow.test.ts"
  - "packages/tests/src/unit/migration-kinds.test.ts"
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
  built by a marked step, or that version is switched to by a restart (row 7).
- ⚠ **Nothing that writes, holds or opens runs before the serve's word, but what the serve itself needs**: no scheduler
  (no lease), no device opened, no bridge. A new part of the start that does goes after the word (`afterWord` in
  `unified.ts`), and the answer's `atWord` must stay `{ schedulers: 0, devicesOpen: 0 }`. A serve that is refused writes
  nothing of its own: the devices are marked lost (`markLost`) only after the marked steps' run found none waiting.
- ⚠ **A device the server held over TCP is opened again only from its mark** (`serverHeldAt`), and every path that ends
  the server's hold removes it: a start opens again only what a stop let go. A device that does not open keeps its mark
  and is never marked `error`. The open may come 20 s after the list was read: each device is read again once held
  (marked, active, over TCP, its org's home here, `reopenServerHeld`), and one changed meanwhile is let go (`gone`).
  The reopen checks more than the Connect route, which does not refuse an inactive device.

Known limits (the review of steps 3 and 4):
- A standby's run killed mid-step leaves `__beside_lock__` until its 10 minutes lapse. A normal run of that version with
  a marked step to run (the restart route, once the standby is ended) waits for it while it holds the migrations' lock,
  and a respawn of the API that serves, which takes that lock at every start, waits behind both.
- A normal run takes the migrations' lock, then the marked steps'. Waiting for a live standby's run, it holds the first
  for up to 15 minutes: never start a version normally while its own standby runs.
- A device another SERVER process holds (a live row `kind: 'server'`, the API before not yet let go) after the 20 s is
  read as another's: its mark is removed, and when that process lets it go nobody opens it again until a person's
  Connect.
