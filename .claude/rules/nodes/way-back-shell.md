---
paths:
  - "packages/desktop/src-tauri/src/way_back.rs"
  - "packages/desktop/src-tauri/src/back_desk.rs"
  - "packages/desktop/src-tauri/src/update.rs"
  - "packages/desktop-ui/src/components/GoBackCard.vue"
  - "packages/desktop-ui/public/unreachable.html"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: A way back that is asked, the shell

Part of [`nodes.md`](../nodes.md), the rule of its area. The turn itself: [`the-turn.md`](the-turn.md). Built:
[`docs/history/nodes.md`](../../../docs/history/nodes.md), FR-20.128, step 3.

- ⚠ **Every decision is in `way_back.rs` (one go) or `back_desk.rs` (tick, press, message, answered report), never in
  `main.rs`**, which calls it once: `back_desk_tests.rs` drives it on doubles of the server, the clock, the disk and the
  installer, with a fault at every step. ⚠ After each step the till sells on Y, or runs X, or its page says why it waits: `fine`.
- ⚠ **X's installer starts on the hub's yes to the second question, or on a person's second yes where the server gave no
  order** (`take_asked_back`), and never for an ask that is open no more: `stands` is looked at after each answer, after the
  notice and before the installer, the last time in the write that keeps the installer's path (`keep_installer_path`).
- ⚠ **A press on the till's own turn is `HeldTurn::pressed`.** With that press gone and no failed check the turn goes back to
  `started` with the word `give_back` (`TurnState::unasked`); a turn left at `failed` would go back by itself later.
- ⚠ **The turn kept is changed where it lies, never written back from a copy** (`TurnState::go_in`): its check's verdict may land
  between the questions. `stale` to a press alone puts it at `started`, not ended (`second_refused`): its verdict is still owed.
- ⚠ **`acted: false` to a `give_back` (or a `started`) of a way back counts as a yes nobody heard** (`word_heard`): `back_not_made`
  follows, which ends a sealed `going_back` and does nothing at any other step.
- ⚠ **The LGR window is closed for a way back by a person's press alone, through its page** (`close_window`): a navigation runs the
  page's `beforeunload`, `destroy` does not and loses a cart. `destroy` only at the second press, after `no_answer`.
- ⚠ **The window's state is set before what waits for it is woken** (`window_is`), or the next question says that it is open.
- ⚠ **A second question that went out is asked again, whoever still asks** (`asks_again`, over a restart too): its yes may
  stand on the hub, where `give_back` ends nothing. A yes nobody asks for any more is answered `back_not_made`, `called_off`.
- ⚠ **`back_not_made`: on disk first, then the printer opens, then the word** (`not_made_at`). Waiting for the hub's
  acknowledgement would leave it selling onto a shut printer when that answer is lost (#1540). The word is made from
  `HeldTurn::not_made`, never kept in `word`: the version before does not know it, and would read no state at all. Only for a
  hub whose yes said `notMade`; else the turn is stuck, and an administrator ends it.
- ⚠ **A way back that was not made is not tried again by itself**: the ask ends as `cannot`, and `stay_on` keeps the failed
  check from asking. A person may press again.
- ⚠ **Alone is for `alone_for` alone**: no answer (no connection, a time-out, 502 to 504), a server that cannot order it, a
  500, a refused credential, or ten minutes of answers that tell nothing (`untold`). Each has its own words. The server is
  asked once more after the second yes, and an answer voids it. A new answer of the hub is a wait by default, never a yes.
- ⚠ **`runs_version`, `not_offered`, `no_turn`, and `own_turn` of Y at `started` or `failed`, to a question with `back`, mean
  "this server cannot order it"** (a hub from before). `version` = `runs` there, so no old hub reads an install in it.
- ⚠ **`sells` is said by its `why`** (`wait_word`): what a person can end comes first. A code with no words of its own fails
  `unit/desktop-go-back-words.test.ts`.
- ⚠ **Alone, the turn kept goes to `going_back` with the step it had in `alone`**: never a new `HeldStep`, for the same reason
  as the word above. An installer that did not take puts the step back (`TurnState::decide`), and the till sells.
- ⚠ **A turn with `asked_back` brought no version here**: `turn_of`, `proven` and `check_failed` leave it out.
- ⚠ **The administrator's ask is on disk before a report answers it**, and its `id` is taken once: the version is compared
  first (`other_version`), then the `id`. An acknowledgement ends only the very answer it was sent for. A withdrawal is answered too.
- ⚠ **`own_turn` at `going_back` of a turn kept here at an earlier step is a yes nobody heard** (`yes_unheard`): the second
  question again at once. Where the till had the yes itself, its own step goes on.
- ⚠ **`back_not_made` rests on `no_installer_runs` alone once an installer began** (`back_spawned`, on disk before the spawn):
  the hub refuses nothing after it. What cannot be read counts as running; never loosen that to open a printer sooner.
- ⚠ **A withdrawal has a place of its own** (`TurnState::withdrawn`): it may come with a new ask, and each is answered by its id.
- ⚠ **From a way back's yes until it is over the hub acknowledges no verdict but `back`**: `heard_check` counts no silence then.
- ⚠ **A person's press ends with the shell it was made in** (`backs_at_start`); an administrator's ask and a check's do not.
- ⚠ **What a full disk must not undo is in `Process`** (a call off, a yes that could not be kept, a page loaded again once).
- ⚠ **No install begins while a way back is asked or in hand** (`back_desk::waits`): fetching the newer version replaces the
  kept installer of X. A check that passes meanwhile does not settle it either.
- ⚠ `offered` is the one place that says what the till can go back to (`wayBackTo`, both pages): only the per-user Windows
  build keeps an installer it can run, so elsewhere there is no button.
- ⚠ `unreachable.html` has no IPC: its button opens the question on the shell's own page, and goes nowhere by itself.
