# `.hive/`: how work on this repository is orchestrated

These files are definitions in the terms of [Hive](https://github.com/roomler/hive), a control plane
for coding agents: which role runs on which tier, how many workers a run may have, which steps a
block of work goes through and where a person decides.

**Hive does not run yet.** Its design says so itself, and says what happens until it does: blocks are
run by a coordinator session with workers in worktrees, in the same shape. So today these files are
the contract a coordinator follows by hand, and the scripts they name are real and run now. When Hive
can launch a workflow, the same files are what it reads. The syntax follows Hive's design sketches
and is not final.

| File | What it defines |
|---|---|
| [`project-draft.toml`](project-draft.toml) | a draft, under a name that Hive does not read. The project: its workspaces, its tracker, the trigger label, the standing rules a person gave |
| [`routes.toml`](routes.toml) | which tier a session gets, by role and by the paths it will touch. The pins are here |
| [`swarms/block-delivery.yaml`](swarms/block-delivery.yaml) | the team for a block of code: coordinator, developers, a reviewer |
| [`swarms/lane-delivery.yaml`](swarms/lane-delivery.yaml) | the team for a field lane: the same, plus a tester who reads the run on the real machines |
| [`workflows/block.yaml`](workflows/block.yaml) | a block of code, from the trigger label to the merged change |
| [`workflows/field-lane.yaml`](workflows/field-lane.yaml) | a field lane, from its checks proven red to a green run on real machines |
| [`workflows/rollout.yaml`](workflows/rollout.yaml) | a rollout at a real site: rehearsal, the person's gates, the day, the watch |

## Level of control

Hive names three levels: **shadow** (it reports what it would have done), **advise** (it shows the
decision and a person or a coordinator applies it) and **enforce**. This repository is at **advise**:

- the ownership check, the ready check and the board are scripts a coordinator runs
  (`bun plan/<plan>/plan.mjs owners|ready|board`). None of them is a required check of CI, so no
  other work in the repository is held up by a plan it is not part of;
- the tier of a worker is set by the coordinator from `routes.toml` when it starts the worker;
- a gate is answered by the standing rule that covers it, or by the person.

## What is never in these files

Real names of machines, addresses, accounts and organisations. Hive keeps those in the installation,
outside every repository (`~/.hive/landscapes/`), and a ticket shows the name a person gave a node.
The plans here do the same: a node is `shop-host`, `cloud-host` or `storage-host`, and the file that
says which machine that is stays on the coordinator's machine.

## Plans that run by these definitions

- [`plan/fr-20/`](../plan/fr-20/README.md): what is left of FR-20, the on-prem server.
