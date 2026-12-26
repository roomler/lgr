---
paths:
  - "packages/services/src/biz/desktop/till-turn-back.service.ts"
  - "packages/services/src/biz/desktop/till-turn-left.ts"
  - "packages/services/src/biz/desktop/till-turn-confirm.service.ts"
  - "packages/api/src/controllers/desktop-v1.controller.ts"
  - "packages/api/src/controllers/desktop-rollout.controller.ts"
  - "packages/api/src/websocket/desktop.ts"
  - "packages/web/src/modules/portal/views/settings/TillGoBackDialog.vue"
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
- ⚠ **The write that gives it stops the rollout of the version it leaves** (`stopForBack`), and `readStop` reads such a turn as a
  stop: the cloud orders no installs, so nothing else keeps a second till from that version.
- ⚠ **A till that runs an older version again, with no word**, stops the rollout of the one it left (`noteLeft`): from its row's
  version before this report, or a record that counts it still. Never while it holds a turn past `asked`: that word is owed.
- ⚠ **A `verdict: back` of a turn the hub has ended changes no turn (row 90), and stops the rollout**, heard for the first time
  (`backAfterItsTurn`, by `keepVerdict`): a person went back at a till that was gone on without.
- ⚠ **Its administrator's ask is an Administrator's alone** (`grantOf(user).all`, a reason, audited), and lies on the rollout's record
  of the version the till leaves, written with the stop (`backAsks`). It ends by the till's report of another version
  (`noteLeft`) or its shell's answer, never by an age.
