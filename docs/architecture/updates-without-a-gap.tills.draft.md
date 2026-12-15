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
  last 10 minutes puts it off seven times, 10 minutes apart, and the eighth attempt installs.
- The shell does not know that a receipt is open. The state has a name (`MidReceipt`), a rule
  (never installed over, whatever the count) and tests, and nothing in production sets it: the
  shell does not read the frames it carries.
- The shell knows nothing of the till's page. The page has no channel to the shell, on purpose
  (`packages/desktop/src-tauri/src/web.rs`). A cart with lines lives in the page's memory only
  (`packages/web/src/modules/invoicing/pos/views/PosTerminalView.vue`), so an install that closes
  the window loses its lines.
- A till with no fiscal device never has a command, so it always reads free.
- Nothing installs at the shell's start: the first 5 minutes belong to the start.
- Right before the installer runs, the shell waits up to 10 seconds for a command in flight. One
  that still runs stops the install, and it is tried again.

**The design.** A till installs when three parties agree that nobody sells on it.

| Who | What it knows | How it is asked |
|---|---|---|
| The shell | A fiscal command in flight, and one in the last 10 minutes. | As built. |
| The hub's fiscal drivers | A receipt that is open on a device this till carries. | The hub looks at its own count when the till asks for the turn. |
| The till's page | A sale in hand: lines in the cart, a sale on its way, a sale whose answer was lost. | The page tells the hub, and the hub looks when the till asks for the turn. |

- **The page tells the hub.** When the cart gets its first line the page says so. It says it again
  every 30 seconds while the sale is in hand, and it says when the sale is done. The hub keeps the
  word for 90 seconds at a time, so a page that dies stops holding its till after 90 seconds.
- **The word names the till.** It names the fiscal device the sale will print on, and the hub knows
  which till carries that device. Behind a shop's server the loopback proxy also stamps every
  request of the page with the till's own token (`packages/desktop/src-tauri/src/proxy.rs`), which
  covers a till without a printer.
- **The shell asks the hub, and the hub answers for all it knows.** The question is the turn of the
  next part. The shell reads no frame, and the printer's socket gets no new message: an open
  receipt stays the drivers' knowledge.
- **`MidReceipt` becomes real.** A turn refused because the till sells is that state. It puts the
  install off, and no count ever forces it.

**The steps of an install.**
1. **Fetch.** The shell downloads Y, verifies it and keeps the way back, while the till works. It
   fetches once: a later attempt verifies the kept bytes again and does not download again. Today
   every attempt downloads again (`packages/desktop/src-tauri/src/install.rs`).
2. **Ask.** When the shell reads the till as free, it asks the hub for the turn.
3. **Say.** With the turn, the shell puts a notice over the till's window: "LGR Desktop updates in
   10 seconds. The till is back in about `TBD (probe: till-update.page-back)` seconds." The notice
   has one button, *Not now*, which puts the install off as a busy till does today.
4. **Ask again.** After the 10 seconds the shell asks the hub to confirm. A sale that began in
   those seconds is seen here, and the notice goes away with nothing installed.
5. **Install.** The built wait for a command in flight, then the installer.

No answer from the hub at step 2 or 4 means no install. A hub from before this design has no turn
to give: the shell then installs under the rules as built.

**At the shell's next start.** A version that is fetched and verified, on a till that did not get
free, installs at the next start of the shell, before the till's window opens: nobody sells on a
page that is not there yet. The shell asks for the turn with a deadline of 2 seconds, shows the
notice where the till's page would be, and installs. With no answer in 2 seconds the shell starts
as always. This changes one built rule: the 5 minutes after a start still hold for looking for
something new, and no longer for installing what is already on the disk.

**What the cashier sees while it waits.** Nothing in the till's page. The shell's page says, as it
does today, that a version waits, and now also why: "waits for a free moment", "waits for its turn:
another till is updating", or "held: the update failed its check on another till".

**How long it may wait.** No count installs over a sale in hand, so a till never loses a sale to
the waiting. A till that has waited a day for a free moment is marked on the Desktops page. After
three days it is listed where a crash loop is listed today, with the advice to restart the shell at
a quiet moment, which installs it.

**What stays as built.** The deferral and its promise. The eighth attempt, which overrides "a
command ran in the last 10 minutes" and nothing else. The 10 second wait before the installer.
Every check of the bytes.

### One till at a time

**As built.** Nothing orders the tills. Each asks on its own clock, every 4 hours from its own
start (`packages/desktop/src-tauri/src/update.rs`). The route that names what to install answers
every till alike (`packages/api/src/controllers/desktop-v1.controller.ts`). "Update all" on the
Desktops page tells every connected till in one loop
(`packages/api/src/controllers/desktop.controller.ts`).

**The design: the hub gives the turn.**

- **The rollout.** For each shop and each version the hub keeps one record: who holds the turn and
  since when, the step the holder is at, which tills passed, which failed and why, and whether a
  printer has answered under Y. Only the shop's home writes it.
- **A till asks when it can install at once**: Y is fetched and verified, and the till is free. A
  till that sells never holds the turn, so it is never in the others' way.
- **The hub says yes when all of this holds:**
  - no other till holds the turn;
  - the rollout of Y is not stopped;
  - this till does not sell (the part before);
  - the server is not itself on trial after its own update;
  - the first till to take Y has its way back kept;
  - for a till with a fiscal device: no till with a device has taken Y yet, or a printer has
    answered under Y somewhere in the shop.
- **The holder says where it is**: `installing`, `started`, then the verdict of its check. It says
  so on the route a till already reports itself on (`PUT /api/desktop/v1/self`).
- **The turn ends with the verdict.**
  - Passed: the hub tells the next till in line at once, with the presence socket's
    `desktop:update` (`packages/api/src/websocket/desktop.ts`), so no till waits for its 4 hour
    clock.
  - Failed, or the till went back: the rollout of Y stops in that shop. Every other till stays on
    X. A newer version starts a new rollout, and an admin can release Y again.
- **The order** is first free, first served. An admin can name the first till. A till below the
  minimum version (FR-14.29) goes before the others, and still alone.

**A till that is switched off.**

| When | What the hub does |
|---|---|
| Before it asked | Nothing. It is not in line. It asks when it is on and free. |
| With the turn, before `installing` | Takes the turn back after 2 minutes without a word, and gives it to the next. |
| After `installing`, before its verdict | Waits. It cannot tell a till that died in its update from one that was switched off, and the first is the fault this order exists for. After 15 minutes of silence the Desktops page says so and offers *Go on without it* and *Stop*. Every other till sells on X meanwhile. The till finishes, or goes back, by itself at its next start. |

**The buttons that exist.** "Update now" and "Update all" keep their place and come under the
order. They start the rollout now instead of at the next check, and "all" no longer reaches every
till at once.

**A shell from before the turn** asks for the manifest and never for a turn. The hub knows such a
shell by the version it names when it asks, and gives it the turn by that request when the turn is
free. While another till holds it, the hub answers
"nothing to install" (204), which that shell understands. The hub counts the till as passed when it
reports Y and stays connected for 5 minutes. On such a shell a pressed Install during another
till's turn is withdrawn with `no_update_offered` (`docs/architecture/desktop.md`), and it is
pressed again.

**A till that somebody else installs** (the per-machine build) is not the hub's to order. The hub
shows it in the rollout as it reports itself, and a failure it reports stops the turn for the
others. Whoever manages such tills is told to install them in waves.

### The check after an update

**As built.** One gate: the shell's own page has rendered (`shell_ready`,
`packages/desktop/src-tauri/src/main.rs`). Three starts in a row without it are a crash loop. With
it, Y is proven: the trial ends, and Y's installer replaces X's as the kept way back. The gate says
nothing of the till's page, the bridge or the printer. Apart from that, the hub can ask a fiscal
device for its status without printing (`packages/fiscal/src/device-reach.ts`), and for one driver
it does so after every registration of a bridge (`packages/api/src/websocket/fiscal-bridge.ts`).

**The design: the trial has two steps.**
1. **It starts**, as built.
2. **It works.** From `shell_ready`, for a window of 3 minutes (to be set from
   `TBD (probe: till-start.bridge-back)`), the shell checks three things. Each gets one of three
   answers: *passed*, *failed*, or *not made* with its reason.

| Check | Passed | Not made, and why | Failed |
|---|---|---|---|
| The till's page is served | The shell's own request along the window's path (through the loopback proxy, for a shop's server) gets the app's page and the API's health. Where the till's window is open, its page has finished loading. | `server_away`: the server does not answer the shell's direct call either. `server_changed`: the server's build is not the one in the snapshot. | The server answers the direct call, and the page does not come through for the whole window. |
| The bridge is registered | Every device that was registered under X is registered again. | `no_device`: none is assigned to this till. `no_port`: the device has no port. `held_elsewhere`: another holder has it. `not_before`: it was not registered under X either. `port_gone`: the machine no longer shows the port. | The port is there, the hub answers, and the bridge does not register for the whole window. |
| The printer answers | The hub's status read after the registration is carried and answered. | The bridge check was not made. `silent_before`: the device was silent under X too. | The device answered under X in the last hour, its port is open, and it is silent under Y for the whole window. |

- **The snapshot** is what tells a check that cannot be made from one that failed. Right before the
  installer starts, the shell writes down what was true under X: the server's build, whether the
  till's window was open, each device's link and when it last answered. *Failed* always means: it
  worked under X minutes ago, and under Y it does not.
- **The shell judges all three itself.** It still reads no frame: it sees that a command was
  carried and that its answer came (`packages/desktop/src-tauri/src/bridge.rs`). The hub's part is
  to ask every device for its status after every registration, for every driver.
- **The verdicts.**
  - *Proven*: every check passed, or was not made for a reason that will not change (`no_device`,
    `no_port`). The trial ends, Y's installer becomes the way back, and the turn passes on.
  - *Back*: a check failed. The till goes back (the next part), Y is refused on it as after a crash
    loop, and the shop's rollout stops.
  - *Proven but for the printer*: the printer's check was not made because the printer is off or
    unplugged. The till keeps X's installer. The turn passes on to tills without a fiscal device
    only. The first command the printer answers under Y ends the trial. If instead its first three
    commands fail with the port open, the till goes back.
- **The verdict travels** as `updateCheck` on `PUT /api/desktop/v1/self`, kept until the hub has
  acknowledged it, as `updateRecovery` is today. The Desktops page shows each check and its reason
  for each till.
- ⚠ **The trial ends at the verdict, not at `shell_ready`.** This changes a built rule: X's
  installer must outlive `shell_ready`, or a failed check has nothing to go back with. The count of
  starts without the shell's page still ends at `shell_ready`.

### The way back, build by build

**Rules for every build.**
- A till goes back to its own last proven version and to nothing else. A hub can ask a till to go
  back. It cannot say to what.
- What is put back is verified again, exactly as an update is.
- Y is then refused on that till until a newer version appears, as built.
- The way back never needs the internet: X is on the till's disk, and where it is not, the shop's
  server has the release before.
- **Who starts it:** the start guard after a crash loop (as built); the check after a failed
  verdict; a person at the till, on the shell's page ("Go back to X"); an admin on the Desktops
  page, whose ask the hub passes on the presence socket. The last two exist while X is kept: until
  the next update replaces it. Nothing starts a way back by itself once the verdict is *proven*.
- A way back that starts while the shell runs waits for a free till as an install does, and shows
  the same notice. It asks for no turn.
- The shell's own files stay readable by the version before: a release adds fields and renames
  none, the rule `update-state.json` follows today (`packages/desktop/src-tauri/src/update.rs`).

| Build | Today | Where X is kept | The right it needs, and who gives it | The cashier loses |
|---|---|---|---|---|
| Windows, per user (NSIS) | Goes back after a crash loop: X's kept installer is verified and run silently, closes the shell, installs over Y and starts X (`packages/desktop/src-tauri/src/rollback.rs`). | X's installer and its signature, in the shell's own folder. | None: it is the user's own folder. | `TBD (probe: till-rollback.nsis)` seconds |
| Windows, per machine (MSI) | Reports only. The shell cannot write the program folder, never asks to raise its rights on a till where nobody would answer, and no service does it in its place (`packages/desktop/src-tauri/src/update.rs`). | X's program files, in `previous\` inside the install folder. | None at the moment of going back. The right is given once, by whoever installs Y with an administrator's rights: Y's installer keeps X instead of removing it. | `TBD (probe: till-rollback.msi)` seconds: a program starts, no installer runs |
| macOS, a bundle the user can write | Installs itself. A crash loop only reports, because there is no installer to run again (`packages/desktop/src-tauri/src/update.rs`). | X's update archive and its signature, in the shell's own folder, as on Windows. | Writing the bundle's folder. This user has it: it is what makes this the build that installs itself. | `TBD (probe: till-rollback.macos)` seconds |
| macOS, a bundle the user cannot write | Reports only (`packages/desktop/src-tauri/src/update.rs`). | A copy of X's bundle, made by the shell in the user's own folder when X is proven. | None: the platform runs a signed and notarised app from a user's folder. | `TBD (probe: till-rollback.macos)` seconds |
| Linux (`deb`, `rpm`) | Reports only. Root installs the package, and the hub offers no manifest (`docs/architecture/desktop.md`). | X's program, in `previous/` under the package's own folder. | None at the moment of going back. Root gives it once: Y's package keeps X in its script before the install. | `TBD (probe: till-rollback.linux)` seconds |

**Windows, per user.** The way back as built gains two starters, the check and a person, and one
source: the shop's server serves the files of the release before as well. Today it keeps them and
serves only the current release (`packages/services/src/biz/desktop/release-cache.ts`,
`packages/server/src/desktop_releases.rs`), so a till that was installed by hand cannot fetch its
way back with the internet down.

**Windows, per machine: two versions on the machine, as on the server.**
- Y's installer, in the hands of whoever manages the machine, keeps X's program files in
  `previous\` and installs Y beside them.
- Going back is Y's start guard starting `previous\` and ending. The choice is one line in the
  user's `update-state.json`, so every later start passes through Y's guard straight to X, until a
  newer build is installed. No file under the program folder is written.
- `previous\` is one version deep. It is used only when it is the version this till has proven and
  its publisher's signature holds.
- **The installer waits for a free till too.** The shell holds a named system object while a sale
  is in hand or a command is in flight. Y's installer looks for it before it changes anything and
  ends with "try later", and the manager's tool tries again. Nothing gives such a till that rule
  today.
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
only for a page that stayed open across the server's update.
- **As built** (`packages/web/src/stale.ts`): the page carries its build's id, and the server sends
  its own on every answer. When they differ, the next move to another page loads the new build. A
  tab that holds work (a form with edits, a sale in hand) is not reloaded: the app offers the
  reload and never forces it. A part of a page whose file a deploy took is loaded anew once per
  build, only while the server answers and the tab holds no work.
- So a cart stays on the screen through the server's update, and its sale is sent by the page of
  the build before to the API of the new one.
- **Asked of the API: a server release answers the page of the release before it.** What the page
  sends and reads changes over two releases, as the database does: first both shapes are taken,
  then the old one goes. One release back, and no further.
- **Asked of the page: the till's page takes the new build by itself, between sales.** A till can
  stay on the one sale page for days and never move to another, so the built rule never fires
  there. When a newer build is served and no sale is in hand, the sale page reloads at the next
  quiet moment: right after a sale is done, or after 2 minutes with an empty cart. Never under an
  open receipt: it asks the same question the built reload asks (`registerUnsavedCheck`,
  `packages/web/src/modules/invoicing/pos/views/PosTerminalView.vue`).
- Together the two keep a sale within one release: a sale in hand lasts minutes, and the server
  does not take two releases in that time.
- A form left open across two releases is not promised. Its save can be refused, and the app has
  offered the reload since the first.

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
  (`packages/services/src/biz/desktop/release-cache.ts`), so it never asks for a version it cannot
  serve.

### The till's gap today

The per-user Windows build, step by step (`packages/desktop/src-tauri/src/install.rs`,
`packages/desktop/src-tauri/src/main.rs`, `packages/desktop/src-tauri/tauri.conf.json`).

| # | Step | The cashier |
|---|---|---|
| 1 | The shell reads the till as free, or it is the eighth attempt. | works |
| 2 | The manifest, the download, the checks of the bytes, the way back kept: `TBD (probe: till-update.fetch)` seconds. | works; a sale can begin |
| 3 | The wait for a fiscal command in flight, at most 10 seconds. | works |
| 4 | The installer starts and the shell ends. Both windows close, the cart in the page's memory is gone, the printer's port closes, the bridge and presence drop. | **the gap begins** |
| 5 | The installer runs with a progress bar and no question, then starts the shell. | waits |
| 6 | The shell starts: the start guard, the tray, then the till's window, by itself only where "open on launch" is set. Presence and the bridge come back: the assignment, the port, the registration. | waits, or opens the till by hand |
| 7 | The till's page loads from the server. | **the gap ends** when the page is there and the bridge is registered |

| Measured | Value |
|---|---|
| Window gone to window back | `TBD (probe: till-update.window-back)` |
| Window gone to the till's page usable | `TBD (probe: till-update.page-back)` |
| Window gone to the bridge registered | `TBD (probe: till-update.bridge-back)` |
| The cashier signs in again | `TBD (probe: till-update.signed-in)` |

**What a cashier can lose today:** those seconds, and the lines of a cart. The eighth attempt can
land on a cart, and on a till with no fiscal device nothing sees a sale at all. Never a fiscal
command in flight.

**With the design:** the same seconds, on one till, at a moment when the shell, the hub and the
page agree that nobody sells there, said 10 seconds before. Every other till sells on.

### What can go wrong: the tills

| Fault | Where it is caught | What the shop sees | How it goes back |
|---|---|---|---|
| Y does not start: it ends before the shell's page. | The start guard, at the third start in a row. | That till is dark for three starts. The Desktops page says "Rolled back from Y to X". No other till takes Y. | By itself, by its build's way back. |
| Y starts, and the till's page does not come through it. | The check, "the till's page is served". | The till shows that the server cannot be reached, while the others sell. After the window, the notice. | By itself: the till is free. The rollout stops. |
| Y starts, and the bridge does not register or the printer is silent. | The check, against the snapshot. | The till's page shows the printer as not connected. After the window, the notice. | By itself, when the till is free. The rollout stops. |
| The printer is off, so its check cannot be made. | The check: *not made*, `silent_before` or `port_gone`. | The Desktops page says "proven but for the printer". The other tills with a printer wait. | Nothing to go back from. The first answered command ends the trial, and three failed ones send the till back. |
| A sale begins in the seconds before the install. | The second question after the notice, and the shell's wait for a command in flight. | The notice for 10 seconds, with *Not now*. | Nothing was installed. |
| The page's word "a sale is in hand" does not reach the hub: a frozen page, or a page from before this design. | The drivers' count of open receipts, the shell's command in flight, the notice. | At worst the lines of one cart on one till, as today. | The sale itself is booked once or not at all: a sale's request carries a key (`.claude/rules/fiscal/devices.md`). |
| The till with the turn is switched off during its install. | The hub: no word after `installing`. | After 15 minutes the Desktops page says so, with *Go on without it* and *Stop*. The others sell on X. | The till finishes, or goes back, at its next start. |
| The installer does not take: the shell that starts is still X. | The shell at its next start. Three in a row withdraw the install (`packages/desktop/src-tauri/src/update.rs`). | The shell's page says why. The turn passes on, and the till is listed. | Nothing to go back from. |
| The server is away, or updating itself, when a till wants to install. | The turn: no answer, or no. | Nothing. | Nothing was installed. The till asks again. |
| X's installer could not be kept, or fails its checks when it is needed. | When Y is fetched (`no_rollback_kept`), and at the way back (`kept_installer_invalid`). | The Desktops page says "No rollback kept for Y" before anything goes wrong. Such a till is never the first to take Y. | A person reinstalls X from the shop's server, which serves the release before with the internet down. |
| The way back does not take: the refused build starts again. | The start guard, once (`rollback_failed`). | "Crash loop on Y: reinstall needed". | A person reinstalls X, as above. |
| Tills that somebody else installs get Y all at once. | Not by the hub: it sees only what they report. | Several tills can fail together. | Each goes back by itself from `previous\`. Y's installer does not run on a till that sells. |
| Two tills ask at the same instant. | The hub: the turn is one write that one till wins. | One waits. | Nothing to go back from. |
| A hub asks tills to go back without a reason. | The shell: only to its own proven version, once per version, never below the minimum version. | Tills run the version of the day before. | They take the next version offered. |
| A new shell meets a server from before the turn. | The shell: there is no turn to ask for. | Nothing. | It installs under the rules as built. |
| The till's page is behind the API. | The sale page reloads between sales, so a sale is at most one release behind, and the API answers one release back. | A reload between two sales. | Nothing to go back from. |

### Decisions: the tills

| # | Decision | Does it change a built rule, and why |
|---|---|---|
| T1 | The hub orders the tills of a shop. A till installs with the turn and not without it. | Yes: every till decided alone. One at a time needs one party that sees them all, and offline that is the shop's server. |
| T2 | A till asks for the turn only when it can install at once. | No. |
| T3 | "Nobody sells" is three facts from three parties: a command in flight (the shell), an open receipt (the hub's drivers), a sale in hand (the page, through the hub). | No: it makes `MidReceipt` real, as its rule foresaw. |
| T4 | The deferral, its promise and the eighth attempt stay as built. | No. |
| T5 | A version already fetched may install at the shell's start, before the till's window opens. | Yes: the 5 minutes after a start held installs back too. They exist so that the start has the machine, and a start that shows the notice in the till's place has it. |
| T6 | The trial ends at the check's verdict, not at `shell_ready`. | Yes: a check that asks for the page, the bridge and the printer needs X's installer until it has answered. |
| T7 | A failed check sends the till back by itself, once per version, and stops the shop's rollout. | No: it is the crash loop's rule, for a second kind of failure. |
| T8 | Until a printer has answered under Y in the shop, one till with a fiscal device has taken Y and no second one. | No. |
| T9 | A till that goes silent during its update holds the rollout until it speaks or a person rules. | No. |
| T10 | A way back goes to the till's own proven version, verified again. A hub can ask for it and never name the version. | No: "no downgrade" holds for every offer, and going back is the recovery the built rules already name. |
| T11 | No raised rights and no service. A build that somebody else installs goes back to a second version that their own install kept. | No: it keeps the settled decision. |
| T12 | A server release answers the page of the release before it, and the sale page reloads by itself between sales. | No. |
| T13 | The protocol between shell and hub only grows. A till ahead of its server stays as it is. | No. |
| T14 | The first till of a rollout has its way back kept. | No. |

### The blocks that build it: the tills

Size 1 is one change of reviewable size: about 350 added lines with its tests. Each lane runs in
the harness beside the gap probe, and its numbers tick the block's checklist line.

**Tills 1. The server knows which till sells.** The hub can answer, for one till, whether a receipt
is open on its devices or a sale is in hand in its page.

| Step | Size |
|---|---|
| The sale page says when a sale is in hand and when it is done. The hub keeps the word for 90 seconds, by fiscal device and by the till's token. The route has its access rule. | 1 |
| One answer on the hub, "does this till sell": the page's word, and the drivers' count of open receipts on the devices the till carries. | 0.5 |

Starts after: nothing. Lane `till-turn.sale-in-hand`: a cart stays open on a till through a whole
rollout. Installs on a till that sells: 0.

**Tills 2. The turn.** The tills of a shop install one at a time, and never on a till that sells.

| Step | Size |
|---|---|
| The rollout's record on the shop's home, with what replicates declared. The turn's route: ask, confirm, the holder's steps. The manifest route orders a shell from before the turn. The turn taken back, the stop, the first till with its way back kept. | 1.5 |
| The shell: fetch once and keep; ask, the notice with *Not now*, ask again, install. "Waits for its turn" is neither a deferral nor a failure. A `desktop:update` from the hub starts the check now. | 1 |
| The Desktops page: the shop's rollout, the first till named, *Go on without it*, *Stop*, *Release again*. "Update now" and "Update all" under the order. | 1 |

Starts after: Tills 1. Lane `till-turn.two-tills`: two tills and one release, with the probe asking
both tills' pages every 250 ms. The longest stretch with no till that sells: 0 seconds. Tills
without a page at the same instant: never 2.

**Tills 3. The check after an update, and the way back it starts.** A version that starts and does
not work goes back on the first till and reaches no second one.

| Step | Size |
|---|---|
| The snapshot before the installer. The three checks and their answers. The verdicts. The trial ends at the verdict, and X's installer is kept until then. | 1 |
| The hub asks every device for its status after every registration, for every driver. `updateCheck` on the report route, acknowledged. The Desktops page shows it, and the verdict moves the rollout. | 1 |
| A failed verdict sends the per-user Windows build back when the till is free. "Go back to X" on the shell's page and from the Desktops page. | 1 |
| The shop's server serves the files of the release before. | 0.5 |

Starts after: Tills 2. Lane `till-check.broken-bridge`: a build whose bridge cannot register. The
first till is back on X in `TBD (probe: till-rollback.nsis)` seconds, the second never takes the
build, and the tills lost at once are 1. Lane `till-check.printer-off`: the verdict is "proven but
for the printer", and nothing goes back.

**Tills 4. An install at the shell's start.** A till that is never free takes its update when its
shell next starts, before anyone sells on it.

| Step | Size |
|---|---|
| A fetched version installs at the start, before the till's window, with the turn asked in 2 seconds and the notice in the till's place. | 1 |

Starts after: Tills 2. Lane `till-start.install`: a till kept busy for a whole lane and then
restarted installs before its window opens. The start is longer by
`TBD (probe: till-start.install)` seconds. Installs on a till that sells: 0.

**Tills 5. The per-machine build goes back.** A till that somebody else installs returns to the
version before by itself, with a standard user's rights.

| Step | Size |
|---|---|
| Y's installer keeps X in `previous\` and does not run while the till sells, by an action of its own, as the server's installer has one (`packages/server/src/msi.rs`). | 1 |
| The start guard starts the kept version: a third thing a start may do, beside running an installer again and reporting. | 1 |

Starts after: nothing. It needs only the crash loop as built. Lane `till-rollback.msi`: a standard
user, a rule against programs from the user's folders, and a build that ends at its start,
installed by an administrator. X runs again after the third start, in
`TBD (probe: till-rollback.msi)` seconds, with no question on the screen.

**Tills 6. macOS goes back.**

| Step | Size |
|---|---|
| The update archive is kept as the installer is on Windows. The swap back. The copy for a bundle the user cannot write. | 1.5 |

Starts after: Tills 5, for the start guard's third way. Lane `till-rollback.macos`: a build that
ends at its start. X runs again in `TBD (probe: till-rollback.macos)` seconds.

**Tills 7. Linux goes back.**

| Step | Size |
|---|---|
| The packages keep the program before in their script, and the start guard starts it. | 1 |

Starts after: Tills 5. Lane `till-rollback.linux`: a build that ends at its start. X runs again in
`TBD (probe: till-rollback.linux)` seconds.

**Tills 8. Versions side by side.** A sale that is open across the server's update is sent once and
answered.

| Step | Size |
|---|---|
| The sale page reloads by itself between sales when a newer build is served. | 0.5 |
| Two lanes that hold the rules: the sale's calls of the release before against the new API; the newest shell against the oldest supported server, and the oldest allowed shell against the newest server. | 1 |

Starts after: its first step after nothing; its lanes after the block that gives the server its
update without a gap. Lane `skew.old-page-new-api`: a cart open across the server's update. Failed
requests of the sale: 0. Documents booked twice: 0.

| Block | Size | Starts after | When |
|---|---|---|---|
| Tills 1. The server knows which till sells | 1.5 | nothing | before the first shop trades on its own server |
| Tills 2. The turn | 3.5 | Tills 1 | before the first shop |
| Tills 3. The check, and the way back it starts | 3.5 | Tills 2 | before the first shop |
| Tills 4. An install at the shell's start | 1 | Tills 2 | after the first shop |
| Tills 5. The per-machine build goes back | 2 | nothing | when a shop runs that build |
| Tills 6. macOS goes back | 1.5 | Tills 5 | when a shop runs that build |
| Tills 7. Linux goes back | 1 | Tills 5 | when a shop runs that build |
| Tills 8. Versions side by side | 1.5 | the server's block | before the second server release reaches a shop |
| **All** | **15.5** | | |
