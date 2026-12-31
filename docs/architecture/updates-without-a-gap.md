# Updates without a gap

How a shop's own server (a master) and its tills take an update with no gap that anyone selling
sees, and how they go back. This page is a design: a sentence that names a file says what is
built, and everything else is what the blocks at the end of the page build. The update as built is
in [Server updates](nodes.md#server-updates-fr-2020) for a master, and in
[Updates](desktop.md#updates-fr-1428-fr-1429) for a till.

## What an update costs today

A master's update is decided by its supervisor (when) and made by its update helper (what):
`packages/server/src/updates.rs`, `packages/server/src/helper.rs`. The order of a switch is
`helper.rs#switch_to_offered`. The bundle is verified and unpacked beside the version that runs.
The version is planned, judged against the database, and the gate is asked. The version that runs
takes a backup. The state on disk and the gate are checked once more, and the attempt is written
to the update state. Then the service is stopped, the pointers are moved, and the service is
started. The backup is taken while the version before still serves, so it is no part of the gap,
however long it takes.

The gap is the stop, the pointers and the start. The stop takes the whole service down
(`packages/server/src/supervisor.rs#shutdown`). The supervisor closes its ingresses first, so the
shop's network is refused from the first moment of the stop. Then it stops the API, which waits up
to 25 seconds for fiscal work and for every request in flight, then closes the bridges and lets the
devices go (`packages/api/src/front/graceful-stop.ts`). Then the supervisor stops `mongod`. The
start brings up the new supervisor, `mongod`, and the API, which runs its migrations before it
listens. Nothing answers the shop in between. The gate puts that where no one sells
(`updates.rs#gate`): inside the maintenance window, 22:00 to 06:00 by default, with no till
session open and no fiscal command in flight. So a
shop that closes at night loses nothing it notices. A shop that is open at night, or leaves a till
session open, is never updated by itself: after seven windows the master raises an alarm, and
nothing is forced. The way back is the same switch in reverse (`helper.rs#go_back`), made by the
helper inside its watch. Once the new version has run cleanly for five minutes it is confirmed, and
from then on nothing goes back.

The numbers, each from a run on real machines: a master on a virtual machine of the lab, updated
from release 0.1.13 to 0.1.14 by its own helper, while the gap probe of the field-test harness
asked its LAN ingress (`/api/health` and `/`) every 250 ms (`vmtest/lib/gap-probe.sh` in
lgr-deploy; runs of 2026-12-16). A stretch counts from the first failed request to the first
answer after it, on both paths at once. Every check of the product passed in every run.

| Lane | Machine | Longest stretch with no answer | Requests that failed |
|---|---|---|---|
| update | Ubuntu | 1.05 s, the switch's only stretch | 8 of 2568: 4 refused, 4 answered 502 |
| update | Windows 11 | 9.04 s, the switch's only stretch | 60 of 2706, every one timed out |
| way back | Ubuntu | 7.52 s, from the third crash to the version before answering. The switch took 1.52 s, the first two crashes 6.02 and 6.03 s each | 168 of 490: 148 refused, 20 answered 502 |
| way back | Windows 11 | 67.0 s, from the third crash to the version before answering. The switch took 8.81 s, the first two crashes 12.0 and 31.5 s | 912 of 1368, every one timed out |
| restart | Ubuntu | 1.52 s, the longest of three orderly restarts (1.52, 1.52 and 1.27 s). The switch before them took 1.01 s | 42 of 2912: 26 refused, 16 answered 502 |
| restart | Windows 11 | 8.81 s, the longest of three orderly restarts (5.79, 8.81 and 3.06 s). The switch before them took 10.56 s | 180 of 3208, every one timed out |

The runs of 2026-12-17 compared the clocks over a standing session (an error of 14 to 15 ms on
Windows 11 and 6 ms on Ubuntu, against the 419 and 678 ms below) and gave the same picture: on
Windows 11 an update's longest stretch was 10.5 s, a way back's 65.0 s and a restart's 8.3 s.

The way back's lane makes the new version crash three times (it ends the new version's process
once it has run 8 seconds), so the helper goes back at the third. Its numbers are the crashes' as
much as the way back's own.

Where the time of an update goes, by the steps of the switch. The steps are read from the guest's
own logs, so the spans between them are exact to the millisecond. The first answer is the probe's,
on the lab host's clock, so its span from the API's start carries the error of comparing the two
clocks: 419 ms in the Ubuntu run and 678 ms in the Windows 11 run.

| Step | Ubuntu | Windows 11 |
|---|---|---|
| the backup (before the gap) | ends 18 ms before the stop begins | ends 4 ms before the stop begins |
| the pointer | moved 17 ms before the stop begins: on Linux the helper moves the pointers and then restarts the service, whose stop is systemd's (`pointer.rs#stop_for_switch` does nothing there) | within the next row: the guest's System log held no event 7036 of the service's stop and start, so the stop, the pointer and the start are one span |
| the stop | 178 ms | the stop, the pointer and the start: 4.15 s from the stop's beginning to `mongod` started. The helper looks whether the service has stopped every 500 ms (`pointer.rs#stop_and_wait`) |
| the start | 9 ms after the stop's end | within the row above |
| `mongod` | 60 ms after the start | within the row above |
| the API | started 407 ms after `mongod` | started 1.95 s after `mongod` |
| the first answer | 0.66 s after the API started, give or take the clocks' 0.42 s | 3.39 s after the API started, give or take the clocks' 0.68 s |
| the confirmation | 300.9 s after the API started | 303.0 s after the API started |
| the migrations | their contract steps 4.15 s after the confirmation | their contract steps 1.71 s after the confirmation |
| the way back, in its own lane | 1.31 s from the helper's word to the version before's API started | 2.91 s from the helper's word to the version before's API started |

What the numbers show that the code alone does not:
- **On Windows 11 a request to a master that is down is never refused: it waits.** Every failed
  request of the three Windows runs timed out, none was refused or answered 502. A till's request
  in the gap then hangs for as long as its own timeout, where on Ubuntu it fails at once.
- **A Windows master is down about nine times as long as an Ubuntu one for the same update.** Most
  of it is the stop and the start through the service manager (4.15 s against 0.25 s), then a
  slower start of the API (1.95 s against 0.41 s) and of its first answer (about 3.4 s against
  0.7 s).
- **A crash on Windows 11 left a shop without its server for up to a minute.** The service
  manager started the service again 5, 30 and then 60 seconds after a crash
  (`packages/server/src/service.rs`, the recovery actions), so the third crash before a way back
  cost 67 s. systemd starts it again 5 seconds after every crash (`RestartSec=5` in
  `packages/server/packaging/linux/lgr-server.service`), so Ubuntu's costs 7.5 s. By the owner's
  ruling of 2026-12-17 the service manager now starts it again 5 seconds after every crash too
  (`service.rs#failure_actions`), from the version a master switches to next; a way back on
  Windows is not yet measured with it.
- **The probe's own limit on Windows 11.** Its comparison of the two clocks there carries the ssh
  handshake, so in one of the three Windows runs its error was 1013 ms, above the 1000 ms its
  check allows, and the run's check `gap` failed on that alone. The stretches above come from the
  probe's own clock and do not depend on that comparison.

Three things the code says that the numbers above do not show:
- **The ingress holds nothing.** While the API is away under a supervisor that runs, every request
  is answered 502 at once (`packages/server/src/ingress.rs#forward`).
- **The watch counts the service, never the API.** Its crash loop is three restarts of the service
  in ten minutes (`helper.rs`, `Watch::step`). An API that exits again and again under a supervisor
  that stays up is started again by the supervisor (`supervisor.rs#keep`) and moves no count. By the
  code it is gone back from only when twenty minutes have passed with nothing clean. The lane of
  the block "The watch sees the API" measures it, first on the build as it is and again once it is
  mended.
- **The way back lasts five minutes.** The contract steps of the migrations run within seconds of
  the confirmation, and are asked for again at every later start of the API
  (`packages/server/src/migration_hold.rs`), and no command goes back after it: a
  version that is not newer is refused (`packages/server/src/install.rs#plan`).

### The till's gap today

A till is LGR Desktop, a shell that frames the web app its server serves; [The tills](#the-tills)
has the words. Its own update, for the per-user Windows build, step by step
(`packages/desktop/src-tauri/src/install.rs`, `packages/desktop/src-tauri/src/main.rs`,
`packages/desktop/src-tauri/tauri.conf.json`):

| # | Step | The cashier |
|---|---|---|
| 1 | The shell reads the till as free, or it is the eighth attempt. | works |
| 2 | The manifest, the download, the checks of the bytes, the way back kept. Its time is no part of the gap, and the lane of the block "The turn" measures it. | works; a sale can begin |
| 3 | The wait for a fiscal command in flight, at most 10 seconds. | works |
| 4 | The installer starts and the shell ends. Both windows close, the cart in the page's memory is gone, the printer's port closes, the bridge and presence drop. | **the gap begins** |
| 5 | The installer runs with a progress bar and no question, then starts the shell. | waits |
| 6 | The shell starts: the start guard, the tray, then the till's window, by itself only where "open on launch" is set. Presence and the bridge come back: the assignment, the port, the registration. | waits, or opens the till by hand |
| 7 | The till's page loads from the server. | **the gap ends** when the page is there and the bridge is registered |

The numbers, from a till of the per-user build updated from the cloud: a Windows 11 virtual machine
of the lab, enrolled with a cloud of its own, from release 0.1.16 to 0.1.17 by one press of Install
(the field-test harness's lane `desk-rollback-win11` with only the good update, three runs of
2026-12-17). Both spans are on the till's own clock. Each moment is looked for every 50 ms, and
each errs long, never short: the window span by up to the two looks' lengths (each run states
them, 68 to 131 ms), the page span by up to one look, a millisecond, and the grain of the guest's
wall clock (about 16 ms):

| Measured | Value |
|---|---|
| Window gone to window back | 2.33 to 2.59 s (2.54, 2.33 and 2.59 s), from the old shell's last process gone to the new shell's main window |
| Window gone to the till's page usable | 2.73 to 3.01 s (2.96, 2.73 and 3.01 s), from the same moment to the new shell's `ui ready` line, whose time is its own to the millisecond |
| Window gone to the bridge registered | Measured by the lane of the block "The check after an update, and the way back it starts". |
| The cashier signs in again | Measured by the lane of the block "The turn". |

**What a cashier can lose today:** those seconds, and the lines of a cart. The eighth attempt can
land on a cart, and on a till with no fiscal device nothing sees a sale at all. Never a fiscal
command in flight.

**With the design:** the same seconds, on one till, at a moment when the shell, the hub and the
page agree that nobody sells there, said 10 seconds before. Every other till sells on, but one whose
sales print on that till's device (row 67).

## The master's update with no gap

The supervisor holds the socket the shop's network reaches, and it reaches the API over a new
loopback connection for every request (`ingress.rs#forward`, and for an org's address through the
cloud the tunnel's `http_stream` and `ws_stream`, `packages/server/src/tunnel.rs`). So the API can
change under it. The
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
| 1 | the helper | Downloads, verifies, unpacks, plans, judges against the database, asks the gate, has the backup taken, checks the state again. All as built, but that the gate it asks is the one of the kind of switch it chose (step 2, [The gate](#the-gate)). | the version before |
| 2 | the helper | Decides the kind of switch, a handover or a restart, from the bundle's own signed `HOME.json` and from what the supervisor says of itself, as soon as the bundle is unpacked and before it asks a gate. Writes the version it prepares, and the kind, into the update state. | the version before |
| 3 | the supervisor that runs | Starts the new version's API in standby, as a second child, from the directory the helper made. It gets a loopback port, a control socket and a front secret of its own, and is told to hold the contract steps: the supervisor judges that by the version of the API it starts, never by its own (row 87). | the version before, and one more process |
| 4 | the new API | Connects to the database. Runs the steps marked as safe beside the version before, and no other. Builds no index by itself, starts no scheduler, takes no lease, opens no fiscal device, accepts no fiscal bridge. Reads through its own models and says what it found. | the version before |
| 5 | the supervisor | The proof. The new API's status says standby, the version expected, a check of itself that passed, and no step waiting that is not marked. Its health page and the web app's first page are asked on loopback, through the code the ingress forwards with. Three minutes at most. | the version before. A version that fails here was never seen by the shop. |
| 6 | the helper | Under the update lock: the state, the plan and the gate once more. Marks the attempt, before it is made as today, and asks the supervisor to hand over. A supervisor that does not answer is row 68. | the version before |
| 7 | the supervisor | The hold begins on every ingress: the shop's network, an org's address through the cloud, the console. | new requests wait |
| 8 | the supervisor | The drain. The API that runs starts no new scheduled run, and no fiscal work of its own: a bridge that registers on it now, over a socket opened before the hold, has its device left unprobed (`packages/api/src/websocket/fiscal-bridge.ts`), and the new API probes it when the bridge registers there. The supervisor asks it, every 100 ms, until it has no request, no scheduled run, no background task and no fiscal command in flight, and until the ingress has no request on its way to it: wherever the supervisor dials that API for a request, in `forward` and in the tunnel's two, the ingress counts the request from before it looks whether a hold is on until its answer begins, so one that found no hold just before step 7 is waited for, though that API cannot count it yet. The drain ends only on an ask of the API made after that count read zero, so a request that landed meanwhile and began a background task is seen by that ask (row 83). What it asks is `GET /work` on the control socket (`packages/api/src/front/at-work.ts`, built): answered from memory, each thing still at work by name and for how long it has run, so a person can be told what the handover waits for. And it ends on two such answers in a row that name nothing, 100 ms apart, the ingress's count at zero for both. One is not enough: a request whose client has gone may wait unread in that API's socket. Measured on Bun 1.4.4 with the client gone before the first ask: on Linux one empty answer came before the request's handler began in 1165 of 1500 tries, two at once in 4 of 1500, two 100 ms apart in none of 1500, nor in 300 with the API busy for 150 ms after each empty answer; on Windows none did, not even one. Each of the two asks opens a connection of its own. Over one connection kept for both, 16 of 150 requests began after the second empty answer; with a connection opened for each ask, none of 150. It does not hold when more connections than the 512 Bun lets wait arrive at once at an API that is busy: Linux then takes some of them only by their retries, seconds later (5.1 seconds was seen with 900 connections, and that is not a limit). The API is told to begin no run by `POST /drain` on its control socket, before the first of these asks (`packages/services/src/scheduler/registry.ts#pauseSchedulers`, built). It then begins no scheduled run and nothing its own timers begin, an owed Z of a device held again or the ask of a till's printer; the calls to other servers of the runs at work end, and such a run is made again; their writes and their devices go on to their end. Requests, bookings and the tasks a person started are not touched. The pause holds 15 seconds from each `POST /drain`, 60 at most however often it is asked, and ends at once by `POST /drain/end`, which a call-off asks; then each run that was due in it is made, once. A run at work that lost no call to the pause is not made again: once the pause ends its calls go through as before, so a drain that is called off costs it nothing. So a supervisor that dies leaves no server without its backup. `GET /work` says whether it holds (`paused`), and an answer without it does not end the drain. Five seconds at most: past that the handover is called off, the held requests go to the API that runs, and nothing was stopped. | requests in flight get their answers |
| 9 | the API that runs | Its stop, as built, with nothing left in flight. As built, the stop gives back the lease of a scheduled job that is idle, and a job in mid-run keeps its lease and is not waited for (`packages/api/src/front/graceful-stop.ts`). A background task is not waited for either, and is cut. After the drain no job and no background task runs, so every lease is given back and nothing is cut. An audit entry still being written after its answer is waited for, by the drain and by this stop (the row of background tasks below). The replication capture gives its lease back, the fiscal bridges close with 1012, the devices are let go, the process ends. After a drain that found nothing in flight, the supervisor gives it a grace of 5 seconds, not the stop's 25 and 15: nothing is in flight, and nothing fiscal can begin, since no request reaches that API and it starts no fiscal work of its own (step 8), so nothing needs them. The stop is asked with "only if idle" (`POST /stop?onlyIfIdle=1`), which that API judges and begins in one turn of its loop: a frame of a bridge that began a print since the drain's last look is answered with a 409 that names it, nothing is stopped, and the handover is called off. An API that does not know the word stops as at any stop. And the 5 seconds hold only while no fiscal work is seen: once `GET /fiscal` says there is some, or does not answer, or does not say, the supervisor's graces are those of any stop, the long one while it prints and the ordinary one after it. A receipt cut in two is worse than a shop that waits. As built the supervisor's stop first asks for up to 5 seconds, and on Ubuntu waits the grace a second time after its signal (`child.rs#stop`): the stop takes up to 15 seconds there, and 10 on Windows, where the service has no console to signal and the process is ended at once. In the usual case the drain and the stop each take under a second. When both take their whole time, the hold passes its budget, and held requests are answered as row 9 says. Past the grace it ends the process. A device's presence row that API could not free, and the mark that the device's bridge was lost, which it then never wrote, the new API does when it is told to serve, as that API's stop would have (rows 9 and 32). | new requests wait |
| 10 | the new API | Told to serve. It applies its marked steps once more, to what the version before wrote since their first run only, takes the leases, accepts bridges, and says that it serves, within 30 seconds of the word (row 10). Only then does it start its schedulers, and open again each fiscal device that the API before it held itself over TCP, a printer on the shop's network, which that API's stop let go and which today only a person's Connect opens (row 94). So an API that is ended at those 30 seconds holds no device, unless its word was lost: it is then stopped as the API before it is (step 9), so a print it began goes to its end. When it is told to serve it marks those devices as lost, as it marks a device whose presence row it frees, so a sale that reaches it before such a device is open waits for it. The block "An API that starts beside the one that runs" builds that order (its steps 3 and 4). | new requests wait |
| 11 | the supervisor | Sends every ingress, and its own calls to the API, to the new one. Its ask to run the contract steps follows them only once the new API's own version is settled, never on its own version's word (row 87). The hold ends. | answers again, from the new version |
| 12 | the helper | Moves the service's pointer to the new version with nothing stopped, and the watch begins. | the new version |

The hold is steps 7 to 11. Its budget is ten seconds for each request, from that request's own
arrival (`ingress.rs#HOLD_BUDGET`), and a request still held when its budget ends is answered 503
with `Retry-After`. So a hold that lasts longer refuses the requests that came first and still
holds those that came later: the hold itself is bounded by its steps, never by the ten seconds. What it takes on a real machine, on Ubuntu and on Windows 11,
is measured by the lane of the block "The supervisor hands over".

**What keeps the listening socket** is that its owner never ends. The supervisor binds the shop's
port and speaks TLS on the master's own certificate (`ingress.rs#serve_tls`), and no step above
restarts it. A till's connection to the master is a connection to the supervisor: it stays open
through the handover, and the next request on it goes to the new API. **What holds new requests**
is the ingress's own forwarding: where it opens its loopback connection today, it first waits while
a hold is on, in each of the three functions that open one. The shop's network and the console go
through `ingress.rs#forward`. An org's address through the cloud does not: the tunnel dials the
API's port itself, in `http_stream` and `ws_stream`. So the hold and the count are in those two
functions as well, as built: all three dial through one `Way` (`ingress.rs#Way::dial`). The ingress
counts the request before it looks, and the drain waits for that count too and then asks the API
once more, so no request that saw no hold reaches the API that runs after the drain, but one whose
client has gone: it leaves the ingress's count at once, and may still wait in the API's socket (row
83). Both are plain code in one process, the same on Ubuntu and on Windows. No socket and no
descriptor passes between two processes on either.

**Who decides what runs** does not change. The supervisor starts in standby only the version the
helper's state names, from the directory only the helper writes. What it is asked over its pipe
decides when and how, never which version.

**What a version must carry** to be handed over to, in its signed `HOME.json`:
- that its API knows standby;
- the oldest supervisor its API runs under. The supervisor that hands over is the version before's,
  as the helper is the last known good version's, so the new API gets the environment an older
  supervisor builds.

And in the `HOME.json` of the version that runs: the oldest API its supervisor starts. Both are read before the
standby is started (`standby.rs#prepare`).

A bundle that says neither is switched to by a restart, as today. So is the first version that
carries the handover: the supervisor that runs before it cannot make one.

**Steps 7 to 11 are built** (`packages/server/src/handover.rs`, FR-20.127), and the helper's steps 2, 6 and 12 with
them (`helper/by_handover.rs`, FR-20.138). No supervisor says the word below yet, so nothing asks for them in a shop. Two
real APIs under the real supervisor hand over in CI (`packages/tests/src/two-real`). The schedulers are
paused before the hold begins, so a pause that is refused has held nobody. That the version before starts again, and only once
the new API's process is gone, is held by one value, which goes with that process and is let go at its end, however the
handover ends (`supervisor.rs#Halted`).

**What the supervisor that runs must say** before the helper hands over: that it knows the restart
that follows, a word of its status that the block "The restart that follows" adds. A handover
leaves the version unconfirmed until that restart, and a supervisor that does not know it would
make the night's restart in place and bring the version before's API back under a pointer that
names the new one. Under a supervisor that does not say the word, the helper switches by a restart,
as today (row 86). The word is `restartThatFollows: true` at the top of its status (`updates.rs#RESTART_THAT_FOLLOWS`).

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
| A request being served when the hold begins | Its answer, as on any day. | It ends on the API it began on. The drain waits until both of that API's counts are zero, its own of the handlers that run and Bun's `pendingRequests` (`packages/api/src/unified.ts`), and the ingress's count of the requests on their way to it too, taken at every dial of its port, the tunnel's too (row 83). Neither of the API's two is enough alone. Its own (`packages/api/src/front/handlers-in-flight.ts`) is up as a handler begins and down as it settles, so it does not hold an answer still being sent, a file or a stream, whose handler has settled. `pendingRequests` holds that one, and forgets a request as its client's connection closes, while its handler runs on. The stop as built reads both (`graceful-stop.ts#waitForWork`). If the request outlasts the drain, the handover is called off, never the request. |
| A request that arrives during the hold | One slower answer, by the seconds of the hold. The page waits for it: the web app's HTTP client sets no timeout of its own (`packages/ui-shared/src/composables/useHttpClient.ts`). A sale that reaches the new API before the till's device is back on it waits for the device, as built since #869: the API that stops marks the device's bridge as lost when it closes it (`packages/api/src/websocket/fiscal-bridge.ts`), and a request that may print waits up to 5 seconds, before its handler, for a bridge lost in the last 60 (`packages/fiscal/src/bridge-hold.ts`). Only a device not back by then is refused: the printer is not connected (row 27). | It was never sent to the API that stops. It runs once, on the new one. Nothing is sent to the device and nothing written while it waits. A sale refused for its printer is refused before anything is written, so it draws no number and prints nothing (`assertPrinterConnected`, `packages/api/src/invoicing/lib/cash-register-till.ts`). The check is skipped when the org's `requireConnectedDevice` is off, and such a sale is then booked with no receipt. |
| A request still held when the hold's budget ends | 503 with `Retry-After`. The page does not ask again: its client sends nothing again by itself but a refused session, and reads no `Retry-After` (`useHttpClient.ts`). It shows its words for a server error, and the sale's basket stays, to be paid again. | It never ran. The till takes a 503 as a final answer, so the person's next press carries a new `Idempotency-Key` (`isOutcomeUnknown`, `packages/ui-shared/src/composables/idempotency.ts`). That is safe only because the held one never ran. The same key goes again only when the outcome is unknown: no answer, a 408, 502 or 504, a 409 that says the key is still being worked, or a 503 that says the device's holder did not answer. Then the key lives on the document the request made, unique in its org, and the same key with the same body is answered with what the first one did, before anything is drawn (`packages/services/src/biz/hot-path-key.ts`, `packages/api/src/invoicing/controllers/pos.controller.ts`, `packages/db/src/indexes/guard-indexes.ts`). |
| A read the till's page makes by itself, such as the device's presence every 15 seconds while its tab is not hidden | One slower answer. Held past the budget, the words for a server error, though nobody pressed anything (`useHttpClient.ts`). | It reads only. |
| A person who leaves or reloads the till's page while a sale waits | The browser asks first, since the basket is not empty (`askBeforeUnload`, `packages/web/src/modules/invoicing/pos/views/PosTerminalView.vue`). One who leaves anyway loses the basket and the sale's key: both live in the page's memory (`packages/ui-shared/src/composables/idempotency.ts`). | Not yet. If the held request is still forwarded and the basket is rung up again, it is booked twice, with two receipts. The design asks the ingress to drop a held request whose client has gone, and the till to keep an unanswered sale's key and basket until a final answer, in storage that outlives the page and its window. |
| A fiscal bridge, the WebSocket of a till's device | Usually nothing. The desktop app connects again one second after the close, whatever its code (`packages/desktop/src-tauri/src/bridge.rs`). The sale page reads the device every 15 seconds while its tab is not hidden: if a read falls in the seconds it is away, the page says the printer is not connected and greys the pay button until its next read, up to 15 seconds after the device is back. | The API that stops closes it with 1012, and frees the device's presence row first (`packages/api/src/websocket/fiscal-bridge.ts#closeAllBridges`). That checks nothing itself: the stop calls it after its wait, which ends when nothing fiscal is in flight or at its 25 seconds. In a handover the drain has found nothing fiscal in flight before the stop. The till connects again through the ingress. Its first step is a request for its credential, which the hold holds like any other, so it lands on the new API. A sale that meets the device away waits for it up to 5 seconds, and is refused before anything is written when it is not back (row 27). |
| A fiscal device the API holds itself over TCP: a printer on the shop's network that no desktop app and no browser holds | Usually nothing, or a payment a second or two slower. A device that does not open again: the till's page says that the printer is not connected, as on any day it is away, until a person presses Connect. | The API that stops lets it go (`graceful-stop.ts`), and today only a person's Connect opens one (`packages/api/src/controllers/fiscal-device.controller.ts`). So the device's document keeps that the server holds it, and the API told to serve marks it as lost and opens it again after its word that it serves (step 10). A sale that reaches it first waits up to 5 seconds, as for a bridge, and is refused before anything is written when the device is not open by then (row 94). |
| Any other WebSocket | It closes and connects again. | It is a pipe through the ingress to one API (`ingress.rs#forward`, or the tunnel's `ws_stream`) and ends with that API. It books nothing. |
| A fiscal command in flight | The receipt prints to its end. | The next paragraph. |
| A till's open receipt | Nothing. | The paragraph after it. |
| A scheduled job in mid-run | Nothing. | The drain counts the scheduled runs in flight: while one runs, the drain does not empty, and the handover is called off and tried again (row 55). One that only waits for another server is not waited for: its call is ended by the pause (step 8), and it is made again whole, by the API that serves then. A move of an organisation is the exception: a copy that stops arriving is a move that failed, so its calls go to their end. `GET /work` names the job of the moves alone, and cannot tell a step of a move from its look for one every ten seconds. So the supervisor reads the move's own record (`GET /moves` on the control socket, `packages/services/src/biz/move/moves-in-work.ts`), before the handover begins and while it drains: with a move in work no second API is started, and one found later calls the drain off. A stop as built, at any restart, cuts a run in flight, and the run is made again once its lease lapses. So each scheduled job must be safe to run twice, by its unique keys or its markers. |
| A background task in mid-run: work the API goes on with after its request has answered, such as a document import's commit, a files commit or a backup (`packages/services/src/background/task-owner.ts`) | Nothing. | The drain also counts the tasks this process runs, until the write that ends each is made, and the journal entry made after a booking has answered: while one runs, the drain does not empty, and the handover is called off and tried again (row 58). The task ends on the API that began it. A stop as built, at any restart, cuts such a task: it stays in work until the sweep that looks for lost tasks fails it, the person starts it again, and what was already booked is refused document by document, so nothing is booked twice. The document it was cut in is booked whole or finished by the second run (FR-20.133, #1563). That holds for an import of documents. An import of opening stock is the exception, as built: it changes the levels row by row and writes its one movement at the end (`packages/api/src/warehouse/lib/opening-stock.ts`). So a run that a stop cut has changed the levels of the rows it reached with no movement written, and the run started again writes a movement for the rest only. The drain's count keeps a handover from cutting it; a stop as built can (row 75). An audit entry written after its answer is neither a request nor a task, and is counted by itself (`createAuditEntry` and `recordAuditEntries`, `packages/services/src/biz/audit-log.service.ts`): the drain waits for it, a price run's thousands among them, and so does every stop, for as long as it waits for a request. |
| A person signed in | Nothing. | The supervisor gives the new API the keys it gave the old one (it builds that environment, `packages/server/src/config.rs`), so a session made under one is read by the other. The handover's lane signs in before and sells after. |

**A fiscal command in flight is never cut**, by four things in a row:
1. A handover begins only when the API that runs says none is in flight (the gate, at step 6).
2. During the hold no new request reaches that API. One that found no hold just before it began is
   counted by the ingress from before it looked, wherever it came from, the tunnel included, and
   the drain waits for it as for one inside (row 83). So only what is inside it already can begin a receipt. A whole receipt, from its
   first command to its last, is one counted operation
   (`packages/fiscal/src/in-flight.ts#fiscalOperation`): the count cannot fall to zero between
   "open" and "close". Fiscal work also runs with no request in flight, such as the time sync, and
   the drain counts it too. So is the status read the hub asks of an Eltrade after its bridge
   registers (`packages/api/src/websocket/till-printer-ask.ts`): it goes through the counted printer,
   so the drain waits for one begun before it. None begins during the drain: a device whose bridge
   registers then is asked after it, by this API when the handover is called off, else by the new one.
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

**What the API that stops holds, and how the API told to serve has it again.** Only what lives in
the database or in the till outlives the process. Each thing that API holds in its memory or by a
connection, and that a shop needs to sell:
- A fiscal device it holds itself over TCP: the new API opens it again after its word that it
  serves, from the mark on the device's document (step 10, row 94).
- A fiscal bridge, a desktop app's or a browser till's: the till connects again by itself and
  registers on the new API, which accepts bridges when it is told to serve. The presence row is
  taken over at once by the same desktop app or tab, or freed by the new API when the API before
  it was ended (rows 27 and 32).
- The mark that a device was just lost, which makes a sale wait for it: it is written on the
  device's document as well as in memory (`bridgeLostAt`, `packages/fiscal/src/bridge-hold.ts`), so
  the new API reads it, and writes it itself after an API that the supervisor ended (row 9).
- The leases: given back by the stop and taken by the new API when it is told to serve. One that
  an API ended by the supervisor kept lapses by itself (row 81).
- Scheduled runs and background tasks: the drain lets none run into the stop, and the new API starts
  its schedulers after its word (rows 55 and 58).
- A receipt open on a device, and the device's turn: the drain lets none stay open into the stop.
  The refusal of a till in its turn is read from the rollout's record, a document ("The turn").
- The time sync, and the verification of the server's clock it reads, which lives in memory
  (`packages/fiscal/src/clock.ts`): its first run, made when the schedulers start, verifies the
  clock again and sets the devices open then. A device opened after it is set at the next run, as
  one a person connects is today. A sale reads neither.
- A sale's key and outcome, a till session, a person's session: on the document, or read with the
  keys the supervisor gives every API it starts (the table above).
- A cache a sale reads, such as where an org's home is (`packages/db/src/home/home.ts`): filled
  again from the database at its first read.
- Every other WebSocket: it closes and connects again (the table above).

### A till's page and its fiscal device across the hold

What a till does today while the server makes it wait is mostly right already. The design asks a
few things more, at the end of this part.

**A request that waits is answered, not cut.** The web app's HTTP client sets no timeout of its own
(`createHttpClient`, `packages/ui-shared/src/composables/useHttpClient.ts`), and the till's calls
add none (`packages/web/src/modules/invoicing/api/pos.ts`). A request held for the 10 seconds of
the budget gets its answer. The pay button turns while it waits, and the basket holds still until
the answer is in (`completeSale` and `basketFrozen`,
`packages/web/src/modules/invoicing/pos/views/PosTerminalView.vue`).

**A 503 or a 502 reaches the person.** The client sends a request again by itself only after a
refused session, and only once. It reads no `Retry-After`. For an answer of 500 or more, or for
none, it shows its words for a server error at the bottom of the screen. A read the page makes by
itself does the same, though nobody pressed anything.

**The key of a sale.** The key is made when the pay button is pressed, for the body that press
sends, and kept until a final answer (`createIdempotentAction`,
`packages/ui-shared/src/composables/idempotency.ts`). It goes again with the next press only when
the outcome is unknown: no answer, a 408, 502 or 504, a 409 that says the same key is still being
worked, or a 503 that says the device's holder did not answer (`isOutcomeUnknown`). The basket
then stays frozen, so the body is the same, and the server answers with what the first did, before
it draws a number or a receipt (`packages/api/src/invoicing/controllers/pos.controller.ts`,
`packages/services/src/biz/hot-path-key.ts`). Any other answer ends the attempt. So after the
hold's 503 the next press is a new key. That is safe only because a held request never ran.
Opening and closing a till session and a storno follow the same rule. The till's page makes no
cash movement of its own: the opening float travels with the opening.

**Where a sale can be booked twice.** The key and the basket live in the page's memory. The
browser asks before a page with a basket is left (`askBeforeUnload`, `PosTerminalView.vue`), and a
new build is offered, never forced, while the tab holds a sale (`packages/web/src/stale.ts`). A
person who leaves anyway, while the sale's request is held or running, loses its key. If that
request is still served and the basket is rung up again, two sales are booked and two receipts
print. The design closes it twice: the ingress drops a held request whose client has gone, and the
till keeps an unanswered sale's key and basket until a final answer, in storage that outlives the
page and its window, so a reload, a closed window and the desktop app's own restart all find it.
In the desktop app the page's address can change between two starts: the app's own proxy takes
another port when its saved one is taken (`packages/desktop/src-tauri/src/proxy.rs`), and a
browser's storage is kept by address. So in the desktop app the sale that waits for its answer is
kept by the shell, in the app's own data directory, and in a browser in the page's storage.

**The bridge comes back by itself.** The desktop app reads every close the same, 1012 or any other
code: it connects again one second later (`run` and `next_attempt`,
`packages/desktop/src-tauri/src/bridge.rs`; `backoff_secs`, `presence.rs`). A try that fails is
followed by others after 2, 4, 8, 16 and 32 seconds, then every 60, for ever. Only a refusal that
is final stops it, such as a revoked or outdated desktop, a device taken from it, or a credential
refused. Each try asks for its credential first, with 20 seconds to answer, then opens the port,
then upgrades with 15 seconds to answer, then registers. A try that meets the hold waits it out,
and the new API serves it.

**The sale page sees it late, or not at all.** When the desktop app holds the device, the page
reads whether it is connected every 15 seconds, but not while its tab is hidden, and at once after
a sale refused for it (`readPrinter`, `PosTerminalView.vue`). While it reads the
device away, it says the printer is not connected and greys the pay button (`saleBlocked`). So the
device shows as away only
if a read falls in the seconds it was away, and then until the next read: up to 15 seconds after
it is back.

**A payment while the device is away waits for it, and is refused, never half done.** Since #869 a
request that may print waits up to 5 seconds, before its handler and before anything is sent or
written, for a device whose bridge was lost in the last 60 seconds, and the API that stops marks
each bridge it closes as lost (`packages/fiscal/src/bridge-hold.ts`,
`packages/api/src/websocket/fiscal-bridge.ts`). A sale whose device is not back by then is refused
before anything is written, so it draws no number and prints nothing (`assertPrinterConnected`,
`packages/api/src/invoicing/lib/cash-register-till.ts`). That check is skipped when the org's
`requireConnectedDevice` is off. The basket stays, and the next press is a
new key. A retry with the key of a sale already made is answered from that sale, before the
printer is asked. A sale is booked without its receipt when a print fails after the device was
found, and, in an organisation that turned `requireConnectedDevice` off, when the device is still
away after that wait: the check that would refuse it is skipped, as that organisation chose
(`cash-register-till.ts`). Across the handover the first needs a bridge closed with a command in
flight, which the drain rules out, and the second a device not back within the 5 seconds.

**What a person at the till sees.** Usually nothing. At worst a payment waits up to 40 seconds
before the words for a server error: the page sends it again by itself twice (decision 21), so it
waits three budgets of 10 seconds in the hold and two `Retry-After`s of at most 5 between them. One
that gets through waits a few more seconds for its device. Only a device that is not back within the 5 seconds makes
the till say, for up to about 15 seconds, that the printer is not connected, and then it sells
again by itself. Nothing is sold or printed twice.

**Three parts of what follows are built** (#1281). An unanswered sale outlives its page (FR-20.135,
`pos/kept-sales.ts`, `kept_sale.rs`). And (FR-20.134) the hold's 503 names itself and the client
sends such a request again (`ingress.rs#not_sent_body`, `useHttpClient.ts#resendAfter`), and the page reads
its device every 2 seconds for a minute after it went away (`pos/device-reads.ts`). What this part says of
today is of before them. The code goes only to a client whose `Accept` names JSON and no page: the
desktop app reads a code it does not know as a refusal, and must go on reading the plain words.

**What the design asks.** The hold's 503 names itself, and the client sends such a request again
by itself, with the same key. A held request whose client has gone is dropped. An unanswered sale
outlives its page. The wait a sale gives a device that has just left is built: the design proves it
across a handover, and gives it to a sale where the supervisor ended the API that stops, which
marks nothing (row 9). The page reads the device every 2 seconds while it reads it away. A
version says in its signed `HOME.json` the oldest desktop app it needs; today nothing states one,
and the hub's minimum is the operator's own setting, empty by default. An update whose line names a
desktop app above the build a till runs waits until that till has updated. The
tills that count are the desktops registered to the server and not revoked, a till that somebody
else installs among them. Such a wait is a closure of the gate by a till: it counts toward the
alarm after seven windows, as an open till session does, and the update's line names the till. A
till switched off for good holds the update until a person revokes it, and the alarm says which
till it is. The page that runs during a handover is the version before's, so the page's part of
this ships in a release before the first one a shop takes by a handover (decision 23). One thing
is asked of the desktop app: its shell keeps the sale whose answer has not come (decision 22). Its
bridge needs nothing: it is back one second after any close, and it never gives up on a 503 or a
timeout.

**A page older than that release** may still be open on a till when a handover comes. It is safe
across the hold all the same. It waits as any page does. The hold's 503 is a final answer for it,
and the request that got it never ran. A request whose page left during the hold is dropped by the
ingress, which is the supervisor's part and is there at every handover. What such a page lacks is
the sending again by itself, so the person presses once more, and the kept sale, so leaving the
page while a sale is being served can still cost a second sale, as it can today.

### The database across the handover

For the time of a standby two versions of the API are connected to one `mongod`. Only one of them
ever serves.

A migration's step is of one of three kinds:

| Kind | Where it is named | When it runs | Why |
|---|---|---|---|
| marked as safe beside the version before | a list in `packages/migrations/src/registry.ts`, beside `CONTRACT` (new) | in standby, and once more when the new API begins to serve | It adds and never changes: a field, a collection, a plain index, a fill that can be applied again. The second run takes what the version before wrote in the old shape meanwhile, and is bounded by what was written since its first: it finds those documents by an index, the time field's included, from the time its first run began, and never by a scan of the collection, so it takes seconds of the hold, however long the first took. Few collections have such an index today: a step whose documents have none cannot be marked, and goes on the third list, so its release is switched to by a restart at the quiet gate (row 7). The test of the block "An API that starts beside the one that runs" times it. A failed version's steps are applied again the same way today (`packages/migrations/src/start.ts`). |
| contract | `CONTRACT`, as built | when the version is settled (today: confirmed) | It removes what the version before reads. |
| any other | a third list in `registry.ts`, beside the other two (new) | never in a handover | Below. |

**A handover runs no step that is not marked.** One step that waits and is not marked makes the
update a restart at the quiet gate, where it runs as today: with the version before stopped, right
after the backup, with no till open. Two reasons:
- Such a step may change what the data means. The one built so far rewrote line totals, and the
  version before would misread them for as long as it still served.
- In a shop that trades, sales are booked between the backup and the handover. A backup that old
  cannot be restored without losing them. So nothing may run in a handover that a failure would
  need the backup to undo.

Every step built so far is unmarked: the contract steps are on `CONTRACT`, and every other goes on
the third list. A new step is put on one of the three lists when it is written, and a test fails one
that is on none.

**The compatibility version** of the database
([nodes.md](nodes.md#the-databases-compatibility-version-plan-step-p1-2)) is not touched by a
handover. `mongod` does not stop, so nothing is judged that step 1 did not judge, and nothing is
raised. A bundle that carries another `mongod` is switched to by a restart.

**The indexes.** The API builds what its schemas declare when it connects and never drops one
(`packages/db/src/indexes/verify.ts`); a drop is a migration, and a contract step. In standby the
new API builds none by itself: `packages/db/src/connection.ts` has that way of connecting already.
A plain index is built by a marked step. A unique index binds the version before as well: once it
is built, a write of the version before that breaks it fails, during standby and after a way back.
So a new unique index waits for settled, like a contract step, but in two cases, which the step
names. In the first the version before already keeps the same rule. The second is a guard index, a
unique index that code relies on to refuse a second write (`packages/db/src/indexes/guard-indexes.ts`),
on a field that only the new version writes, holding only the documents where that field is set.
The version before never writes that field, so no write of it can break the index, and the new
version's code needs the index from its first write: without it a second write would go through
for seven days. Such an index is built as a plain index is, by a marked step. No code relies on an
index that waits for settled: a guard on a field that the version before writes too comes over two
releases, the index in the first, where it waits, and the code that relies on it in the second.
The block "Settled" builds that: a unique index that a release adds is declared as waiting for
settled, as kept by the version before, or as a guard on a field only the new version writes; the
API builds one that waits only when it is told that the version is settled, as it runs the contract
steps then, and a test fails a new unique index that does not say which it is, and a guard index
that waits.

What a new version may do, and when:

| When | It may |
|---|---|
| in standby | read; run its marked steps; build plain indexes, and a guard index on a field only it writes |
| as it begins to serve | run its marked steps once more, on what was written since their first run; take the leases and the bridges |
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
quiet gate, which is today's gate, with no till open. That gate also asks whether a till holds the
turn, and waits while one does, for at most 15 minutes from that till's install, the moment its
check after the update counts its window from, so the gate waits as long as that check can. A
per-machine till that holds the hub's yes, which takes no turn, counts as holding one
([The way back, build by build](#the-way-back-build-by-build)). The
block that builds the turn puts that question into today's gate ([The gate](#the-gate)), so the
gate asks it before this restart exists, from the first night tills take turns. A
turn not yet at its install is short: the hub takes it back after 2 minutes without a word, and
holds it for a shell from before the turn 20 minutes at most
([One till at a time](#one-till-at-a-time)). A till that was switched off in its install does not
hold the server's restart. It takes a backup first, as it does today for
a switch whose restart was lost (`helper.rs#restart_lost`), restarts the service, and watches it as
today. The night's restart for replaced libraries is not that restart. As built, it starts the
supervisor's own program again in place, and the API beside that program, never from the pointer
(`packages/server/src/night_restart.rs`). After a handover that would bring the version before's
API back, with nothing written down. So while a handed-over version waits for the restart that
follows, the night's restart is not made in place. The supervisor asks the helper for the restart
that follows instead, at the same gate: through the service and from the pointer, with its backup
and its watch. An ask the helper does not take is made again at the next night's gate, and costs
that night and nothing else. The replaced libraries are loaded by it too. Both halves, the helper's ask and the
supervisor's night, come in one block, "The restart that follows", which adds to the supervisor's
status the word that it knows them, and the helper hands over only under a supervisor that says it.
A supervisor from before that block would restart in place: as built, its night's restart waits
only while the version the helper watches is its own home's (`night_restart.rs#decide`), which
after a handover it is not (row 86).

It is short because nothing else is in it: the version is on disk and proven, its marked steps have
run, the backup is before it. What it costs is the restart's own number, its longest stretch in
the table at the top. It is rare in the sense that counts: no one selling meets it.

Until the restart that follows, the version is not confirmed, so no newer version installs: the
helper looks for no update while an attempt is marked (`packages/server/src/helper.rs`). So a
handover with no one to ask for that restart would leave the master on one version for good, which
is why the helper hands over only under a supervisor that says it knows it (row 86). A shop
that closes has the restart the same night. A shop that never closes takes one new version by a
handover, and the next only after a person's restart, at a minute they choose; the master says
each day that it waits, with the alarm after seven windows as built.

Built (FR-20.146): `restart_that_follows.rs` (when, and what is said) and `helper/follows.rs` (made). Here a window counts toward the
alarm whatever shut the gate, not a till alone, since nothing newer installs before this restart. With `UPDATE_AUTO=off` it does
not come by itself: the status says so, and what the owner can do.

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
(`night_restart.rs#decide`), and whether a till holds its turn (#1287), for the same 15 minutes at most
from its install. An organisation that is freezing for a move to another home still counts in all of
them (`db/home/home.ts#hubScope`): its tills are this server's until the move is done.

After this design there are two gates:
- **The handover's**: automatic updates on, inside the window, the network settled, memory for a
  second API (below), and no fiscal command in flight at that moment. It does not ask for closed
  tills. A till session is a document. The handover stops no till's page and loses none of its
  requests. Like the restart's gate, it asks whether a till holds the turn, and waits while one
  does, for at most 15 minutes from that till's install, the moment the till's check counts its
  window from: a till in the check after its own update would otherwise find the server's build
  changed under it, a reason that never changes back, and end *held*, waiting for a person, with
  nothing wrong. A per-machine till that holds the hub's yes with no turn counts as a till that
  holds the turn, for at most the same 15 minutes from its `installing`. A till given the turn
  just after the gate asked can still meet that (row 84).
- **The restart's**: today's, no till session open and no fiscal command in flight, and no till
  that holds the turn, as above. It also asks how many background tasks the API runs, the count
  the drain reads, and stays shut while one runs, since the restart's stop would cut it (row 75).
  A task that held a whole window is not counted in the next, as in the drain (row 60).

The question of the turn is built by the block that builds the turn, "The turn", in today's gate
(`updates.rs#gate`) and in the API's answer to it, which says whether a till holds the turn and,
once that till's install has begun, since when. It reads every yes the rollout's record keeps: a
turn's, and the yes with no turn that "The per-machine build goes back" keeps there for a
per-machine till. So from the first night tills take turns, the
server's own update waits for a till in its turn, though it is still a restart as built: a shop
that closes at night waits for that block, and for no block of the handover, before it has the
wait. The handover's gate asks the same question once a handover is built.

So the gate of a handover can ask only for no fiscal command in flight and no till in its turn,
beside the window and the settled network, and a shop open at night takes the new API in its
window. The window stays, because a version with a fault shows it to whoever is selling: at night
that is the fewest people, and the watch is over by morning. A shop open at night keeps the usual
window, by the owner's ruling (question 1 below).

**Which gate wakes the helper.** Today the supervisor wakes the helper for an offered version only
at today's gate (`updates.rs`), which stays shut while a till session is open, and the kind of
switch is known only once the helper has the bundle (step 2 of the handover). So once a handover is
built, the supervisor wakes the helper for a version whose kind is not chosen yet when either gate
is open: in a shop open at night that is the handover's, which opens with tills open, and on a
machine with too little memory for a second API the restart's. The helper chooses the kind as soon
as the bundle is unpacked and writes it in the update state with the version. From then it asks only
that kind's gate, and the supervisor wakes it for that version only when that gate is open. A
handover that the supervisor refuses for memory (row 4) is written as a restart. A window counts
toward the alarm after seven, as today, when a till kept shut every gate that could wake the helper
for that version. The supervisor's answer to the helper's ask of the gate (`update-gate`) says both
gates. The block "The helper switches by handover, and goes back by it" builds the two gates (its
step 4), after "The turn", which builds the question of a till that holds the turn in today's gate
(row 95).

Built (FR-20.137): the two gates, the wake, and the kind in the update state (`updates.rs#Gates`, `#wake_gate`,
`helper.rs#choose`). The supervisor has the second gate only once it says that it knows the restart that follows, as it
does since FR-20.146; one from before it has today's gate alone. One shut for too little memory wakes nobody: the restart's gate does, and the
helper that is then woken writes the version as a restart.

Built (FR-20.150, #1875): both gates also stay shut while a backup is at work (`backupsInWorkSecs` in the API's status: how long each has
run, a restore, an upload and `lgr-server backup now` too), the one taken before an update left out: the drain waits for a backup no longer
than its 5 s, and would call the handover off, and a restart's stop cuts it. The helper is woken at the first look after it, not an hour
after the wake that met it. One that began before the window before did holds nothing any more (row 60), in the drain neither. A window in which a try was called off, by whatever was at work,
counts toward the alarm as one kept shut does. After two nights that a backup held, one is waited for half an hour at most (FR-20.151, #1883).
One that died with its API is not one that ended, though the next API has its process id (FR-20.156, #1911).

FR-20.20 says an update installs "never while a POS session is open", and that a switch is "a
pointer change and a service restart". A handover keeps both for the restart and changes both for
the API. That is a new requirement beside FR-20.20, never a new text of it. Each block that
changes the behaviour adds its requirement under the next free FR-20 number, in its own change,
and nothing is renumbered.

### Memory and disk on the smallest machine

**Memory.** From the start of a standby to the end of the API that stops, the machine runs one more
API: for the proof and the drain that is tens of seconds, and with a long marked step it is
minutes. `mongod` and its cache stay one (half a gigabyte of cache on a machine under 8 GB,
`packages/server/src/mongod.rs`), and nothing is copied.
- Before it starts a standby, the supervisor asks the system how much memory is free. With less
  than one and a half times what the API that runs uses, there is no handover: the update waits for
  the quiet gate and restarts, and there are never two APIs at once. The status says so.
- What cannot be read counts as too little. The refusal says the figures, free and needed.
- A standby that is not proven in three minutes, its marked steps aside, is stopped. So is one
  whose marked steps still run when the window ends, and one that is proven and is not asked for
  the handover within 60 seconds (row 5). To tell its marked steps from a start that hangs, a
  standby opens its control socket before it connects to the database, and says where its start is
  (`packages/api/src/front/standby.ts#StandbyPhase`). Until it is ready it refuses to serve.
- A way back that a person asks has no window. Its marked steps get three minutes from the start of
  the standby: the version gone back to ran them before it was left, so only what was written since
  is left to do, which takes seconds. Past that the way back is made by a restart.
- The API that stops is not kept in standby afterwards (see the way back).
- What the second API costs at the peak on a machine with 4 GB, on Ubuntu and on Windows 11, is
  measured by the lane of the block "The supervisor hands over".

**Disk.** The versions on disk are those kept today: the one that runs, the last known good, the
one before it, and during a watch the attempt's two (`install.rs#keep`), as during the watch after
a way back that a person asked the version left and the version gone back to (row 21). The design
adds none beyond those.
Holding the contract steps for longer keeps what they would remove for those days. What one version
takes on disk: TBD (by hand: a version's directory on disk).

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
| 5 clean minutes | the supervisor up and the API serving | the new API serving since the handover, with no exit; each second it does not serve takes ten back |

A verdict has no way off the failed list, so three things that say nothing of the version make none (FR-20.140). The watch's
clock counts a gap of more than 15 seconds between two looks, by which it knows that the machine slept, as 15 seconds, and the
supervisor looks before it judges. A second not served costs ten and does not begin the five minutes again; an API that does not
serve some seconds of each minute still never runs clean. One look alone with no answer within its two seconds costs only its own
time, as a good API's on a machine whose disk is busy: a refusal, or a second look with no answer, costs the ten. And while the supervisor judges, the helper takes its
word and its clock, never the seconds the API says it is up. A supervisor that says nothing for 20 minutes is a failure as before.

The supervisor also counts the errors among the answers the ingress passed since the handover, beside
those of the version before. The status and the cloud's page of the node show both. That count is for people, and no
rule goes back on it: one broken report asked again and again would throw out a good version.
Built (FR-20.140): `ingress.rs#ErrorAnswers`, the status's `errorAnswers`, a line of `lgr-server status`, and the servers' pages of
lgrai.app. It ends with the restart that follows or a way back.
- Both are of so many answers, never of an hour: the hour before a handover is mostly one of a closed shop.
- It is over all requests, those the pages make by themselves too, so a few sales that fail are a small share of it, and a page that
  hangs is not in it: its client leaves first. The pages and `lgr-server status` say so beside it, and that a 503 is none.
- A request whose own client broke its upload off is not counted.
- An error is an answer of 5xx, or a request the API took and did not answer. A 503 is none: the API says it on purpose (a receipt
  that did not print, a VAT number that cannot be looked up, a stop). A fault that a new version answers with a 503 is not seen here.
- An API that is down answers no error, so how often it ended by itself stands beside the count. Before it answered or ended,
  nothing is said, and nothing of the version before where nothing of it was counted since the supervisor began.
- The version before is the supervisor's own. A version gone back from is never the next one's "before".

**After the five clean minutes, until the restart that follows**, the supervisor goes on counting
the new API's exits and the minutes it does not serve, by the same numbers. The version is not
confirmed yet, and in a shop that never closes that can last days. Three exits in ten minutes, or
three minutes with no API that serves, are then a verdict of the watch as before, with the same way
back (rows 11, 12 and 80). The word the tills' turn reads still ends at the five clean minutes.

The verdict is the supervisor's and the way back is the helper's, as every change of the update
state is. The supervisor says in its status that the watch failed and wakes the helper, the one
thing the service account may start. The helper records the failure first, as today, and asks for
the handover in reverse. If the supervisor does not answer, or the handover in reverse fails, the
helper goes back as built: stop, pointers, start. A handover in reverse whose drain does not empty
is tried again every 10 seconds for 60 seconds, as one that a person asks is. Then it has failed,
and the helper goes back as built with no question, since a version that failed must not stay.

**A way back by a restart waits for fiscal work.** Before it stops the service, the helper asks the
API, through the supervisor, whether fiscal work is in flight, as the gate of an update asks it,
and how many background tasks it runs, the count the drain reads, since a stop would cut one
(rows 58 and 75). The question has three answers: fiscal work or a task is in flight; none is; or
no answer within 5 seconds, because the API is not running, is restarting, or hangs. While fiscal
work or a task is in flight, the helper waits for it to end, asking every second. The way back the
helper takes by itself, when a version failed inside the watch, waits up to five minutes and then
goes on: a version that fails must not stay. No answer means that nothing can be waited for.
Unlike the gate of an update, which reads an API that cannot say as busy, a way back reads it as
nothing in flight: an update can wait, a shop with no server cannot. The helper's own way back then
goes on at once. The API's stop waits for each fiscal operation in flight until it ends: an
operation's wait for its device's turn counts too, up to 330 seconds
(`packages/fiscal/src/device-turn.ts`), and then the longest time a driver gives an operation.
Requests that are not fiscal keep the 25 seconds. Three limits outside the API end that wait sooner
today. The supervisor's grace for the API: the stop's 25 seconds and 15 more. On Ubuntu the service
manager's limit for the whole service: 30 seconds in its unit. On Windows the helper's own wait for
a stop it asked: after two minutes it ends the service's process (`packages/server/src/pointer.rs`),
and the supervisor's job ends the API with it. The service's wait hint on Windows, 180 seconds,
ends nothing by itself: it says how long a controller should wait before it calls the stop hung.
All are raised above the longest an operation can take, its wait for the turn with it: the
supervisor's long grace for the API is that time and 15 seconds more, the service manager's limit
and the wait hint are above the whole stop the supervisor then makes, and the helper's own wait is
above them. That whole stop is more than the grace, as built (`packages/server/src/child.rs#stop`).
The supervisor asks the API to stop, for up to 5 seconds, waits the grace, and on Ubuntu, where it
can signal, waits the grace once more after its signal. Then it stops `mongod` the same way, with
`mongod`'s own grace of 30 seconds (`packages/server/src/mongod.rs`). A limit under that ends
`mongod` in mid-stop. The helper's own unit on Ubuntu gives it 45 minutes
(`lgr-server-update.service`, written only by a package), and that stays: a watch, a way back's
five minutes of waiting, such a stop and the watch after it can pass them. The service manager then
ends the helper. Since "The way back at the server" the supervisor wakes it again while the update
state's mark stands and no helper runs, and that run takes the watch up again (row 21).
The supervisor keeps the long grace only while the API's status still says that fiscal work is in
flight, which it asks each second on the API's control socket. The API's stop closes that socket
after its wait for fiscal work, the bridges and the devices, and before the database, whose close
has 2 seconds (`packages/api/src/front/graceful-stop.ts`), so the status can be read through the
whole fiscal wait. With none in flight, or no answer, each of its waits
for the API is today's grace, the stop's 25 seconds and 15 more, so a stop that hangs with nothing
fiscal in it is ended as soon as today on Windows (row 74). While the service is still stopping,
the helper's watch counts nothing: its minutes begin when the stop has ended, in the watch of an update and in the one it keeps after every way back. On
Windows the helper waits for the stop before it starts the service, so its watch begins after it.
On Ubuntu its restart is one job of the service manager that it does not wait for, and a service
that is stopping reads as not running (`pointer.rs`). Without this, a stop that waits more than
three minutes for a receipt would fail a version that never started, and after a person's way back
the helper would return to the version left from a version before that never started (row 65).
The limits come in two ways. The supervisor's grace and the wait hint are in the
service's own program, and come with the version that carries them. The unit on Ubuntu is written
only by a package or by `lgr-server service install` (`packages/server/src/service.rs`), never by a
bundle's update, and the helper that runs is the last known good version's. So the helper writes
the unit's limit itself, at its start, in a file beside the unit that the service manager then
reads again, and its own wait and its watch come with it: all are in force once a version that
carries them is confirmed. Until then a stop is still ended by the limits as built: at 30 seconds
on Ubuntu, and on Windows at two minutes at most. A fiscal command that begins after the helper's
question is waited for by that stop (row 61). A way back by a restart that a person asks waits the
same way, and is never forced while fiscal work is in flight. When the API does not answer, the
person is told so, and the way back goes on after the yes
([Who asks for the way back, and where](#who-asks-for-the-way-back-and-where)).

The ingress knows whether it began to send a request to the API. While the API is away between
two of its starts, a request it never sent, because the API's port refused it or a hold was on, is
held up to the budget where it is answered 502 at once today, and at the end of the budget it is
answered 503 with the code `server_updating`. It is the handover's hold, used for every restart of
the API under a supervisor that runs. A request whose sending began and whose answer never came
gets the 502 it gets today: its outcome is unknown, the page does not send it again by itself, and
a sale keeps its key (row 51).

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
| after the handover, the new API alive | The watch fails, or a person asks. | The handover in reverse: the version before's API in standby, its proof, the hold. | the hold, measured by the lane of the block "The helper switches by handover, and goes back by it" |
| after the handover, the new API dead | It exited 3 times in 10 minutes. | The version before's API is started behind the hold. | three restarts of the API, then one start, measured by the lane of the same block |
| after the restart that follows | The service fails its watch. | As built: stop, pointers, start. | the way back's longest stretch in the table at the top, at the quiet gate |

### After the confirmation

**As built**, within seconds of the confirmation the supervisor asks the API to run the contract
steps, and asks it again at every later start of the API (`migration_hold.rs#release_when_confirmed`).
It judges that, and the hold it tells each start of the API, by its own version, the one its own
directory names (`config.rs#update_env`): as built the API it starts comes from that directory too,
so the two are one. It raises the database's compatibility version
once the version is confirmed and this start has run five clean minutes, so normally at the
confirmation, when the binaries are of a newer release (`packages/server/src/fcv.rs`,
[nodes.md](nodes.md#the-databases-compatibility-version-plan-step-p1-2)). After the first, the
version before may not read the data. After the second, its `mongod` does not open it. A fault that
shows in the morning's trade meets a version that cannot be left.

The design makes two moments of that one.
- **Confirmed**, as today: the watch has passed. The version is the last known good: what the
  machine starts, what a later update goes back to, and whose helper runs. The version before stays
  on disk as the one before it (`install.rs#confirmed`).
- **Settled**: once the version has run on seven days after the confirmation, or sooner on a
  person's word, but never before the confirmation. Until then the way back is open. A day is
  counted once, by its date on the machine's clock, as the windows kept by open tills are counted
  today (`updates.rs`), and for the version whose API serves that day, never by the supervisor's
  own (row 87).

While the way back is open:
- the contract steps stay held. The supervisor tells every start of the API to hold while the
  version of that API is not settled, where it now says so only while the version is watched
  (`migration_hold.rs#decide`). The version it judges, there and in its ask to run them, is that of
  the API it starts or that serves, never its own: after a handover the two differ until the
  restart that follows, and judged by a supervisor whose own version is settled, a standby would be
  told to try its contract steps, and the version handed over to would be asked to run them at the
  supervisor's next ask, while it is not confirmed (row 87). The same version is the one the API
  records its steps under, and the one left out of the versions whose steps are applied again;
- the compatibility version is not raised: `packages/server/src/fcv.rs` waits for settled where it
  now waits for confirmed. It judges by the supervisor's own version, and rightly: the `mongod` it
  raises for is the supervisor's, and a handover never changes it;
- a new unique index waits, but in the two cases above;
- the version before stays on disk, whole, and can be started;
- no newer version is switched to: two versions are kept, and it would take the place of the
  version before. The update's line says that it waits, and until when.

**What ends it:**
- the seventh day counted. The supervisor wakes the helper, which writes the version as settled;
- a person, sooner: `lgr-server update settle` at the server, or the same on the cloud's page of
  the node. Settle is refused, with the reason, while the version is not confirmed: until then the
  version may still be gone back from by itself, and once settle has run the contract steps, the
  version it would go back to could no longer read the data (row 66). That is how an urgent fix
  reaches a shop inside its seven days: once the version is confirmed, the node is settled, and the
  fix installs at the next gate. A version taken by a handover is confirmed by the restart that
  follows, so in a shop that never closes a person first restarts the server at a minute they
  choose, and settles it after that restart's five clean minutes;
- never a newer offer by itself. And a clock that jumps adds one day at most.

The supervisor's status says which version's API serves, and whether that version is confirmed
and settled. A till's turn reads neither: its yes reads one word of the status, that the version
that runs is still being watched, its API not yet past its five clean minutes
([One till at a time](#one-till-at-a-time)).

**What seven days cost:**
- a shop takes at most one update in seven days, unless a person settles it;
- what the contract steps would remove stays that long: fields, collections and indexes nobody
  reads, on disk, and in every write that keeps such an index;
- a newer database release is used seven days later;
- a release must keep the shape rule (below) through seven days of trade, where five minutes do
  today.

The seven days are the owner's ruling (question 2 below).

### Who asks for the way back, and where

Inside the watch the supervisor and the helper go back by themselves when the version fails it, and
a person may ask too, for a fault in the trade that the watch does not see (row 13). After it only a
person does. There are three doors and one act. The act is the helper's, as root or SYSTEM, which
alone writes the update state and moves the pointers.

| Door | Who | What it needs |
|---|---|---|
| At the server: `lgr-server update back` | an administrator of the machine | Nothing. It works with the API, the LAN and the internet down. |
| In the shop: the server's status page | an admin of an org written on that server | The API that runs, serving that page. That is the usual case when the fault is in the trade. |
| On the cloud's page of the node | the org's admin, or a sys-admin | The server's link to the cloud. |

Every step of the way back itself works with the internet down. Only the third door needs it.

**Between a handover and the restart that follows** (built, FR-20.140, at the first door) `update back` goes back by the handover in
reverse. The ask is written in the update state with the attempt it leaves (`install.rs#GoingBack`, `over`), and the helper makes it,
the run that watches too, so closing the window changes nothing. What is at work holds it for 60 seconds of tries. When it is not
made, the attempt is put back as it was and is watched on, and the person is told why. A restart is then offered, with its gap said
before the yes, only where something at work was all that held it and the version before stood beside the one that serves, proven
(`helper.rs#restart_offered`): a handover never becomes a restart by itself, and with `--yes` it is not offered. Where the version
before did not start, exited, or was never proven, none is: it would leave the shop with no server. The command says so and ends in
1. Nor over a move of an organization or a data step. What is offered is a list, so a reason nobody thought of offers nothing.
That restart is marked as any other person's (`GoingBack.by_restart`): it is watched, and where the version before does not run after
all, the helper returns once to the version left (row 65), confirms it when it runs clean, and stays on it when it does not (row 73).

**At the second door** (built, FR-20.152) the ask is one record of the server's own, written with its audit entry; the names of those the
helper has taken are in its status file (`goBack.asksTaken`), and by them the API ends its word. The helper marks it by the first
door's own code (`helper/page_ask.rs`). What is of the moment, an API that gives no answer, a till in its turn or a switch that is watched,
leaves the ask standing: the page has nobody to put a second question to. **An ask ends**: a person may take it back until the helper has
taken it up, with an audit entry of its own, and it ends by itself after 60 minutes, or once its age cannot be told, the clock set or the
computer started again since. The helper asks the API for it by its name right before its mark, and one that ended is never marked. Once the server went back, the audit log of every organization on it says who asked, from which one and why. After a handover in reverse that was not made, a restart is
offered at the first door alone.

**At the third door** (built, FR-20.153) the yes is one record of the server's row at lgrai.app, with its audit entry there. It goes down the link
at each connection and each look, until the server's word has ended it, and it carries its age by lgrai.app's own clock. At the server it becomes the
one record of the second door, with an audit entry that names the person by what lgrai.app says of them, never as a user of the server. So the end,
the taking back, the taking up and the helper are the second door's. It ends at lgrai.app after 60 minutes too, and each side remembers the names of
those that ended. A server whose health says nothing of its way back does not know the message: nothing is asked of it, and the page names
the command. **The settle** goes the same way under a word of its own (`settleAsk`), since a helper from before it reads the way back's word alone.
The helper judges it under the update lock, and never makes a state that is missing for it. Once made, it is in the audit log of every
organization on the server, as a way back is.

Both kinds name how many ways back the server had told of (row 91). A way back that names no count is judged by its name and version alone:
one of an lgrai.app from before the count, of an API from before it under a newer helper, or of any API under a helper from before it. Before
each saying lgrai.app reads whether the person who asked still has the right; without it the ask ends, and one the server may have is taken
back there first. What the server has begun is made. The count holds the server's own returns from an update that failed its watch too, so the
health says whose the last one was, and lgrai.app's alarm is for a person's alone.

Each door first says what going back will do, and asks for a yes: from which version to which, how
long since the confirmation, that nothing is restored and nothing written since is lost; or that it
cannot be done, and why. The person gives a reason. The status, the audit log and the cloud's page
keep who, when and why.

A way back by a restart that a person asks, at any of the three doors, asks the API whether fiscal
work or a background task is in flight and waits for it, as the helper's own does
([Inside the watch](#inside-the-watch)). After 60 seconds of waiting it is called off: the door
says that a receipt is printing, or which task runs, and the person asks again. It is never forced
while the API says that either is in flight. When the API gives no answer within 5 seconds,
because it is not running, is restarting or hangs, nothing can be waited for. The door then says
that the server's API does not answer, and that a sale under way at a till is then of unknown
outcome, and the way back goes on after the person's yes, with no 60 seconds of waiting. So the
door at the server works with the API down.

The page and the cloud reach the helper through the service: the API says in its status that the
way back was asked, the cloud says it down the link, and the supervisor wakes the helper, which
reads the ask from the supervisor. The ask stands in the API's status until the helper has taken
it, and the supervisor wakes the helper again while it stands and none runs, as it does while an
attempt's mark stands; the cloud says it again at each connection of the link until the server
has acknowledged it, and its page shows it as asked meanwhile. So the ask names itself and the
version it goes back from. The helper writes its name in the way back's mark below, and the update
state keeps it after the mark has ended; a copy of an ask it has taken, or one that names a version
that does not run, it acknowledges and does not act on. Without that, an ask that stands, or one
the link brings again after a return to the version left, which then runs again, would send the
server back a second time (row 91). A settle from the cloud names itself too, the version it
settles, and how many ways back the server had told the cloud of when it was asked. The update
state counts every way back it records, with its mark. The helper refuses a settle for any other
version, and one that names fewer ways back than the state counts: a settle asked before a way
back, which the link brings after it, or after the return to the version left, would otherwise run
the contract steps while the person who went back still decides. A copy of a settle it has taken it
acknowledges and does not act on. A service that was taken over could ask falsely. What it would
gain is bounded: only while the way back is open, only to the one version before, which ran on that
machine as known good, and only once, because the version gone back from is then on the failed
list. The same service can already keep an update out by keeping the gate shut. The cloud raises an
alarm for every way back.

After a way back the version gone back from is on the failed list, and is never installed again by
itself: `install.rs#plan` refuses it as it refuses a version that failed its watch. Without that,
the next night would install it again. The next newer release installs as any update. That is the
way forward for a sound version too, put on the list by a fault of the machine (row 80):
`update apply` refuses a failed version as well (`helper.rs`), and only the helper's own return
takes one off the list (row 65). A command that takes a version off it is not designed; it would
be the owner's ruling.

A way back by a restart has no proof before its stop, where a handover has one. So after one that a
person asked, the helper watches the version gone back to by the watch's numbers, as it does today after
every way back. Where today it only writes in its log that the version before does not run either
(`helper.rs`), it returns by itself to the version it left, takes that version off the failed list,
and says loudly that the way back failed: a server that runs with the fault it was left for is
better than none (row 65). Today that watch lives only in the memory of the helper's run, and a run
that finds no attempt in the update state watches nothing and removes from the disk what the state
does not name (`install.rs#keep`), so a restart of the machine inside the watch would end it with
nothing to return to. So such a way back is written in the update state before it is made, the
version left and the version gone back to, and the ask it answers when one came from the shop's
page or the cloud, as an attempt is. While that mark stands, the version
left stays on disk, the helper that runs stays the version left's, which wrote the mark, the helper
looks for no update, and the supervisor wakes the helper whenever none runs, as it then does while
an attempt's mark stands too (row 21). Today it wakes the helper only for a newer version the cloud
offers at an open gate (`packages/server/src/updates.rs`). A supervisor from before the block "The
way back at the server" does not, and there the helper runs again at the service's next start on
Ubuntu, and at the machine's next start on Windows. Each run takes the watch up again, and the
return is made once: the mark ends when the watch has passed or the return is made (row 21), and a
return that fails too is row 73. The version before may have served between its exits, and
written in the old shape meanwhile. So at the first start after the return, the steps the version left had
applied are applied again, once, as a failed version's are today
(`packages/migrations/src/start.ts`): for that start the supervisor names it among the versions
whose steps are applied again, where it now leaves out the version that runs
(`migration_hold.rs#decide`). Without that, the version left would read those sales in its own
meaning for good: a wrong total, and no error. After the helper's own way back the version left
failed its watch, and nothing returns to it, as built: when the version before does not run
either, the shop has no server until a person acts at the machine (row 69).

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
  of the table at the top and its wait for fiscal work. The supervisor itself goes back at the next
  quiet gate, by a restart from the pointer. That restart has no proof before its stop either, so
  it is a way back by a restart that a person asked: written in the update state before it is
  made, and watched (row 72). Until then the night's restart is made from the pointer and not in
  place, as while a handed-over version waits for the restart that follows.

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
   serves. A way back that a person asks is then refused at every door, with that reason, whether
   the version is confirmed or not: in a shop that never closes a handed-over version stays
   unconfirmed for days. Only the way back that the watch's own verdict makes, the supervisor's or
   the helper's, goes back whatever a release declares (below).
3. **Proven.** A lane on real machines. The version before runs. The update is taken. One of each
   kind of document is booked through the new version: a sale with its fiscal receipt, an invoice,
   a movement, a till's close, a price run. The way back is taken, and the version before's own
   tests read them: the lists, the totals, a reprint, a storno of the new version's sale. The
   version before then books a sale of its own, so that an index or a rule the new version left
   behind is met. Then the update again, and the new version reads what the version before wrote
   on them. A release is not promoted while that lane is red, unless its line names an older limit
   on purpose: a rule about the shape of data that no gate holds is a rule only until the first
   release that forgets it. That hold is a change of the block "The proof that the version before
   reads what the new one wrote", not of this page, whose own steps change nothing in how a release
   is promoted.

The way back that the watch's verdict makes, the supervisor's or the helper's own, is made whatever
a release declares, as today: a server that runs and misreads some rows until the next update is
better than a server that does not run. The status then lists the steps of the version gone back
from that changed what data means. A way back that a person asks is not that choice: the server
runs, with a fault, so it is refused where the release says the version before cannot read, inside
the watch as after the confirmation.

**The backup is no step of any way back.** It is taken before every switch, as today, and it stays
what it is: for a database that will not open. It is restored only when nothing was written after
it. Where the database still opens, the restore counts what is newer than the backup and refuses
when that is more than nothing. In a handover nothing is that old except before the handover
itself, and a failure there needs nothing restored.

## The tills

A till is LGR Desktop: a shell that frames the web app its server serves, holds the fiscal
printer's port, and updates itself. This section says how the tills of a shop take a new version of
the shell while nobody sells on the till that changes, on one till at a time, and how a till goes
back. A new shell never changes the till's page, which comes from the server. A new server does,
and "Versions side by side" below covers that.

**Words.** *X* is the version a till runs and has proven. *Y* is the version offered. *The hub* is
the server a till is registered to: the shop's own server, or the cloud for a shop without one.
*The shell's page* is the Overview. *The till's page* is the web app in the shell's second window.

**What holds throughout.**
- Every step works with the internet down: the bytes, the turn and the way back come from the
  till's own disk or from the shop's server. A till registered to the cloud needs the cloud for the
  bytes and the turn, as it does to sell.
- The shell still carries the fiscal printer's bytes and reads none of them.
- The shell never raises its rights, and no service with more rights is added.
- A till goes back only to the version it has proven itself.

### When a till installs

**As built** (`packages/desktop/src-tauri/src/update.rs`, `packages/desktop/src-tauri/src/bridge.rs`,
`packages/desktop/src-tauri/src/install.rs`):
- The shell knows two things about selling: whether a fiscal command is being carried right now,
  and when the last one finished. A command in flight always puts the install off. A command in the
  last 10 minutes puts it off seven times, 10 minutes apart, and the eighth attempt installs. The
  count of times put off is lost when the shell restarts.
- The shell does not know that a receipt is open. The state has a name (`MidReceipt`), a rule
  (never installed over, whatever the count) and tests, and nothing in production sets it: the
  shell does not read the frames it carries.
- The shell knows nothing of the till's page. The page has no channel to the shell, on purpose
  (`packages/desktop/src-tauri/src/web.rs`). A cart with lines lives in the page's memory only
  (`packages/web/src/modules/invoicing/pos/views/PosTerminalView.vue`), so an install that closes
  the window loses its lines.
- A till with no fiscal device never has a command, so it always reads free.
- #1526: while a promised install waits, the shell's Overview and the Desktops page say until when the last command
  keeps the till in use (`updateWait.busySecs`). The 10 minutes are unchanged.
- #1526: a till that showed the app when its update began shows it again at the start the update makes, the way back
  included (`packages/desktop/src-tauri/src/reopen.rs`); one on the Overview, or paired with another server since,
  stays on the Overview. When the server does not answer at that start, the window opens on the "unreachable" page,
  which tries again until it does.
- Since FR-20.131 (B58, #1289) a version that is fetched and waits installs at the shell's start, before the till's window and
  before any bridge opens (`packages/desktop/src-tauri/src/start_install.rs`), and a version put off by a till in use is
  fetched meanwhile. For everything else the first 5 minutes belong to the start.
- Right before the installer runs, the shell waits up to 10 seconds for a command in flight. One
  that still runs stops the install. It is tried again 15 minutes later, and only when the install
  was saved.

**The design.** A till installs when three parties agree that nobody sells on it.

| Who | What it knows | How it is asked |
|---|---|---|
| The shell | A fiscal command in flight, and one in the last 10 minutes. | As built. |
| The hub's fiscal drivers | A receipt that is open on a device this till carries. | When the till asks for the turn, the hub asks the process that holds each of the till's devices, which looks at the device's turn. |
| The till's page | A sale or a storno in hand: lines in the cart, a storno being chosen, either on its way, or one whose answer was lost. | The page tells the hub, and the hub looks when the till asks for the turn. |

- **The page tells the hub.** When the cart gets its first line, or a storno is begun, the page
  says so. It says it again every 30 seconds while the sale or the storno is in hand, and it says
  when it is done. The hub keeps the word for 90 seconds at a time, in the database, where every
  process of the hub reads it, so a page that dies stops holding its till after 90 seconds. The
  page says a word again until the hub has answered it, so one lost on its way holds its till as
  soon as it gets through; until then the notice and its *Not now* are the cashier's (row 40).
  Each word names the page's load and counts on within it, and the hub keeps the latest of each
  load: one that comes late, older than the one it holds, it answers and does not act on, so a
  late "done" never frees a till whose cart has lines again. A late word of a load before only
  holds its till, for 90 seconds at most (row 93).
- **The page speaks when it loads too.** At its load the page says its word with nothing in hand,
  naming its build, and it says it again when it reaches the hub after the hub, or its own shell,
  was away. The hub keeps the build the word names for as long as that till's window is open. So a
  till whose page has never sent the word since its window opened has a page from before this
  design, and an idle page of this design is never taken for one: its till reads as free and gets
  its turn.
- **The shell says whether its till's window is open.** The hub sees no window, and a page that
  closes says nothing. So the shell says, in its report (`PUT /api/desktop/v1/self`) and in its
  heartbeat on the presence socket (`packages/api/src/websocket/desktop.ts`), whether its till's
  window is open and since when, and reports again when it opens or closes. Today neither carries
  it (`packages/api/src/controllers/desktop-v1.controller.ts`). A report lost on its way is said
  again by the next heartbeat, within 30 seconds (`presence.rs`), and the shell's two questions of
  the turn say it too, so the hub never answers a turn on a word about the window that was lost.
  The window's word says since when, and every report carries a number the shell counts on and
  keeps across its starts: the hub keeps the latest of each, and an older one, delayed on its way,
  it acknowledges and does not act on. A shell from before "The turn" sends no number, and the hub
  orders its reports by the moment each names, the `clientTime` every report carries today
  (`packages/desktop/src-tauri/src/enroll.rs`). Both moments are read off the till's own clock,
  as it is: the shell expects it to be hours off (`enroll.rs`), and a person may set it back. So a
  word that names an older moment is still taken when it reaches the hub more than 30 seconds after
  the word the hub keeps: the shell gives up a report after 20 seconds at most (`enroll.rs`), so
  no report is on its way that long, and that word was said later, by a clock set back since. A
  heartbeat held longer on a socket that stalled can mislead the hub about the window only until
  the till asks for the turn, whose two questions carry that word themselves. So a late report
  never shows an open window as closed, nor names as the till's version one it has left, which the token
  exchange reads against the hub's minimum, and a clock set back never keeps a right word out
  (row 93). A shell that does not say is from
  before "The turn": it asks for no turn, and the manifest route orders it
  ([One till at a time](#one-till-at-a-time)). The hub takes its till's window as open from that
  shell's last connection to the presence socket, for as long as it stays connected, so its till
  counts as selling until its page's first word since then; only the Desktops page reads that, to
  list such a till as waiting for its page.
- **The hub's own start loses no sale's word.** A server away longer than those 90 seconds, at a
  person's restart or a power cut at the server alone, comes back with every word run out, and
  with no receipt open, so a till with a cart would read as free. So from its first answer after
  its start the hub counts every till whose window is open as selling until its page's first word
  since then, and for 90 seconds at most, the word's own life: a page with a sale or a storno in
  hand says it again within 30 seconds, and as soon as it reaches the hub, and one that says
  nothing in 90 has none. The first answer, not the process's start: the API runs its migrations
  before it listens (`packages/api/src/unified.ts`), and that time could use up the 90 seconds
  before any page could speak. A till's own link away for more than 90 seconds, with the hub up,
  comes under the same rule: from its shell's reconnect the hub counts that till as selling until
  its page's first word since, for 90 seconds at most.
- **The word names the till.** It names the fiscal device the sale will print on, and the hub knows
  which till carries that device. The server prints a sale on the first connected device of the
  session's warehouse, whoever holds it (`getFiscalContext`,
  `packages/api/src/invoicing/lib/cash-register-till.ts`), and the page names the same one, so a
  till with no device of its own prints through another till's and does not sell while that till
  installs, and in a warehouse with two connected devices one till's sale can be refused for the
  other till's yes (row 67). Where this page says that the other tills sell on, it means those
  whose sales do not print on a device of the till in its update. Behind a shop's server the loopback proxy also stamps every
  request of the page with the till's own token (`packages/desktop/src-tauri/src/proxy.rs`), which
  covers a till without a printer. A desktop registered to the cloud has neither the stamp nor a
  word that always names its device: its window loads the cloud's address straight, with no proxy,
  its page has no channel to the shell (`packages/desktop/src-tauri/src/web.rs`), and the page
  knows a device only through an open session's warehouse (`PosTerminalView.vue`), so its word at
  its load, and with no session or no printer, names no till. The hub then counts such a till as
  selling whenever its shell says that its window is open, and it takes its turn only at its
  shell's start, before its window opens ([At the shell's next start](#when-a-till-installs)). A
  shell that cannot install at its start, one from before "An install at the shell's start", is
  answered by the cloud as a hub from before this design answers, and installs under the rules as
  built, as it does today.
- **The shell asks the hub, and the hub answers for all it knows.** The question is the turn of the
  next part. The shell reads no frame, and the printer's socket gets no new message: an open
  receipt stays the drivers' knowledge.
- **The hub can be more than one process.** The cloud is the hub of a shop without a server, and
  it runs its API as two processes today, two pods (FR-24.55, the cloud's deploy); the API's start
  runs one process (`packages/api/src/unified.ts`). A master runs one, and two only while a
  handover's standby stands. A device is held by one process, and the device's turn is that
  process's own (`packages/fiscal/src/device-turn.ts`); the count of fiscal work there is one number
  for the whole process, every device together (`packages/fiscal/src/in-flight.ts`), and the
  yes reads the device's turn. So the hub asks about each device of the till the process that holds
  it, as a request that names a device is sent there today (FR-24.50,
  `packages/fiscal/src/fiscal-route.ts`). At the second question that process gives its part of the
  yes in the same step in which the device's turn shows no receipt open, so none can open between
  the two, and begins to refuse at once. The page's word, the turn and the yes are kept in the
  database, where every process reads them, so a device whose bridge moves to another process stays
  refused.
- **`MidReceipt` becomes real.** A turn refused because the till sells is that state. It puts the
  install off, and no count ever forces it.

**The steps of an install.**
1. **Fetch.** The shell downloads Y, verifies it and keeps the way back, while the till works. It
   fetches once: a later attempt verifies the kept bytes again and does not download again. Today
   every attempt downloads again (`packages/desktop/src-tauri/src/install.rs`).
2. **Ask.** When the shell reads the till as free, it asks the hub for the turn.
3. **Say.** With the turn, the shell puts a notice over the till's window: "LGR Desktop updates in
   10 seconds. The till is back in about N seconds." N is the time from the window gone to the
   till's page usable, in [The till's gap today](#the-tills-gap-today). The notice has one button,
   *Not now*, which puts the install off as a busy till does today.
4. **Ask again.** After the 10 seconds the shell asks the hub to confirm. A sale or a storno that
   began in those seconds is seen here, and the notice goes away with nothing installed. The hub's
   yes ends the till's printing: from then until the till says `started`, a word the shell keeps
   until the hub has acknowledged it, or the turn comes back,
   the hub refuses everything that would print on a device that till carries, a storno as well as
   a sale, whoever sends it. It refuses it at the device's turn, which every document that prints
   takes (`packages/fiscal/src/device-turn.ts`), before anything reaches the device. A sale, a
   storno, a counter receipt and a counter refund are refused sooner, at their doors and before
   anything is written, as a sale is refused whose printer is not connected
   (`assertPrinterConnected`): the storno's door does not pass that check today
   (`packages/api/src/invoicing/lib/cash-register-till.ts`). The hub knows the till by the device
   the request prints on, and behind a shop's server by the till's token as well (row 67).
5. **Install.** The built wait for a command in flight, then `installing`, then the installer,
   only once the hub has acknowledged `installing` (the part "One till at a time"). That wait is for one
   command, never for a receipt (`packages/desktop/src-tauri/src/install.rs`): the refusal of step
   4 is what keeps a receipt from opening in these seconds. The wait is a look, which returns when
   the count of commands reads zero (`bridge.rs#wait_until_idle`), and nothing stops the next
   command being carried before the installer ends the shell, while the hub's refusal sees only
   what prints. So from the moment the wait answers true, the shell refuses every new command for
   its devices, the time sync and a status read among them, and answers the hub that the till is
   updating, until the install ends or is called off.

A yes is the answer to the question that asked it, so one that comes after the shell has stopped
waiting reaches no shell, and what the hub began with it ends as for a yes that was lost. A first
question that comes late can only give the turn to a till that does not use it: that yes refuses
nothing, and the hub takes the turn back after 2 minutes without a word.
No answer from the hub at step 2 or 4 means no install, and so does no acknowledgement of
`installing` within 50 seconds: a credential minted as built, 20 seconds tried twice at most
(`packages/desktop/src-tauri/src/enroll.rs`), and the word's own 10 seconds. A second question
whose answer the shell did not get is no yes: it asks again from the first question, and the hub
ends its unheard yes there and gives a turn afresh under a new name (#1427; the protocol,
[The turn's protocol](the-turn-protocol.md), section 3). A shell that does not install after the
hub's yes, because the built wait puts it off, or after an `installing` with no acknowledgement,
carries commands again and gives the turn back at once on the route it reports on. It keeps that word until the hub has
acknowledged it, and asks for the turn again only after that. The word names the turn it gives
back, as every word of the holder does, so a copy that arrives late gives back no later turn (the
part "One till at a time", row 90). The hub's refusal of its printing
ends with that word. When no word comes, the hub takes the turn back after 2 minutes without one,
and the refusal ends then; it does so only while it has not acknowledged `installing`, and it
acknowledges `installing` only from the till that holds the turn. So a till whose install never
began is never held for the 15 minutes of row 41, and no second till is given the turn while the
first one installs (rows 78 and 89). A hub from before this design has no turn to give: the shell
then installs under the rules as built.

**At the shell's next start.** A version that is fetched and verified, on a till that did not get
free, installs at the next start of the shell, before the till's window opens: nobody sells on a
page that is not there yet. Nor does anything print on the till's devices then. Today the shell
opens its fiscal bridges at its start, whatever the window does
(`packages/desktop/src-tauri/src/main.rs`), and the back office's issues and payments print on the
device a till prints on (`packages/fiscal/src/device-turn.ts`). So the shell opens no bridge until
that install is made or put off, and no receipt can be open on its devices when its installer
closes it. The turn's question needs no bridge: the shell asks it with its own credential, as it
asks for the manifest, and nothing then needs the second question of step 4. The shell asks for
the turn with a deadline of 2 seconds, shows the notice where the till's page would be, says
`installing`, and installs on the hub's acknowledgement, which has 2 seconds too. With no answer
in 2 seconds, to either, the shell starts as always, and gives back a turn it was given. Its ask says that it is made at
the start: for a till registered to the cloud, that is the one moment it is given its turn. This
changes two built rules:
the 5 minutes after a start still hold for looking for something new, and no longer for installing
what is already on the disk; and where a fetched version waits, the bridges open only once its
install is made or put off.

**As built** (FR-20.131, B58, #1289; [the protocol](the-turn-protocol.md), "At the shell's start"):
- **The longest start is 22 seconds more**: 20 for all of it, 2 for what is written before the till opens. In the 20 are 10 at most for the
  proof of the kept installer (the machine's own, a second or two on a healthy PC), 2 for the turn, 2 for `installing`, and the writes to
  the disk and the installer's own start, which an antivirus may hold. An installer that starts after them is ended at once. A server
  that is away costs 2, a slow one 4. A start with nothing fetched, nothing allowed or nothing to prove costs none: it opens the
  till as before.
- **A till that misses at its starts** is updated as before: from the third start that could not ask for a version, that version installs
  once the till is free, on the cloud too.
- **A shell opened again while the installer of its last start runs** waits for it, 2 minutes at most, with nothing open.
- **A kept installer that is damaged** is thrown away and downloaded once more; the second damaged one is said on the Overview.
- **Windows, installed for the user**: as above. **macOS**: nothing at the start; its app is replaced by an update that is asked of
  the hub again, so it installs when the till is free, as built, and tells the cloud so (`startInstall: false`). **The per-machine build**:
  whoever manages the machine installs it. **Linux**: no update is offered to it.
- Only with the way back kept, under a version that is proven, with automatic updates on or a press less than a day old, and once per version.

**What the cashier sees while it waits.** Nothing in the till's page. The shell's page says, as it
does today, that a version waits, and now also why: "waits for a free moment", "waits for its turn:
another till is updating", or "held: the update failed its check on another till".

**How long it may wait.** No count installs over a sale in hand, so a till never loses a sale to
the waiting. A till that has waited a day for a free moment is marked on the Desktops page. After
three days it is listed where a crash loop is listed today, with the advice to restart the shell at
a quiet moment, which installs it.

**What stays as built.** The deferral and its promise. The eighth attempt, which overrides "a
command ran in the last 10 minutes" and nothing else: the force-through stays as built. The 10
second wait before the installer. Every check of the bytes.

### One till at a time

**As built.** Nothing orders the tills. Each asks on its own clock, every 4 hours from its own
start (`packages/desktop/src-tauri/src/update.rs`). The route that names what to install answers
every till alike (`packages/api/src/controllers/desktop-v1.controller.ts`). "Update all" on the
Desktops page sends its message to every connected till in one loop
(`packages/api/src/controllers/desktop.controller.ts`), and the shell only writes it to its log:
nothing listens (`packages/desktop/src-tauri/src/main.rs`). So today the button installs nothing.

**The design: the hub gives the turn.** Every question, answer, code, word and wait of it, and
what a shell does on each, is stated in one place: [The turn's protocol](the-turn-protocol.md).

- **The rollout.** For each shop and each version the hub keeps one record: who holds the turn and
  since when, the step the holder is at, which tills passed, which failed and why, and whether a
  printer has answered under Y. Only the shop's home writes it.
- **The turn is no change of the offer.** The release, its signature and what is offered are
  untouched. The turn says only when a till installs what it is offered.
- **A till asks when it can install at once**: Y is fetched and verified, and the till is free. A
  till that sells never holds the turn, so it is never in the others' way.
- **The hub says yes when all of this holds:**
  - no other till holds the turn;
  - the rollout of Y is not stopped;
  - this till does not sell (the part before). A sale page from before "The server knows which till
    sells" sends the hub no word, where a page of this design says it at its load. The hub counts a
    till whose page has sent no word since its window opened as selling for as long as that window
    is open: it gets no turn, and the Desktops page lists it as waiting for a reload of its page,
    which brings a page that speaks. An idle page of this design has spoken at its load, so its
    till gets its turn. Whether that window is open, and since when, is what the till's shell says
    in its report and its heartbeat ([When a till installs](#when-a-till-installs)). A till
    registered to the cloud counts as selling whenever its window is open, and is given its turn
    only at its shell's start;
  - the server is not itself on trial after its own update. The turn reads that from the status
    the server gives of its supervisor. The block "The watch sees the API" adds the one word
    the turn needs there, that the version that runs is still being watched: its API has not yet
    served its five clean minutes. After a handover that is the first part of the watch. When it
    has passed, tills take their turns, whether or not the restart that follows has come. It waits
    for none of the handover's blocks;
  - the first till to take Y has its way back kept;
  - for a till with a fiscal device: no till with a device has taken Y yet, or a printer has
    answered under Y somewhere in the shop. Besides the verdict of "The check after an update", which
    says so, the hub takes as that answer a command a device answers, healthy, through the bridge of
    a till that has said it runs Y, drops that answer if the till then fails Y or goes back from it, and counts it only
    once that till passed Y (#1476 and its mends 1 and 2, [the turn's protocol](the-turn-protocol.md), section 4).
- **The holder says where it is**: `installing`, `started`, then the verdict of its check; or that
  it gives the turn back, having installed nothing. It says so on the route a till already reports
  itself on (`PUT /api/desktop/v1/self`). The hub's yes names the turn, and every word of the holder
  carries that name: its second question, `installing`, `started`, its verdict and its word that it
  gives the turn back; the first four name the version they are of as well. The hub acknowledges a
  word of an earlier turn, or of a version the turn has left, and acts on nothing in it, but that it
  records a verdict under the version the verdict names, never over one the till reached after it. A
  shell cannot recall a word once sent (`packages/desktop/src-tauri/src/enroll.rs`), and a copy
  delayed on a lossy link can arrive in the till's next turn: taken as that turn's word, a turn
  given back would end the refusal and free the turn while the till installs (row 90). The holder starts its
  installer only on the hub's acknowledgement
  of `installing`, which the hub gives only to the till that holds the turn, and with none within
  the 50 seconds of [When a till installs](#when-a-till-installs) it gives the turn back and
  installs nothing; the hub takes a turn back after 2 minutes without a word only while it has not
  acknowledged `installing`, so it never gives the turn to a second till while the first one
  installs (row 89). `started` is kept until the
  hub has acknowledged it, as `updateCheck` is ([The check after an update](#the-check-after-an-update)):
  lost, it would leave the till's printing refused until its verdict, and in a shop with one till
  no sale meanwhile. So is the word that it gives the turn back: lost after an `installing` the hub
  acknowledged, it would leave the till's printing refused until a person ruled (row 41). The shell
  says a kept word again every 15 seconds until the hub has acknowledged it.
- **The turn ends with the verdict.**
  - Passed: the hub tells the next till in line at once, with the presence socket's
    `desktop:update` (`packages/api/src/websocket/desktop.ts`), so no till waits for its 4 hour
    clock. A message that is lost costs that till that wait and nothing else: it asks on its clock.
    One that comes late, or twice, only makes the till ask, and the hub answers by the rollout as
    it stands.
  - Failed, or the till went back: the rollout of Y stops in that shop. Every other till stays on
    X. A newer version starts a new rollout, and an admin can release Y again. A till that fails
    keeps the turn through its way back, until it says `started` under X: from its verdict it
    holds it at `failed`, refusing nothing and selling on Y, until the till is free and asks its
    way back's own second question; the hub's yes there refuses the till's printing until that
    `started` (#1434 mend 2; [The turn's protocol](the-turn-protocol.md), section 3).
- **The order** is first free, first served. An admin can name the first till. A till below the
  minimum version the manifest names (FR-14.29) goes before the others, and still alone. A till
  below the hub's own minimum, the operator's setting that the token exchange reads, cannot ask as
  built: that minimum refuses the credential it asks with (row 85). On the cloud the manifest names
  that same setting, so only behind a shop's server, whose manifest names the minimum of the
  release it keeps, can a till be below the one and not the other.

**A till that is switched off.**

| When | What the hub does |
|---|---|
| Before it asked | Nothing. It is not in line. It asks when it is on and free. |
| With the turn, before `installing` | Takes the turn back after 2 minutes without a word, and gives it to the next. The till installs nothing then: its installer starts only on the hub's acknowledgement of `installing`. A shell from before the turn has a time of its own, below. |
| After `installing`, before its verdict | Waits. It cannot tell a till that died in its update from one that was switched off, or from one whose new build cannot reach it (row 88), and the first is the fault this order exists for. After 15 minutes of silence the Desktops page says so and offers *Go on without it* and *Stop*. Every other till sells on X meanwhile, but one whose sales print on that till's device (row 67). The till finishes, or goes back, by itself at its next start. A till that is heard from but whose turn has had no word for 15 minutes (its shell cannot tell whether its installer still runs, and so says nothing) is a person's: the Desktops page offers an Administrator *End this till's turn*, whose dialog says the till may still be installing, and the audit log keeps who and why (#1434 mend 2). |

**The buttons that exist.** "Update now" and "Update all" keep their place and come under the
order. The shell listens for their message, which "The turn" builds, so they start the rollout now
instead of at the next check. "All" reaches every till, and each till still waits for its turn.

**A shell from before the turn** asks for the manifest and never for a turn. The hub knows such a
shell by the version it names when it asks, and gives it the turn by that request when the turn is
free. While another till holds it, the hub answers "nothing to install" (204), which that shell
understands. Such a shell never says `installing`, so the 2 minutes above are not its: the hub
holds the turn for it from the last request it answered with Y until the till reports Y, and for
20 minutes at most. That covers what the shell does after such an answer. It installs only right
after one: each of its attempts, the first and every one after a deferral, asks for the manifest
again just before it downloads, and a deferral asks nothing
(`packages/desktop/src-tauri/src/install.rs`, `update.rs`). What follows that request has its own
limits there: the download's 5 minutes, two fetches of 5 minutes each that keep its way back, and
the 10 seconds of waiting before the installer. Past the 20 minutes the hub gives the turn to the
next till and answers that shell 204 while another holds it. An attempt answered so ends that
shell's promise (`no_update_offered`), so it never installs on its own clock beside another
till's turn: it asks again at its next check. The hub counts the till as passed when it reports Y
and stays connected for 5 minutes, where Y is from before this design and makes no check. A Y of
this design that such a shell installed makes its check as any does, within 15 minutes of its
install, and its verdict names no turn: the hub takes it as the verdict of the turn it holds for
that till, and that verdict, not the 5 minutes, ends the turn, as in a turn of its own, so a check
that fails goes back inside it. On such a shell a pressed Install during another till's turn
is withdrawn with `no_update_offered` (`docs/architecture/desktop.md`), and it is pressed again.
Such a shell asks no second question either, so its install is under no refusal: it can close the
printer's port between two commands of a receipt, as built today, since its own wait before the
installer is for one command.

**A till that somebody else installs** (the per-machine build) is not the hub's to order. The hub
shows it in the rollout as it reports itself, and a failure it reports stops the turn for the
others. Whoever manages such tills is told to install them in waves.

### The check after an update

**As built.** One gate: the shell's own page has rendered (`shell_ready`,
`packages/desktop/src-tauri/src/main.rs`). Three starts in a row without it are a crash loop. With
it, Y is proven: the trial ends, and Y's installer replaces X's as the kept way back. The gate says
nothing of the till's page, the bridge or the printer. Apart from that, the hub can ask a fiscal
device for its status without printing (`packages/fiscal/src/device-reach.ts`), and for one driver
it does so after every registration of a bridge (`packages/api/src/websocket/fiscal-bridge.ts`). Since B57 that
read is counted, and it is still that one driver's alone, the Eltrade's (FR-20.128, `packages/api/src/websocket/till-printer-ask.ts`).

**The design: the trial has two steps.**
1. **It starts**, as built.
2. **It works.** From `shell_ready`, for a window of 3 minutes, the shell checks three things. The
   window is set from the time the bridge takes to come back after an update, which the lane of
   the block "The check after an update, and the way back it starts" measures. Each check gets one
   of three answers: *passed*, *failed*, or *not made* with its reason.

| Check | Passed | Not made, and why | Failed |
|---|---|---|---|
| The till's page is served | The shell's own request along the window's path (through the loopback proxy, for a shop's server) gets the app's page and the API's health. Where the till's window is open, its page has finished loading. | `server_away`: the server does not answer the shell's direct call either. `server_changed`: the server's build is not the one in the snapshot. `window_closed`: the till's window was open under X and is not now, since a person closed it or none was opened yet. | The server answers the direct call, and for the whole window the page does not come through, or the till's window, open under X, does not finish loading or cannot be made. |
| The bridge is registered | Every device that was registered under X is registered again. | `no_device`: none is assigned to this till. `no_port`: the device has no port. `held_elsewhere`: another holder has it. `not_before`: it was not registered under X either. `port_gone`: the machine no longer shows the port. | The port is there, the hub answers, and the bridge does not register for the whole window. |
| The printer answers | The hub's status read after the registration is carried and answered. | The bridge check was not made. `silent_before`: the device was silent under X too. `not_asked`: no command reached it. `unanswered`: it leaves what reached it unanswered, and that is not held against Y (row 38). | The device answered under X in the hour before the install, its port is open, and within an hour of the install a person asks it three times and it answers none, watched for the whole window. |

- **The snapshot** is what tells a check that cannot be made from one that failed. Right before the
  installer starts, the shell writes down what was true under X: the server's build, whether the
  till's window was open, each device's link and when it last answered. *Failed* always means: it
  worked under X minutes ago, and under Y it does not.
- **The shell judges all three itself.** It still reads no frame: it sees that a command was
  carried and that its answer came (`packages/desktop/src-tauri/src/bridge.rs`). The hub's part is
  to ask the device for its status after every registration: an Eltrade, whose answers carry the number of their question. The other
  makes wait for #1651: of the hub's own they get the ask after an update (#1526) alone.
- **The verdicts.**
  - *Proven*: every check passed, or was not made for a reason that will not change (`no_device`,
    `no_port`). The trial ends, Y's installer becomes the way back, and the turn passes on.
  - *Back*: a check failed. The till goes back (the next part), once for each version, Y is
    refused on it as after a crash loop, and the shop's rollout stops. That holds on every build
    that keeps the version before: the per-user build, and the per-machine, macOS and Linux builds
    once their own blocks keep it. The till goes back by itself, when it is free, by the same step
    its start guard uses, and under the same conditions as on the per-user build. It keeps the
    turn, and first asks the hub's second question, as an install does at its step 4: the hub's
    yes ends the till's printing again, from then until the till says `started` under X (row 67).
    With no yes, or no answer, it asks again when the till is free, and keeps Y and X's installer
    meanwhile.
  - *Proven but for the printer*: the printer's check was not made because the printer is off or
    unplugged. The till keeps X's installer. The turn passes on to tills without a fiscal device
    only. The first command the printer answers under Y ends the trial. If instead a person asks it
    three times within an hour of the install and it answers none, with the port open, the verdict becomes *back*
    (row 38).
  - *Held*: a check that cannot be made for a reason that may change (`server_away`,
    `held_elsewhere`, `not_before`) is asked again every 15 seconds, and the check's window grows
    with it, up to 15 minutes from the install. A check of the page that cannot be made for
    `server_changed` is kept the same way, though that reason never changes back: no later check
    passes, and it ends as the others do at the end of the window. Past that the verdict is
    *held*: the till keeps Y and X's installer, so its way back stays; it gives the turn back; the
    rollout holds; and the Desktops page tells a person, with *Go on without it* and *Stop*, as it
    does for a printer that is off. The first later check that passes ends the trial.
    `server_away` cannot tell a server that is away from a till whose new build cannot reach a
    server that answers every other till: its pin of the server, its credential or its own client
    fails under Y. That till cannot sell, and its word that it gives the turn back cannot reach
    the hub either. Its way back is a person at the till: while its check is not made, the shell's
    page for a server it cannot reach offers "Go back to X" (row 88).
    `server_changed` is kept rare: both gates of the server's own update wait for a till that holds
    the turn, for up to 15 minutes from that till's install, the moment this window counts from
    too ([The gate](#the-gate)), from the first night tills take turns, since the block that builds
    the turn puts that question into today's gate; and a till gets no turn while the server is on trial after its own
    update, until its API has served its five clean minutes. It then comes from what a person does
    at the server, a version brought by hand or a way back, and from the watch's own way back after
    those five minutes and before the restart that follows, which waits for no till's turn, since a
    version that fails must not stay (rows 11, 12 and 80). It also comes from the server's own
    update, when a till is given the turn just after that update's gate found none held: the gate's
    question and the turn's yes are two reads with nothing between them, and the server is not on
    trial until the update has switched (row 84). A till in its check then finds the server's build
    changed under it: the check of its page cannot be made, `server_changed`, and 15 minutes from
    its install it ends *held*, with nothing wrong at the till, and a person rules.
- **The verdict travels** as `updateCheck` on `PUT /api/desktop/v1/self`, kept until the hub has
  acknowledged it, as `updateRecovery` is today, and so is `started`, which ends the refusal of the
  till's printing. Both name their turn and the version they are of, as `updateRecovery` names the
  version that crash-looped today (`packages/desktop/src-tauri/src/update.rs`), so a copy of any of
  the three that comes late moves only the turn and the rollout it is of
  ([One till at a time](#one-till-at-a-time), row 90). The
  Desktops page shows each check and its reason
  for each till.
- **Built, the shell's side** (FR-20.128, B57, `packages/desktop/src-tauri/src/check.rs`), with these
  readings of the text above:
  - A failure is watched without a break for the whole 3 minutes: a server that went away, or a machine
    that slept, starts the watch again. Past 15 minutes from the install nothing fails any more but a
    printer that is owed, and past an hour not that either.
  - **What a silent printer may do** (row 38): only what a person asked counts. The hub reads the device's
    status by itself after every registration, and marks each command that no person asked for with
    `probe: true`. One such read of a printer that is off leaves three commands unanswered, so a shop whose
    printer is switched off after the evening report would have gone back in the night, on a good version. The
    commands of one press, less than 30 seconds apart, are one ask. On a hub that has marked nothing since the
    bridge registered, no command is known to be a person's, and the printer never sends the till back.
  - The hour of row 38 runs across a start of the machine by the wall clock, and a clock set back proves nothing.
    A port that is no longer listed since the bridge registered is `port_gone`, whatever was asked.
  - A command marked `probe: true` is waited for while it is in flight, and is no use of the till: the next
    install does not wait 10 minutes for it. One that also says `prints: true` (an automatic Z) is.
  - A printer that no command reached is *not made*, `not_asked`, and one that leaves the hub's own asks
    unanswered is *not made*, `unanswered`: the verdict is then *proven but for the printer*.
  - **The hub's own refusals of a bridge** (`registration_failed`, `org_home_elsewhere`, `device_taken_off`,
    `desktop_check_unavailable`, `token_failed`, `org_moved`) are *not made* by those words, and asked again: they say
    nothing of Y. So is every other refusal that Y cannot cause itself, as `registration_failed`, and an answer that
    does not come in time, as `server_away`: a server whose database is away still answers its health at once. The
    same holds of the till's question which devices are its own. Only what the shell itself signs, sends, reads or
    keeps counts against Y (`bridge.rs#of_refusal`).
  - **A port that does not open** is never held against Y: `held_elsewhere` where another program has it, and
    `not_asked` for any other failure, since nothing reached the printer.
  - **A version that never reaches its page** makes no check, and holds nothing up: a newer version is tried as
    on any till, and until its installer starts the count of the running version's starts goes on, so its third
    start goes back. A turn of its own that it still holds ends there too, or by an admin's *End*.
  - **A way back ends the trial** once X runs again, not before its installer starts: an installer that did not take
    leaves Y with its verdict *back* and with X's installer, and the way back is asked for again. The same version put
    in again later is checked as a new one, also where a person put X back by hand: the start guard finds that another
    version was proven there since.
  - A snapshot that is missing (a shell from before), of another version, or more than 15 minutes old at
    Y's first start gives `not_before` and `silent_before`.
  - The server's build is the `x-lgr-build` of its answers, the web app's build: an update of the server
    that leaves the web app as it was is not seen as `server_changed`.
  - **A way back that is asked** (step 3, `packages/desktop/src-tauri/src/way_back.rs`): a person's, an
    administrator's, and the one of a check that failed after its turn was given back (row 38). A
    person's press ends when the shell does; called off, it starts nothing, and a turn whose check still
    runs goes on with it. A yes that could not be used is told to the hub (`back_not_made`), and the till sells. "Go back to X" stands on the page for a server it cannot
    reach for as long as Y's trial does, a verdict *held* included, and opens the shell's own page.
- **The trial ends at the verdict, not at `shell_ready`.** This changes a built rule: X's installer
  must outlive `shell_ready`, or a failed check has nothing to go back with. The count of starts
  without the shell's page still ends at `shell_ready`.

### The way back, build by build

**Rules for every build.**
- A till goes back to its own last proven version and to nothing else. A hub can ask a till to go
  back. It cannot say to what.
- What is put back is verified again, exactly as an update is.
- Y is then refused on that till until a newer version appears, as built.
- The way back never needs the internet: X is on the till's disk, and where it is not, the shop's
  server has the release before. On Windows the check of the kept installer's signature with no
  internet is proven by a lane run with the shop's uplink cut (row 44).
- **Who starts it:** the start guard after a crash loop (as built); the check after a failed
  verdict; a person at the till, on the shell's page ("Go back to X"); an admin on the Desktops
  page, with the admin capability and an entry in the audit log, whose ask the hub passes on the
  presence socket and says again at each connection of that shell until the shell has
  acknowledged it, the Desktops page showing it as asked meanwhile. The ask names the version it
  goes back from. A shell that runs another acknowledges it and does nothing, since a copy that the
  hub says again after the till went back, or after it moved on to a newer version, would send it
  back unasked; Y is refused on a till once it has gone back from it, so Y never runs there again.
  The hub stops saying it once the till reports another version, as a shell from before the turn
  never acknowledges it (row 92). The last two exist while X is kept: until the next update replaces it. Nothing
  starts a way back by itself once the verdict is *proven*.
- A way back that a person asks at the till, or an admin asks from the Desktops page, takes the turn
  as an install does: one till at a time, and never a till that sells. While it waits it shows
  the same notice. The hub gives that turn whatever the rollout's state is, stopped, held or
  finished: it asks only that no other till holds one. An admin who sends several tills back gets
  them one at a time: the next goes
  when the one before has given the turn back. A person at a till whose server does not answer the
  turn's question within 10 seconds is told so, and may go back at that till alone after a yes.
- **Built, the hub's side** (FR-20.128, #1288): [the turn's protocol](the-turn-protocol.md), "A way back that is asked". The
  administrator's ask is an Administrator's alone (every capability), as *End this till's turn* is, and the page offers it only for a
  till whose shell says what it can go back to. The rollout of Y stops as soon as somebody asks.
- The start guard's way back after a crash loop asks no turn, as built: that shell cannot run. A
  way back after a failed check is made inside the turn the till already holds.
- Every way back on a shell that runs, after a failed check, a person's or an admin's, asks the
  hub's second question first, as an install does at its step 4, and goes only on its yes. That
  yes ends the till's printing as an install's does, from then until the till says `started` again
  under X (row 67). A shell from before the turn, gone back to, says it by reporting its version,
  as it reports Y in [One till at a time](#one-till-at-a-time). As built it reports at each
  connection of its presence socket and keeps no report, so one that is lost leaves the till's
  printing refused until that shell's next connection, the Desktops page telling a person after 15
  minutes of silence (row 41). Only the person whose server does not answer, above, goes back on
  their own yes, with none from the hub, and so under no refusal and with no `installing` to
  acknowledge (row 67 says what that can cut).
- Every way back on a shell that runs, that one too, then takes the built wait for a command in
  flight before X's installer, as an install does at its step 5 (`install.rs`), where today a way
  back's step waits for nothing (`packages/desktop/src-tauri/src/rollback.rs`). The hub's refusal
  sees only what prints, and a command that prints nothing, such as the time sync or a status
  read, can be in flight when its yes comes. A command that still runs puts the way back off, and
  it is asked again when the till is free. From the moment the wait answers true, the shell
  refuses every new command for its devices and answers the hub that the till is updating, until
  the way back ends or is called off, as at an install's step 5.
- The shell's own files stay readable by the version before: a release adds fields and renames
  none, the rule `update-state.json` follows today (`packages/desktop/src-tauri/src/update.rs`).

| Build | Today | Where X is kept | The right it needs, and who gives it | The cashier loses |
|---|---|---|---|---|
| Windows, per user (NSIS) | Goes back after a crash loop: X's kept installer is verified and run, closes the shell, installs over Y and starts X (`packages/desktop/src-tauri/src/rollback.rs`). | X's installer and its signature, in the shell's own folder. | None: it is the user's own folder. | the seconds measured by the lane of the block "The check after an update, and the way back it starts" |
| Windows, per machine (MSI) | Reports only. The shell cannot write the program folder, never asks to raise its rights on a till where nobody would answer, and no service does it in its place (`packages/desktop/src-tauri/src/update.rs`). | X's program files, in `previous\` inside the install folder. | None at the moment of going back. The right is given once, by whoever installs Y with an administrator's rights: Y's installer keeps X instead of removing it. | the seconds measured by the lane of the block "The per-machine build goes back": a program starts, no installer runs |
| macOS, a bundle the user can write | Installs itself. A crash loop only reports, because there is no installer to run again (`packages/desktop/src-tauri/src/update.rs`). | X's update archive and its signature, in the shell's own folder, as on Windows. | Writing the bundle's folder. This user has it: it is what makes this the build that installs itself. | the seconds measured by the lane of the block "macOS goes back" |
| macOS, a bundle the user cannot write | Reports only (`packages/desktop/src-tauri/src/update.rs`). | A copy of X's bundle, made by the shell in the user's own folder when X is proven. | None: the platform runs a signed and notarised app from a user's folder. | the seconds measured by the lane of the block "macOS goes back" |
| Linux (`deb`, `rpm`) | Reports only. Root installs the package, and the hub offers no manifest (`docs/architecture/desktop.md`). | X's program, in `previous/` under the package's own folder. | None at the moment of going back. Root gives it once: Y's package keeps X in its script before the install. | the seconds measured by the lane of the block "Linux goes back" |

**Windows, per user.** The way back as built gains two starters, the check and a person, and one
source: the shop's server serves the files of the release before as well. Before #1471 it kept them and
served only the current release, so a till that was installed by hand could not fetch its way back
from it (the desktop 0.1.18 field run: 404, `not_served`); since #1471 it keeps the published releases
before the offered one and serves them by version (`packages/services/src/biz/desktop/release-cache.ts`,
`packages/server/src/desktop_releases.rs`).

**Windows, per machine: two versions on the machine, as on the server.**
- Y's installer, in the hands of whoever manages the machine, keeps X's program files in
  `previous\` and installs Y beside them.
- Going back is Y's start guard starting `previous\` and ending. The choice is one line in the
  user's `update-state.json`, so every later start passes through Y's guard straight to X, until a
  newer build is installed. No file under the program folder is written.
- `previous\` is one version deep. It is used only when it is the version this till has proven and
  its publisher's signature holds.
- **The installer waits for a free till too.** The shell holds a named system object while the
  till sells. Y's installer looks for it before it changes anything and ends with "try later", and
  the manager's tool tries again. Nothing gives such a till that rule today. That object, and the
  installer's own below, are made in the machine's global namespace (`Global\`), not in one
  session's, and each so that the other side may open it, the installer's so that the till's user
  may answer it: an installer that a management tool runs is SYSTEM in session 0, which sees no
  object of the user's session, and an object it cannot see reads as no shell running, so it would
  go on.
- **The shell learns that the till sells from the hub**, which knows it (the part "When a till
  installs") and which such a till never asks for a turn. The hub says it on the presence socket
  that every registered till keeps open (`packages/api/src/websocket/desktop.ts`), when its answer
  for that till changes and when the shell connects. The shell holds the object while the hub's
  last word says that the till sells, while a fiscal command is in flight, and for 75 seconds after
  the last one ended. The 75 seconds are the shell's own limit for a link that says nothing
  (`packages/desktop/src-tauri/src/presence.rs`): a word goes missing only on a link that died
  unseen, and within those seconds the shell knows it is dead and connects again, and the hub says
  the word anew. With no word from the hub, from a hub before it or from none, the object follows the
  commands alone. A word that comes late can only hold the object, or let it go, a moment wrongly:
  an installer that finds it let go still goes on only on the hub's yes, below.
- **After its look, the installer is under the hub's refusal.** The look is one moment, and a sale
  or a back office print can begin after it. So the installer, having found no object held, raises
  an object of its own. A shell that runs looks for that object every second, and acknowledges it
  at once, before it asks the hub anything. Once it is acknowledged, the installer never goes on by
  itself: it goes on only on the shell's word, and otherwise ends with "try later". The shell asks
  the hub's second question, as an install asks at its step 4, with no turn, since such a till
  takes none; the hub answers yes only when no receipt is open on the till's devices and the till
  does not sell, and from its yes refuses everything that would print on a device that till
  carries, at the device's turn and at the doors (row 67). The question names itself, and the yes,
  `installing` and the word that gives the yes back carry that name, as a turn's words carry the
  turn's: the hub acknowledges a word of another question and does not act on it, so the word that
  gives back a yes whose answer was lost, arriving late, never ends the refusal of a later yes
  (row 90). On this path the question has 50
  seconds from the acknowledgement: the credential it is asked with, when the shell must mint one,
  takes up to 20 seconds and is tried twice at most, as built
  (`packages/desktop/src-tauri/src/enroll.rs`), and the question itself has the 10 seconds a
  person's way back gives it. On the yes the shell
  takes the built wait for a command in flight, up to 10 seconds, says `installing`, and tells the
  installer to go on once the hub has acknowledged it, which has 50 seconds as the question has.
  From the wait's true answer it refuses every new command for its devices and
  answers the hub that the till is updating, until the install ends or is called off, as at an
  install's step 5: on this path the time between its word and the installer's close of the shell
  is seconds. (Shown on a runner on 2026-12-29: an installer that is SYSTEM in session 0 does not close
  a program of the user's session, it puts Y's file beside the running one. So the shell ends itself, and
  starts again, once the installer's object is gone. An installer that has changed
  nothing 2 minutes after the shell's word loses that word, and the till sells again: FR-20.144.) With no yes in the 50 seconds, no answer from the hub, a command that still runs, or
  no acknowledgement of `installing` in its 50 seconds, it carries commands again, gives the yes
  back if it had one, keeping that word until the hub has acknowledged it, and tells the installer
  to end with "try later". So the shell has its word within 110 seconds of its acknowledgement,
  the question's 50, the wait's 10 and the acknowledgement's 50, and the installer's own bound is
  longer: with no word in 140 seconds, from a shell that ended after it acknowledged, it ends with
  "try later", and a word that comes after that finds no installer, so the shell gives its yes back.
  The hub keeps that yes as it keeps an install's in a turn: until the till says `started` again or
  gives the yes back, for 2 minutes at most when no `installing` follows it (row 78), and after
  `installing` until `started`, a person being told after 15 minutes of silence (row 41). The gates
  of the server's own update count it as a turn held, and wait for it as for a till in its turn,
  for at most 15 minutes from its `installing` ([The gate](#the-gate)). Only where no
  acknowledgement comes within 5 seconds does the installer go on, as built: no shell runs, so no
  bridge of the till is open, or
  the shell is from before "The per-machine build goes back", which holds no object and is under no
  refusal, as today.
- Why X is not kept in the user's folder: a locked-down till forbids programs from a folder its
  user can write, and that is often why this build was chosen.

**macOS.** Where the user can write the bundle, going back is the update in reverse: the kept
archive is verified (the updater's signature, the platform's signature and its notarisation),
unpacked beside the bundle and swapped in by two renames, and X starts. Where the user cannot, Y's
start guard verifies the kept copy's signature and opens it.

**Linux.** As the per-machine Windows build: Y's start guard starts the kept program and ends.

### Versions side by side

Three pairs can differ: the till's page and the API, the shell and the hub, the shell and the
release its server holds.

**The page of the build before, against the new API.** Both come from the server, so they differ
only for a page that stayed open across the server's update, or across its way back.
- **As built** (`packages/web/src/stale.ts`): the page carries its build's id, and the server sends
  its own on every answer. When they differ, the next move to another page loads the new build. A
  tab that holds work (a form with edits, a sale in hand), or a printer's port that the page holds,
  is not reloaded: the app offers the reload and never forces it. A sale page of a browser till
  always holds one. A part of a page whose file a deploy took is loaded anew once per
  build, only while the server answers and the tab holds no work.
- So a cart stays on the screen through the server's update, and its sale is sent by the page of
  the build before to the API of the new one.
- **Asked of the API: a server release answers the page of the release before it.** What the page
  sends and reads changes over two releases, as the database does: first both shapes are taken,
  then the old one goes. One release back, and no further: that release is the oldest supported
  server, named in `packages/config/src/supported-versions.ts` and checked at each signed build.
- **Asked of a release: until it is settled, its page sends only what the version before's API
  takes,** since after a way back every till's open page is the new build's, against the version
  before's API, until it loads again (row 76).
- **Asked of the page: the till's page takes the build served by itself, between sales.** A till
  can stay on the one sale page for days and never move to another, so the built rule never fires
  there. When another build is served, a newer one or, after a way back, an older one, and no sale
  is in hand, the sale page reloads at the next quiet moment: right after a sale is done, or after
  2 minutes with an empty cart. Never under an open receipt. It does not ask the question the built
  reload asks, which also counts the port: a browser till would never reload. It asks two things. No sale is in hand: the cart is empty and
  nothing is loading, the word the sale page gives today (`registerUnsavedCheck`,
  `packages/web/src/modules/invoicing/pos/views/PosTerminalView.vue`). And no fiscal command is in
  flight through this page's own bridge to its printer. Neither is enough while the page holds a
  printer's port: its bridge relays one command at a time and knows no receipt
  (`packages/ui-shared/src/composables/useFiscalBridge.ts`), and other sessions and the back office
  print through it on the device the till holds (`packages/fiscal/src/device-turn.ts`). A reload
  between two commands of their receipt would close the port on an open receipt, which the device
  keeps until someone voids it. So a page that holds a port then asks the hub, as an install asks
  at its step 4: the process that holds the device answers yes only when no receipt is open on it,
  and from the yes refuses everything that would print on it, by the refusal of the block "The
  turn", until a bridge registers the device again, and for 2 minutes at most. With no yes the page
  does not reload, and asks again at the next quiet moment. The page waits 10 seconds for the
  answer, by a deadline of its own, since the web client sets none
  (`packages/ui-shared/src/composables/useHttpClient.ts`): a yes that came close to the 2 minutes,
  or after them, would let it reload under no refusal. With no answer in time it gives back the yes it may have been
  given, by that yes's name; a shell after a second question whose answer it did not get gives nothing back, but asks
  again from the first question, which ends its own unheard yes. Its question names
  itself, and the yes and the word that gives it back carry that name, so a late copy of that word
  never ends the refusal of a later yes (row 90). Its own look for a command in flight
  came before the yes, and the refusal sees only what prints, so from the yes the page carries no
  new command through its bridge, answering the hub that the page reloads, and reloads once a
  command still in flight has ended, within 10 seconds, as the shell's built wait gives one; one
  that runs longer puts the reload off to the next quiet moment. The page then carries commands
  again and gives the yes back at once, as a shell does (row 78), keeping that word until the hub
  has acknowledged it: the hub's refusal on the device ends with that word, and after the 2
  minutes when it is lost. It carries commands again before it gives the yes back, and not on the
  hub's answer: a print that the hub lets through once its refusal has ended could reach the
  page's bridge before that answer reaches the page. After the reload the page opens
  the port again, as at any load (row 77).
- **This part is built** (FR-20.129, #1293): `packages/web/src/modules/invoicing/pos/take-build.ts`, the hub's side in
  `packages/api/src/controllers/page-reload.controller.ts` and `packages/fiscal/src/device-turn.ts` (`givePageYes`). It adds: one
  load from one build to another in 12 hours, in a tab, and only for one that alone has answered for 2 minutes; and no load of a page whose port only
  the browser's picker would open again. An API from before it answers 404, which is a no. What is scanned while the page loads is
  in no cart, and the page that comes says so (`pos/missed-scans.ts`).
- The sale page keeps no cart across a page load. Only a sale whose pay was pressed and has no
  final answer outlives its page, with its key and its basket: the master's part says so, in
  [a till's page across the hold](#a-tills-page-and-its-fiscal-device-across-the-hold).
- Together the two keep a sale within one release: a sale in hand lasts minutes, and the server
  does not take two releases in that time.
- A form left open across two releases is not promised. Its save can be refused, and the app has
  offered the reload since the first.
- A sale page opened under a build from before this part never reloads by itself: at the server's
  next release it is one release behind and answered, at the one after that two behind. So the
  page's word names its build, the word it says at its load as well as the one that a sale is in
  hand, and the Desktops page lists a till whose page is not of the build served as waiting for a
  reload of its page, as it lists one whose page has sent no word since its window opened
  ([One till at a time](#one-till-at-a-time)).

**The shell and the hub.**
- **The protocol between them only grows.** A field the other side does not know is dropped or
  ignored, as `updateRecovery` and the start path are today
  (`packages/api/src/controllers/desktop-v1.controller.ts`).
- A new shell on an older hub falls back. There is no turn to ask for, so it installs under the
  rules as built. Nothing acknowledges its `updateCheck`, so it keeps it and goes on.
- An older shell on a new hub is ordered through the manifest route (above).
- The one refusal is the hub's minimum version of the shell (FR-14.29).

**A server behind the cloud, while it is offline.**
- **It offers the release it holds**: the newest whole one it fetched while it had the internet
  (FR-20.56, `packages/server/src/desktop_releases.rs`), by turns.
- When the uplink is back and a newer release arrives, the running rollout ends and the newer one
  starts. A till that had not taken Y skips it.
- **A till that is newer than its server stays as it is.** The server's offer is no upgrade for it,
  and the shell never installs an older offer (`packages/desktop/src-tauri/src/update.rs`). In the
  rollout it counts as ahead and takes no turn. It works because the protocol only grows.
- The minimum version an offline server sends is the one it stored with the release it holds
  (`packages/services/src/biz/desktop/release-cache.ts`). A shell below the minimum is refused by
  the master's own configuration.

## What can go wrong

Rows 1 to 25, 52 to 62, 65, 66, 68 to 70, 72 to 75, 80, 81, 83, 86, 87, 91 and 95 are the master's,
rows 26 to 34, 51, 79 and 94 a till's page and its device across the master's hold, and rows 35 to 50,
63, 64, 67, 71, 76 to 78, 82, 84, 85, 88 to 90, 92 and 93 a till's own update.
"As built" in the last column of the master's rows is `helper.rs#go_back`: the failure recorded,
the service stopped, the pointers moved, the service started, from disk and with no network.

| # | Fault | Where it is caught | What the shop sees | How it goes back |
|---|---|---|---|---|
| 1 | The bundle does not verify: its size, its sha256, a signature, its SUPTO version. | The helper, before anything is unpacked into a version. As built. | Nothing. | Nothing changed. The attempt is recorded and made again later. |
| 2 | The bundle's `mongod` would not open the data. | The helper's judgement, before the backup. As built (`fcv.rs`). | Nothing. | Nothing changed. |
| 3 | No backup. | The helper: no backup, no switch. As built. | Nothing. | Nothing changed. Tried at a later chance. |
| 4 | Too little memory for a second API. | The supervisor, before it starts a standby. | Nothing. | No handover. The update waits for the quiet gate and restarts. |
| 5 | The new API does not start in standby, or exits there. | The supervisor: its child's exit, or the three minutes. | Nothing. The version before serves throughout. | The standby is stopped. A version that says it is another than the one asked for goes on the failed list. Every other end is a fault of the attempt, which is made again: an exit or a failed read cannot tell a fault of the version from a port taken or a database away for a minute, so in doubt it is never the version's. A standby that is proven and is not asked for the handover within 60 seconds, because the helper ended or the gate closed at step 6, is stopped too, and the update is tried again at a later chance. A marked step that still runs when the window ends stops the standby as well, and the version is then switched to by a restart at the quiet gate, as in row 7. |
| 6 | The proof fails: the new API cannot read a collection, its health page answers an error, it says another version. | The supervisor's proof, on loopback. | Nothing. | As 5. |
| 7 | A step waits that is not marked. | The new API says so in standby. | Nothing. | The standby is stopped. The update is a restart at the quiet gate. |
| 8 | A request or a fiscal command outlasts the drain. | The supervisor, in the hold. | The held requests wait up to five seconds, then go to the API that runs. | The handover is called off and nothing was stopped. Its standby is stopped, and the helper takes its mark back, writes down what held the handover, as the supervisor's answer names it, and since when that runs, and ends: it waits for no second try inside its run, which its unit on Ubuntu ends at 45 minutes. The supervisor wakes it again for that version no sooner than an hour after its last wake, as built (`WAKE_EVERY`, `packages/server/src/updates.rs`), when the handover's gate is open, so an update's handover is tried again in the same window, up to eight tries in the usual window of eight hours, each with a new standby. What holds every try of a window is row 60, which reads the record of the window's last call-off. A way back by handover that a person asks in the day is tried again as row 56 says. |
| 9 | The API that stops does not end. | The supervisor: the grace it gives a child (`child.rs#stop`), 5 seconds after a drain that found nothing in flight, not the stop's 25 and 15. As built the stop asks for up to 5 seconds first, and on Ubuntu waits the grace again after its signal: up to 15 seconds there, 10 on Windows. While it says that fiscal work is in flight, or does not say whether, it is waited for as at any stop (step 9). | Held requests wait. Past the budget they are answered 503, as in row 26. | The supervisor ends the process, as it does today, after that API said nothing fiscal was in flight. From the drain on, no request reaches that API, since the drain waited for the ingress's count of the requests on their way to it too, taken at every dial of its port, the tunnel's two among them, and then asked the API once more (row 83), and it starts no fiscal work of its own, so the end cuts none, and a status read it began before the drain is counted by the drain once it goes through the counted printer (the block "The check after an update, and the way back it starts"). The new API then serves. A device's presence row that the API ended this way could not free, the new API frees when it is told to serve, and marks the device as lost then, so a sale waits for it (rows 27 and 32). |
| 10 | The new API does not begin to serve when told. | The supervisor, in the hold: no word that it serves within 30 seconds of being told, or its exit. | Held requests wait. Past the budget, 503, for up to those 30 seconds and one start of the API. | The new API is ended first, as a standby is: a lease it may have taken is given back by its stop, or lapses by itself, as in row 81. It holds no device then, and its end cuts no fiscal work: it opens again no device held over TCP and starts no scheduler, the devices' time sync among them, before it has said that it serves, and no bridge reaches it before the hold ends (step 10). The version before's API, started again, opens the devices held over TCP as an API opens them at its start (row 94). Then the version before's API is started again and the ingress sends to it. The fault is the attempt's, and the supervisor's answer and status name its kind: `exit`, or `silent`. The helper counts them, and at the second for the same version that version goes on the failed list. An API that answers why it cannot serve, its database away for one, has no kind and is not counted. Nor is one that had exited before it was told: when that is seen before the version before is stopped, nothing is stopped. When the new API's status still said at the 30 seconds that its marked steps ran, that is a fault of the attempt, as in row 5, never of the version, and the version is switched to by a restart at the quiet gate, as in row 7. |
| 11 | The new API exits 3 times in 10 minutes after the handover. | The supervisor's watch. | A wait, or a 503 past the budget, at each exit. | The version before's API is started behind the hold. The pointers go back. Nothing restarts. |
| 12 | The new API runs and does not serve for 3 minutes, or nothing is clean by 20. | The supervisor's watch. | Waits and errors for up to those minutes. | The handover in reverse. |
| 13 | The new API serves, with a fault in the trade: a wrong total, a print that fails. Inside the watch. | A person. The count of its errors is shown, and no rule acts on it. | The fault. | A person asks at one of the three doors: the handover in reverse, a hold of seconds. Refused, with the reason, when the release said the version before cannot read what it writes, as after the confirmation (row 25). |
| 14 | The same, found after the confirmation and before settled. | A person. | The fault. | The same. Nothing is restored and nothing written is lost. Refused, with the reason, when the release said the version before cannot read what it writes. |
| 15 | The same, found after settled. | A person. | The fault. | Forwards only: the next release mends it, and installs at the next gate, or by hand from a file with the internet down (`update apply`). The version before cannot be gone back to: its contract steps have run. The backup is not restored: sales were written after it. Settled comes after seven days on which the version ran, by the owner's ruling (question 2). |
| 16 | The power goes, or the machine restarts, during a standby or a hold; after a handover and before the restart that follows; or between the record of a way back and the pointers. | The service's next start, and the helper's `reconcile`. | The server is away for a start of the machine, as at any power cut. After a handover that start is the restart that follows, at whatever hour the power comes back, with no backup of its own before it. Between the record of a way back and the pointers, the version gone back from starts again from the pointer, until `reconcile` moves the pointers and restarts the service. | Before the mark: the version before runs, and the update begins again. After the mark the pointers have not moved yet, so the version before runs too: the helper's next run finds it serving and takes its mark back (row 52), and the update begins again at the next gate. Between steps 11 and 12 the new version served, for up to the 60 seconds of the pointer's tries, so a power cut then makes that start a way back nobody asked: the version before reads what the new one wrote, even where the release declared that it cannot (row 25). The helper cannot tell such a start from one before step 11, so whenever it takes its mark back after a start of the service, the status lists what may be misread, the steps of the version gone back from that changed what data means, as after the watch's own way back. After a handover the pointer names the new version already, so the start runs all of it, and the helper watches it as the restart that follows, as built (row 18). Between the record of a way back and the pointers, the helper's next run points the service where the state says and restarts it, as built (`helper.rs#reconcile`), and takes up the watch that the state marks (row 21). |
| 17 | The supervisor that runs ends during a handover. | The service manager starts it again. | A gap of one start of the service. | As 16. |
| 18 | The restart that follows fails: the new supervisor does not start, the service restarts 3 times in 10 minutes or is down for 3. | The helper's watch. As built. | It happens at the quiet gate, when no one sells, unless the power went before it (row 16). The server is away until it is back. | As built. |
| 19 | A new `mongod` does not run on the data. | A restart, never a handover: the helper's judgement before it, and the watch after it. As built. | As 18. | As built. The compatibility version was not raised, so the version before's `mongod` opens the data. |
| 20 | The way back itself fails: the version before's API does not pass its proof. | The supervisor's proof. | Nothing more than the fault. The new version goes on serving. | Inside the watch, the helper goes back as built: stop, pointers, start. On a person's request, it stays on the new version and says so loudly, as the helper does today when there is nothing further to go back to. A person decides. |
| 21 | The helper is not running, or ends during the watch of an update, or during the watch after a way back that a person asked. | As built, the service's start pulls it in on Ubuntu (`lgr-server.service`), and on Windows it starts with the machine (`pointer.rs`). The supervisor wakes it only for a newer version the cloud offers at an open gate (`updates.rs`), never for a watch, so today a helper that ends inside an update's watch leaves that version unwatched and unconfirmed until the next start. With the block "The way back at the server" the supervisor wakes it whenever the state's mark of an attempt or of a way back stands and no helper runs; a supervisor from before that block does not, and there the next start brings it, as today. | Nothing. | The state still says what is attempted, or which way back is watched: the version left and the version gone back to, written before the way back is made. The next run takes the watch up again, and after such a way back returns once to the version left if the version gone back to fails it. Until the mark ends, the version left stays on disk, and the helper that runs is the version left's, which wrote the mark (row 65). It wakes it too when a run ended between a handover and its pointer, or between the way back and its pointer: a start of the machine would else start the version that was left (FR-20.140). |
| 22 | A package is installed by hand during a handover. | The update lock. As built. | Nothing. | The package waits for the lock, which a handover holds for its decision and its seconds, never for a standby. |
| 23 | The internet is down. | Nowhere: no step of a handover or of a way back asks the network. | Nothing. | A bundle not yet downloaded waits for the link, and `update apply` brings one by hand. The backup before a switch is the one as built, with its copies: nothing of it changes here. |
| 24 | The machine's clock jumps. | The helper, where it counts the seven days by their dates. | Nothing. | A jump adds one day at most, forwards or backwards. |
| 25 | A version served, and a document it wrote is in a shape the version before cannot read. | Before it ships: the line in `HOME.json`, the helper's judgement, the lane. | Nothing, where the three hold. | A way back that a person asks is refused, inside the watch as after the confirmation. The one the watch's own verdict makes is made, and the status lists what may be misread. |
| 26 | A sale is still held when the budget ends. | The till takes the 503 as a final answer: the basket stays and the key is dropped. | After about 10 seconds, the words for a server error, and the basket still there. | The person presses pay again: one sale, since the held one never ran. With the design's step the client asks again by itself first, with the same key. |
| 27 | A held sale reaches the new API before the till's device does. | The wait for a lost bridge, as built since #869: the API that stopped marked the device as lost when it closed its bridge, and the sale waits up to 5 seconds, before anything is sent or written, for the device to register again (`packages/fiscal/src/bridge-hold.ts`). After an API that the supervisor ended, which marks nothing, the API told to serve marks it (row 9). Past the 5 seconds, the printer check refuses the sale before anything is written. | Usually a payment a second or two slower. With the device not back within the 5 seconds, "the printer is not connected", and a grey pay button until the page's next read, up to 15 seconds, 2 with the design's step. In an organisation that turned `requireConnectedDevice` off, the sale is then booked with no receipt. | By itself: the device registers again after the close, in the seconds the lane of the block "The supervisor hands over" measures, which must stay under the sale's wait. A refused sale wrote nothing, and the next press sells. |
| 28 | A person leaves or reloads the till's page while a sale waits. | Today only the browser's question before leaving. With the design, the ingress, which drops a held request whose client has gone, and the page that loads next, which finds the unanswered sale in storage that outlived the page and its window. | Today possibly one basket sold twice, with two receipts. With the design, the frozen basket and the warning that the sale may have been made. | With the design nothing is booked twice: a dropped request never ran, and the next press sends the kept key, answered with the sale the first press made. Today a storno of the second sale. |
| 29 | The bridge's first try after the close is answered 503 at the end of the budget. | The desktop app tries again after 2 seconds, then 4, then 8. | The printer away a few seconds longer. | By itself. |
| 30 | The new version needs a newer desktop app than a till runs. | With the design, the gate, which reads the oldest desktop app the version needs, a line of its signed `HOME.json`, and holds such an update while a till runs below it. The tills that count are the desktops registered to the server and not revoked, a till that somebody else installs among them. Each such closure counts toward the alarm after seven windows, and the update's line names the till. `update apply`, which asks no gate, judges the same line: it names such a till and refuses; with no API to ask, on a server that is not running, it says that it could not ask and switches, since a shop with no server cannot wait. Today only the till's credential, refused as outdated once the operator raises the hub's minimum, and its bridge stops for good. | With the design, nothing: the update waits, and the master says which till it waits for. Today the printer away, and no sale at that till, until the desktop app updates. | The desktop app's update, or the way back. A till that will not update, switched off for good or installed by somebody else who does not update it, is updated by hand or revoked, and a revoked till counts no more. |
| 31 | The new API refuses a bridge credential issued by the one that stops. | Before it ships, the handover's lane, which proves that a credential issued before the handover registers after it. In a shop, the desktop app takes "unauthenticated" as final and stops the bridge. | The printer away until the desktop app restarts. | A restart of the desktop app. |
| 32 | The device's presence row is still held for the API that stops. | Not at the bridge: the same desktop app, or the same tab of a browser, whose id survives a reload, takes its own row over at once, whatever process wrote it (`claimPresence`, `packages/services/src/biz/fiscal-presence.service.ts`). Only a device that an API holds itself over TCP is refused while that row lives. What a left row costs is a sale that reaches the new API before the bridge: the wait for a lost bridge reads the device as held by another process and does not wait (`packages/fiscal/src/bridge-hold.ts`), and the sale is sent to the process that left the row. | That sale is answered 503, the device's holder not answering (`fiscal_holder_unreachable`), with nothing written; the page keeps its key, and the next press sells. A device held over TCP is away until its row is free and the new API has opened it again (row 94). | The API that stops frees the row before it closes the bridge, so after a stop that ends by itself there is none. A row that an API ended by the supervisor could not free is freed in a handover by the API told to serve, before it serves, and its device is marked as lost, so a sale waits for it as in row 27 (row 9, the block "A till sells through the hold", step 3). After a restart of the API alone it lapses after 20 seconds. A device held over TCP whose row is free is opened again by the API told to serve after its word, or by an API at its start once the row has lapsed (row 94). |
| 33 | A read the till's page makes by itself is held past the budget. | The client's error handler. | The words for a server error, though nobody pressed anything. | The next read. With the design's step the client asks again by itself. |
| 34 | The API dies under a sale: a restart under a running supervisor, not a handover. | The ingress began to send the sale, so it answers the 502 at once, as today, and does not hold it (row 51). The till takes the 502, or no answer, as an unknown outcome: the basket stays frozen and the next press sends the same key. The server finds the sale by its key. | "The sale may have been made." A press in the first two minutes can be told the sale is still being worked, while the dead API's lease runs out (120 seconds). | The press after the lease ends is answered with the sale, its cut steps finished once. |
| 35 | Y does not start on a till: it ends before the shell's page. | The start guard, at the third start in a row. | That till is dark for three starts. The Desktops page says "Rolled back from Y to X". No other till takes Y. | By itself, by its build's way back. |
| 36 | Y starts, and the till's page does not come through it. | The check, "the till's page is served". | The till shows that the server cannot be reached, while the others sell, but one whose sales print on its device (row 67). After the window, the notice. | By itself: the till is free. It goes on the hub's yes to its second question, whose refusal holds the till's printing from then until it says `started` under X (row 67). The rollout stops. |
| 37 | Y starts, and the bridge does not register or the printer is silent. | The check, against the snapshot. | The till's page shows the printer as not connected. After the window, the notice. | By itself, when the till is free, on the hub's yes to its second question, whose refusal holds the till's printing from then until it says `started` under X (row 67). The rollout stops. |
| 38 | The printer is off, so its check cannot be made. | The check: *not made*, `silent_before` or `port_gone`. | The Desktops page says "proven but for the printer". The other tills with a printer wait. | Nothing to go back from yet. The first answered command, whoever asked, ends the trial. A person's asks make the verdict *back*: three in a row unanswered (the commands of one press are one ask), within an hour of the install, with the port open, on a device that answered in the hour before it. What the hub asks by itself never does. The till does not go back by itself then: its turn ended at "proven but for the printer", so the rollout stops, and it asks a turn of its own to go back in ([The turn's protocol](the-turn-protocol.md), "A way back that is asked"); a shell from before that stays on Y with X's installer until a person acts. After that hour it stays as it is until the printer answers, or a person sends the till back. |
| 39 | A sale or a storno begins in the seconds before the install. | The second question after the notice, then the hub, which from its yes refuses everything that would print on the till's devices (row 67), and the shell's wait for a command in flight. At the shell's start no bridge is open until the install is made or put off, so nothing can print on its devices, and no second question is asked. A yes the shell did not hear is never trusted: its next first question ends it and asks about the till afresh, "does it sell" included, so a sale begun since is seen (#1427). | The notice for 10 seconds, with *Not now*. | Nothing was installed. |
| 40 | The page's word "a sale is in hand" does not reach the hub: a frozen page, or a page from before this design; or the hub has lost it, back from an absence longer than the word's 90 seconds, a person's restart or a power cut at the server alone, with no word kept and no receipt open; or the till's own link was away longer than those 90 seconds while the hub was up. | The drivers' count of open receipts, the shell's command in flight, the notice. A till whose page has sent no word since its window opened counts as selling for as long as that window is open; a page of this design says its word at its load, with nothing in hand, so only a page from before it is held so. From the hub's first answer after its start, the API listening and not the process's start, since it runs its migrations before it listens (`packages/api/src/unified.ts`), every till whose window is open counts as selling until its page's first word since then, for 90 seconds at most, and from a shell's reconnect the same holds for that till ([When a till installs](#when-a-till-installs)). Whether a till's window is open, and since when, is what its shell says in its report and its heartbeat; a shell that does not say is from before "The turn", and its window counts as open for as long as it is connected. A till registered to the cloud, whose page's word can name no till, counts as selling whenever its window is open, and takes its turn only at its shell's start, before its window opens. | For a hub, or a till's link, back from an absence, nothing: a page with a cart says so as soon as it reaches the hub, and within 30 seconds, and its till gets no turn meanwhile. For a frozen page, at worst the lines of one cart on one till, as today. A till whose page is from before this design gets no turn, and the Desktops page lists it as waiting for a reload of its page. | The sale's request is served once or not at all. A page of this design finds its unanswered sale again after the install, since the kept sale outlives the window (row 28), and the next press sends the kept key. Behind a shop's server the shell keeps it; in a desktop app registered to the cloud only the page's own storage does (decision 22), and such a till installs only before its window opens, with no cart in it. A till whose page is from before this design takes its turn once its page has reloaded, or its window is closed. |
| 41 | The till with the turn is switched off during its install. | The hub: no word after `installing`. A till whose new build cannot reach its server is silent the same way: row 88. | After 15 minutes the Desktops page says so, with *Go on without it* and *Stop*. The others sell on X, but one whose sales print on its device (row 67). | The till finishes, or goes back, at its next start, and says so under the turn's name it kept across the restart; a shell that lost that name is told it at its next ask: `own_turn` while the turn is still its own, `turn_ended` once *Go on without it* or *End this till's turn* has ended it ([The turn's protocol](the-turn-protocol.md) section 6). Its devices, refused when its turn was ended, stay refused, and it gets no new turn, until its word naming that turn, or until an admin releases its devices after a look at the till (#1434 mend 4). A till heard from whose turn has had no word for 15 minutes (its shell cannot tell whether its installer still runs) is ended by an Administrator's *End this till's turn*, after a look at the till: its dialog says the till may still be installing, and the audit log keeps who and why (#1434 mend 2). |
| 42 | The installer does not take: the shell that starts is still X. | The shell at its next start, with the turn's name it kept at `installing`: once it knows that no installer of that turn runs or can still start (the installer it spawned itself, whose process id and start time it kept right after the spawn, has ended, or it holds the lock the installer takes; stopped between the kept acknowledgement and the kept id, the machine booted since, or no process runs from the installer's path nor one it started), it gives the turn back (`give_back` naming it), since Y never ran; before that it says nothing, and the hub keeps the till's printing refused ([The turn's protocol](the-turn-protocol.md) section 6). Three in a row withdraw the install (`packages/desktop/src-tauri/src/update.rs`). | The shell's page says why. The turn passes on, and the till is listed. | Nothing changed: the till runs X. |
| 43 | The server is away, or updating itself, when a till wants to install. | The turn: no answer, or no. | Nothing. | Nothing was installed. The till asks again. |
| 44 | X's installer could not be kept, or fails its checks when it is needed. | When Y is fetched (`no_rollback_kept`), and at the way back (`kept_installer_invalid`). On Windows the kept installer must read `Valid` from the system's own check of its signature (`install.rs#authenticode`), which with no internet rests on the publisher's chain being on the machine: the lane `till-check.broken-bridge` runs once with the shop's uplink cut, so that a way back with no internet is proven there. | The Desktops page says "No rollback kept for Y" before anything goes wrong. Such a till is never the first to take Y. | A person reinstalls X from the shop's server, which serves the release before with the internet down. |
| 45 | The way back does not take: the refused build starts again. | The start guard, once (`rollback_failed`). | "Crash loop on Y: reinstall needed". | A person reinstalls X, as above. |
| 46 | Tills that somebody else installs get Y all at once. | Each till's own start guard and check. Not the hub: it sees only what they report. | Several tills can fail together. | Each goes back by itself from `previous\`, after a crash loop or after a failed check, when the till is free. Y's installer does not run on a till that sells: the shell holds the object it looks for while the hub's word on the presence socket says that the till sells, and for 75 seconds after its last command. Nor does it close the port on a receipt begun after its look: it then raises an object of its own, which a shell that runs acknowledges at once, before it asks the hub anything, and from then the installer never goes on by itself. The shell tells it to go on only on the hub's yes to its second question, whose refusal holds the till's printing from then until it says `started` again (row 67), after the built wait for a command in flight, and on the hub's acknowledgement of its `installing` ([The way back, build by build](#the-way-back-build-by-build)). The question has 50 seconds, a credential minted as built among them, the built wait 10 and the acknowledgement of `installing` 50, so the shell's word comes within 110; with no word in 140 seconds the installer ends with "try later". It goes on as built only when no acknowledgement comes within 5 seconds: no shell runs, so no bridge of the till is open. A shell from before "The per-machine build goes back" answers neither, and its till's install closes the shell under no refusal, as built today, and so does a shell that runs and does not acknowledge in 5 seconds, which the installer takes for none. |
| 47 | Two tills ask at the same instant. | The hub: the turn is one write that one till wins. | One waits. | Nothing changed: the other asks again when the turn is free. |
| 48 | A hub asks tills to go back without a reason. | The hub asks only with the admin capability, and writes an entry in the audit log. The shell goes only to its own proven version, once per version, never below the minimum version. | Tills run the version of the day before. | They take the next version offered. |
| 49 | A new shell meets a server from before the turn. | The shell: there is no turn to ask for. | The tills install by the rules as built, each on its own clock, and possibly several at once. | It installs under the rules as built. |
| 50 | The till's page is behind the API. | The sale page reloads between sales, when no sale is in hand and no fiscal command is in flight through its own bridge, and while it holds a printer's port only on the hub's yes (row 77). So a sale is at most one release behind, and the API answers one release back. | A reload between two sales. A command in flight through the page's bridge puts it off until the command has ended, and so do a receipt open on its device and a hub that does not answer. | Nothing changed: the page takes the new build between two sales, and opens its port again. |
| 51 | The API ends after it took a request and before it answered. | The ingress, which knows that it sent the request: it answers the 502 at once, as today, and does not hold it. | The words for a server error. A sale's basket stays frozen with its key. | The next press sends the same key and is answered with what the first did. A write with no key is the person's to check, as today. |
| 52 | The helper ends between its mark and the pointers. | The helper's next run, which finds the pointer different from the state. | Nothing. | At its start the helper asks the supervisor which version's API serves. The new one: it moves the pointers with nothing stopped and goes on with the watch. The version before: it takes its mark back, and the update begins again at the next gate. When that version came back by a start of the service, that start may be a way back nobody asked, made by a power cut between steps 11 and 12, which the helper cannot tell from a start before step 11, so the status lists what may be misread, as after the watch's own way back (row 16). When the supervisor answers and no API serves yet, the usual state after a power cut, it waits until an API serves, up to the start's own time, before it judges. Only when the supervisor does not answer does it stop the service and start it, as its check at the start does today. When the pointers cannot be moved at step 12 (on Windows a change of the service and of its firewall rule, `pointer.rs`), the helper tries again every 10 seconds for 60 seconds, then goes back by the handover in reverse and puts the pointers back as they were, and the update is made again at a later chance, as a fault of the machine. As built (FR-20.140): a version that served, or may have, before it was left through no fault of its own has its marked steps applied again at its next start, since the version before has written meanwhile. A mark that cannot be taken back, because the state cannot be written, ends the run with nothing stopped, and the supervisor wakes another each minute. A supervisor of the version before that answers and has started no API yet is not stopped, however long its database takes to open. |
| 53 | A fiscal command is in flight when a way back by a restart begins. | The helper's question to the API, before the stop. An API that gives no answer within 5 seconds is row 57. A command that begins after the question is row 61. | The restart's gap, later by the receipt's seconds. A person who asked is told that a receipt is printing. | The way back goes on when the command has ended. A person's is called off after 60 seconds, and is asked again. |
| 54 | A fiscal device stops answering under a command while a way back waits. | The helper's wait, which runs out at five minutes. | That till's sale is of unknown outcome. The helper's own way back then goes on with the command still in flight, and the API's stop waits for it, as it waits for a command that began after the question (row 61). The supervisor closes every ingress before it stops the API (`supervisor.rs#shutdown`), so meanwhile the whole shop has no server, until the driver gives the command up: at most 990 seconds from its start, about 16 minutes, for a Z report on the Eltrade driver as built (`packages/fiscal/src/eltrade.ts`). | As built for an unknown outcome: the basket stays frozen with its key, and the device is asked at the next press. |
| 55 | A scheduled job is in mid-run at the handover. | The drain's count of scheduled runs. | Nothing. | The handover is called off and tried again, and the job has run once. A job that waited for another server had its call ended (step 8), and is made again; one that lost no call goes on. |
| 56 | The drain does not empty for a way back by handover that a person asks: a request, a scheduled run, a background task or fiscal work stays in flight. | The supervisor, in the hold, as in row 8. | A hold of up to five seconds at each try. | The way back is tried again every 10 seconds for 60 seconds. Then the person is told what holds it, and is offered the way back by a restart, with its gap said before the yes; never onto a version before that did not start beside it or was not proven, which would leave the shop with no server. Where the machine has too little memory for a second API nothing was tried, so none is offered, and the person reads the way there is: restart the service by hand with the tills closed, wait for the confirmation, and ask again, which then goes back by a restart that is returned from (row 65). That way back waits for fiscal work (row 53). Built (FR-20.140) for as long as the version before's own supervisor runs; after the restart that follows a person's way back is a restart's, until the supervisor's own way back is built (row 72). |
| 57 | The API does not answer when a way back by a restart asks it about fiscal work: it is not running, is restarting, or hangs. | The helper's question, at 5 seconds. The helper asks through the supervisor, so a helper that cannot reach a supervisor whose API serves gets the same no answer and cannot tell the two apart. The API's own stop then still waits for its fiscal work, which the supervisor reads itself on the API's control socket (row 61), so no receipt is cut, and only the waiting before the stop is lost. | The shop already has no server, but where only the helper's ask failed. A person who asked is told that the server's API does not answer, and that a sale under way at a till is then of unknown outcome. | The way back goes on: the helper's own at once, a person's after the yes, with no 60 seconds of waiting. A sale that was under way at a till is of unknown outcome, as built: the basket stays frozen with its key, and the device is asked at the next press. Built for the restart of row 56 too (FR-20.140): the person is told it once the way back is marked. |
| 58 | A background task is in mid-run at the handover, such as a document import's commit. | The drain's count of the tasks this process runs. | Nothing. | The handover is called off and tried again, and the task ends on the API that began it. A task that never ends is row 60. |
| 59 | The drain does not empty for the handover in reverse that the helper asks by itself, after a watch that failed. | The supervisor, in the hold, as in row 8. | A hold of up to five seconds at each try, for 60 seconds. Then the gap of a restart. | The helper goes back by a restart as built, with no question. That way back waits for fiscal work (rows 53 and 57). A scheduled run or a background task that it cuts runs again, or is started again, and nothing is booked twice; an import of opening stock that it cuts is row 75. |
| 60 | A scheduled run or a background task never ends, and holds every try of a window. | The helper, at each call-off: it writes down what held the handover, and since when that runs, so the window's last try leaves that record, though no helper runs at the window's end (row 8). | Nothing. The update comes one window later. The status says what held it. When a request held it, the handover in the next window takes a longer hold: the API's stop waits for that request before it closes the bridges (`graceful-stop.ts`), so the supervisor's stop ends that API first, after its grace of 5 seconds and the times row 9 names, and held requests may pass the budget, as row 9 says. That API then marks no device as lost and frees no presence row, and the built wait for a lost bridge needs both (#869). The new API does both when it is told to serve, as that API's stop would have (the block "A till sells through the hold"), so a sale pressed meanwhile waits for its device as in row 27, and is refused with nothing written only when the device is not back within the 5 seconds. | In the next window the drain does not count what held the window before. The handover is made, and that run or task is cut as a stop as built cuts it: it runs again, or is started again, and nothing is booked twice, but for an import of opening stock (row 75). A request that never ends holds every try the same way, and goes the same way: in the next window the drain does not count a request still in flight from the window before, in the API's count nor in the ingress's (row 83), and the stop cuts it, so its client gets the 502 of row 51. The stop's wait is left as built: it reads how many requests are in flight, not which, so it cannot pass over the one the drain left out, and a request that never ends is a fault to mend, which costs this once. A time that is not past, because the clock was set back since, leaves nothing out. |
| 61 | A fiscal command begins after the helper's question and before the API stops taking requests. | The API's stop, which waits for it inside the raised limits of the supervisor, the service manager and, on Windows, the helper. The helper's watch counts nothing while the service is still stopping, so a stop longer than its three minutes fails no version. | The restart's gap, later by the receipt's seconds. | None is needed: the receipt ends whole, and the version is watched from its start. |
| 62 | The night's restart for replaced libraries comes due while a handed-over version waits for the restart that follows. | The supervisor, at the night's gate, which sees that the API it serves is not of its own version. | The gap of a restart at the night's gate, as built. | The restart that follows is made then, through the service and from the pointer, with its backup and its watch. |
| 63 | An admin sends several tills back at once. | The hub's turn: one till at a time, and never a till that sells. | One till away at a time, for the seconds of its install. | None is needed. |
| 64 | A check cannot be made within its window: the server restarts, or another holder has the device. | The shell's check, by its reason. | The till sells on Y, once the server is back where it was away, and the rollout holds. Of a server away, only its own absence is this row: a till whose new build cannot reach a server that answers the others cannot sell, and is row 88. | The check is asked again every 15 seconds, for up to 15 minutes from the install. Then the verdict is *held*: the till keeps X's installer, so its way back stays, and a person rules, with *Go on without it* or *Stop*. |
| 65 | A way back by a restart that a person asked, and the version before fails the watch's numbers on the data: its API or its `mongod` does not come up, or its API exits three times in ten minutes and may have served and sold between. Nothing proves it before the stop. | The helper's watch of the version gone back to, which it keeps after every way back as built, by the watch's numbers. The way back is written in the update state before it is made, so a run of the helper that ends inside that watch, at a restart of the machine, a power cut or its unit's limit, is followed by a run that takes the watch up again (row 21). Since "The watch sees the API" they count the API too, and count nothing while the service is still stopping: a stop that waits for a receipt is not a version before that does not run. | No server from the stop until the version left serves again, but for the minutes the version before served between its exits: the way back's gap, up to three minutes with no API that serves, and one more start of the service. | The helper returns by itself, once, to the version it left: the state, the pointers and a start, from disk, where that version stayed while the mark stood, and that version taken off the failed list. At that start the steps it had applied are applied again, once, as a failed version's are today (`packages/migrations/src/start.ts`), so what the version before wrote in the old shape is read in the version left's meaning. It serves again with the fault it was left for, and the status says loudly that the way back failed. A person decides, as in row 20. A return that fails too is row 73. A return whose own restart is refused or lost, or whose stop failed, is taken up by the next run, which the supervisor of the version before wakes: a minute after the last, then at most 16 minutes apart, with no gate and no backup. One asked before the version left was confirmed (row 56, FR-20.140) returns the same way, and its clean run confirms that version. Should it fail too, the server stays on it (row 73). |
| 66 | A person asks to settle a version that is not confirmed: one taken by a handover whose restart that follows has not come. | The helper, which refuses settle at every door while the version is not confirmed. | Nothing. The door says that the version is not confirmed yet, and that the restart that follows confirms it. | None is needed: nothing ran, and the contract steps stay held. Once the version is confirmed, a person may settle it. The one exception (B46-W3): where the update state is missing, a person's `update settle` writes the version that serves as settled with no proven confirmation (`unproven`), and only once it has run clean by the watch's own test, the service points at it, its home is whole and no update or helper run is in progress. |
| 67 | A sale or a storno is pressed on a till after the hub's yes at the second question, of an install or of a way back, before the installer has ended the shell, or anything else would print on a device that till carries. The shell's built wait is for one command, never for a receipt, and a storno is a receipt of many commands. A way back's step has no wait at all today (`rollback.rs`). | The hub, which from its yes until the till says `started` again, under the version it installed or went back to, or the turn comes back, refuses everything that would print on a device that till carries, at the device's turn; and a sale, a storno, a counter receipt or a counter refund sooner, at its door and before anything is written, as it refuses a sale whose printer is not connected. The block "The turn" builds both. The refusal sees only what prints, so the shell's built wait for a command in flight right before the installer, which a way back on a shell that runs now takes as an install does, waits for a command that prints nothing, such as the time sync or a status read, and a command that still runs puts the install or the way back off. That wait is a look, so from the moment it answers true the shell refuses every new command for its devices and answers the hub that the till is updating, until the install or the way back ends or is called off: no command begins between the wait and the installer. An install at the shell's start asks no second question: the shell opens no bridge before that install is made or put off, so nothing can print on its devices. | The sale or the storno is refused, with words that the till is updating. The cart's lines go with the window, as in row 40. Another till's sale is refused too when it prints on this till's device: the server prints a sale on the first connected device of the session's warehouse, whoever holds it (`getFiscalContext`, `cash-register-till.ts`), so a till with no device of its own that prints through this one's does not sell meanwhile, and in a warehouse with two connected devices another till's sale can be refused for this till's yes. | None is needed: no receipt opened, so the install closes no port on a receipt. A sale or a storno refused at its door wrote nothing and drew no number, and is made again when the till is back. A document written before its turn, such as a back office payment's receipt on that device, prints nothing: its receipt is marked failed, with the reason, as built for one whose device never came free. A person's way back at a till whose server does not answer the turn's question in 10 seconds goes with no hub yes, so under no refusal: a back office receipt that the slow server is printing on that till's device can be cut between two of its commands, never inside one, since the built wait for a command in flight still comes first, and that receipt is lost, left open on the device until someone voids it, its document's print to be made again by a person. |
| 68 | The supervisor that runs is alive at step 6 and does not answer the helper's ask to hand over. | The helper, which waits for the answer no longer than a handover may take: the drain's 5 seconds, the stop's 15 on Ubuntu and 10 on Windows (its ask, its grace of 5, and on Ubuntu the grace again after its signal, row 9) and the serve's 30. Then it asks the supervisor which version's API serves, as at its own start (row 52). | Nothing while the supervisor's ingress serves. A hold that had begun answers 503 at its budget, as in row 26. At worst a gap of one start of the service, as in row 17. | As row 52: the new version's API serves, and the pointers move with nothing stopped; the version before's, and the mark is taken back, and the update begins again at the next gate. When the supervisor answers neither, the helper stops the service and starts it with the pointers not yet moved, so the version before runs and its mark is taken back, as in row 16. The API's own stop still waits for a fiscal command in flight (rows 57 and 61). |
| 69 | The helper's own way back by a restart, after a version failed its watch, and the version before does not run either: its API or its `mongod` does not come up. | The helper's watch of the version gone back to, as built, which writes in its log that the version before does not run either (`helper.rs`). | No API that serves, from the stop until a person acts at the machine. No door of a way back has anything to offer: the version left is on the failed list. | A person. Nothing returns by itself: the version left failed its own watch, where row 65 returns to a version that served until a person left it. The helper never comes here after such a return: the version before has then failed minutes ago, and a version returned to that fails its watch too is row 73, confirmed or not. The person mends what keeps the version before from running, the machine or its data, or brings a newer version by hand (`update apply`), which asks no gate. |
| 70 | A step marked as safe beside the version before is not safe: it changes what the data means, or removes or binds what the version before reads or writes. | Before it ships: the lane of "The proof that the version before reads what the new one wrote", which books one of each kind of document through the new version, has the version before read them after a way back, and then books a sale through the version before. The release is not promoted while that lane is red. | Nothing, where the lane holds. Past it, the version before misreads or refuses that data while the step runs beside it, and again after a way back. | Nothing undoes the step: that would need the backup, and the sales booked since the backup rule it out ([The database across the handover](#the-database-across-the-handover)). A way back is still made as for any fault, and the version before reads that data its own way until a newer release puts it right. A person decides. |
| 71 | A shell from before the turn is given the turn by its request and is slow to install: it was busy and put the install off, or its download is slow. It never says `installing`. | The hub, which holds the turn for such a shell from the last request it answered with Y until the till reports Y, for 20 minutes at most: longer than what the shell does after that request may take by its own limits. Once the till reports Y, the turn ends after 5 minutes connected, or, where Y is of this design, at its check's verdict, which names no turn. | The other tills wait for their turn, up to 20 minutes. Such a shell asks no second question, so its install is under no refusal, as built today: since its own wait before the installer is for one command, it can close the printer's port between two commands of a receipt, and that receipt is lost, left open on the device until someone voids it, its document's print to be made again by a person, as row 67 says of a way back with no hub yes. The cart's lines go with the window, as today. | None is needed. Past the 20 minutes the hub gives the turn to the next till and answers that shell 204 while another holds it. An attempt answered so ends that shell's promise (`no_update_offered`), so it never installs beside another till, and it asks again at its next check. **Known limit** (the review of #1287; no shop runs LGR Desktop yet, and the first one gets a shell that knows the turn): Y reports to the hub, which ends the turn as passed, and then dies before its own window comes up. At its third start its guard puts X back from the kept installer, and asks the hub nothing, while the next till may be installing. The shop would see two tills without their page at once, for the seconds of an install; its other tills sell, and the crash loop's report stops the rollout. |
| 72 | The supervisor's own way back fails. After the restart that follows, a way back by the handover in reverse leaves the version before's API under the version left's supervisor, which goes back at the next quiet gate by a restart from the pointer. That restart does not bring the version before's supervisor up, or fails the watch's numbers. | The helper's watch of the version gone back to, as after a way back by a restart that a person asked: that restart too is written in the update state before it is made (row 21). Until that gate the night's restart is made from the pointer and not in place, since the supervisor sees that the API it serves is not of its own version, as in row 62. | It happens at the quiet gate, when no one sells. The server is away until the version left serves again. | As row 65: the helper returns by itself, once, to the version it left, from disk, and takes it off the failed list. It serves with the fault it was left for, under its own supervisor, and the status says loudly that the way back failed. A person decides. Built on doubles (FR-20.146): no way back leaves that state yet, since the one by the handover in reverse is made only under the version before's own supervisor (FR-20.140). |
| 73 | A return fails too: after the return of row 65 or 72, the version left does not come up either. | The helper's watch of the version returned to, by the watch's numbers. | No API that serves, from the return's stop until a person acts at the machine. | A person, as in row 69. The return is made once: the mark ends with it, so nothing returns or goes back again by itself, and the status says that the way back and the return both failed. The person mends what keeps both versions from running, the machine or its data, or brings a newer version by hand (`update apply`), which asks no gate. The way back of the version returned to keeps no newer one out then, though it was confirmed: `update settle` asks an API that serves. The newer one applies the steps of the version returned to again, until its API has served once. The same where the version left was not confirmed (row 56, FR-20.140): the server stays on it, which may serve between its exits, and not on the one before, which failed minutes ago. Both stay on disk, no run is woken again for it, its contract steps stay held, and `update status`, the log and the servers' pages say so and what a person does. A restart by hand whose start runs clean confirms it. A newer version installs as any update, and goes back to the version stayed on. |
| 74 | The API's stop hangs with nothing fiscal in flight: after its wait, closing the bridges, which writes for each, or letting the devices go has no limit of its own (`graceful-stop.ts`). | The supervisor, which asks the API's status each second while it waits for the stop, on the control socket, which the stop closes after the bridges and the devices and before the database (`graceful-stop.ts`), and keeps the long grace only while that status says fiscal work is in flight. With none, or no answer once the socket is closed, each of its waits is today's grace, the stop's 25 seconds and 15 more. | The restart's gap, longer by the stop's wait: up to 45 seconds on Windows, as today. On Ubuntu the supervisor's stop signals after the grace and waits it once more (`child.rs#stop`): up to 85 seconds, where today the unit's 30 seconds end the whole service sooner, `mongod`'s stop with it. | None is needed: nothing fiscal was in flight, and the restart goes on. A device's presence row the API could not free lapses after 20 seconds (row 32). |
| 75 | A stop cuts an import of opening stock. The import changes the levels row by row and writes its one movement at the end (`packages/api/src/warehouse/lib/opening-stock.ts`). | The helper's question before a way back by a restart, and the restart's gate, which ask how many background tasks the API runs, the count the drain reads, and wait while one runs. The helper's own way back after its five minutes, an API that gives no answer, and a stop that asks nothing, a person's restart of the service, the night's restart for libraries or a power cut, can still cut one. So can a task begun in the seconds between that look and the stop: the look holds nothing until the stop, and the API's stop waits for fiscal work, never for a task (`graceful-stop.ts`). | The levels of the rows the import reached are changed with no movement written for them, and the import started again writes a movement for the rest only. | Nothing puts it right by itself. The fault is the import's own, roomler/lgr#1302, and is mended there: this design only keeps the stops it makes from cutting one where they can wait. A person checks the levels the import reached. |
| 76 | After a way back, a till's open page is the new build's, against the version before's API: a cart in hand is paid by a page one release ahead. | Before it ships, the rule that until a version is settled its page sends only what the version before's API takes, held by the lane of "Versions side by side" that pays the new page's sale against the version before's API after a way back. In the shop, the sale page's reload between sales, which comes when the build served is not its own, older too, and while it holds a printer's port only on the hub's yes (row 77). On a master that skipped a release the page is further ahead (row 82). | A reload between two sales. A page from before "Versions side by side" does not reload by itself, and the Desktops page lists its till as waiting for a reload of its page. | Nothing changed: the page takes the version before's build between two sales, and opens its port again. |
| 77 | A browser till's sale page is to reload by itself between sales while it holds a printer's port, and another session or the back office is printing a receipt on that device through the page's bridge. The bridge relays one command at a time and knows no receipt, so between two of the receipt's commands it reads nothing in flight. | The hub, which the page asks before it reloads, as an install asks at its step 4: the process that holds the device answers yes only when no receipt is open on it, and from the yes refuses everything that would print on it, at the device's turn and at the doors, by the refusal of the block "The turn", until a bridge registers the device again, and for 2 minutes at most. With no yes, or no answer within the page's own 10 seconds, the page does not reload, and gives back a yes it may have been given; its question names itself, and the word that gives the yes back carries that name (row 90). From the yes the page carries no new command through its bridge, a status read or the time sync among them, and reloads once a command still in flight has ended, within 10 seconds, or puts the reload off. A page that puts it off carries commands again and gives the yes back at once, as a shell does (row 78), keeping that word until the hub has acknowledged it, and the hub's refusal on the device ends with that word. | Nothing, or a reload put off to the next quiet moment. A document that would print on that device in the seconds of the reload is refused, a sale or a storno before anything is written, as in row 67. | None is needed: the reload closes no port on an open receipt. A refused sale or storno wrote nothing, and is made again once the page has opened its port again. A document written before its turn, such as a back office payment's receipt, is marked failed with the reason, as in row 67. |
| 78 | After the hub's yes at the second question, of an install or of a way back, nothing is installed: the yes was lost on its way, the shell's built wait for a command in flight puts the install off (row 67), or the hub's acknowledgement of `installing` does not come (row 89). | The shell, which gives the turn back at once, on the route it reports on, when it does not install after a yes it heard, keeping that word until the hub has acknowledged it, and the hub's refusal of the till's printing ends with that word. A second question whose answer it did not get is no yes: the shell asks again from the first question, and the hub ends that till's own unheard yes at the ask, its refusal with it, and gives a turn afresh through every check under a new name, so nothing is installed under the old one. With no word, the hub, which takes the turn back after 2 minutes without one, so the other tills go on; the refusal of this till's devices stays until the hub hears the till, since its shell may still keep the printer shut (#1540): its word, on a report or on the bridge that carries its receipts, or its next question. The shell opens its printer by itself 105 seconds after it sent the second question when no install began, and gives back at its next start a yes it never heard. A shell that lost the name of a turn past its `installing` is told it at its next ask (`own_turn`), and ends that turn by its word, by the same rule as a shell that kept the name, only once it knows that no installer of that turn runs or can still start. A way back's yes is never given back (#1434 mend 2): its turn stays the till's at `failed` until that yes, and from it the shell, whose built wait put the way back off, keeps refusing and looks again until it goes back, since its refusal lets no new command begin; a way back's yes it did not hear it asks for again, and is answered yes again. The whole protocol: [The turn's protocol](the-turn-protocol.md). The shell starts its installer only on the hub's acknowledgement of `installing`. The block "The turn" builds both. | That till's printing is refused, with words that the till is updating, until the word comes. After 2 minutes the words say that the till waits for its update to be ended and that an administrator can release its devices on the Desktops page. In a shop with one till, no till sells in that time. | None is needed: nothing was installed, no receipt opened, and a refused sale wrote nothing. The till asks for the turn again when it is free and its word has been acknowledged. |
| 79 | More requests arrive during a hold than its cap. | The ingress, at the cap (the block "The ingress waits"). | The request over the cap is answered at once as one still held at the end of the budget is: 503 with `Retry-After`, and the code `server_updating` once "A till sells through the hold" is built. | None is needed: it never ran, as in row 26. The page sends it again by itself after the `Retry-After`, with the same key; a page from before that block sends nothing again, and the person presses again. |
| 80 | The new API begins to fail after its five clean minutes and before the restart that follows: it exits again and again, or stops serving. In a shop that never closes that time can be days. | The supervisor's watch, which goes on counting the new API's exits and the minutes it does not serve, by the same numbers, until the restart that follows ([Inside the watch](#inside-the-watch)). | As rows 11 and 12. A till in the check after its own update then finds the server's build changed under it, since this way back waits for no till's turn: its check ends *held* with nothing wrong at the till, and a person rules ([The check after an update](#the-check-after-an-update)). | As rows 11 and 12. The version is not confirmed, and the watch's own verdict goes back whatever a release declares; the status lists what may be misread. The watch counts exits, not their cause: a fault of the machine days after the handover, such as memory that runs out, fails a sound version and puts it on the failed list, as it does inside the first five minutes. That version is never installed again by itself, and `update apply` refuses it too (`packages/server/src/install.rs#plan`): the way forward is the next newer release, which installs as any update ([Who asks for the way back, and where](#who-asks-for-the-way-back-and-where)). A command that takes a sound version off the failed list is not designed here: it would be the owner's ruling. A fault in the trade that the watch does not see is row 13. |
| 81 | The API that runs exits by itself inside the hold, before it is asked to stop. | The supervisor, which sees its child's exit (`supervisor.rs#keep`). | Held requests wait. A request that API was serving gets the 502 of row 51, and a scheduled run, a background task or a fiscal command it was carrying is cut, as at any crash of the API today (row 34). | The handover goes on: the new API, proven in standby, is told to serve at once, and frees what the API that exited held of the devices and marks them as lost (row 32). It says that it serves without waiting for the leases that API held: they lapse by themselves, the replication capture's within 15 seconds (`packages/services/src/biz/replication/capture.ts`) and a scheduled job's at once: the word names the API that exited, and the new one takes over what a process of that name still held once the database shows nothing of it any more (`packages/services/src/scheduler/dead-holders.ts`), neither a connection nor a transaction left open; when that cannot be shown in 2 seconds, or when that API had started less than 10 minutes before and so is not named (`packages/server/src/instance.rs`), they lapse in their own time, a minute for most. The capture then reads on from the point it saved, so no write is lost. One that does not begin to serve is row 10. |
| 82 | After a way back on a master that skipped a release, a till's open page is two releases or more ahead of the API it now meets. The rule binds a release's page to the API of the release before it, and the lane of "Versions side by side" pays the new page's sale against that API only. | Nowhere before it ships: no lane runs a page against an API two releases back. The door of a way back that a person asks says so before the yes, since the helper knows the version the master came from: open carts are best paid or emptied first. In the shop, the sale page's reload between sales after the way back, as in row 76. | A cart in hand at the way back is paid by a page that no lane ran against that API: the sale may be refused, or booked as that API reads it. The page then takes the version before's build between two sales. | A refused sale wrote nothing, and is rung up again after the reload. A sale booked in the older reading is the person's to check, as in row 70: nothing undoes it. |
| 83 | A request found no hold just before step 7, on any of the three ingresses, and reaches the API that runs only after the drain's ask found it with nothing in flight: its connection had not landed yet (`ingress.rs#forward`, the tunnel's `http_stream` and `ws_stream` in `packages/server/src/tunnel.rs`, `packages/api/src/unified.ts`). It could open a receipt that the stop's grace of 5 seconds then cuts, or begin a background task that the stop cuts. | The supervisor's drain. The ingress counts each request from before it looks whether a hold is on until its answer begins, and a request that finds a hold leaves the count while it waits; the hold is set before the drain's first ask, so a request that found none is in the count. The count is taken at every dial of the API's port: the shop's network and the console dial in `forward`, an org's address through the cloud in the tunnel's `http_stream` and `ws_stream`. It is `ingress.rs#Way::on_the_way`, built by the block "The supervisor hands over". It is not the count of the hold's cap (`Way::held`, the block "The ingress waits"), which a request leaves as soon as the API's port takes its connection, before anything is sent. A zero speaks only for the requests whose clients are still there. One whose client goes away leaves the count at once, since the ingress closes its connection to the API, though the API may run it still, or read it from its socket only afterwards. Bun's `pendingRequests` forgets it at the same moment, while its handler goes on and writes. So the API keeps a count of its own handlers, up as one begins and down as it settles (`packages/api/src/front/handlers-in-flight.ts`, built), and the drain reads both: an answer still being sent, a file or a stream, has a settled handler and is only in `pendingRequests`, so a drain on the handlers alone would find nothing and cut a long download. The stop as built reads both too (`graceful-stop.ts#waitForWork`). One read of zero is not enough for a request that still waits in the API's socket: step 8 says what is enough. It is one count in the supervisor's own process, read with no ask, and it knows since when each request is on its way (row 60). The drain waits for it to be zero too, beside the API's own counts, and leaves out a request from the window before as row 60 does. The two reads go in that order: the drain ends only on an ask of the API made after the count read zero. A request that landed between them, began a background task and then its answer, is then in the API's own counts at that ask, its task among them. Not the long grace of a restart while the API says work is in flight: that would wait for the request with the stop already begun, when the handover can no longer be called off, and held requests would pass the budget; this waits inside the drain, whose 5 seconds call it off, and keeps the stop's 5 seconds sound. | Nothing: the hold is longer by that request's run, as for a request in flight when the hold begins, and the request is answered by the API that runs. | None is needed. A request that outlasts the drain calls the handover off, as in row 8. |
| 84 | A till is given the turn just after the gate of the server's own update found none held, so the server switches, by a handover or a restart, while that till is in its check: the gate's question and the turn's yes are two reads with nothing between them, and the server is not on trial until it has switched. The server's own update meets a till in its turn only by that race: the gate asks the question from the first night tills take turns, since "The turn" builds it into today's gate, which the server's update by a restart as built asks too ([The gate](#the-gate)). A per-machine till that holds the hub's yes, which takes no turn, counts there as a till that holds the turn, so it meets the server's update only by the same race, its yes given just after the gate asked. | The till's check: the check of its page cannot be made, `server_changed` ([The check after an update](#the-check-after-an-update)). | The till sells on Y, and the rollout holds. The server's update goes on as any. | None is needed at the server. The till's check is kept to 15 minutes from its install, the time both gates wait from too, and ends *held* with nothing wrong at the till: it keeps X's installer, so its way back stays, and a person rules, with *Go on without it* or *Stop*, as in row 64. **Known limit** (the review of #1287): the holds are counted by the server's clock, so a clock that steps forward in the minutes of an install ends them early. By 15 minutes or more: the server may update or restart itself under that install, and the shop sees the server gone for that restart while one till is away too. By 20 minutes or more, under a shell from before the turn (row 71): the next till gets its turn too, and two tills are without their page at once for the seconds of an install. A shell of the turn at `installing` keeps its turn whatever the clock says, and one that had only its yes gets no acknowledgement and installs nothing. **Known limit** (its second review): the record of the turns is never moved with an organisation, so a move that makes another server its home while a till still installs starts there with an empty record, and that server may give a second till its turn. It needs an install that lasts longer than the whole move. |
| 85 | The operator raises the hub's minimum version of the shell (FR-14.29) above the build that every till of a shop runs. | The hub's token exchange, as built: it refuses each till's credential as outdated (`desktop_outdated`, `packages/services/src/biz/desktop/desktop.service.ts`), and each till's bridge stops at its next exchange, until the desktop app starts again (row 30). Behind a shop's server the till's page stops too, at its proxy's next mint, within 10 minutes: the proxy keeps a token 10 minutes and then mints anew (`packages/desktop/src-tauri/src/proxy.rs`). | Every till's printer away, and no sale that needs it; behind a shop's server, no page at any till. In an organisation that turned `requireConnectedDevice` off, a till that still has its page books sales with no receipt meanwhile, as in row 27. | The person who raised the minimum lowers it. The fault begins only with that setting, which no step of an update or of a way back changes: the gate holds the server's update for a till below the desktop app it needs and never raises the hub's minimum (decision 25), and on a shop's own server the setting is empty unless a person sets it. The API reads it at its start (`packages/config/src/index.ts`), so on the cloud the lower value counts once the API has started again with it. On a master the setting is the operator's `config/api.env`, which the supervisor reads once, at the service's start, into the environment it gives every start of the API after (`packages/server/src/config.rs`, `supervisor.rs#keep`): there a start of the API alone keeps the value it had, and the lower one counts only once the service has started again, a gap the person takes at a minute they choose. Each till's next mint then succeeds: the exchange compares only the version the till last reported with the setting, and the shell keeps nothing that stops it from asking again, the mark of the refusal being cleared by the next mint that succeeds (`packages/desktop/src-tauri/src/enroll.rs`). Behind a shop's server the page comes back at its proxy's next mint, and the tills' next checks fetch their update, each in its turn. The bridge, which the refusal stopped for good, comes back when the desktop app starts again, as the update's install does, or a person does it sooner; until then that till's printer stays away. While the minimum stands, a till below it cannot fetch its build by itself: the shell mints a credential before it asks for the build (`packages/desktop/src-tauri/src/install.rs`), and that credential is what the minimum refuses. Nor does a newer build installed by hand come back while the minimum stands: the exchange judges the version the till last reported, never the build that asks, and the report that would change it mints a credential first (`enroll.rs#report_self`), so such a build is refused as the old one was. The one way back is the minimum lowered. Nothing is undone: a refused credential and a refused sale wrote nothing. |
| 86 | A release is cut after "The helper switches by handover, and goes back by it" and before "The restart that follows". Its helper could hand over and never ask for the restart that follows, so the version would stay unconfirmed and no newer one would install; and its supervisor's night's restart, which waits only while the version the helper watches is its own home's (`night_restart.rs#decide`), would start in place and bring the version before's API back under a pointer and a mark that name the new one. | The helper's choice: it hands over only when the supervisor that runs says that it knows the restart that follows, a word of its status that only "The restart that follows" adds, so under such a release's supervisor it switches by a restart. Before it ships, the rule that no release carries the one block without the other. The word guards only a helper under an older supervisor. The other order, the helper of such a release under a newer supervisor that says the word, is closed by that rule alone: a person's way back by the handover in reverse, inside the days of a release that came by a restart, can leave the version before's helper under the version left's supervisor, and such a helper would hand over the next release and never ask for the restart that follows. | Nothing: the update is a restart at the quiet gate, as today. | None is needed: no handover was made. Updates come by handover once a version that carries both blocks runs. |
| 87 | The supervisor that runs is of another version than the API it starts or serves: a standby, or a version handed over to and not yet confirmed, under the version before's supervisor, whose own version may be settled. Before the block "The supervisor hands over" the supervisor judged by its own version the hold of the contract steps it tells each start of the API, their release, the versions whose steps are applied again and the version the API records its steps under (`config.rs#update_env`, `migration_hold.rs#decide`), and once its own version is confirmed it asked every later start of the API to run the contract steps, every 5 seconds (`migration_hold.rs#run`). Judged so, a standby is told to try them, and the version handed over to, once the supervisor's own calls follow to it, is asked to run them within seconds, or at its first exit and start, while a way back can still take the shop to the version before. | The rule that each of these is judged by the version of the API that is started or serves, never by the supervisor's own, built by the block "The supervisor hands over" (its step 3: `packages/server/src/serving.rs`, `supervisor.rs#switch_to`) with its tests; and, before it ships, the lane of "The helper switches by handover, and goes back by it", which hands over to a release with a contract step under a supervisor whose own version is settled, ends its API once, and goes back. | Nothing, where the rule holds. Past it, after a way back the version before meets data it cannot read: rows 11 to 14 and 80 would start it on what a contract step removed. | None is needed where the rule holds: the version handed over to holds its contract steps at every start of its API until it is settled, and a standby holds them always. Past it, nothing undoes a contract step: the way forward is the next release, as in row 15. A version gone back from that starts again before its service is pointed away, by a power cut under the mark of a person or of the helper, is held too, though nothing is attempted then (`migration_hold.rs#left_behind`, FR-20.140). |
| 88 | Y starts on a till and cannot reach its server, which answers every other till: its pin of the server's certificate, its credential or its own client fails under Y. | The till's check: every check is *not made*, `server_away`, since the shell's own call fails too, so 15 minutes from the install the verdict is *held*, never *back*, and the till's word that it gives the turn back cannot reach the hub. The hub: no word from that till after `installing`, and after 15 minutes of silence the Desktops page says so, as in row 41. | That till shows the shell's page for a server it cannot reach, with no till's page and no printer; the other tills sell on X, but one whose sales print on its device (row 67), and the rollout holds. In a shop with one till no till sells until a person acts at it. | A person at the till: while its check is not made, the shell's page for a server it cannot reach offers "Go back to X", as the shell's own page does ([The way back, build by build](#the-way-back-build-by-build)). The turn's question gets no answer within 10 seconds, so the person is told so and goes back at that till alone after a yes, with no hub yes and so under no refusal, as row 67 says, after the built wait for a command in flight. Y is then refused on that till, X reports itself, and the rollout of Y stops, as after any way back. |
| 89 | The shell's `installing` does not reach the hub, the hub's acknowledgement of it does not reach the shell, or the shell's word that it gives the turn back is lost on its way. | The shell, which starts its installer only on the hub's acknowledgement of `installing`, and with none within 50 seconds, or 2 at its start, installs nothing and gives the turn back, saying that word again every 15 seconds until the hub has acknowledged it. Every word of the holder names the turn the hub's yes named, so a copy of that word that arrives late, in the till's next turn, gives back no later turn (row 90). The hub, which acknowledges `installing` only from the till that holds the turn, and of that turn, and takes a turn back after 2 minutes without a word only while it has not acknowledged that till's `installing`: a till whose `installing` it acknowledged holds the turn until its verdict or its word that it gives the turn back, as in row 41. The block "The turn" builds both. | That till's printing is refused, with words that the till is updating, until its word reaches the hub: within 2 minutes when the hub heard no `installing`, and otherwise at the shell's next try, 15 seconds later on a link that works. No other till takes Y meanwhile, so no two tills are dark at once, and the other tills sell on X. | None is needed: nothing was installed, no receipt opened, and a refused sale wrote nothing. The till asks for the turn again when it is free and its word has been acknowledged. |
| 90 | A word of a till in its turn, said again or held back on a lossy link, arrives after the turn or the step it was of: the first copy of a turn given back arrives in the till's next turn, after the hub has acknowledged that turn's `installing`, since a sent request cannot be recalled (`packages/desktop/src-tauri/src/enroll.rs`); a `started` under Y arrives in the turn's way back to X; the word that a way back was not made (`back_not_made`) arrives in the next way back of the same turn; the word that gives back a yes with no turn, of a per-machine till or of a page that holds a port, arrives after a later yes. Or a yes reaches a page that holds a port close to the end of its 2 minutes. | The hub, by the name each word carries: the turn its yes named; the version as well, for the second question, `installing`, `started` and the verdict; and for a yes with no turn, the question that asked it. A till's own turn keeps its name through several ways back, so `back_not_made` is placed by its report: numbered below the second question of the yes that stands, and made before that yes by the till's clock, it is of an earlier one (`lateNotMade`, #1724); in doubt it counts. It acknowledges a word of an earlier turn, of an earlier yes, of a version the turn has left or of another question, and acts on nothing in it, but that it records a verdict under the version that verdict names. The page waits 10 seconds for its yes, by a deadline of its own, and gives back a yes it may have been given after them. The block "The turn" builds the names, and "The per-machine build goes back" and "Versions side by side" those of their yes. | Nothing. Taken as the present turn's, the late word would end the till's refusal and give the turn to a second till while the first one installs: two tills without a page at once, and a Y that dies at its start on both. | None is needed: the copy is acknowledged, so the shell or the page stops saying it, and nothing follows from it. |
| 91 | A way back that a person asked from the shop's page or the cloud reaches the helper again: its word still stands in the API's status when the supervisor wakes a helper, or the link brings the cloud's message again, its acknowledgement lost, after the way back was made, or after the helper's return to the version left, which then runs again. A settle from the cloud arrives late in the same way. | The helper, by the ask's name and the version it goes back from: the update state keeps the names of the asks it has taken, written with the way back's mark before the way back is made, and the helper acknowledges a copy of an ask it has taken, or one that names a version that does not run, and does not act on it. A settle names itself, the version it settles, and how many ways back the server had told the cloud of when it was asked: it is refused for any other version, and when the update state counts more ways back, so a settle asked before a way back never acts after it or after the return; a copy of one taken is acknowledged. The block "The way back at the server" keeps the names and the count with its mark, and "The way back from the shop's page and the cloud" names the ask and the settle. | Nothing. Without it, one person's yes would send the server back a second time: a second gap, and after a return, the version that failed its watch started again; and a settle asked before a way back would run the contract steps after the return, while the person who went back still decides. | None is needed: the copy is acknowledged, the API's word ends, and the cloud stops saying it. |
| 92 | An admin's ask to send a till back reaches its shell again after it was made, or after the till moved on: the hub says it at each connection until the shell has acknowledged it, and that acknowledgement was lost. | The shell, by the version the ask names, the one to go back from: a shell that runs another acknowledges it and does nothing. Y is refused on a till once it has gone back from it, so that version never runs there again. The hub stops saying the ask once the till reports another version, since a shell from before the turn never acknowledges it. The block "The check after an update, and the way back it starts" builds it. | Nothing. Without it, a till that moved on to a newer version would go back unasked: a gap at that till, and the rollout of its new version stopped. | None is needed: the copy is acknowledged, and the Desktops page shows the ask as ended. |
| 93 | A word about a till arrives after a newer one: the page's "done" after its next "a sale is in hand", a report that the till's window is closed after the heartbeat that says it is open, or a report of X after the report of Y. | The hub, by what places each word: a page's word names its load and counts on within it, the window's word says since when, and a report carries a number the shell counts on, or for a shell from before "The turn" the moment it was made (`clientTime`, as every report carries today). It keeps the latest of each and acknowledges an older one without acting on it. A word placed by a moment of the till's clock that looks older is still taken when it arrives more than 30 seconds after the one kept: the shell gives up a report after 20 seconds at most, so that word was said later, by a clock set back. The two questions of the turn carry the window's word themselves. The block "The server knows which till sells" keeps them, and "The turn" makes the shell count its reports. | Nothing. Without it, a till whose cart has lines could read as free until its page's next word, within 30 seconds, and lose those lines to an install; and a till's version read as one it has left could fall below the hub's minimum, which then refuses its credential, and with it the report that would mend it (row 85). Without the 30 seconds, a till whose clock was set back would have every word refused until that clock passed the moment its last word named: never counted as passed, and its old version kept. | None is needed: the late word changed nothing. |
| 94 | A fiscal device that the API holds itself over TCP, a printer on the shop's network that no desktop app and no browser holds, is not open on the API that serves after a handover: the API that stopped let it go (`packages/api/src/front/graceful-stop.ts`), and today only a person's Connect opens one (`packages/api/src/controllers/fiscal-device.controller.ts`, the one caller of `connectDevice`). The time sync opens none: it reads only the devices already open (`packages/fiscal/src/time-sync.service.ts`). | The API on a master, from a mark on the device's document that the server holds it, written by a person's Connect. It is removed by a Disconnect, by a person's Connect that fails, when another holder takes the device, when the device is deactivated, by the route that deactivates it or by an edit, and by an edit that makes it no longer TCP or that closes it for another manufacturer (`packages/api/src/controllers/fiscal-device.controller.ts`): a start opens again only what a stop let go. It is a field of the node, as the device's status is, so a move of the organisation never carries it (`packages/services/src/biz/move/move-bundle.ts`). The API told to serve marks each such device as lost when it is told, and opens it again after its word that it serves (step 10). An API at a start that is not a standby opens it once no live presence row of another process holds it, 20 seconds at most after a process that was ended (row 32). Each open reads only the devices of the orgs whose home is here, and makes the Connect route's own checks: the device is active and still TCP, its address is one the server may reach (`packages/fiscal/src/tcp-target.ts`), and no other holder has it; one that another holder has now is left to it, and its mark is removed. When the API's own open fails, the mark stays, so the next start tries again. The block "An API that starts beside the one that runs" builds it (its step 4), and the lane of "The supervisor hands over" proves it: the watch sees nothing of it, since the API serves. | Usually a payment a second or two slower: a sale that reaches the new API first waits up to 5 seconds for the device, as for a lost bridge (row 27). A device that does not open: the sale is refused before anything is written, "the printer is not connected", as today, and the till's page says so until a person presses Connect. The handover's window is the night, when a shop's printers may be off (the owner's ruling 5): a shop whose printer was off then presses Connect in the morning, as it does today after any restart. It is not marked `error`, which would refuse every sale on it. In an org that turned `requireConnectedDevice` off, such a sale is booked with no receipt, as with any device away there. Without the mark, every sale on such a device would be refused, or booked with no receipt, from the handover until a person pressed Connect. | None is needed for the version. A way back by the handover in reverse opens the device on the version before's API the same way, and a way back by a restart at that API's start, where that version carries the mark; one from before it opens none, and the device waits for a person's Connect, as after any restart today. A device a person connected under a version from before the mark carries none: the restart that brings the mark loses it as a restart does today, and the next Connect writes the mark. |
| 95 | A version is offered while a till session is open, in a shop open at night: today's gate stays shut (`packages/server/src/updates.rs#gate`), and the supervisor wakes the helper only at that gate, so the helper never learns that the version allows a handover. | The supervisor, which wakes the helper for a version whose kind is not chosen yet when either gate is open, and then only at the gate of the kind the helper wrote ([The gate](#the-gate)). The block "The helper switches by handover, and goes back by it" builds the two gates (its step 4). | Nothing. Without it, no handover would ever be made with a till open, and a shop open at night would wait for the alarm after seven windows and a person, as today. | None is needed: nothing was switched. A version chosen for a restart waits for the restart's gate, and a handover refused for memory becomes a restart (row 4). |

## Decisions

1. **The API changes under a supervisor that stays.** The supervisor holds the socket already and
   forwards each request on a new connection, so nothing passes between two processes, and the code
   is the same on Ubuntu and on Windows.
2. **The supervisor that hands over is the version before's.** It is known good, as the helper is.
   The price: the first version that carries the handover is reached by a restart, and an API must
   run under an older supervisor.
3. **A held request has a budget of ten seconds, from its arrival, which ends in 503 with `Retry-After`.** A request that
   waits for ever is worse than one that is asked again. A request answered so never ran, so the
   press that sends it again books it once: with a new key today, and with the same key once the
   page asks again by itself (decision 21).
4. **A handover is called off, never forced.** A fiscal command is never cut and a request never
   lost. Trying again costs an hour: the supervisor wakes the helper for the same version no
   sooner than an hour after its last wake, as built, so the usual window holds up to eight tries
   (row 8).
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
15. **The way back that the watch's own verdict makes is made whatever a release declares. A way
    back that a person asks is refused where the release says the version before cannot read,
    confirmed or not.** In the first case the choice is a server that does not run. In the second
    it is a server that works, with a fault, and a handed-over version can stay unconfirmed for days.
16. **A version gone back from on request is on the failed list.** The next night would install it
    again.
17. **The way back can be asked through the service, from the shop's page and from the cloud.** The
    person who meets the fault has no shell. What a service that was taken over gains by it is
    bounded, and the cloud says every time.
18. **The handover's gate does not ask for closed tills. The restart's gate does.** The handover
    loses no till's request. The restart does. Both wait for a till that holds its turn, at most
    15 minutes from its install, so that an update of the server does not change it under a till's
    check.
19. **Another `mongod`, an unmarked step and a package installed by hand are restarts as built.**
    Each is rare, and the switch as built is the one that is proven for them.
20. **The ingress's hold serves every restart of the API, for a request it never sent.** One that
    the API's port refused, or that came while a hold was on, waits where a 502 is today, and that
    costs nothing more once the hold is there. A request whose sending began and whose answer never
    came gets the 502 it gets today: its outcome is unknown, the page does not send it again by
    itself, and a sale keeps its key.
21. **The hold's 503 names itself, and the page sends such a request again by itself, with the same
    key.** After its `Retry-After`, at most 5 seconds, and at most twice. A 503 without the name
    stays a final answer, so nothing else is sent twice.
22. **A sale is never booked twice across a hold.** The ingress drops a held request whose client
    has gone, and a sale whose pay was pressed keeps its key and its basket until a final answer,
    in storage that outlives the page and its window: a reload, a closed window and the desktop
    app's restart for its own update all find it. In the desktop app behind a shop's server the
    shell keeps it, in the app's own data directory, since the page's address can change between
    two starts. The page's origin there is the shell's own proxy, which answers `/__lgr/boot` today
    (`packages/desktop/src-tauri/src/proxy.rs`). It answers a path of its own for the kept sale too:
    the page puts the sale's key and body there before it sends the sale, reads them at its start,
    and removes them at a final answer. So a window that closes, a shell that starts again, or a
    proxy that takes another port loses nothing. In a browser the page's storage keeps it, and so
    it does in a desktop app registered to the cloud: there the window loads the cloud's address
    straight, with no proxy, and its page has no channel to the shell
    (`packages/desktop/src-tauri/src/web.rs`). Row 40's promise for such a till rests on that
    storage, kept in the window's own profile. The sale page keeps no other cart across a page
    load: a lost cart costs its lines, and only a lost key can cost a second sale.
23. **What a till's page and the API that stops do across a hold ships before the first handover.**
    Both are the version before's while a handover runs. So decisions 21, 22 and 24 are in a release
    before the first one a shop takes by a handover. One thing is asked of the desktop app: its
    shell keeps the sale whose answer has not come (decision 22). So the least version of the
    desktop app that the block "A till sells through the hold" names is the first whose shell
    keeps it. Nothing else is: its bridge
    comes back by itself after any close.
24. **A sale gives a device that left a few seconds, as built since #869, and after an API that
    the supervisor ended too; and the page reads a device that is away every 2 seconds.** The device
    is back about a second after its close, while the page may show it away for up to 15 seconds.
25. **An update waits while a till runs below the desktop minimum it needs.** A version states that
    minimum in its signed `HOME.json`, as the oldest desktop app it needs, and the gate and
    `update apply` read it there. Otherwise that till's
    credential is refused as outdated, and its bridge stops for good. The tills that count are the
    desktops registered to the server and not revoked. The wait counts toward the alarm after
    seven windows and names the till, so a till switched off for good holds no update unseen.
26. **The hub orders the tills of a shop. A till installs with the turn and not without it.** One at
    a time needs one party that sees all the tills, and offline that is the shop's server. The turn
    is no change of the offer: the release, its signature and what is offered are untouched.
27. **A till asks for the turn only when it can install at once.** A till that sells never holds
    the turn, so it is never in the others' way.
28. **"Nobody sells" is three facts from three parties:** a command in flight (the shell), an open
    receipt (the hub's drivers), a sale in hand (the page, through the hub). It makes `MidReceipt`
    real, as its rule foresaw.
29. **The deferral, its promise and the eighth attempt stay as built.** The force-through overrides
    "a command ran in the last 10 minutes", and never a command in flight or a sale in hand.
30. **A version already fetched may install at the shell's start, before the till's window and its
    fiscal bridges open.** The 5 minutes after a start exist so that the start has the machine, and
    a start that shows the notice in the till's place has it. With no bridge open, nothing prints on
    the till's devices when the installer closes the shell.
31. **The trial ends at the check's verdict, not at `shell_ready`.** A check that asks for the page,
    the bridge and the printer needs X's installer until it has answered.
32. **A failed check sends the till back by itself, once for each version, and stops the shop's
    rollout.** It is the crash loop's rule, for a second kind of failure.
33. **Until a printer has answered under Y in the shop, one till with a fiscal device has taken Y
    and no second one.** A printer that is off at night proves nothing, and a version that silences
    printers then reaches one till that prints.
34. **A till that goes silent during its update holds the rollout until it speaks or a person
    rules.** The hub cannot tell a till that died in its update from one that was switched off, and
    the first is the fault the order exists for.
35. **A way back goes to the till's own proven version, verified again. The hub can ask for it and
    never name the version.** It asks only with the admin capability, and writes an entry in the
    audit log. "No downgrade" holds for every offer, and going back is the recovery the built rules
    already name.
36. **No raised rights and no service. A build that somebody else installs goes back to a second
    version that their own install kept.** It keeps the settled decision.
37. **A server release answers the page of the release before it, and the sale page reloads by
    itself between sales.** Together they keep a sale within one release.
38. **The protocol between shell and hub only grows. A till ahead of its server stays as it is.**
    A server offline behind the cloud then never asks a till for a version it cannot serve.
39. **The first till of a rollout has its way back kept.** The till that meets a broken version
    first can always leave it.

The rules of an update, after this design:

| Rule as built | After this design |
|---|---|
| Never a downgrade, for a master and for a till. | Holds, as a rule of offers. The way back on request is no offer, and a till goes back only to its own proven version. |
| Never a version that failed. | Holds. A version gone back from on request is one of them, unless the version gone back to does not run and the helper returns to it. The steps it had applied are then applied again, once, at that start, as a failed version's are (row 65). A till refuses the version it went back from until a newer one appears. |
| Two versions kept. | Holds. It is why one update is taken while the way back is open. |
| No backup, no switch. | Holds, for a handover and for the restart that follows, but for the start a power cut makes after a handover: it is the restart that follows, with no backup of its own before it (row 16). The backup is no step of a way back. |
| The attempt is marked before it is made. | Holds. A handover that is called off takes its mark back, which is new. |
| The contract steps are held until the confirmation. | Changes: until settled. Five minutes of a night say nothing of the morning's trade. |
| The compatibility version is raised once the version is confirmed. | Changes: once it is settled, for the same reason. |
| The watch: 5 clean minutes, 3 in 10 minutes, 3 minutes down, 20 minutes. | The numbers hold. After a handover they count the API, and the confirmation waits for the restart that follows. None counts while the service is still stopping. |
| A switch is a pointer change and a restart of the service (FR-20.20). | Changes for the API, by a new requirement beside it. Holds for the supervisor and for `mongod`. |
| Never while a till session is open (FR-20.20). | Changes for a handover, by a new requirement beside it. Holds for every restart. |
| An update of the master does not ask what desktop the tills run. | Changes: it waits while a till runs below the desktop minimum it needs, a line of its `HOME.json`, and the wait counts toward the alarm, naming the till. |
| Each till decides alone when it installs, on its own clock. "Update all" sends its message to every till at once, and nothing in the shell listens, so it installs nothing. | Changes: the hub gives the turn, to one till of a shop at a time, and the shell listens for the message. The offer is untouched. |
| A fiscal command in flight puts a till's install off. One in the last 10 minutes does so seven times, and the eighth attempt installs. | Holds, with its promise. No count installs over a sale in hand: `MidReceipt` becomes real. |
| The 10 second wait for a command in flight right before the installer, and every check of the bytes. | Holds, and a way back on a shell that runs takes that wait too. From the wait's true answer the shell carries no new command until the install or the way back ends or is called off. |
| A tab that holds work, a form's edits, a sale in hand or a printer's port, is never reloaded by itself: the app offers the reload and never forces it (`packages/web/src/stale.ts`). | Changes for the sale page: it reloads by itself between sales when another build is served, and while it holds a printer's port only on the hub's yes, which refuses printing on its device until a bridge registers it again (row 77). Every other tab keeps the rule. |
| Nothing installs by itself in the first 5 minutes after the shell's start. A pressed Install and the way back after a crash loop do. The shell opens its fiscal bridges at its start. | Changes: a version already fetched installs at the start, before the till's window opens, and the shell opens its bridges once that install is made or put off. Looking for something new still waits the 5 minutes. |
| A till's trial ends at `shell_ready`, and Y's installer then replaces X's. | Changes: it ends at the check's verdict. |
| Three starts without the shell's page are a crash loop, and the per-user build goes back by itself. | Holds. A failed check is a second way to go back, once for each version, and it stops the shop's rollout. |
| The per-machine, macOS and Linux builds only report. | Changes: each goes back to a version its own install kept, with no raised right. |
| The shell never raises its rights, and no service does it in its place. | Holds. |
| The hub's minimum version of the shell is the one refusal (FR-14.29). | Holds. A till below it cannot ask for a turn or fetch its build as built, since that minimum refuses the credential it asks with, and its way back is the person's who raised it (row 85). A till below the minimum the manifest names goes first in a rollout, and alone; on the cloud the two minimums are one setting, so there no till is below the one and not the other. |
| The shop's server serves only the current desktop release. | Changes: it serves the release before as well, so a till's way back needs no internet. |

## The owner's rulings

On 2026-12-15 the owner ruled questions 1 to 7 as this design recommended, and on 2026-12-17
answered question 8, a fact only the owner has.

**1. The window of a shop open at night.**

Ruled on 2026-12-15: the usual window. The handover is taken in it with tills open. The restart
that follows waits for a quiet gate, and where none comes for a person, with the alarm after seven
windows. Such a shop takes one new version by a handover, and the next only after a person's
restart, at a minute they choose; the master says each day that it waits, and the supervisor's own
mends reach it late. Once the restart's gap is measured and is short, a setting lets the shop name
one hour of the week in which that restart is taken with tills open, when no fiscal command is in
flight. The handover reaches such a shop with no gap now, and an hour with a gap waits until that
gap is known to be short.

Not taken: the hour of the week now, one gap for each update at an hour the staff know, and a
customer at the till in that gap waits for the page; and no change, so that such a shop is updated
only when a person does it, falls behind as today, and meets the alarm each week.

**2. How long the way back stays open after the confirmation.**

Ruled on 2026-12-15: 7 days, counted as days on which the version ran, with the early word of a
person at the server and on the cloud's page. Each weekday's routine has then run once, and a shop
that was shut for a week has not used the days up. The price: a shop takes one update in 7 days
unless a person settles it, what the contract steps remove stays 7 days, and a newer database
release is used 7 days later.

Not taken: no time beyond today's five minutes, which leaves a fault found in the morning with no
way back but the next release; 2 days, which cover one morning and one evening of trade and no
weekly routine, with an update every 2 days at most; and 30 days, which cover a month's close, at
one update a month unless a person settles, and every release must write what the version of a
month before reads.

**3. Whether the first shop waits for the blocks that build this.**

Ruled on 2026-12-15: a first shop that closes at night waits for the first four blocks below, as
far as the way back at the server, 9.5 units with "The watch sees the API" among them, and for the
tills' first three blocks, 8.5: 18 units in all. That is a few days of building before it trades,
and it then has a watch that sees the API, a way back for seven days, a command that takes it, and
the proof that the version before reads the new one's documents. A first shop open at night waits
for all the blocks of the master and of the handover, 33.5 units with "The watch sees the API"
among them, the tills' first three, 8.5, and "Versions side by side", 2, since "A till sells
through the hold" starts after it: 44 units in all, or is updated by a person until they are
built.

The tills' blocks come in this order: the first three before the first shop trades on its own
server, "An install at the shell's start" after it, the way back of another build when a shop runs
that build (question 4), and "Versions side by side" before the second server release reaches a
shop.

Not taken: waiting for none, so that the shop trades on the update as built and, closed at night,
meets no gap, but has the three gaps the code shows at the top of this page: the 502, the twenty
minutes, the five minutes; and, for a shop that closes at night, waiting for all the blocks of the
master and of the handover: weeks, for a handover it does not need for itself.

### The owner's further rulings

**4. Which build the first shop's tills run.**

Ruled on 2026-12-15: the per-user Windows build. Its way back is built, and gains the check and a
person, so the blocks of the per-machine, macOS and Linux ways back (5 units) wait until a shop
runs those builds. A till locked down against programs from its user's folders cannot run it.

Not taken: the per-machine Windows build, for which "An install at the shell's start" and
"The per-machine build goes back" come before the first shop, 3.5 units, and whoever manages the
tills installs each update, in waves, with no order from the hub; and macOS or Linux, for which
those two and the build's own block come first, and for macOS "Linux goes back" too: 6 units for
macOS, 4.5 for Linux.

**5. Printers off at night: whether a second till with a printer waits for the morning.**

Ruled on 2026-12-15: yes. A second till with a printer waits until a printer has answered under
the new version somewhere in the shop, so the tills with a printer take an update over the next
day's free moments, one at a time, not all in one night. A printer that is off at night proves
nothing, and a version that silences printers then reaches one till that prints.

Not taken: the turn passing on to a till with a printer as to one without, so that every till can
update in one night, and a version that silences printers is found at the morning's first sale, on
every till that prints.

**6. A till that goes silent during its update.**

Ruled on 2026-12-15: the rollout holds, and after 15 minutes the Desktops page tells a person, with
*Go on without it* and *Stop*. Every other till sells on the version before until the till speaks
or a person rules, and a rollout begun at night may wait for the morning. The hub cannot tell a
till that died in its update from one that was switched off, and the first is the fault the order
exists for.

Not taken: the rollout going on by itself after a time, which needs no person but lets a version
that kills a till in its update reach the next till; and the rollout stopping by itself, which is
safe, but a till switched off at the wrong minute then stops the shop's updates until a person
releases them again.

**7. How long a till's way back stays open after it passed its check.**

Ruled on 2026-12-15: until the next update replaces the kept version. A fault that shows in the
morning's trade can still be left, by a person at the till or by an admin, for one more installer
kept on the till's disk until then.

Not taken: until the check's verdict, as the trial today ends at `shell_ready`, which costs no more
disk and leaves a fault found after the check no way back but a reinstall by hand.

### The question answered

**8. Whether the first shop closes at night, and closes its till sessions each evening.**

Answered on 2026-12-17: it closes at night, as a rule, and its till sessions are to be closed each
evening, by a person, and by themselves when a person forgets (roomler/lgr#1349). So the first row
below holds once that automatic close is built; until then a session forgotten open is the second
row's, for that night: today's gate stays shut, and after seven such windows the master raises
its alarm. Either way the first shop waits for the same 18 units.

What follows from each answer under the rulings above:

| Answer | What follows |
|---|---|
| It closes at night and closes its till sessions each evening. | Today's gate opens in its window, and the update as built meets no one. By question 3 it waits for the first four blocks below and the tills' first three: 18 units. |
| It closes at night, and a till session is sometimes left open. | A session counts while it is `open` or `closing_control`, so one left open keeps today's gate shut: the master raises the alarm after seven windows and is updated by a person. The handover's gate does not ask for closed tills. By question 3, which names a shop that closes at night, it waits for the same 18 units. |
| It is open at night. | Question 1's ruling applies: the usual window, with the handover taken in it with tills open. By question 3 it waits for the blocks of the master and of the handover, the tills' first three and "Versions side by side": 44 units. Or it is updated by a person until they are built. |

## The blocks that build it

Each is named by what it builds, and the first column is its number in the plan. In "Starts after",
"nothing" means nothing of this page, and the plan says which earlier block of its own a block waits
behind where they change the same files. Size 1 is one change of
reviewable size: about 350 added lines with its tests. Every block has a lane that measures the
gap it closes, beside the gap probe, and the lane's numbers tick the block's checklist line. The
lanes run in the harness, and the lane of "macOS goes back" runs by hand until the harness has a
Mac. A block that changes the behaviour adds its requirement under the next free FR-20 number, in
its own change.

| Plan | Block | Size | Starts after | Group |
|---|---|---|---|---|
| B44 | The watch sees the API | 2 | nothing | protects a shop on the switch as built |
| B45 | The proof that the version before reads what the new one wrote | 2 | nothing | protects a shop on the switch as built |
| B46 | Settled: the way back stays open for days | 2.5 | The watch sees the API, which changes the helper first | protects a shop on the switch as built |
| B47 | The way back at the server | 3 | Settled; The proof that the version before reads what the new one wrote, which its lane runs | protects a shop on the switch as built |
| B48 | The way back from the shop's page and the cloud | 2.5 | The way back at the server | protects a shop on the switch as built |
| B49 | The ingress waits | 2.5 | the probe of this page's numbers | builds the handover |
| B50 | A till sells through the hold | 2.5 | The ingress waits; The server knows which till sells and Versions side by side, which change the sale page first in that order; The supervisor hands over, which changes `packages/api/src/unified.ts` first and starts after An API that starts beside the one that runs, whose step 3 builds the word to serve that this block's step 3 adds to; The way back at the server, which adds the line of `HOME.json` its release writes | builds the handover |
| B51 | An API that starts beside the one that runs | 4 | Settled, which changes `packages/db/src/indexes/verify.ts` first; The way back at the server and The turn, which change `packages/api/src/unified.ts` first | builds the handover |
| B52 | The supervisor hands over | 5 | The ingress waits; An API that starts beside the one that runs; The check after an update, which changes the bridge's file first | builds the handover |
| B53 | The helper switches by handover, and goes back by it | 5.5 | The supervisor hands over; The watch sees the API; The way back at the server; A till sells through the hold; The turn, which changes the gate (`packages/server/src/updates.rs`) first | builds the handover |
| B54 | The restart that follows | 2 | The helper switches by handover, and goes back by it; The turn, which builds the gates' question of a till that holds the turn | builds the handover |
| B55 | The server knows which till sells | 1.5 | nothing | the tills |
| B56 | The turn | 3.5 | The server knows which till sells; The watch sees the API, whose word in the status it reads; The way back at the server, which changes the gate and the API's answer to it first | the tills |
| B57 | The check after an update, and the way back it starts | 3.5 | The turn | the tills |
| B58 | An install at the shell's start | 1 | The check after an update, which changes the same files of the shell first | the tills |
| B59 | The per-machine build goes back | 2.5 | An install at the shell's start: the blocks that change the shell's updater are built one after the other | the tills |
| B61 | Linux goes back | 1 | The per-machine build goes back | the tills |
| B60 | macOS goes back | 1.5 | The per-machine build goes back; Linux goes back, which changes the same file first | the tills |
| B62 | Versions side by side | 2 | The server knows which till sells, which changes the sale page first; The turn, whose refusal a page that holds a port asks for | the tills |
| | **All nineteen** | **50** | | 12 protect a shop on the switch as built, 21.5 build the handover, 16.5 are the tills' |

### The blocks that protect a shop on the switch as built

**The watch sees the API.** A new API that exits again and again under a supervisor that runs is
gone back from in minutes, not at the twentieth.

| # | Step | Size |
|---|---|---|
| 1 | The supervisor's status says how often the API exited since the switch and for how long it has not served. The helper's watch counts both by today's numbers. The status also says that the version that runs is still being watched, a word the tills' turn reads: its API has not yet served its five clean minutes. After a handover that is the first part of the watch, and the turn does not wait for the restart that follows. | 1 |
| 2 | Before any way back by a restart, the helper asks the API, through the supervisor, whether fiscal work is in flight, as the gate of an update asks it, and how many background tasks it runs, the count the drain reads, and waits for both to end, asking every second. The restart's gate asks that count too and stays shut while a task runs, and a task that held a whole window is not counted in the next. An API that gives no answer within 5 seconds, because it is not running, is restarting or hangs, is read as nothing in flight, where the gate of an update reads it as busy. Its own way back, when a version failed inside the watch, waits up to five minutes and then goes on, and goes on at once when the API gives no answer. The API's stop waits for each fiscal operation in flight until it ends, its wait for the device's turn counted too, up to 330 seconds (`packages/fiscal/src/device-turn.ts`), and then up to the longest time a driver gives an operation, and keeps the 25 seconds for requests that are not fiscal. The supervisor's grace for the API is raised to the longest an operation can take and 15 seconds more; the service manager's limit for the whole service, 30 seconds in the unit on Ubuntu and the service's wait hint on Windows, above the whole stop the supervisor makes; and the third limit, the helper's own wait for a stop it asked on Windows, which ends the service's process after two minutes today (`packages/server/src/pointer.rs`), above the other two. The supervisor keeps that long grace only while the API's status still says fiscal work is in flight, asked each second on the API's control socket, which the stop closes after the bridges and the devices and before the database (`packages/api/src/front/graceful-stop.ts`); with none in flight, or no answer, each of its waits for the API is today's grace, the stop's 25 seconds and 15 more. That whole stop keeps two times as built: the API's stop asks for up to 5 seconds, waits the grace, and on Ubuntu waits the grace again after its signal (`packages/server/src/child.rs#stop`); then `mongod`'s stop does the same with `mongod`'s own grace of 30 seconds (`packages/server/src/mongod.rs`), which the unit's limit must clear, or it ends `mongod` in mid-stop. The unit's limit reaches a master updated by a bundle too: the helper writes it at its start, in a file beside the unit, when that file says otherwise, and has the service manager read it again. The third time kept as built is the helper's own unit on Ubuntu, 45 minutes (`packages/server/packaging/linux/lgr-server-update.service`, written only by a package): a watch, a way back's wait, such a stop and the watch after it can pass it, and the service manager then ends the helper, whose next run takes up again the watch that the update state marks (row 21). The helper's watch counts nothing while the service is still stopping, in the watch of an update and in the one after every way back: its minutes begin when the stop has ended. On Windows the helper waits for the stop before the start already; on Ubuntu its restart is one job it does not wait for, and a service that is stopping reads as not running. A test of each. | 1 |

Starts after nothing. Its lane: the API alone ended three times and the service left alone, and
the time until the version before serves. It measures that first on the build as it is, where the
code says the twentieth minute, and again on this block's build, where it is minutes. Then a way
back by a restart is begun while a receipt prints: it waits until the receipt has ended, and no
fiscal command is cut. A fiscal operation longer than three minutes at a stop of the service ends
whole, and the watch fails no version for the minutes of that stop, on Windows 11, and on Ubuntu
on a master that took this block's version by a bundle, once that version is confirmed.

**The proof that the version before reads what the new one wrote.** No release is promoted whose
documents the version before cannot list, total, reprint and reverse.

| # | Step | Size |
|---|---|---|
| 1 | A lane's script books one of each kind of document through the new version, and the version before's own checks read them after a way back. Then it books a sale through the version before, so that an index or a rule the new version left behind is met. | 1.5 |
| 2 | The lane runs for every release, reads the release's line in `HOME.json`, and holds the promotion while it is red. | 0.5 |

Starts after nothing: it runs on the switch and the way back as built, and where a release has no
line in `HOME.json` yet it takes the release before as the oldest reader. Its second step changes
the gate in promotion after the block of the plan that builds that gate. Its lane is itself, with the
gap probe beside it: the documents of the new version that the version before cannot list, total,
reprint or reverse after a way back, which must be none; and a sale booked through the version
before after the way back, so that an index or a rule the new version left behind is met.

**Settled: the way back stays open for days.** A confirmed version can still be left for seven
days on which it ran, as the owner ruled (question 2).

| # | Step | Size |
|---|---|---|
| 1 | The update state says since when a version is confirmed and whether it is settled. The helper settles it on the last day counted, and on `lgr-server update settle`, which it refuses, with the reason, while the version is not confirmed. | 1 |
| 2 | `migration_hold` and `fcv` wait for settled: `migration_hold` for the version of the API it starts or that serves, which is the supervisor's own until a handover makes them two ("The supervisor hands over" names that, row 87), and `fcv` for the supervisor's own, whose `mongod` it raises for. So does a unique index that a release adds, but in two cases: the version before keeps the same rule, or it is a guard index on a field only the new version writes, holding only the documents where that field is set, which is built as a plain index is. Each new unique index is declared as one of the three, and the API builds one that waits only when it is told that the version is settled, as it runs the contract steps then. No code relies on an index that waits: a guard on a field that the version before writes too comes over two releases, the index in the first and the code that relies on it in the second. Their tests, and the real `mongod` test, follow, with a test that fails a new unique index that does not say which it is, and a guard index that waits. | 1 |
| 3 | No newer version is switched to while the way back is open. The status and the frame to the cloud say until when. | 0.5 |

Starts after "The watch sees the API", which changes the helper first. Its lane: on the day before
the last, the contract steps are still held and the version before starts on the data; on the last
day they run; `update settle` ends it sooner, and is refused before the confirmation.

**The way back at the server.** A person in trouble goes back to the version before with one
command at the server, and loses nothing written.

| # | Step | Size |
|---|---|---|
| 1 | The helper's way back after the confirmation, by a restart as built: the state, the failed list, the pointers. `lgr-server update back`, and what it says before the yes. A person's way back asks for fiscal work and background tasks in flight and waits for them as the helper's own does, and is called off after 60 seconds of waiting, saying that a receipt is printing or which task runs. When the API gives no answer within 5 seconds, it says that the server's API does not answer and that a sale under way at a till is then of unknown outcome, and goes on after the person's yes, with no 60 seconds of waiting. The status lists the steps of a version gone back from that changed what data means. After a way back that a person asked, the helper watches the version gone back to, and when it fails the watch's numbers, returns by itself to the version it left, takes that version off the failed list, and says loudly that the way back failed. That way back is written in the update state before it is made, the version left, the version gone back to and the ask from the shop's page or the cloud it answers, whose name the update state keeps after the mark has ended: a copy of an ask it has taken, or one that names a version that does not run, the helper acknowledges and does not act on (row 91). The update state counts the ways back it records, and the status says the count, so that a settle from the cloud asked before a way back is refused after it (row 91). While that mark stands, the version left stays on disk, the helper that runs is the version left's and looks for no update, and the supervisor wakes the helper whenever none runs, as it does too while an attempt's mark stands, so that a helper ended inside an update's watch takes it up again at once (row 21); each run takes the watch up again, and the return is made once. At the first start after that return the steps the version left had applied are applied again, once, as a failed version's are today (`packages/migrations/src/start.ts`): for that start the supervisor names it among them (`packages/server/src/migration_hold.rs#decide`), where it now leaves out the version that runs. | 1.5 |
| 2 | The five lines of a version's signed `HOME.json`, in one step merged outside a release being cut: its API knows standby, the oldest supervisor its API runs under, the oldest API its supervisor starts, the oldest version that reads what it writes, the oldest desktop app it needs. The release file a person writes the last two in, the release build that writes them, the helper's judgement, the update's line before it installs, and the refusal of a way back that a person asks, whether the version is confirmed or not; on a master that skipped a release, the word before the yes that a till's open page is then further ahead (row 82). The gate reads the fifth line: it holds an update while a desktop registered to the server and not revoked runs below it, and each such closure counts toward the alarm after seven windows, naming the till. `update apply` judges the same line, and refuses, naming the till; with no API to ask, it says so and switches. | 1 |
| 3 | The restore of the backup counts what is newer and refuses when that is more than nothing. | 0.5 |

Starts after "Settled", and after "The proof that the version before reads what the new one
wrote", which its lane runs. Its tests hold the gate with a till below the fifth line, its closure
counted toward the alarm with the till named, a revoked desktop not counted, and `update apply`
refused with the till named. Its lane: from the yes at the server to the version before serving,
with the gap probe, on Ubuntu and on Windows 11, and the proof above run through it. A version
before that does not start on the data: the helper returns to the version it left by itself, and
the time with no server is written down, and so it does when the machine is restarted inside that
watch. A helper ended inside an update's watch is woken by the supervisor and takes the watch up
again. A version before that sells and then exits three times:
after the return, the version left reads that sale in its own meaning. Every scheduled
job, by name, is cut in mid-run by a stop and runs again, and nothing is booked twice; and an
import's commit cut by a stop is started again and books nothing twice.

**The way back from the shop's page and the cloud.** The person who meets the fault in the shop, or
the org's admin from afar, takes the same way back with no shell.

| # | Step | Size |
|---|---|---|
| 1 | The server's status page: the button, the API's word in its status, which names the ask and the version it goes back from (row 91) and stands until the helper has taken it, the supervisor's wake, made again while that word stands and no helper runs, the audit entry. | 1 |
| 2 | The cloud's page of the node, the message down the link, which names the ask and the version it goes back from, said again at each connection until the server has acknowledged it and shown as asked meanwhile, and the alarm. Settle on that page too, by the same link, naming itself, the version it settles and how many ways back the server had told the cloud of, refused for any other version, when the update state counts more ways back, and, as at the server, while the version is not confirmed; a copy of one taken is acknowledged and not acted on (row 91). | 1.5 |

Starts after "The way back at the server". Its lane: from the yes on the server's status page, and
from the yes on the cloud's page of the node, to the version before serving, with the gap probe;
the audit entry and the cloud's alarm are read for each. A settle from the cloud's page ends the
days, one asked before the confirmation is refused, and one asked with the link down before a way
back, and let through after the return, is refused too.

### The blocks that build the handover

**The ingress waits.** A request that arrives while the API restarts under its supervisor waits
for it, where it is answered 502 today.

| # | Step | Size |
|---|---|---|
| 1 | The place the ingresses send to can change, and a hold has a budget, on all three ingresses: in `ingress.rs#forward`, for the shop's network and the console, and in the tunnel's `http_stream` and `ws_stream` (`packages/server/src/tunnel.rs`), which dial the API's port themselves today. At its end, 503 with `Retry-After`. What is held has a cap, and a request over it is answered at once as one at the end of the budget is (row 79). | 1 |
| 2 | An upgrade to a WebSocket is held too, a body is not read while it is held, and the hold is used while the API restarts, for a request the ingress never sent: the API's port refused it, or a hold was on. A request whose sending began and whose answer never came gets the 502 it gets today. | 0.5 |
| 3 | A held request whose client has gone is dropped: the ingress forwards no held request whose connection the client has closed. | 0.5 |
| 4 | The lane. | 0.5 |

Starts after the probe of this page's numbers. Its lane: the gap probe through a restart of the API
alone, with no failed request and the longest wait under the budget; pay pressed in a hold, the
page closed, the hold ended: no sale; and a page closed inside the desktop app while its sale is
held, a sale with its body not yet read by the ingress, with the request dropped: the app's own
proxy must close its connection for the ingress to see it.

**A till sells through the hold.** A sale pressed while the server makes it wait is booked once,
with one receipt, and the till sells again by itself within seconds.

| # | Step | Size |
|---|---|---|
| 1 | The hold's 503 names itself: a body with the code `server_updating` and a sentence, beside `Retry-After`. The ingress answers so only a request it never sent, so a request answered so never ran. The web app's HTTP client sends such a request again after its `Retry-After`, at most 5 seconds, at most twice, with the same headers, so a write keeps its key. Only the last answer reaches the page, and the web app has words for the code. A 503 without it, and the 502 of a request whose sending began, are never sent again. | 0.5 |
| 2 | An unanswered sale outlives its page. From the press until a final answer, the till keeps the sale's attempt in storage that outlives the page and its window: its key, its body, its session, its basket and its method. In the desktop app behind a shop's server the shell keeps it on disk, in the app's own data directory, since the page's address can change between two starts. The page's origin there is the shell's own proxy, which answers `/__lgr/boot` today (`packages/desktop/src-tauri/src/proxy.rs`). It answers a path of its own for the kept sale too: the page puts the sale's key and body there before it sends the sale, reads them at its start, and removes them at a final answer, so a window that closes, a shell that starts again, or a proxy that takes another port loses nothing. In a browser, the page's storage keeps it, and in a desktop app registered to the cloud too, which has no proxy and whose page has no channel to the shell (decision 22). A page that loads with one, after a reload, a closed window or the desktop app's restart, shows the frozen basket and the warning that the sale may have been made, and the next press sends the same key. | 1 |
| 3 | A sale gives a device that left a few seconds, as built since #869: the API that stops marks the device's bridge as lost when it closes it, and a request that may print waits up to 5 seconds, before its handler, for a bridge lost in the last 60 (`packages/fiscal/src/bridge-hold.ts`). This step proves that wait across a handover, in a test and in the lane, and adds only what it lacks: an API that the supervisor ended past its grace marks nothing, and the presence rows it held still name it (rows 9 and 32). So the API told to serve on a master first does for the devices what that API's stop would have: it frees the presence rows that another API process of that master left, and marks their devices as lost at that moment, so that a sale waits for them as after a stop. A row left would send a sale that reaches the new API before its bridge to the process that is gone, answered 503 (row 32). After a stop that ended by itself there are none. | 0.5 |
| 4 | The page reads the device sooner while it is away: after a read that finds it away, or a sale refused for it, every 2 seconds for at most a minute, then every 15 again. Its release names, in the line for the oldest desktop app it needs, which "The way back at the server" adds and the gate reads, the first desktop app whose shell keeps the sale (step 2). | 0.5 |

Its tests: the client on a stub adapter (a 503 with the code and then a 200 give the 200, from two
sends with one `Idempotency-Key`; three such 503 give the 503 and its words; a 503 without the code
is sent once); the kept attempt (kept at the press and on an unknown outcome, dropped on a final
answer and for another session); a bridge closed with 1012 by the API that stops and registered on
the next API 2 seconds after a sale (one sale with its receipt) or 6 seconds after it (refused,
nothing written); an API ended with its presence rows left, whose rows the API told to serve frees,
marking their devices as lost, so that a sale waits as after a stop; the page's reads on a fake
clock. Nothing changes in the client's timeout or
the bridge's reconnect, and the opening, the close and the storno need nothing beyond step 1.

Starts after "The ingress waits", whose 503 it names, after "The server knows which till sells"
and "Versions side by side", which change the sale page first in that order, and after "The
supervisor hands over", which changes `packages/api/src/unified.ts` before it and starts after "An
API that starts beside the one that runs", whose step 3 builds the word to serve that this block's
step 3 adds to. It starts after "The way back at the server"
too, which adds the line for the oldest desktop app that its release writes (step 4). Its release
reaches a shop before the first one a shop takes by a handover (decision 23). Its lane, behind a
restart of the API alone: a sale held past the budget is booked once, with one receipt; a page
reloaded while its sale is held, and pay pressed again: one sale, one receipt; the device away and
back: the pay button usable within 2 seconds of its return. Through a handover, once after a stop
that ends by itself and once after one the supervisor ends: a sale held in the hold that reaches
the new API before its device waits for it, and is booked once, with one receipt.

**An API that starts beside the one that runs.** A version's API can stand by, prove itself and
begin to serve when told, and writes nothing meanwhile that the version before cannot live with.

| # | Step | Size |
|---|---|---|
| 1 | The three kinds of step in the registry, each a list there. The runner's run in standby and its second run, bounded by what was written since its first, with a test that times the second run after writes of the version before over a large collection. The test that fails a step on no list. | 1 |
| 2 | Standby: connected with no index built, no scheduler, lease, device or bridge. Its status, and its check of itself. | 1.5 |
| 3 | "Serve" on the control socket: the marked steps once more, the leases, the bridges, the word that it serves, and only after that word its schedulers, so that an API ended at the serve's 30 seconds holds no device (step 10, row 10). | 1 |
| 4 | The devices the server holds over TCP (row 94). The device's document keeps that the server holds it, in a field of the node, as its status is, so a move of the organisation never carries it: written when a person's Connect opens it, and removed by a Disconnect, by a person's Connect that fails, when another holder takes the device from the server, when the device is deactivated, by its route or by an edit, and by an edit that makes it no longer TCP or that closes it for another manufacturer. On a master the API told to serve marks each such device as lost when it is told, and opens it again after its word that it serves, beside its schedulers. An API at a start that is not a standby opens them once no live presence row of another process holds them, 20 seconds at most. Each open reads only the orgs whose home is here, and makes the Connect route's own checks: an active device, still TCP, an address the server may reach, and no other holder. A device that does not open is not marked `error`, keeps its mark, so the next start tries again, and waits for a person's Connect; one that another holder has now is left to it, and its mark removed. | 0.5 |

Starts after "Settled", which changes `packages/db/src/indexes/verify.ts` first, and after "The way
back at the server" and "The turn", which change `packages/api/src/unified.ts` first, in that
order. Its lane, with two
processes on one database: one serves, the other stands by and takes over; no scheduled job runs
twice; a fiscal device is held by one API at a time, and one that the API serving held over TCP is
open on the other once it serves.

**The supervisor hands over.** The supervisor changes the API under the shop with a hold of
seconds, or calls it off.

| # | Step | Size |
|---|---|---|
| 1 | A second API child from another version's directory, with a port, a control socket and a secret of its own. The check of free memory. A standby whose marked steps still run when the window ends, or that is proven and is not asked for the handover within 60 seconds, is stopped. | 1.5 |
| 2 | The hold; the drain, in which the API that runs starts no new scheduled run and no fiscal work of its own, so that a bridge registering on it then has its device left unprobed, and which counts the scheduled runs and the background tasks in flight with the requests and the fiscal work, and waits too until the ingress's own count of the requests on their way to that API is zero, a count taken at every dial of that API's port, in `forward` and in the tunnel's `http_stream` and `ws_stream`, from before the look whether a hold is on, and then ends only on an ask of the API made after that count read zero (row 83); a scheduled run, a background task or a request that held every try of one window is not counted in the next; the stop, which then gives back every lease, and which the supervisor ends after a grace of 5 seconds, not the stop's 25 and 15, since the drain found nothing in flight; the stop keeps, as built, its ask of up to 5 seconds before that grace and, on Ubuntu, the grace again after its signal (`packages/server/src/child.rs#stop`), so it takes up to 15 seconds there and 10 on Windows: in the usual case the drain and the stop each take under a second, and when both take their whole time the hold passes its budget and held requests are answered as row 9 says; the serve, which has 30 seconds to say that it serves, whose marked steps still running at the 30 seconds are a fault of the attempt and not of the version (row 10), and which comes at once when the API that runs exits by itself inside the hold, with no wait for the leases that API held, which the new one takes over after its word (row 81); the change of where the ingresses send, the call-off, the budgets. | 1.5 |
| 3 | The tunnel, the console and the supervisor's own calls to the API follow. The status says which version's API serves. Every rule of the supervisor that reads the API's version reads the version of the API it starts or that serves, never its own (`config.rs#update_env`, `migration_hold.rs`): the hold of the contract steps it tells each start, their release, which it asks of an API only once that API's own version is settled, at its first start and every later one, the versions whose steps that API applies again, and the version that API records its steps under (row 87). | 1 |
| 4 | Tests on doubles, and two real processes on both systems. | 1 |

Starts after "The ingress waits" and "An API that starts beside the one that runs", and after "The
check after an update, and the way back it starts", which changes the bridge's file
(`packages/api/src/websocket/fiscal-bridge.ts`) first, making the hub probe an Eltrade after every
registration, counted. This block then builds there the device left unprobed during the
drain (step 2), on which row 9's "the end cuts none" rests, with the drain's wait for the
ingress's count (row 83). Both blocks are among those a first
shop open at night waits for, and no shop takes a handover before both are built. Its lane: the
gap probe through a handover on Ubuntu, on Windows 11 and on a machine with 4 GB. No request
fails, the longest wait is under the budget, a sale whose fiscal receipt is in flight is booked
once, and the hold and the memory at the peak are written down. A till's bridge is closed with 1012
and registers on the new API with the credential it had before: the seconds between are written
down, and they must stay under a sale's wait for its device. A handover is also made while the
server holds a printer itself over TCP: the printer is open on the new API, and a sale held in the
hold prints on it, once, with the seconds until it was open written down (row 94). A handover is
also made while a scheduled job runs, and the job has run once. Another is made while an import's commit runs, and the commit
has ended once.

**The helper switches by handover, and goes back by it.** An update whose bundle allows it reaches
the shop with no gap, and a version that fails after it is left with no restart.

| # | Step | Size |
|---|---|---|
| 1 | The helper's choice between a handover and a restart, from the lines in the bundle's `HOME.json` and from what the supervisor says of itself: a handover only when the supervisor that runs says that it knows the restart that follows, a word that "The restart that follows" adds to its status, and a restart as built under any other (row 86). | 1 |
| 2 | The order: the standby with the update lock let go, the mark, the handover, the mark taken back when it is called off, the pointers moved with nothing stopped. At each call-off the helper writes in the update state what held the handover, as the supervisor's answer names it, and since when that runs, and ends, with no second try inside its run, which its unit on Ubuntu ends at 45 minutes; the supervisor wakes it again for that version no sooner than an hour after its last wake, as built (`packages/server/src/updates.rs`), when the handover's gate is open, so a window of eight hours holds up to eight tries, each with a new standby, and row 60 reads the record of the last one (row 8). A helper that ends between the mark and the pointers asks the supervisor at its next start which version's API serves: the new one, and it moves the pointers with nothing stopped and goes on with the watch; the version before, and it takes its mark back, and the update begins again at the next gate, the status listing what may be misread when that version came back by a start of the service (row 16). When the supervisor answers and no API serves yet, the usual state after a power cut, it waits until an API serves, up to the start's own time, before it judges. Only when the supervisor does not answer does it stop the service and start it, as its check at the start does today. A supervisor that is alive and does not answer the ask to hand over is waited for no longer than a handover may take, the drain's 5 seconds, the stop's 15 on Ubuntu and 10 on Windows, and the serve's 30, and is then asked which version's API serves and judged the same way. Pointers that cannot be moved are tried again every 10 seconds for 60 seconds; then the helper goes back by the handover in reverse, puts the pointers back as they were, and makes the update again at a later chance. | 1.5 |
| 3 | The supervisor's watch of the API, which goes on counting exits and minutes not serving after the five clean minutes until the restart that follows (row 80), the helper's handling of its verdict, the handover in reverse, and the way back as built when that fails. The helper's own handover in reverse, whose drain does not empty, is tried again every 10 seconds for 60 seconds, and has then failed. A way back by handover that a person asks, whose drain does not empty, is tried again every 10 seconds for 60 seconds; then the person is told what holds it (requests in flight, a scheduled run, a background task, fiscal work) and is offered the way back by a restart, with its gap said before the yes. The count of 5xx answers the ingress passed since the handover, beside the hour before it, in the status and on the cloud's page of the node. | 1.5 |
| 4 | The two gates in `packages/server/src/updates.rs` ([The gate](#the-gate), row 95): the handover's, which asks for no closed till and no background task and asks for memory for a second API, and the restart's, which is today's gate with what the blocks before it add; both ask the rest of today's questions and whether a till holds the turn. The supervisor's answer to the helper's ask of the gate says both. Before the helper has chosen the kind of switch for a version, the supervisor wakes it when either gate is open. The helper chooses the kind as soon as the bundle is unpacked, writes it in the update state with the version, and from then asks only that kind's gate, and the supervisor wakes it for that version only when that gate is open. A handover that the supervisor refuses for memory is written as a restart (row 4). A window counts toward the alarm when a till kept shut every gate that could wake the helper. | 0.5 |
| 5 | The lanes. | 1 |

Starts after "The supervisor hands over", "The watch sees the API", "The way back at the server",
which adds the lines it reads, and "A till sells through the hold", and after "The turn", which
builds the question of a till that holds the turn in today's gate (`packages/server/src/updates.rs`)
before this block builds the two gates there. The page that runs during the
first handover is the version before's, so the release of "A till sells through the hold" reaches
a shop before the first one this block hands over to. No release carries this block without "The
restart that follows". Its own step 1 holds that for a helper under an older supervisor: under a
supervisor that does not say the word of that block, it switches by a restart. The rule alone
holds it for the helper of such a release under a newer supervisor, which a person's way back can
leave (row 86). So its lanes run once that block is
merged, and its tests hold the choice and the gates on doubles before. Its lanes, with the gap
probe: an update with no failed request, taken by a handover in the window with a till session
open, whose helper the supervisor woke at the handover's gate; a version whose standby fails, with
no failed request; a handover in reverse, and the hold it takes; a version whose API exits after the handover, and the time until the version
before serves; one whose API begins to exit only after its five clean minutes, which goes back
the same way; and a release with a contract step handed over to under a supervisor whose own
version is settled, its API ended once, and gone back from: the contract step never ran, and the
version before reads the data (row 87).

**The restart that follows.** The new version's supervisor comes at a quiet gate, and the version
is confirmed only then.

| # | Step | Size |
|---|---|---|
| 1 | The helper asks for the restart at the quiet gate after a backup, watches it as built, and confirms the version only after it. That gate already asks whether a till holds the turn, a question "The turn" builds, and the restart that follows waits at it as any update does. While a handed-over version waits for it, the night's restart is not made in place: the supervisor asks the helper for the restart that follows instead, at the same gate, through the service and from the pointer, and the replaced libraries are loaded by it too. After the restart that follows, a way back by the handover in reverse is followed by the supervisor's own way back, the same restart at the next quiet gate, written in the update state before it is made and watched as a way back that a person asked (row 72); until then the night's restart is made from the pointer too. The supervisor's status says, beside its night's restart, that it knows the restart that follows: the word the helper's choice of a handover asks for (row 86). | 1 |
| 2 | What the status and `lgr-server status` say meanwhile, and the alarm after seven windows. | 0.5 |
| 3 | The lane. | 0.5 |

Starts after "The helper switches by handover, and goes back by it", and after "The turn", which
builds the gates' question of a till that holds the turn. It adds the word that the helper's choice
of a handover asks for, so the lanes of the block before it run once it is merged. Its lane: an
update by handover through to its confirmation, with the restart's gap measured beside the
restart's longest stretch in the table at the top. Then libraries are replaced after a handover: at
the night's gate the service starts the new version's supervisor, and the API that serves is still
the new version's.

### The blocks of the tills

**The server knows which till sells.** The hub can answer, for one till, whether a receipt is open
on its devices or a sale or a storno is in hand in its page.

| # | Step | Size |
|---|---|---|
| 1 | The sale page says its word at its load, with nothing in hand, and again when it reaches the hub after the hub or its own shell was away; it says when a sale or a storno is in hand and when it is done; and its word names the page's build. The hub keeps the word for 90 seconds, by fiscal device and by the till's token, in the database, where every process of the hub reads it, and the build it names for as long as that till's window is open. The route has its access rule. A till whose page has sent no word since its window opened, a sale page from before this block, counts as selling for as long as that window is open: it gets no turn, and the Desktops page lists it as waiting for a reload of its page. An idle page of this block has spoken at its load and is never held so. The Desktops page lists the same way a till whose page's word names another build than the one served. Each word names the page's load and counts on within it: the hub keeps the latest of each load, and answers an older one, delayed on its way, without acting on it (row 93). | 1 |
| 2 | One answer on the hub, "does this till sell": the page's word, and the drivers' count of open receipts on each device the till carries, asked of the process that holds that device, as a request that names a device is sent there today (FR-24.50): the cloud runs two. From the hub's first answer after its start, not the process's start, since the API runs its migrations before it listens, a till whose window is open counts as selling until its page's first word since then, for 90 seconds at most, and from a shell's reconnect the same holds for that till (row 40). The hub keeps for each till whether its window is open and since when, as its shell says it in its report and its heartbeat, which "The turn" makes the shell say; a shell that does not say has its window counted as open from its connection to the presence socket, for as long as it stays connected. It keeps the latest window's word by the moment it says since, and the version a report names by the number the shell counts its reports with, or by the report's `clientTime` for a shell from before "The turn", and acknowledges an older one without acting on it, but for a word placed by the till's clock that arrives more than 30 seconds after the one kept, which it takes, since no report is on its way that long and that clock was set back (row 93). A till registered to the cloud, whose page's word can name no till, counts as selling whenever its window is open. | 0.5 |

Starts after nothing. Its lane, `till-turn.sale-in-hand`: a cart stays open on a till, and the hub
knows of each till whether it sells; an idle till whose page has loaded reads as free. Its tests
hold the window as a shell says it, and as the hub counts it for a shell that does not say, and a
report and a window's word placed by a till's clock set back: refused within 30 seconds of the word
kept, and taken after them. Its test
with two API processes: a receipt open on a device
that one holds is seen by a question asked of the other.

**The turn.** The tills of a shop install one at a time, and never on a till that sells.

| # | Step | Size |
|---|---|---|
| 1 | The rollout's record on the shop's home, with what replicates declared. The turn's route: ask, confirm, the holder's steps, and the server's own trial, read from the word that "The watch sees the API" adds to the supervisor's status: the turn does not wait for the restart that follows. The manifest route orders a shell from before the turn, and holds the turn for it from the last request it answered with Y until the till reports Y, for 20 minutes at most. `installing` acknowledged only from the till that holds the turn. The yes names the turn, and every word of the holder carries that name; the second question, `installing`, `started` and the verdict name the version they are of as well. A word of an earlier turn, or of a version the turn has left, is acknowledged and acted on in nothing, but that a verdict is recorded under the version it names, never over one the till reached after it (row 90). The turn taken back after 2 minutes without a word, only while the holder's `installing` is not acknowledged, the stop, the first till with its way back kept, and the order: first free, first served, an admin's first till, and a till below the minimum version the manifest names (FR-14.29) before the others, and still alone. From the yes at the second question until `started`, or until the turn comes back, everything that would print on a device that till carries is refused at the device's turn, before anything reaches the device, and a sale, a storno, a counter receipt and a counter refund sooner, at their doors and before anything is written, by the device and by the till's token, as the printer check refuses a sale. The process that holds each device gives its part of the yes in the same step in which the device's turn shows no receipt open there, and the yes is kept in the rollout's record, which every process reads. A turn that its shell gives back ends the refusal at once, and the hub acknowledges that word. The gate of the server's own update asks whether a till holds the turn: the API's answer to the gate says so and, once that till's install has begun, since when, reading every yes the rollout's record keeps, a per-machine till's yes with no turn among them once "The per-machine build goes back" keeps one there, and today's gate (`updates.rs#gate`) waits while one does, for at most 15 minutes from that install, so the server's update, still a restart as built, waits for a till in its turn from the first night tills take turns (row 84). On the cloud the turn's route gives a till registered there its turn only when its shell asks at its start, before its window opens, and answers a shell from before "An install at the shell's start" as a hub from before the turn does, so that it installs under the rules as built (row 40). | 1.5 |
| 2 | The shell: fetch once and keep; ask, the notice with *Not now*, ask again, install, its installer started only on the hub's acknowledgement of `installing`, within 50 seconds (row 89). A shell that does not install after the yes, or with no acknowledgement of `installing`, carries commands again and gives the turn back at once; after a second question whose answer it did not get, it asks again from the first question (row 78). It keeps the name of the turn it confirmed across a restart until that turn's last word is acknowledged, and ends a turn of its own it is told of at its ask (`own_turn`) by its word. Its protocol: [The turn's protocol](the-turn-protocol.md). The built wait before the installer is a look: from the moment it answers true, the shell refuses every new command for its devices and answers the hub that the till is updating, until the install ends or is called off (row 67). It keeps `started` and a turn given back until the hub has acknowledged each, as `updateRecovery` is kept today, says a kept word again every 15 seconds, and asks for the turn again only once its word is acknowledged. Every word it says in the turn carries the turn's name, and those of an install the version as well (row 90). Every report carries a number the shell counts on and keeps across its starts (row 93). "Waits for its turn" is neither a deferral nor a failure. Its report says since when a fetched version waits for a free moment. Its report, its heartbeat and its two questions of the turn say whether its till's window is open and since when, and it reports again when the window opens or closes (row 40). The listener for a `desktop:update` from the hub, which the shell today only writes to its log, so that the message starts the check now. | 1 |
| 3 | The Desktops page: the shop's rollout, the first till named, *Go on without it*, *Stop*, *Release again*. "Update now" and "Update all" under the order. A till that has waited a day for a free moment is marked, and after three days listed where a crash loop is listed, with the advice to restart the shell at a quiet moment. | 1 |

Starts after "The server knows which till sells", and after "The watch sees the API", whose word
in the supervisor's status it reads, and after "The way back at the server", which changes the gate
(`packages/server/src/updates.rs`) and the API's answer to it (`packages/api/src/unified.ts`)
first. It builds the gate's question of a till that holds the turn itself, so that the server's
update waits for a till's turn on the first night tills take turns, and the restart that follows
finds the question built. It builds the refusal of row 67 itself, at the device's turn
and at the doors in the printer check's file (`cash-register-till.ts`): the first shop's tills take
their turns with it, and "Versions side by side" asks the same refusal for a page that holds a
port (row 77). Its lane,
`till-turn.two-tills`: two tills, each with a device of its own in a warehouse of its own, and one
release, with the probe asking both tills' pages every 250 ms. The longest stretch with no till that sells: 0 seconds. Tills without a page at the same
instant: never 2. A cart stays open on a till through the whole rollout, and the installs on a till
that sells are counted: 0. A sale and a storno pressed on a till after the hub's yes are refused,
and no receipt opens on its device. A yes with no install after it: the till prints again once its
shell gives the turn back; when that word is lost, once it is heard on a report or on its bridge, and never a sale
with no receipt meanwhile (#1540). An `installing` whose
acknowledgement is lost: that till installs nothing, and no second till installs meanwhile. A turn
given back whose first copy is held back on its way and let through in the till's next turn, once
its `installing` is acknowledged: the hub acknowledges it and acts on nothing, and no second till
takes the turn. An update of the server
that comes due while a till holds the turn waits until the turn is free, or 15 minutes from that
till's install. It also writes down how long a till takes to fetch, and whether
the cashier signs in again after the update.

**The check after an update, and the way back it starts.** A version that starts and does not work
goes back on the first till and reaches no second one.

| # | Step | Size |
|---|---|---|
| 1 | The snapshot before the installer. The three checks and their answers. The verdicts. The trial ends at the verdict, and X's installer is kept until then. A check that cannot be made for a reason that may change (`server_away`, `held_elsewhere`, `not_before`) is asked again every 15 seconds, and its window grows with it, up to 15 minutes from the install. A check of the page that cannot be made for `server_changed`, which never changes back, is kept the same way and ends with them. Past that the verdict is *held*: the till keeps Y and X's installer, gives the turn back, the rollout holds, and the Desktops page tells a person, with *Go on without it* and *Stop*. The first later check that passes ends the trial. | 1 |
| 2 | The hub asks an Eltrade for its status after every registration (the other makes once #1651 is done), through the counted printer (`getPrinter`, `packages/fiscal/src/fiscal-device.service.ts`), so that the drain counts the read (`packages/fiscal/src/in-flight.ts`), where it went around the count before. `updateCheck` on the report route, acknowledged. The Desktops page shows it, and the verdict moves the rollout. The verdict of a Y that a shell from before "The turn" installed names no turn, and ends the turn the hub holds for that till, where a Y from before this block ends it after 5 minutes connected (row 71). **Built** (FR-20.128, #1288): [the protocol, section 4](the-turn-protocol.md#4-the-holders-words). | 1 |
| 3 | A failed verdict sends the per-user Windows build back when the till is free. "Go back to X" on the shell's page, and on its page for a server it cannot reach while the check is not made (row 88), and from the Desktops page with the admin capability and an audit entry, an ask the hub says again at each connection of the shell until the shell has acknowledged it. The ask names the version it goes back from: a shell that runs another acknowledges it and does nothing, and the hub stops saying it once the till reports another version (row 92). A way back that a person or an admin asks takes the turn as an install does: one till at a time, never a till that sells, and the next goes when the one before has given the turn back. A person whose server does not answer the turn's question within 10 seconds is told so, and may go back at that till alone after a yes. A way back after a failed check is made inside the turn the till already holds. Every way back on a shell that runs, after a failed check, a person's or an admin's, asks the hub's second question first and goes only on its yes, which ends the till's printing as an install's yes does (row 67), from then until the till says `started` again under X; a shell from before the turn says it by reporting its version. Every way back on a shell that runs then takes the built wait for a command in flight before X's installer, as an install's step 5 does, and is put off when one still runs; from the wait's true answer the shell refuses every new command for its devices and answers the hub that the till is updating, until the way back ends or is called off. | 1 |
| 4 | The shop's server serves the files of the release before. **Built in #1471** (item 2 of the desktop 0.1.18 field run): global names the published releases before the offered one (`wayBack`, two), the supervisor keeps each one's Windows updater installer and signature (the one target whose crash loop re-runs a kept installer, `install.rs#rollback_tail`) before it switches `current.json`, waiting for them 3 minutes at most and keeping the rest right after, and the master serves them by version (`release-cache.ts#cachedFile`). | 0.5 |

**`printerAnswered`, which "The turn" leaves to this block** (#1471, item 1, from the desktop 0.1.18 field run). The hub
gives the turn to a second till with a fiscal device only once a printer answered under the version
(`printer_unproven`, [the turn's protocol](the-turn-protocol.md), section 4), and only a verdict says so. A shell of
"The turn" (0.1.18) says `passed` at its UI and never `printerAnswered`. So in a shop with more than one till that
carries a device, every rollout of a version whose shell is from before this block (a release that only mends
0.1.18's Install button included) reached the first device till and held every other one at `printer_unproven`, for as
long as that version was offered: *Go on without it* opens only for a silent holder. Since #1476 the hub proves the
printer itself from what the till's device answers through its own bridge once the till said it runs Y
(`printerProof: device_status`, [the turn's protocol](the-turn-protocol.md), section 4, "A printer answered under the
version"), so such a rollout goes on at that device's first answer under Y, once its till passed Y (#1476 mend 2: a
skipped or ended till's answer counts for nobody). A newer version has its own record and starts
over. The hub's half: `deviceTillTook` at an
acknowledged `installing` of a till with devices, `printerAnswered` from a `passed` verdict (`printerProof: shell`, the
stronger, which takes the place of a device's) or from the device (`till-turn.service.ts`). This block's shell:
- says `verdict: passed` with `printerAnswered: true` only once "The printer answers" passed under Y, on every device the
  till carries (the hub's status read after the registration, carried and answered);
- says `passed` without it for *proven but for the printer*, which keeps the next device till waiting, as the design
  wants: the turn passes on to tills without a fiscal device only, until the device's first answer under Y (#1476);
- says nothing of a printer on a till with no device: the hub never set `deviceTillTook` for one.
Before #1476, a release offered to a shop with two device tills or more stalled there after the first; since it, the
next device till waits only until the first device till's printer answers under Y (a sale, a status read or the time
sync after its `started`).

Starts after "The turn". Its lane, `till-check.broken-bridge`: a build whose bridge cannot
register. The first till is back on X and the seconds it takes are written down, the second never
takes the build, and the tills lost at once are 1. It runs once with the shop's uplink cut, so
that a kept installer reading `Valid` on Windows with no internet is proven (row 44). The seconds from the window gone to the bridge
registered, on a good build, are written down too: they set the check's window. Its lane
`till-check.printer-off`: the verdict is "proven but for the printer", and nothing goes back. Three
tills sent back together go one at a time.

**An install at the shell's start.** A till that is never free takes its update when its shell
next starts, before anyone sells on it.

| # | Step | Size |
|---|---|---|
| 1 | A fetched version installs at the start, before the till's window and before any fiscal bridge opens, with the turn asked in 2 seconds, the notice in the till's place, and `installing` acknowledged in 2 seconds more, or the turn given back. The bridges open once that install is made or put off. The ask says that it is made at the start, the one moment the cloud gives a till registered there its turn (row 40). | 1 |

Starts after "The check after an update, and the way back it starts", which changes the same files
of the shell first. Its lane, `till-start.install`: a till kept busy for a whole lane and then
restarted installs before its window opens. How much longer the start is, is written down. Installs
on a till that sells: 0. Bridges open before the install is made or put off: 0.

**The per-machine build goes back.** A till that somebody else installs returns to the version
before by itself, with a standard user's rights.

| # | Step | Size |
|---|---|---|
| 1 | Y's installer keeps X in `previous\` and does not run while the till sells: an action of its own, as the server's installer has one (`packages/server/src/msi.rs`), looks for the shell's named object, made in the machine's global namespace so that an installer that a management tool runs as SYSTEM in session 0 sees it. The hub says on the presence socket whether the till sells, when its answer changes and when the shell connects (`packages/api/src/websocket/desktop.ts`), and the shell holds the object while that word says so, while a fiscal command is in flight, and for 75 seconds after the last one, its own limit for a link that says nothing (`packages/desktop/src-tauri/src/presence.rs`). | 1 |
| 2 | After its look the installer raises an object of its own, global as the shell's and open to the till's user. The shell looks for it every second and acknowledges it at once, before it asks the hub anything, and from then the installer never goes on by itself: it waits for the shell's word, and ends with "try later" when none comes in 140 seconds. The shell asks the hub's second question with no turn, with 50 seconds from its acknowledgement, a credential minted as built (20 seconds, tried twice at most, `enroll.rs`) and the question's own 10 seconds, and the turn's route answers it for such a till as for an install: yes only when the till does not sell and no receipt is open on its devices, the refusal of row 67 from the yes until the till says `started` again or gives the yes back, kept in the rollout's record as an install's yes in a turn is (rows 41 and 78), where the gates of the server's own update count it as a turn held (row 84). The question names itself, and the yes, `installing` and the word that gives the yes back carry that name: the hub acknowledges a word of another question and acts on nothing in it (row 90). On the yes the shell takes the built wait for a command in flight, says `installing` and, on the hub's acknowledgement within 50 seconds, tells the installer to go on, and from the wait's true answer refuses every new command for its devices and answers the hub that the till is updating, until the install ends or is called off; with no yes, no answer, a command that still runs or no acknowledgement, it carries commands again, gives the yes back, keeping that word until the hub has acknowledged it, and tells the installer to end with "try later". Only with no acknowledgement in 5 seconds, from no shell, does the installer go on, as built. | 0.5 |
| 3 | The start guard starts the kept version: a third thing a start may do, beside running an installer again and reporting. A failed check sends the till back by itself, when it is free, by the same step, and under the same conditions as on the per-user build. | 1 |

Starts after "An install at the shell's start". It needs the crash loop as built and the check, and the
blocks that change the shell's updater are built one after the other. It changes the turn's route,
for the second question of a till with no turn, after "The turn" and "The check after an update,
and the way back it starts", which change it first. Its lane, `till-rollback.msi`: a
standard user, a rule against programs from the user's folders, and a build that ends at its start,
installed by a management tool as SYSTEM, from another session than the till's user's. X runs again after the third start, with no question on the screen,
and the seconds it takes are written down. The check's test with a bridge that never registers,
`till-check.broken-bridge`, runs on this build too, and the till is back on X and sells. A sale
pressed after the installer's look is refused from the hub's yes, and the installer closes no port
on an open receipt. With a hub that answers slowly, the installer waits for the shell's word and
never goes on by itself, and with no shell it goes on after 5 seconds; with no acknowledgement of
the shell's `installing`, it ends with "try later".

**macOS goes back.** A Mac till returns to the version before by itself.

| # | Step | Size |
|---|---|---|
| 1 | The update archive is kept as the installer is on Windows. The swap back. The copy for a bundle the user cannot write. A failed check sends the till back by itself, when it is free, by the same step its start guard uses, and under the same conditions as on the per-user build. | 1.5 |

Starts after "The per-machine build goes back", for the start guard's third way, and after "Linux
goes back", which changes the same file first. Its lane,
`till-rollback.macos`: a build that ends at its start. X runs again, and the seconds it takes are
written down. The check's test with a bridge that never registers runs on this build too, and the
till is back on X and sells.

**Linux goes back.** A Linux till returns to the version before by itself.

| # | Step | Size |
|---|---|---|
| 1 | The packages keep the program before in their script, and the start guard starts it. A failed check sends the till back by itself, when it is free, by the same step, and under the same conditions as on the per-user build. | 1 |

Starts after "The per-machine build goes back". Its lane, `till-rollback.linux`: a build that ends
at its start. X runs again, and the seconds it takes are written down. The check's test with a
bridge that never registers runs on this build too, and the till is back on X and sells.

**Versions side by side.** A sale that is open across the server's update is sent once and
answered.

| # | Step | Size |
|---|---|---|
| 1 | The sale page reloads by itself between sales when the build served is not its own, older too, as after a way back. It does not ask the built question, which also counts the printer's port the page holds. It asks two things of itself: no sale is in hand (the cart is empty and nothing is loading), and no fiscal command is in flight through this page's own bridge to its printer. A page that holds a port then asks the hub, as an install asks at its step 4, on a route with its access rule that runs on the process that holds the device: yes only when no receipt is open on the device, and from the yes everything that would print on it is refused, by the refusal of "The turn", until a bridge registers the device again, and for 2 minutes at most. With no yes, or no answer within 10 seconds, a deadline of the page's own since the web client sets none, the page does not reload, and gives back a yes it may have been given. The question names itself, and the yes and the word that gives it back carry that name (row 90). From the yes the page carries no new command through its bridge, answering the hub that the page reloads, and reloads once a command still in flight has ended, within 10 seconds; one that runs longer puts the reload off. A page that puts it off carries commands again and then gives the yes back at once, as a shell does (row 78), keeping that word until the hub has acknowledged it, and the refusal ends with that word. After the reload the page opens the port again, as at any load. | 1 |
| 2 | Three lanes that hold the rules: the sale's calls of the release before against the new API; the new page's sale against the version before's API after a way back; the newest shell against the oldest supported server, and the oldest allowed shell against the newest server. | 1 |

Starts after "The server knows which till sells", which changes the sale page first, and after "The
turn", whose refusal a page that holds a port asks for, and which changes the access rules
(`packages/config/src/access/routes.ts`) and the device's turn (`packages/fiscal/src/device-turn.ts`)
first. Its lane, `skew.old-page-new-api`: a cart open across the server's update. Failed requests of
the sale: 0. Documents booked twice: 0. A command in flight through the page's bridge puts the
reload off, and the reload comes when it has ended. So does a back office receipt that prints on the
device through the page's bridge; after the hub's yes a print on that device is refused before
anything reaches it, and the reload closes no port on an open receipt. Its lane `skew.new-page-old-api`: a cart open across a way
back, paid by the new page against the version before's API. Failed requests of the sale: 0.
Documents booked twice: 0. The page then takes the version before's build between two sales.

All nineteen: 50 units. The five that protect a shop on the switch as built are 12, the six
that build the handover 21.5, and the eight of the tills 16.5.

