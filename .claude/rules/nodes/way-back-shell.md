---
paths:
  - "packages/desktop/src-tauri/src/way_back.rs"
  - "packages/desktop/src-tauri/src/update.rs"
  - "packages/desktop-ui/src/components/GoBackCard.vue"
  - "packages/desktop-ui/public/unreachable.html"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: A way back that is asked, the shell

Part of [`nodes.md`](../nodes.md), the rule of its area. The turn itself: [`the-turn.md`](the-turn.md). Built:
[`docs/history/nodes.md`](../../../docs/history/nodes.md), FR-20.128, step 3.

- ⚠ **X's installer starts on the hub's yes to the second question, or on a person's second yes where the server gave no
  answer** (`way_back.rs#take_asked_back`). Any answer, a refusal too, voids that yes (`back_answered`). Only `by: person`
  ever goes alone. A new answer of the hub is a wait by default, never a yes.
- ⚠ **`runs_version`, `not_offered`, `no_turn` to a question with `back` mean "this server cannot order it"** (a hub from
  before): a person may go alone, a check's way back waits for a person. `version` = `runs` there, so no old hub reads an
  install in it.
- ⚠ **A second question that went out is asked again, never given back** (`HeldTurn::asks_again`, over a restart too): its
  yes may stand on the hub, where `give_back` ends nothing and the till would be refused for good. So no *Call it off* then.
- ⚠ **Alone, the turn kept goes to `going_back` with the step it had in `alone`**: never a new `HeldStep`, since X may be
  older, and a step it does not know makes it read no state at all (its `seq` too). An installer that did not take puts the
  step back (`TurnState::decide`), and the till sells.
- ⚠ **A turn with `asked_back` brought no version here**: `turn_of`, `proven` and `check_failed` leave it out.
- ⚠ **The administrator's ask is on disk before a report answers it**, and its `id` is taken once: the version is compared
  first (`other_version`), then the `id`. An acknowledgement ends only the very answer it was sent for.
- ⚠ **A person's press ends with the shell it was made in** (`backs_at_start`); an administrator's ask and a check's do not.
- ⚠ **No install begins while a person or an administrator waits for a way back** (`back_waits`): fetching the newer version
  replaces the kept installer of X.
- ⚠ `offered` is the one place that says what the till can go back to (`wayBackTo`, both pages): only the per-user Windows
  build keeps an installer it can run, so elsewhere there is no button.
- ⚠ `unreachable.html` has no IPC: its button opens the question on the shell's own page, and goes nowhere by itself.
