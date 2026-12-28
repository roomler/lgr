---
paths:
  - "packages/services/src/biz/desktop/till-turn-back.service.ts"
  - "packages/services/src/biz/desktop/till-turn-left.ts"
  - "packages/services/src/biz/desktop/till-turn-confirm.service.ts"
  - "packages/api/src/controllers/desktop-v1.controller.ts"
  - "packages/api/src/controllers/desktop-rollout.controller.ts"
  - "packages/api/src/websocket/desktop.ts"
  - "packages/web/src/modules/portal/views/settings/TillGoBackDialog.vue"
  - "packages/web/src/modules/portal/views/settings/RolloutBacks.vue"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: A way back that is asked

Part of [`nodes.md`](../nodes.md), the rule of its area; read [`the-turn.md`](the-turn.md) first, whose rules all hold here.
Why each one exists: [`docs/history/nodes.md`](../../../docs/history/nodes.md).

## A way back that is asked (B57 step 3, #1288, FR-20.128)

The wire: [`the-turn-protocol.md`](../../../docs/architecture/the-turn-protocol.md), "A way back that is asked".

- ⚠ **A way back that is asked** (FR-20.128, `till-turn-back.service.ts`, `turn.back`) is given at `asked`, never at `failed`: its
  `no` ENDS it (`endBackTurn`), so the next till goes, and it is taken back after 2 minutes. Only what `due` knows gives one: a
  person's press, an administrator's open ask, or that till's own failed check. Never answer it `runs_version`, `not_offered` or
  `no_turn`: a shell reads those as a hub from before it, and goes back alone.
- ⚠ **What asks for it stops the rollout, once** (`stopForBack`): a press as first heard (`backPresses`), the ask, the failed check.
  ⚠ The write that gives the turn stops nothing, or a press that waits undoes every *Release again*. The turn itself holds the other
  tills back, and `readStop` reads it as a stop: the cloud orders no installs, so nothing else does there.
- ⚠ **A press inside the till's own check marks its turn** (`turn.back.inCheck`, `checkGoesOn`): `failed` in name alone. `give_back`
  returns it to `started`, a check that passes ends it, one that fails takes the mark off. Read as any `failed`, *Not now* left it
  held for ever and every other till at `turn_held`.
- ⚠ **`back_not_made` is said only to a hub whose yes said `notMade`**: an unknown step costs the whole report. What brought that way
  back must not bring the next by itself (`notMade` on the check, the ask ended).
- ⚠ **`back_not_made` is placed by its report, not by the turn's name alone** (`lateNotMade`, #1724): the till's own turn keeps one
  name through several ways back. Late only when numbered below `turn.seq` AND made before `wayBackAt` by the till's clock. Never by
  the number alone, nor an equal one: the shell's counter repeats on a disk that takes nothing and begins again without its file,
  and a word wrongly held late is acknowledged, never said again, and leaves a till that prints nothing.
- ⚠ **A way back not made stays on the record after *Release again*** (`backNotMade.over`: hidden, not unset): the check of that turn,
  passed later, counts only by it, or every till with a device hears `printer_unproven` with no way on.
- ⚠ **A word at a `going_back` that is not sealed is not acknowledged** (but `back` and `started`): the yes may still be undone, and an
  acknowledged word is never said again.
- ⚠ **What a shell says as a reason is never shown raw**: `rollout-back.ts` (`WHY`) has the words, a new code needs its own there.
- ⚠ **An ask ended by a hand** (*Withdraw*, *Release again*) stays on the record until its shell says it dropped it (`undropped`).
- ⚠ **What a report's older version means is written in the report's own write** (`lastPresence.leftVersion`), and taken off by
  `noteLeft`, last: a process that stops between loses no stop. A copy that came late decides nothing, the next report does.
- ⚠ **A till that runs an older version again, with no word**, stops the rollout of the one it left (`noteLeft`): from its row's
  version before this report, or a record that counts it still. Never while it holds a turn past `asked`: that word is owed.
- ⚠ **A `verdict: back` of a turn the hub has ended changes no turn (row 90), and stops the rollout**, heard for the first time
  (`backAfterItsTurn`, by `keepVerdict`): a person went back at a till that was gone on without.
- ⚠ **Its administrator's ask is an Administrator's alone** (`grantOf(user).all`, a reason, audited), and lies on the rollout's record
  of the version the till leaves, written with the stop (`backAsks`). It ends by the till's report of another version
  (`noteLeft`) or its shell's answer, never by an age.
