---
paths:
  - "packages/server/src/{updates,helper,install,night_restart}.rs"
  - "packages/server/src/switch_asks.rs"
  - "packages/server/src/helper/**"
  - "packages/server/src/restart_that_follows.rs"
  - "packages/server/release.json"
  - "packages/tests/src/unit/supervisor-api-talk.test.ts"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: A switch by a handover or by a restart

Part of [`nodes.md`](../nodes.md), the rule of its area: how the helper chooses the kind of a switch, the two gates and the wake (FR-20.137, B53), the switch by a handover (FR-20.138), its way back (FR-20.140), and the restart that follows (FR-20.146, B54)
Why each one exists: [`docs/history/nodes.md`](../../../docs/history/nodes.md), "The kind of a switch, and a gate for each".

- ⚠ **A handover is chosen only under a supervisor whose status says `restartThatFollows: true`** (`updates.rs#RESTART_THAT_FOLLOWS`,
  asked by `helper.rs#choose`, first and at every look). Without that restart the version is never confirmed, and no newer one
  installs. Every supervisor says it since FR-20.146. 0.1.17 and 0.1.18 do not: a restart there.
- ⚠ **Without the word nothing is written and nothing is new**: one gate, the wake at it, `update-gate`'s answer and the update
  state's bytes as they were. A new question of a gate, or a new field of the state, stands behind the word too.
- ⚠ **`gate` in the supervisor's answer is the restart's for good**, and the handover's is `handover`: a helper from before it reads
  `gate` and restarts at it. Never put the two into one.
- ⚠ **A kind is asked its own gate and no other** (`helper.rs#gate_of_its_kind`, `updates.rs#wake_gate`): a version chosen for a restart and
  switched at the handover's gate would restart the server under an open till.
- ⚠ **Memory is the last question of the handover's gate.** Refused for it, the version is written as a restart: a refusal said before
  the other answers would turn a version into a restart because a till was printing.
- ⚠ **A backup at work shuts both gates** (`backupsInWorkSecs`, FR-20.150), and never the one taken before an update: the helper
  waits for that one, so counted it would shut the gate on itself each time. `lgr-server backup now` says that a person asked (`byHand`).
  A new path that takes a backup or restores one goes through `runBackupForOrg` or `asABackup`, and gets its `/work` name into
  `install.rs#BACKUPS`: in one of the two alone, it is tried again at each look, or waits an hour after it ended.
- ⚠ **Nothing holds an update for good**: what began before the window before did is left out, by one measure
  (`night_restart.rs#held_a_window`), in both gates and in the drain (`handover.rs#Past`). A gate that waits for a new kind of work takes
  that work's age from the API, never a count alone, and the drain leaves out what the gate does, or each try is called off.
- ⚠ **What puts a version back asks no gate** (`go_back`, `back_with`), and is made at once where the version that failed answers nothing.
  While that one still answers, a backup at work delays it: each try of the handover in reverse is called off by it, an old one too
  (`handover.rs#Past::of`), about a minute and a half in all, and the restart after them waits up to 5 minutes (`World::quiet`) for one a person started.
- **`update apply` waits for a backup**, half an hour at most (`helper.rs#wait_for_the_backups`), or not at all with `--no-wait`. ⚠ A look
  with no answer is None, never "no backup": it is asked again, then said.
- ⚠ **A backup that hangs anew each day is never a window old** (#1883): after two nights that one held (`Deferrals::by_backup`), one is
  waited for half an hour at most, in the gates and in the drain (`past_a_backup`, one rule for both). ⚠ The nights are over once a backup ended by
  itself, once the version was made, and at an open gate with none at work (`forget_the_nights`), or a healthy long one is cut.
- ⚠ **No update without the backup before it, and that one always answers** (`backupBeforeUpdate`, 110 minutes, under the helper's two hours).
  A failure by the words `FOLDER_SILENT` ends the night for that version (`updates.rs#over_the_folder`): each try is a download.
- ⚠ **A try called off counts its window** (`updates.rs#called_off`): the gate was open at every look, so nothing else would tell anyone.
  It knows such an attempt by `install::NOT_HANDED_OVER`: say it with that word.
- ⚠ **A restart, once written, stays the version's kind.** The supervisor wakes for that gate alone, so a kind that changed at each
  look would wake for one gate and ask the other.
- ⚠ **`UpdateState.preparing` holds no list of words** (`handover: bool`): a word an older helper does not know makes the whole state
  unreadable to it, and that helper is the one that goes back.
- ⚠ **`oldestSupervisor` and `oldestApi` are set by hand** (`packages/server/release.json`), each raised only by a change that an older one
  does not understand. `unit/supervisor-api-talk.test.ts` fails when what the two say to each other changes, and says what to ask.
  Too new costs a restart; too old, a handover that fails in a shop.

The switch itself (`helper/by_handover.rs`; what the supervisor is asked, `switch_asks.rs`):

- ⚠ **Who serves decides, never the answer** (`by_handover.rs#judge`), and never while the status's `handover` is at work: the API
  before may print for longer than the helper waits for its answer. A mark taken back then stands under a new version that serves a
  moment later, and the next start of the service brings the old one back.
- ⚠ **`preparing` stands beside the attempt's mark, `switched` once the service names the version.** A mark with `preparing` not
  `switched` is a run that ended in between: `turn` settles it BEFORE `reconcile`, which would stop the service to point it.
- ⚠ **The pipe's two requests name no version.** The service's account may write to the pipe; only the helper writes the state.
- ⚠ **The last gate, asked while the standby runs, does not hear "too little memory"**: the second API it asks room for is there.
- **What was at work is no failed try** (`tries`): a shop with a long backup would lose its handovers to a restart in three hours.
- ⚠ **`Health.version` is the API's (`apiVersion`)**, and a version is never confirmed while `handed_over` (the supervisor is the one
  before's): its own supervisor has not started yet. It is watched on, past the clean minutes and the deadline (row 80).
- ⚠ **Past the clean minutes the supervisor watches alone** (`ApiWatch::judge`, `watches_alone`), and the mark wakes no run
  (`updates.rs#left_to_the_supervisor`) until `apiWatch.failed` says why. The helper leaves only a supervisor whose status has that key.
- Each try takes a backup of its own, since the shop has sold since the last; the prepared version stays on disk (`UpdateState::keep`).

- ⚠ **The supervisor's verdict is for good, so what is not the version's makes none** (`supervisor.rs#ApiWatch`): it looks before it
  judges, a gap of more than 15 s between two looks counts as 15 (Windows counts a sleep), and a second not served
  costs ten of the clean run instead of all of it. ⚠ Never count a gap as none: a supervisor that seldom runs would judge nothing.
  One look alone with no answer in its 2 s costs its own time (`Look::Silent`), and the status's ask that met the same hang is not
  a second one. The helper's `Watch` has the same rule of a gap. Every reader takes the time from `now()`, never from `base`: an exit found on
  waking, timed by another clock, would hide a dead API for as long as the machine slept.
- ⚠ **While the supervisor judges (`apiWatch.failed` is a key), the helper adds no count of its own** (`helper.rs#Judged`): the
  API's `uptimeSecs` is the API's clock. Only a supervisor that says nothing for twenty minutes is failed by the helper.
- ⚠ **A mark that stands after `settle_the_mark` ends the run** (`turn`): `reconcile` would stop the service under open tills for the
  version just called off. `updates.rs#handover_wake_due` wakes the next run, and also when the way back's pointer was not moved.
- ⚠ **A version that served and was left without a failure is named in `servedAndLeft`** and its marked steps are applied again
  (`migration_hold.rs#decide_after`): they are finished once it says that it serves, and the version before writes on after that.
  Only the supervisor's word that it was never told to serve keeps it off.
- ⚠ **A marked step left unfinished is taken from its last run, of a named version too** (`runner.ts#planBeside`): the run in the
  hold would else be whole, with every till waiting.
- ⚠ **`errorAnswers` is of so many answers, with the API's exits beside it** (`ingress.rs#ErrorAnswers`): never an hour against an
  hour (the one before is a closed shop's), never a 503, never a zero of nothing, never what a version gone back from answered,
  never an upload its own client broke off.
- **A supervisor that answers and has started no API yet is waited for, never stopped**, when it is the version before's own.

The way back (`by_handover.rs#back`, FR-20.140):

- ⚠ **The failure is saved before it is asked for.** The supervisor starts the version before only when the state names it with
  nothing attempted, and another version's API serves (`UpdateState::went_back_from`): its word, not the pipe's.
- ⚠ **Only under the version before's own supervisor.** Under the new version's, handing back would leave the old API under a
  supervisor nobody watches: a restart there.
- ⚠ **An API that does not run, or answers nothing, is no reason to refuse a way back**, though it is one for an update.
- ⚠ **A person's yes is to the way that was said** (row 56, `back_over_with`, `by_handover.rs#asked_back`): one by a handover that is not
  made puts the attempt back whole (`GoingBack.over`), and a restart is asked for anew. `turn` settles that mark BEFORE `reconcile`,
  which would make it by a stop. The mark names the version before with nothing attempted: the supervisor hands back only then.
- ⚠ **A restart is offered by a list** (`helper.rs#restart_offered`): something at work, and the version before proven at the last try.
  A new kind of work (`countWork`) is offered none until it is on it. The yes writes `GoingBack.by_restart`: watched, and returned from once.
- ⚠ **A return to a version that was not confirmed is no attempt** (`Returned.unconfirmed`, `return_unconfirmed`): a failed attempt goes
  to the version known good, which has just not run. While it stands `current` is not `last_known_good` and nothing is attempted, so
  ask it wherever "no attempt" is read as "known good" (`plan`, `keep`, `migration_hold.rs#left_behind`).
- A standby that was called off is still ending for a moment, and an ask made then is refused with "stands by already".
- ⚠ **Only a run, a task or a request is ever passed over in a drain** (row 60, `handover.rs#Past`), by when it began, and the stop's
  own look is told the same. Never a receipt or a move, and nothing at all by a time that is not past (a clock set back).

The restart that follows (FR-20.146: when, `restart_that_follows.rs`; made, `helper/follows.rs`):

- ⚠ **What waits for it is healthy, so nothing stops it but the one path**: the restart's gate, a backup, the state as it was, the
  gate again, a supervisor that still calls the version clean, and the service naming the version that serves. Without the last
  the start brings the version before back.
- ⚠ **`ensure_serving` restarts nothing here**: it goes by `apiVersion`, which is the state's already. Only a service that a refused
  restart left stopped (Windows) is started through it.
- ⚠ **The restart confirms nothing and writes no mark.** The attempt's mark stands since the handover, so any start, a power cut's
  too, is watched whole. A new path that ends the attempt before that start ends the watch with it.
- ⚠ **After `restart()` on Linux the old supervisor still answers "clean"** (`--no-block`): wait until it is no longer handed over, or
  the run ends on its word.
- ⚠ **While it is owed no offer is looked at**, and the gate asks for no desktop app: a newer version cannot come first, and what
  it needs would hold the restart it waits for.
- ⚠ **A try that failed is not made again for half an hour** (`follows.rs#FAILED_FOR`), whatever wakes the run: each is a backup.
- **A window counts whatever shut the gate** (`UPDATE_AUTO=off`, a task, a lost restart), under a name of its own: nothing else says
  that a version stays unconfirmed. ⚠ `UPDATE_AUTO=off` makes no restart by itself, for replaced libraries neither.
- ⚠ **By day the gate says only the clock**, so what kept the night is noted while it is open (`updates.rs#Deferrals::note`), a try that
  failed over a till at another hour, and a till over a look the API did not answer (`By::Silent`). A new reason of a gate names what its
  owner does (`By`), with words in four languages. ⚠ No restart installs an update that waits: `other` has words of its own for it.
- ⚠ **Every stop and restart of the helper goes through `helper.rs#stop_for_switch` and `#restart`**, never `world` itself: they write first
  that a start is owed (`install::StartOwed`, for a day), beside the state and never in it (a run compares the state whole), and turn the
  helper's own restart on: Windows starts nothing else after a helper that was killed.
- ⚠ **A service manager that cannot be asked says nothing of the server**: every look goes through `helper.rs#World::look`, the watch's
  through `#seen`, never `pointer::observe` with a default. "Stopped" there restarts one that serves with no gate, or fails its version.
  `Look::Unknown` (the server silent too) starts nothing. The watch keeps the supervisor's own pid, or an API's exits count twice.
- ⚠ **The night's restart asks the helper, never in place** (`night_restart.rs#Decision::AskTheHelper`), at its own gate, once a night.
- **The supervisor's own way back** (row 72) is marked at first sight and made at the gate. No way back leaves that state yet
  (`by_handover.rs#back` refuses), so it is held by tests alone.
- ⚠ **A process is its id and when it began** (`birth.rs#Process`, FR-20.156), never the id alone: Windows gives an id out again within seconds.
  ⚠ A start that cannot be read is "the same", as before, or a service that hangs would never be ended.
- ⚠ **`SupervisorRun.born` is never put into `started`**: on Linux a supervisor starts anew in its own process, a later run with the same start.
- ⚠ A test tells a new start of the API by the count of its starts, never by another process id: Windows gives an ended
  process's id to the next (#1904).
