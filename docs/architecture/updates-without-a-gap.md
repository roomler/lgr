# Updates without a gap

How a shop's own server (a master) takes an update with no gap that anyone selling sees, and how
it goes back. This page is a design: a sentence that names a file says what is built, and
everything else is what the blocks at the end of the page build. The update as built is in
[Server updates](nodes.md#server-updates-fr-2020).

## What an update costs today

A master's update is decided by its supervisor (when) and made by its update helper (what):
`packages/server/src/updates.rs`, `packages/server/src/helper.rs`. The order of a switch is
`helper.rs#switch_to_offered`. The bundle is verified and unpacked beside the version that runs.
The version is planned, judged against the database, and the gate is asked. The version that runs
takes a backup. The state on disk and the gate are checked once more, and the attempt is written
to the update state. Then the service is stopped, the pointers are moved, and the service is
started. The backup is taken while the version before still serves, so it is no part of the gap,
however long it takes.

The gap is the stop, the pointers and the start. The stop takes the whole service down, the last
started first (`packages/server/src/supervisor.rs#shutdown`): the API, which waits up to 25 seconds
for a receipt that is printing (`packages/api/src/front/graceful-stop.ts`), then `mongod`, then the
supervisor, and with it the socket the shop's network reaches. The start brings up the new
supervisor, `mongod`, and the API, which runs its migrations before it listens. Nothing answers the
shop in between. The gate puts that where no one sells (`updates.rs#gate`): inside the maintenance
window, 22:00 to 06:00 by default, with no till session open and no fiscal command in flight. So a
shop that closes at night loses nothing it notices. A shop that is open at night, or leaves a till
session open, is never updated by itself: after seven windows the master raises an alarm, and
nothing is forced. The way back is the same switch in reverse (`helper.rs#go_back`), made by the
helper inside its watch. Once the new version has run cleanly for five minutes it is confirmed, and
from then on nothing goes back.

The numbers, each from a run on real machines:

| Lane | Machine | Longest stretch with no answer | Requests that failed |
|---|---|---|---|
| update | Ubuntu | TBD (probe: update, Ubuntu, longest gap) | TBD (probe: update, Ubuntu, failed requests) |
| update | Windows 11 | TBD (probe: update, Windows 11, longest gap) | TBD (probe: update, Windows 11, failed requests) |
| way back | Ubuntu | TBD (probe: rollback, Ubuntu, longest gap) | TBD (probe: rollback, Ubuntu, failed requests) |
| way back | Windows 11 | TBD (probe: rollback, Windows 11, longest gap) | TBD (probe: rollback, Windows 11, failed requests) |
| restart | Ubuntu | TBD (probe: restart, Ubuntu, longest gap) | TBD (probe: restart, Ubuntu, failed requests) |
| restart | Windows 11 | TBD (probe: restart, Windows 11, longest gap) | TBD (probe: restart, Windows 11, failed requests) |

Where the time of an update goes, by the steps of the switch:

| Step | Ubuntu | Windows 11 |
|---|---|---|
| the backup (before the gap) | TBD (probe: update, Ubuntu, the backup) | TBD (probe: update, Windows 11, the backup) |
| the stop | TBD (probe: update, Ubuntu, the stop) | TBD (probe: update, Windows 11, the stop) |
| the pointer | TBD (probe: update, Ubuntu, the pointer) | TBD (probe: update, Windows 11, the pointer) |
| the start | TBD (probe: update, Ubuntu, the start) | TBD (probe: update, Windows 11, the start) |
| `mongod` | TBD (probe: update, Ubuntu, mongod) | TBD (probe: update, Windows 11, mongod) |
| the migrations | TBD (probe: update, Ubuntu, the migrations) | TBD (probe: update, Windows 11, the migrations) |
| the confirmation | TBD (probe: update, Ubuntu, the confirmation) | TBD (probe: update, Windows 11, the confirmation) |

Three things the code says that the numbers above do not show:
- **The ingress holds nothing.** While the API is away under a supervisor that runs, every request
  is answered 502 at once (`packages/server/src/ingress.rs#forward`).
- **The watch counts the service, never the API.** Its crash loop is three restarts of the service
  in ten minutes (`helper.rs`, `Watch::step`). An API that exits again and again under a supervisor
  that stays up is started again by the supervisor (`supervisor.rs#keep`) and moves no count. By the
  code it is gone back from only when twenty minutes have passed with nothing clean:
  TBD (probe: rollback, the API alone killed, time until back).
- **The way back lasts five minutes.** The contract steps of the migrations run within seconds of
  the confirmation (`packages/server/src/migration_hold.rs`), and no command goes back after it: a
  version that is not newer is refused (`packages/server/src/install.rs#plan`).

## The master's update with no gap

The supervisor holds the socket the shop's network reaches, and it reaches the API over a new
loopback connection for every request (`ingress.rs#forward`). So the API can change under it. The
update starts the new version's API beside the one that runs, proves it there, and then changes
where the ingress sends. The supervisor does not restart for that, and `mongod` does not stop. What
does need the service restarted waits for a moment when no one sells.

The words used below:
- **The version before**: the version that runs when an update begins.
- **Standby**: an API that runs and serves nothing. It answers its supervisor only.
- **The handover**: the moment the ingress stops sending to one API and sends to another.
- **The hold**: for the seconds of a handover the ingress keeps new requests and forwards none.
- **The restart that follows**: the one restart of the service that brings the new version's
  supervisor, taken when no one sells.
- **Confirmed** and **settled**: two moments, where today there is one. Confirmed, the version is
  what the machine starts and goes back to by itself. Settled, the version before is let go.

### The handover, step by step

| # | Who | What | What the shop has |
|---|---|---|---|
| 1 | the helper | Downloads, verifies, unpacks, plans, judges against the database, asks the gate, has the backup taken, checks the state again. All as built. | the version before |
| 2 | the helper | Decides the kind of switch, a handover or a restart, from the bundle's own signed `HOME.json` and from what the supervisor says of itself. Writes the version it prepares into the update state. | the version before |
| 3 | the supervisor that runs | Starts the new version's API in standby, as a second child, from the directory the helper made. It gets a loopback port, a control socket and a front secret of its own, and is told to hold the contract steps. | the version before, and one more process |
| 4 | the new API | Connects to the database. Runs the steps marked as safe beside the version before, and no other. Builds no index by itself, starts no scheduler, takes no lease, opens no fiscal device, accepts no fiscal bridge. Reads through its own models and says what it found. | the version before |
| 5 | the supervisor | The proof. The new API's status says standby, the version expected, a check of itself that passed, and no step waiting that is not marked. Its health page and the web app's first page are asked on loopback, through the code the ingress forwards with. Three minutes at most. | the version before. A version that fails here was never seen by the shop. |
| 6 | the helper | Under the update lock: the state, the plan and the gate once more. Marks the attempt, before it is made as today, and asks the supervisor to hand over. | the version before |
| 7 | the supervisor | The hold begins on every ingress: the shop's network, an org's address through the cloud, the console. | new requests wait |
| 8 | the supervisor | The drain. It asks the API that runs, every 100 ms, until that API has no request and no fiscal command in flight. Five seconds at most: past that the handover is called off, the held requests go to the API that runs, and nothing was stopped. | requests in flight get their answers |
| 9 | the API that runs | Its stop, as built, with nothing left in flight: the schedulers halt and give their leases back, the replication capture gives its lease back, the fiscal bridges close with 1012, the devices are let go, the process ends. | new requests wait |
| 10 | the new API | Told to serve. It applies its marked steps once more, takes the leases, starts its schedulers, accepts bridges, and says that it serves. | new requests wait |
| 11 | the supervisor | Sends every ingress, and its own calls to the API, to the new one. The hold ends. | answers again, from the new version |
| 12 | the helper | Moves the service's pointer to the new version with nothing stopped, and the watch begins. | the new version |

The hold is steps 7 to 11. Its budget is ten seconds, and a request still held when the budget ends
is answered 503 with `Retry-After`. What it takes on a real machine:
TBD (lane: handover, Ubuntu, the hold), TBD (lane: handover, Windows 11, the hold).

**What keeps the listening socket** is that its owner never ends. The supervisor binds the shop's
port and speaks TLS on the master's own certificate (`ingress.rs#serve_tls`), and no step above
restarts it. A till's connection to the master is a connection to the supervisor: it stays open
through the handover, and the next request on it goes to the new API. **What holds new requests**
is the ingress's own forwarding: where it opens its loopback connection today, it first waits while
a hold is on. Both are plain code in one process, the same on Ubuntu and on Windows. No socket and
no descriptor passes between two processes on either.

**Who decides what runs** does not change. The supervisor starts in standby only the version the
helper's state names, from the directory only the helper writes. What it is asked over its pipe
decides when and how, never which version.

**What a version must carry** to be handed over to, in its signed `HOME.json`:
- that its API knows standby;
- the oldest supervisor its API runs under. The supervisor that hands over is the version before's,
  as the helper is the last known good version's, so the new API gets the environment an older
  supervisor builds.

A bundle that says neither is switched to by a restart, as today. So is the first version that
carries the handover: the supervisor that runs before it cannot make one.

**Turned down:**
- **Passing the listening socket from the old service's process to the new one.** On Linux the
  service manager can keep a socket across a restart, or one process can send it to another. On
  Windows a service is one process: the old and the new are never both alive to pass it. And a
  restart of the supervisor ends its children on both systems (`packages/server/src/child.rs`), so
  `mongod` stops and starts and the gap stays. It would turn refusals into waits, on one system.
- **Two whole servers side by side**, each with its supervisor and its database. Twice the memory
  for as long as both run, and two databases on one disk: not on a machine with 4 GB.
- **One port shared by two processes.** Linux only, and a connection that waits at the one that
  closes is reset.
- **A small front process that never updates and holds the socket and the certificate.** A third
  service to install and sign. It would hold the part that most needs updates: the TLS, the CA and
  its rotation.
- **The operating system's own HTTP listener on Windows.** It keeps a port across a process's
  restart, and takes the certificate and the pinning out of the supervisor's hands.
- **Both versions serving at once**, the old one what it has and the new one what arrives. No hold
  at all, and both then write for seconds. Every migration and every shape would have to be safe
  both ways at the same moment, to save a wait of a second or two.

### What happens to what is under way

| What | What the till sees | Why nothing is booked twice |
|---|---|---|
| A request being served when the hold begins | Its answer, as on any day. | It ends on the API it began on. The drain waits until that API's own count of requests in flight is zero (`pendingRequests`, `packages/api/src/unified.ts`). If the request outlasts the drain, the handover is called off, never the request. |
| A request that arrives during the hold | One slower answer, by the seconds of the hold. | It was never sent to the API that stops. It runs once, on the new one. |
| A request still held when the hold's budget ends | 503 with `Retry-After`. The page asks again, or the person does. | It never ran. A write that is repeated carries the `Idempotency-Key` of its attempt. The key lives on the document the request makes, unique in its org, and the same key with the same body is answered with what the first one did (`packages/services/src/biz/hot-path-key.ts`, `packages/db/src/indexes/guard-indexes.ts`). |
| A fiscal bridge, the WebSocket of a till's device | The device shows as away for the seconds of the hold. | The API that stops closes it with 1012 only once nothing fiscal is in flight, and frees the device's presence row first (`packages/api/src/websocket/fiscal-bridge.ts#closeAllBridges`). The till connects again through the ingress, and that lands on the new API. |
| Any other WebSocket | It closes and connects again. | It is a pipe through the ingress to one API (`ingress.rs#forward`) and ends with that API. It books nothing. |
| A fiscal command in flight | The receipt prints to its end. | The next paragraph. |
| A till's open receipt | Nothing. | The paragraph after it. |
| A person signed in | Nothing. | The supervisor gives the new API the keys it gave the old one (it builds that environment, `packages/server/src/config.rs`), so a session made under one is read by the other. The handover's lane signs in before and sells after. |

**A fiscal command in flight is never cut**, by four things in a row:
1. A handover begins only when the API that runs says none is in flight (the gate, at step 6).
2. During the hold no new request reaches that API, so only what is inside it already can begin a
   receipt. A whole receipt, from its first command to its last, is one counted operation
   (`packages/fiscal/src/in-flight.ts#fiscalOperation`): the count cannot fall to zero between
   "open" and "close".
3. The drain waits for the count to be zero. A receipt that outlasts it calls the handover off. That
   is the difference from the stop as built, which goes on when its wait of 25 seconds runs out
   (`graceful-stop.ts`).
4. The API's own stop then halts its schedulers and waits once more before it closes a bridge or
   lets a device go.

**A till's open receipt** is a sale being rung up and not yet paid. The design needs it to be in the
till's page or in the database, and in no API's memory. A till session is a document
(`POSSession`), and the sale and the close are requests that carry a key
(`packages/web/src/modules/invoicing/api/pos.ts`). The handover's lane proves the rest: a receipt
half entered before a handover is paid after it, once, with one fiscal receipt.

### The database across the handover

For the time of a standby two versions of the API are connected to one `mongod`. Only one of them
ever serves.

A migration's step is of one of three kinds:

| Kind | Where it is named | When it runs | Why |
|---|---|---|---|
| marked as safe beside the version before | a list in `packages/migrations/src/registry.ts`, beside `CONTRACT` (new) | in standby, and once more when the new API begins to serve | It adds and never changes: a field, a collection, a plain index, a fill that can be applied again. The second run takes what the version before wrote in the old shape meanwhile. A failed version's steps are applied again the same way today (`packages/migrations/src/start.ts`). |
| contract | `CONTRACT`, as built | when the version is settled (today: confirmed) | It removes what the version before reads. |
| any other | nowhere: it is the default | never in a handover | Below. |

**A handover runs no step that is not marked.** One step that waits and is not marked makes the
update a restart at the quiet gate, where it runs as today: with the version before stopped, right
after the backup, with no till open. Two reasons:
- Such a step may change what the data means. The one built so far rewrote line totals, and the
  version before would misread them for as long as it still served.
- In a shop that trades, sales are booked between the backup and the handover. A backup that old
  cannot be restored without losing them. So nothing may run in a handover that a failure would
  need the backup to undo.

Every step built so far is unmarked. A new step says its kind when it is written, and a test fails
one that says none.

**The compatibility version** of the database
([nodes.md](nodes.md#the-databases-compatibility-version-plan-step-p1-2)) is not touched by a
handover. `mongod` does not stop, so nothing is judged that step 1 did not judge, and nothing is
raised. A bundle that carries another `mongod` is switched to by a restart.

**The indexes.** The API builds what its schemas declare when it connects and never drops one
(`packages/db/src/indexes/verify.ts`); a drop is a migration, and a contract step. In standby the
new API builds none by itself: `packages/db/src/connection.ts` has that way of connecting already.
A plain index is built by a marked step. A unique index binds the version before as well: once it
is built, a write of the version before that breaks it fails, during standby and after a way back.
So a new unique index waits for settled, like a contract step, unless the version before already
keeps the same rule and the step says so.

What a new version may do, and when:

| When | It may |
|---|---|
| in standby | read; run its marked steps; build plain indexes |
| as it begins to serve | run its marked steps once more; take the leases, the devices and the bridges |
| serving, not yet settled | write only what the version it came from reads (the shape rule, under the way back) |
| settled | run its contract steps; build a unique index the version before could break; have the compatibility version raised; write what the version before cannot read |

### What still needs the whole service restarted

| What | Why | How often |
|---|---|---|
| The supervisor's own program | It holds the socket, a service is one process, and its children end with it. | once for each update, at the quiet gate |
| Another `mongod` | The database stops and starts. | when a release pins another one |
| A step that is not marked | Above. | when a release has one |
| An API that needs a newer supervisor than the one that runs | The supervisor that runs cannot build its environment. | when a release says so |
| The first version that carries the handover | Nothing that runs can hand over to it. | once |
| Not enough memory for two APIs | Below. | on the smallest machines |
| A package installed by hand, and `update apply` on a server that is stopped | They keep their behaviour. | when a person chooses it |

**The restart that follows.** After a handover the API is the new version's and the supervisor
still the version before's. The pointer names the new version already, so any start of the service
runs all of it: a reboot, a person's restart. The helper asks for that start itself at the first
quiet gate, which is today's gate, with no till open. It takes a backup first, as it does today for
a switch whose restart was lost (`helper.rs#restart_lost`), restarts the service, and watches it as
today. The same restart serves the night's restart for replaced libraries
(`packages/server/src/night_restart.rs`).

It is short because nothing else is in it: the version is on disk and proven, its marked steps have
run, the backup is before it. What it costs is the restart's own number:
TBD (probe: restart, Ubuntu, longest gap), TBD (probe: restart, Windows 11, longest gap). It is
rare in the sense that counts: no one selling meets it. A shop that closes has it at night. A shop
that never closes has the new API by the handover, and its new supervisor by a restart a person
chooses; the master says each day that it waits, with the alarm after seven windows as built. Until
that restart the supervisor goes on handing over newer APIs, for as long as each says it runs under
that supervisor.

A release that pins another `mongod`, or whose API needs a new supervisor, takes today's gap at the
quiet gate. Two rules keep those rare. A release pins another `mongod` only when it must. And what
an API asks of its supervisor, its environment and its control socket, grows by adding, so an older
supervisor still starts a newer API.

**Not in this design:** keeping the socket across the restart that follows. On Linux the service
manager could hold it, and a till's request would wait for the restart where it now fails. It helps
one system, one kind of restart, and only a shop that never closes. It is worth a block if the
restart's measured gap says so.

### The gate

**Today's gate**, in the order `updates.rs#gate` asks:
1. automatic updates are on;
2. the clock is inside the maintenance window;
3. the LAN's addresses have not changed for ten minutes;
4. the API can say how many till sessions are open, and says none. A session counts while it is
   `open` or `closing_control` (`packages/api/src/unified.ts`);
5. the API can say how many fiscal commands are in flight, and says none.

An API that cannot say is a busy till. The night's restart for libraries asks 4 and 5 the same way
(`night_restart.rs#decide`).

After this design there are two gates:
- **The handover's**: automatic updates on, inside the window, the network settled, memory for a
  second API (below), and no fiscal command in flight at that moment. It does not ask for closed
  tills. A till session is a document. The handover stops no till's page and loses none of its
  requests.
- **The restart's**: today's, unchanged. No till session open, no fiscal command in flight.

So the gate of a handover can ask only for no fiscal command in flight, beside the window and the
settled network, and a shop open at night takes the new API in its window. The window stays,
because a version with a fault shows it to whoever is selling: at night that is the fewest people,
and the watch is over by morning. Which hours a shop open at night gives is the owner's question
below.

FR-20.20 says an update installs "never while a POS session is open", and that a switch is "a
pointer change and a service restart". A handover keeps both for the restart and changes both for
the API. That is a new requirement beside FR-20.20, never a new text of it.

### Memory and disk on the smallest machine

**Memory.** From the start of a standby to the end of the API that stops, the machine runs one more
API: for the proof and the drain that is tens of seconds, and with a long marked step it is
minutes. `mongod` and its cache stay one (half a gigabyte of cache on a machine under 8 GB,
`packages/server/src/mongod.rs`), and nothing is copied.
- Before it starts a standby, the supervisor asks the system how much memory is free. With less
  than one and a half times what the API that runs uses, there is no handover: the update waits for
  the quiet gate and restarts, and there are never two APIs at once. The status says so.
- A standby that is not proven in three minutes, its marked steps aside, is stopped.
- The API that stops is not kept in standby afterwards (see the way back).
- What the second API costs on a machine with 4 GB:
  TBD (lane: handover, 4 GB, Ubuntu, memory at the peak),
  TBD (lane: handover, 4 GB, Windows 11, memory at the peak).

**Disk.** The versions on disk are those kept today: the one that runs, the last known good, the
one before it, and during a watch the attempt's two (`install.rs#keep`). The design adds none.
Holding the contract steps for longer keeps what they would remove for those days. What one version
takes on disk: TBD (lane: handover, a version on disk).

## The master's way back

### Inside the watch

**As built**, the helper looks once a second at the service and at the supervisor's status
(`helper.rs#watch`). The defaults are in `helper.rs` (`Tuning`): the version is confirmed after 5
clean minutes, with the supervisor up and the API serving that long. It is gone back from on 3
restarts of the service in 10 minutes, on 3 minutes with the service not running, or with nothing
clean by 20 minutes. `update/helper.json` tunes them, never below a floor.

After a handover the watch has two parts.

**The first part: the supervisor watches the API it handed over to.** It is the version before's
supervisor, so it is known good. It holds the child and the ingress, so it sees at once what the
helper sees after minutes:
- each exit of the API (`supervisor.rs#keep`);
- whether the API says that it serves, asked each second on its control socket;
- every answer that passes the ingress.

The rules keep their numbers and change what they count:

| Rule | As built, it counts | After a handover, it counts |
|---|---|---|
| 3 in 10 minutes | restarts of the service | exits of the new API. FR-20.20's own words are "3 crashes in 10 min". |
| 3 minutes | the service not running | the new API not serving |
| 20 minutes | nothing clean | the same |
| 5 clean minutes | the supervisor up and the API serving | the new API serving since the handover, with no exit |

The supervisor also counts the 5xx answers the ingress passed since the handover, beside the hour
before it. The status and the cloud's page of the node show both. That count is for people, and no
rule goes back on it: one broken report asked again and again would throw out a good version.

The verdict is the supervisor's and the way back is the helper's, as every change of the update
state is. The supervisor says in its status that the watch failed and wakes the helper, the one
thing the service account may start. The helper records the failure first, as today, and asks for
the handover in reverse. If the supervisor does not answer, or the handover in reverse fails, the
helper goes back as built: stop, pointers, start.

While the API is away between two of its starts, the ingress holds up to its budget where it now
answers 502 at once. It is the handover's hold, used for every restart of the API under a
supervisor that runs.

**The second part: the restart that follows is watched as built**, by the helper, with today's
rules and today's way back, at an hour when no one sells. The version is confirmed when this part
has passed too: five clean minutes of the whole new version. A supervisor that cannot start on
that machine is then still an update that failed, and is gone back from by itself.

**What stays warm of the version before, and what does not.**
- It keeps its files, on disk and in the system's cache; the database, which never stopped; and
  for the first part its supervisor, which never stopped either.
- It does not keep its API as a process. That would cost its memory for the 5 to 20 minutes of the
  watch, on a machine with 4 GB. An API kept aside must hold nothing, no lease, no device, no
  bridge and no scheduler, so going back to it still starts all of those: what it saves is the
  start of one process and its connection to the database. And it is one more state that every
  version must get right.
- If the API's start proves long on the smallest machine (the start, in the table at the top), a
  later block may keep it in standby for the first five minutes where the memory is there.

**What back costs:**

| When | What is wrong | Back is | The shop loses |
|---|---|---|---|
| before the handover | The standby does not start, fails its proof, or has a step that is not marked. | The standby is stopped. | nothing |
| after the handover, the new API alive | The watch fails, or a person asks. | The handover in reverse: the version before's API in standby, its proof, the hold. | the hold: TBD (lane: way back, the hold) |
| after the handover, the new API dead | It exited 3 times in 10 minutes. | The version before's API is started behind the hold. | three restarts of the API, then one start: TBD (lane: way back, the API dead) |
| after the restart that follows | The service fails its watch. | As built: stop, pointers, start. | TBD (probe: rollback, Ubuntu, longest gap), TBD (probe: rollback, Windows 11, longest gap), at the quiet gate |

### After the confirmation

**As built**, within seconds of the confirmation the supervisor asks the API to run the contract
steps (`migration_hold.rs#release_when_confirmed`). Five clean minutes later it raises the
database's compatibility version, when the binaries are of a newer release
([nodes.md](nodes.md#the-databases-compatibility-version-plan-step-p1-2)). After the first, the
version before may not read the data. After the second, its `mongod` does not open it. A fault that
shows in the morning's trade meets a version that cannot be left.

The design makes two moments of that one.
- **Confirmed**, as today: the watch has passed. The version is the last known good: what the
  machine starts, what a later update goes back to, and whose helper runs. The version before stays
  on disk as the one before it (`install.rs#confirmed`).
- **Settled**: once the version has run on seven days after the confirmation, or sooner on a
  person's word. Until then the way back is open. A day is counted once, by its date on the
  machine's clock, as the windows kept by open tills are counted today (`updates.rs`).

While the way back is open:
- the contract steps stay held. The supervisor tells every start of the API to hold while the
  version is not settled, where it now says so only while the version is watched
  (`migration_hold.rs#decide`);
- the compatibility version is not raised: `packages/server/src/fcv.rs` waits for settled where it
  now waits for confirmed;
- a new unique index waits (above);
- the version before stays on disk, whole, and can be started;
- no newer version is switched to: two versions are kept, and it would take the place of the
  version before. The update's line says that it waits, and until when.

**What ends it:**
- the seventh day counted. The supervisor wakes the helper, which writes the version as settled;
- a person, sooner: `lgr-server update settle` at the server, or the same on the cloud's page of
  the node. That is how an urgent fix reaches a shop inside its seven days: the node is settled,
  and the fix installs at the next gate;
- never a newer offer by itself. And a clock that jumps adds one day at most.

**What seven days cost:**
- a shop takes at most one update in seven days, unless a person settles it;
- what the contract steps would remove stays that long: fields, collections and indexes nobody
  reads, on disk, and in every write that keeps such an index;
- a newer database release is used seven days later;
- a release must keep the shape rule (below) through seven days of trade, where five minutes do
  today.

How many days is the owner's to rule (below).

### Who asks for the way back, and where

Inside the watch nobody asks: the supervisor and the helper go back by themselves. After it a
person does. There are three doors and one act. The act is the helper's, as root or SYSTEM, which
alone writes the update state and moves the pointers.

| Door | Who | What it needs |
|---|---|---|
| At the server: `lgr-server update back` | an administrator of the machine | Nothing. It works with the API, the LAN and the internet down. |
| In the shop: the server's status page | an admin of an org written on that server | The API that runs, serving that page. That is the usual case when the fault is in the trade. |
| On the cloud's page of the node | the org's admin, or a sys-admin | The server's link to the cloud. |

Every step of the way back itself works with the internet down. Only the third door needs it.

Each door first says what going back will do, and asks for a yes: from which version to which, how
long since the confirmation, that nothing is restored and nothing written since is lost; or that it
cannot be done, and why. The person gives a reason. The status, the audit log and the cloud's page
keep who, when and why.

The page and the cloud reach the helper through the service: the API says in its status that the
way back was asked, the cloud says it down the link, and the supervisor wakes the helper, which
reads the ask from the supervisor. A service that was taken over could ask falsely. What it would
gain is bounded: only while the way back is open, only to the one version before, which ran on that
machine as known good, and only once, because the version gone back from is then on the failed
list. The same service can already keep an update out by keeping the gate shut. The cloud raises an
alarm for every way back.

After a way back the version gone back from is on the failed list, and is never installed again by
itself: `install.rs#plan` refuses it as it refuses a version that failed its watch. Without that,
the next night would install it again. The next newer release installs as any update.

"An update is never a downgrade" holds, as a rule of offers. The way back is no offer: it is local,
to the one version before, from disk, and it never needs the network. FR-20.20 says the same of
going back from an update that failed.

### The way back is the handover in reverse, and nothing is lost by it

The steps are the handover's, with the two versions changing places: the version before's API in
standby, its proof, the hold, the drain of the API that runs, its stop, the version before serving,
the pointers back. The supervisor that makes it is the one that runs.
- Before the restart that follows, that is the version before's own supervisor, and nothing
  restarts at all.
- After it, that is the new version's supervisor, which must start the version before's API. A
  version says in its `HOME.json` the oldest API its supervisor starts. Where the version before is
  older than that, the way back is made by a restart as built, when the person asks, with the gap
  of the table at the top. The supervisor itself goes back at the next quiet gate.

**Nothing is restored.** The version before starts on the data as the new version left it. Every
sale, receipt and document of the day stays, and the numbering goes on from where it is. That is
sound because, while a version is not settled:
1. its contract steps have not run, so everything the version before reads is still there;
2. the compatibility version has not been raised, so the version before's `mongod` opens the data;
3. in a handover it ran only marked steps, which add, and the version before does not read what
   they add;
4. it wrote only what the version before reads: the shape rule.

**The shape rule.** Until it is settled, a version writes only what the version it came from
reads. FR-20.19 asks this of migrations, across one release. The design asks it of every write,
and against the version a master came from, because a master skips releases
(`packages/migrations/src/registry.ts` says so of its contract steps).

**What a document in a shape the version before cannot read would do.** The version before, gone
back to, meets it in a list, a total, a reprint or a storno. At best it fails on it, loudly. At
worst it reads it its own way and shows a wrong number with no error. That second case exists
today inside the watch, for a step that changes what data means: the version gone back to "reads
such data its own way until the next update applies the step again"
([nodes.md](nodes.md#server-updates-fr-2020)).

Three things prevent it:
1. **Declared.** A release names, in its signed `HOME.json`, the oldest version that reads what it
   writes while it is not settled. A person writes that line in the release, and with no line it is
   the release before. A release that must write a new shape does it over two releases: the first
   reads both shapes and writes the old one, the second writes the new one and names the first.
2. **Judged.** The helper compares that line with the version a master comes from, as it judges a
   bundle's `mongod` against the data today (`fcv.rs`). An update is never refused for it: that
   would strand a master that skipped a release. Where the version before is older than the one
   named, the update's line says, before it installs, that it cannot be gone back from once it
   serves. After its confirmation a way back is then refused at every door, with that reason.
3. **Proven.** A lane on real machines. The version before runs. The update is taken. One of each
   kind of document is booked through the new version: a sale with its fiscal receipt, an invoice,
   a movement, a till's close, a price run. The way back is taken, and the version before's own
   tests read them: the lists, the totals, a reprint, a storno of the new version's sale. Then the
   update again, and the new version reads what the version before wrote on them. A release is not
   promoted while that lane is red, unless its line names an older limit on purpose.

Inside the watch the way back is made whatever a release declares, as today: a server that runs and
misreads some rows until the next update is better than a server that does not run. The status
then lists the steps of the version gone back from that changed what data means.

**The backup is no step of any way back.** It is taken before every switch, as today, and it stays
what it is: for a database that will not open. It is restored only when nothing was written after
it. Where the database still opens, the restore counts what is newer than the backup and refuses
when that is more than nothing. In a handover nothing is that old except before the handover
itself, and a failure there needs nothing restored.

## The tills

TBD (the tills' design)

## What can go wrong

The master's rows. "As built" in the last column is `helper.rs#go_back`: the failure recorded, the
service stopped, the pointers moved, the service started, from disk and with no network.

| # | Fault | Where it is caught | What the shop sees | How it goes back |
|---|---|---|---|---|
| 1 | The bundle does not verify: its size, its sha256, a signature, its SUPTO version. | The helper, before anything is unpacked into a version. As built. | Nothing. | Nothing changed. The attempt is recorded and made again later. |
| 2 | The bundle's `mongod` would not open the data. | The helper's judgement, before the backup. As built (`fcv.rs`). | Nothing. | Nothing changed. |
| 3 | No backup. | The helper: no backup, no switch. As built. | Nothing. | Nothing changed. Tried at a later chance. |
| 4 | Too little memory for a second API. | The supervisor, before it starts a standby. | Nothing. | No handover. The update waits for the quiet gate and restarts. |
| 5 | The new API does not start in standby, or exits there. | The supervisor: its child's exit, or the three minutes. | Nothing. The version before serves throughout. | The standby is stopped. A fault of the version puts it on the failed list. A fault of the machine (no time, no memory) is an attempt that is made again. |
| 6 | The proof fails: the new API cannot read a collection, its health page answers an error, it says another version. | The supervisor's proof, on loopback. | Nothing. | As 5. |
| 7 | A step waits that is not marked. | The new API says so in standby. | Nothing. | The standby is stopped. The update is a restart at the quiet gate. |
| 8 | A request or a fiscal command outlasts the drain. | The supervisor, in the hold. | The held requests wait up to five seconds, then go to the version before. | The handover is called off and nothing was stopped. The helper takes its mark back. It is tried again in the same window. |
| 9 | The API that stops does not end. | The supervisor: the grace it gives a child (`child.rs#stop`). | Held requests wait. Past the budget they are answered 503 and asked again. | The supervisor ends the process, as it does today, after that API said nothing fiscal was in flight. The new API then serves. |
| 10 | The new API does not begin to serve when told. | The supervisor, in the hold. | Held requests wait. Past the budget, 503, for one start of the API. | The version before's API is started again and the ingress sends to it. The version is on the failed list. |
| 11 | The new API exits 3 times in 10 minutes after the handover. | The supervisor's watch. | A wait, or a 503 past the budget, at each exit. | The version before's API is started behind the hold. The pointers go back. Nothing restarts. |
| 12 | The new API runs and does not serve for 3 minutes, or nothing is clean by 20. | The supervisor's watch. | Waits and errors for up to those minutes. | The handover in reverse. |
| 13 | The new API serves, with a fault in the trade: a wrong total, a print that fails. Inside the watch. | A person. The count of 5xx answers is shown, and no rule acts on it. | The fault. | A person asks at one of the three doors: the handover in reverse, a hold of seconds. |
| 14 | The same, found after the confirmation and before settled. | A person. | The fault. | The same. Nothing is restored and nothing written is lost. Refused, with the reason, when the release said the version before cannot read what it writes. |
| 15 | The same, found after settled. | A person. | The fault. | No way back. The next release mends it. The backup is not restored: sales were written after it. |
| 16 | The power goes, or the machine restarts, during a standby or a hold. | The service's next start, and the helper's `reconcile`. | The server is away for a start of the machine, as at any power cut. | Before the mark: the version before runs, and the update begins again. After the mark: the new version runs whole from that start, watched as built. |
| 17 | The supervisor that runs ends during a handover. | The service manager starts it again. | A gap of one start of the service. | As 16. |
| 18 | The restart that follows fails: the new supervisor does not start, the service restarts 3 times in 10 minutes or is down for 3. | The helper's watch. As built. | It happens at the quiet gate, when no one sells. The server is away until it is back. | As built. |
| 19 | A new `mongod` does not run on the data. | A restart, never a handover: the helper's judgement before it, and the watch after it. As built. | As 18. | As built. The compatibility version was not raised, so the version before's `mongod` opens the data. |
| 20 | The way back itself fails: the version before's API does not pass its proof. | The supervisor's proof. | Nothing more than the fault. The new version goes on serving. | It stays on the new version and says so loudly, as the helper does today when there is nothing further to go back to. A person decides. |
| 21 | The helper is not running, or ends during the watch. | The service's start pulls it in, and the supervisor wakes it. As built. | Nothing. | The state still says what is attempted, and the next run takes the watch up again. |
| 22 | A package is installed by hand during a handover. | The update lock. As built. | Nothing. | The package waits for the lock, which a handover holds for its decision and its seconds, never for a standby. |
| 23 | The internet is down. | Nowhere: no step of a handover or of a way back asks the network. | Nothing. | A bundle not yet downloaded waits for the link, and `update apply` brings one by hand. The backup before a switch is the one as built, with its copies: nothing of it changes here. |
| 24 | The machine's clock jumps. | The helper, where it counts the seven days by their dates. | Nothing. | A jump adds one day at most, forwards or backwards. |
| 25 | A version served, and a document it wrote is in a shape the version before cannot read. | Before it ships: the line in `HOME.json`, the helper's judgement, the lane. | Nothing, where the three hold. | After the confirmation the way back is refused. Inside the watch it is made, and the status lists what may be misread. |

## Decisions

1. **The API changes under a supervisor that stays.** The supervisor holds the socket already and
   forwards each request on a new connection, so nothing passes between two processes, and the code
   is the same on Ubuntu and on Windows.
2. **The supervisor that hands over is the version before's.** It is known good, as the helper is.
   The price: the first version that carries the handover is reached by a restart, and an API must
   run under an older supervisor.
3. **The hold has a budget of ten seconds and ends in 503 with `Retry-After`.** A request that
   waits for ever is worse than one that is asked again, and a write that is asked again has its
   key.
4. **A handover is called off, never forced.** A fiscal command is never cut and a request never
   lost. Trying again costs a minute.
5. **A handover runs only the steps marked as safe beside the version before.** In trading hours
   the backup is older than the last sale, so it can undo no step.
6. **The API that stops is not kept in standby.** Its memory on a machine with 4 GB, and one more
   state for every version to get right, against the start of one process saved in a rare case.
7. **The attempt is marked before the hold, and the pointers move after it with nothing stopped.**
   FR-20.20 marks an attempt before it is made. From then on any start of the service runs the whole
   new version, which is the switch as built.
8. **A version is confirmed only when its supervisor has run cleanly too.** A supervisor that
   cannot start on a machine must still be gone back from by itself.
9. **After a handover the supervisor watches the API, by FR-20.20's numbers.** It sees each exit at
   once. The helper sees only the service.
10. **Confirmed and settled are two moments.** The contract steps, a new unique index and the
    compatibility version wait for settled, so that a fault that shows in the morning's trade still
    has a version to go back to.
11. **Seven days, counted as days on which the version ran.** Each weekday's routine has then run
    once, and a shop that was shut for a week has not used the days up.
12. **One update while the way back is open, unless a person settles it.** Two versions are kept,
    and the second is the one to go back to.
13. **The way back restores nothing.** The day's sales stay because the version before reads them,
    not because a copy is put back.
14. **The shape rule is declared, judged and proven.** A rule nobody checks is broken by the first
    release in a hurry.
15. **Inside the watch the way back is made whatever a release declares. After the confirmation it
    is refused where the release says the version before cannot read.** In the first case the
    choice is a server that does not run. In the second it is a server that works, with a fault.
16. **A version gone back from on request is on the failed list.** The next night would install it
    again.
17. **The way back can be asked through the service, from the shop's page and from the cloud.** The
    person who meets the fault has no shell. What a service that was taken over gains by it is
    bounded, and the cloud says every time.
18. **The handover's gate does not ask for closed tills. The restart's gate does.** The handover
    loses no till's request. The restart does.
19. **Another `mongod`, an unmarked step and a package installed by hand are restarts as built.**
    Each is rare, and the switch as built is the one that is proven for them.
20. **The ingress's hold serves every restart of the API.** A wait where a 502 is today costs
    nothing more once the hold is there.

The rules of an update, after this design:

| Rule as built | After this design |
|---|---|
| Never a downgrade. | Holds, as a rule of offers. The way back on request is no offer. |
| Never a version that failed. | Holds. A version gone back from on request is one of them. |
| Two versions kept. | Holds. It is why one update is taken while the way back is open. |
| No backup, no switch. | Holds, for a handover and for the restart that follows. The backup is no step of a way back. |
| The attempt is marked before it is made. | Holds. A handover that is called off takes its mark back, which is new. |
| The contract steps are held until the confirmation. | Changes: until settled. Five minutes of a night say nothing of the morning's trade. |
| The compatibility version is raised once the version is confirmed. | Changes: once it is settled, for the same reason. |
| The watch: 5 clean minutes, 3 in 10 minutes, 3 minutes down, 20 minutes. | The numbers hold. After a handover they count the API, and the confirmation waits for the restart that follows. |
| A switch is a pointer change and a restart of the service (FR-20.20). | Changes for the API, by a new requirement beside it. Holds for the supervisor and for `mongod`. |
| Never while a till session is open (FR-20.20). | Changes for a handover, by a new requirement beside it. Holds for every restart. |

## Open questions for the owner

**1. The window of a shop open at night.**

| Option | What it costs |
|---|---|
| A. The usual window. The handover is taken in it with tills open. The restart that follows waits for a quiet gate, and where none comes for a person, with the alarm after seven windows. | The supervisor's own mends reach such a shop late. Someone restarts it now and then, at a minute they choose, with the restart's gap. |
| B. As A, and the shop names one hour of the week in which the restart is taken with tills open, when no fiscal command is in flight. | One gap for each update, at an hour the staff know. A customer at the till in that gap waits for the page. |
| C. Nothing changes for such a shop: it is updated when a person does it. | As today: it falls behind, and the alarm comes each week. |

Recommended: A now. B as a setting once the restart's gap is measured and is short.

**2. How long the way back stays open after the confirmation.**

| Option | What it costs |
|---|---|
| Not at all, as today: five minutes. | A fault found in the morning has no way back. The next release mends it. |
| 2 days | One morning and one evening of trade are covered. Weekly routines are not. A shop takes an update every 2 days at most. |
| 7 days | Each weekday's routine has run once. A shop takes one update in 7 days unless a person settles it. What the contract steps remove stays 7 days, and a newer database release is used 7 days later. |
| 30 days | A month's close is covered. One update a month, unless a person settles. Every release must write what the version of a month before reads. |

Recommended: 7 days, counted as days on which the version ran, with the early word of a person at
the server and on the cloud's page.

**3. Whether the first shop waits for the blocks that build this.**

| Option | What it costs |
|---|---|
| It waits for none. | It trades on the update as built. Closed at night, it meets no gap. It has the three gaps the code shows at the top of this page: the 502, the twenty minutes, the five minutes. |
| It waits for the first four blocks below, as far as the way back at the server: 7.5 units. | A few days of building before it trades. It then has a watch that sees the API, a way back for seven days, a command that takes it, and the proof that the version before reads the new one's documents. |
| It waits for all of them: 28 units. | Weeks. It then has the handover, which a shop that closes at night does not need for itself. |

Recommended: the second, for a first shop that closes at night. A first shop open at night waits
for all of them, or is updated by a person until they are built.

## The blocks that build it

Each is named by what it builds, and the plan gives it its number. Size 1 is one change of
reviewable size. The first four protect a shop on the switch as built. The last five build the
handover.

**The watch sees the API.** A new API that exits again and again under a supervisor that runs is
gone back from in minutes, not at the twentieth.

| # | Step | Size |
|---|---|---|
| 1 | The supervisor's status says how often the API exited since the switch and for how long it has not served. The helper's watch counts both by today's numbers. | 1 |

Starts after nothing. Its lane: the way back with the API alone ended three times and the service
left alone, and the time until the version before serves, beside
TBD (probe: rollback, the API alone killed, time until back).

**The proof that the version before reads what the new one wrote.** No release is promoted whose
documents the version before cannot list, total, reprint and reverse.

| # | Step | Size |
|---|---|---|
| 1 | A lane's script books one of each kind of document through the new version, and the version before's own checks read them after a way back. | 1.5 |
| 2 | The lane runs for every release, reads the release's line in `HOME.json`, and holds the promotion while it is red. | 0.5 |

Starts after nothing: it runs on the switch and the way back as built. Its lane is itself, with the
gap probe beside it.

**Settled: the way back stays open for days.** A confirmed version can still be left for as many
days as the owner rules.

| # | Step | Size |
|---|---|---|
| 1 | The update state says since when a version is confirmed and whether it is settled. The helper settles it on the last day counted, and on `lgr-server update settle`. | 1 |
| 2 | `migration_hold` and `fcv` wait for settled. Their tests, and the real `mongod` test, follow. | 1 |
| 3 | No newer version is switched to while the way back is open. The status and the frame to the cloud say until when. | 0.5 |

Starts after the owner's ruling on the days. Its lane: on the day before the last, the contract
steps are still held and the version before starts on the data; on the last day they run;
`update settle` ends it sooner.

**The way back on request.** A person in trouble goes back to the version before, at the server, in
the shop or from the cloud, and loses nothing written.

| # | Step | Size |
|---|---|---|
| 1 | The helper's way back after the confirmation, by a restart as built: the state, the failed list, the pointers. `lgr-server update back`, and what it says before the yes. | 1 |
| 2 | The line in `HOME.json`, the release file a person writes it in, the helper's judgement, the update's line before it installs, and the refusal. | 1 |
| 3 | The server's status page: the button, the API's word in its status, the supervisor's wake, the audit entry. | 1 |
| 4 | The cloud's page of the node, the message down the link, and the alarm. | 1.5 |
| 5 | The restore of the backup counts what is newer and refuses when that is more than nothing. | 0.5 |

Starts after "Settled". Its lane: from the yes to the version before serving, with the gap probe,
on Ubuntu and on Windows 11, and the proof above run through it.

**The ingress waits.** A request that arrives while the API restarts under its supervisor waits
for it, where it is answered 502 today.

| # | Step | Size |
|---|---|---|
| 1 | The place the ingresses send to can change, and a hold has a budget, on all three ingresses. At its end, 503 with `Retry-After`. What is held has a cap. | 1 |
| 2 | An upgrade to a WebSocket is held too, a body is not read while it is held, and the hold is used while the API restarts. | 0.5 |
| 3 | The lane. | 0.5 |

Starts after the probe of this page's numbers. Its lane: the gap probe through a restart of the API
alone, with no failed request and the longest wait under the budget.

**An API that starts beside the one that runs.** A version's API can stand by, prove itself and
begin to serve when told, and writes nothing meanwhile that the version before cannot live with.

| # | Step | Size |
|---|---|---|
| 1 | The kinds of step in the registry, the runner's run in standby and its second run, and the test that fails a step with no kind. | 1 |
| 2 | Standby: connected with no index built, no scheduler, lease, device or bridge. Its status, and its check of itself. | 1.5 |
| 3 | "Serve" on the control socket. | 1 |

Starts after nothing. Its lane, with two processes on one database: one serves, the other stands by
and takes over; no scheduled job runs twice; a fiscal device is held by one API at a time.

**The supervisor hands over.** The supervisor changes the API under the shop with a hold of
seconds, or calls it off.

| # | Step | Size |
|---|---|---|
| 1 | A second API child from another version's directory, with a port, a control socket and a secret of its own. The check of free memory. | 1.5 |
| 2 | The hold, the drain, the stop, the serve, the change of where the ingresses send, the call-off, the budgets. | 1.5 |
| 3 | The tunnel, the console and the supervisor's own calls to the API follow. The status says which version's API serves. | 1 |
| 4 | Tests on doubles, and two real processes on both systems. | 1 |

Starts after "The ingress waits" and "An API that starts beside the one that runs". Its lane: the
gap probe through a handover on Ubuntu, on Windows 11 and on a machine with 4 GB. No request fails,
the longest wait is under the budget, a sale whose fiscal receipt is in flight is booked once, and
the memory at the peak is written down.

**The helper switches by handover, and goes back by it.** An update whose bundle allows it reaches
the shop with no gap, and a version that fails after it is left with no restart.

| # | Step | Size |
|---|---|---|
| 1 | The lines in `HOME.json`, the release build that writes them, and the helper's choice between a handover and a restart. | 1 |
| 2 | The order: the standby with the update lock let go, the mark, the handover, the mark taken back when it is called off, the pointers moved with nothing stopped. | 1.5 |
| 3 | The supervisor's watch of the API, the helper's handling of its verdict, the handover in reverse, and the way back as built when that fails. | 1.5 |
| 4 | The lanes. | 1 |

Starts after "The supervisor hands over" and "The watch sees the API". A change to what a release
holds waits while a release is being cut. Its lanes, with the gap probe: an update with no failed
request; a version whose standby fails, with no failed request; a version whose API exits after the
handover, and the time until the version before serves.

**The restart that follows.** The new version's supervisor comes at a quiet gate, and the version
is confirmed only then.

| # | Step | Size |
|---|---|---|
| 1 | The helper asks for the restart at the quiet gate after a backup, watches it as built, and confirms the version only after it. | 1 |
| 2 | What the status and `lgr-server status` say meanwhile, and the alarm after seven windows. | 0.5 |
| 3 | The lane. | 0.5 |

Starts after "The helper switches by handover, and goes back by it". Its lane: an update by
handover through to its confirmation, with the restart's gap measured beside
TBD (probe: restart, Ubuntu, longest gap) and TBD (probe: restart, Windows 11, longest gap).

All nine: 28 units.

