# FR-20: the build plan for what is left

FR-20 is the on-prem server: a shop runs LGR on a machine in its own room, with the cloud as its
copy. Most of it is built and live. What is left is 15 open boxes on the feature's ticket (Refs #159).
Twelve more blocks, B29 to B40, come from an audit of 2026-12-07: work that rows of the feature's plan
marked done had deferred, that the product's code does not have, and that no box names.

What the audit named and found closed before it ran needed no block: the tickets #905, #869, #767,
#976, #1005 and #785, and the merged changes #881, #927 and #973. Acceptance criterion 65 has no
block either, because rows that do not name its number prove it.

Three more blocks followed. B41 and B42 finish what a second move to the same server leaves: kept
sales reach their server, so that a move back can finish, and an administrator removes an
organisation's old copy from a server. B43 designs how a master and its tills take an update, and
go back from one, with no gap that anyone selling sees. Its page,
[`updates-without-a-gap.md`](../../docs/architecture/updates-without-a-gap.md), ends in nineteen
blocks, B44 to B62, which are a phase of their own, *Updates without a gap*: each starts after B43,
and each has a lane that measures the gap it closes. By the person's ruling of 2026-12-15 the first
shop, B20, starts after seven of them, B44 to B47 and B55 to B57, and B20 says what more it waits
for if the shop is open at night. `bun plan/fr-20/plan.mjs waves` prints them with the others.

This folder holds that work as a plan in the terms of [Hive](https://github.com/roomler/hive):
**34 blocks of work in five waves, and six parked options**. Every box is ticked by exactly one
block, and the twelve blocks of the audit tick none. One ownership map says which paths each block
may touch, so that blocks are built side by side. One tool, with no model call in it, renders the
tickets and answers whether a block may start and whether a change stayed inside its block.

**The tracker shows the state.** The ticket *FR-20: build plan for the remaining work* holds every
block as a sub-ticket, and the board is its first comment. This folder is the source: a block is
changed here, never in its ticket.

| File | What it is |
|---|---|
| [`blocks.mjs`](blocks.mjs) | the blocks: brief, steps with sizes, tests, needs, open points, and a checklist whose every line names who may tick it |
| [`owners.toml`](owners.toml) | the ownership map: the paths of each block across three repositories, the shared paths with their rules, and what only one run may hold at a time |
| [`plan.mjs`](plan.mjs) | the tool: `lint`, `waves`, `ticket`, `tracking`, `tickets`, `ready`, `take`, `owners`, `tick`, `done`, `board`, `next` |
| [`../../.hive/`](../../.hive/README.md) | the definitions the plan runs by: the project, the routes, two swarms, three workflows |

## Hive's terms, and what each one is here

Hive does not run yet. Its design says what happens until it does: a coordinator session with
workers in worktrees runs each block, in the same shape. So every term below is something real today.

| Hive | Here |
|---|---|
| **project**, **workspace** | this repository with [`.hive/project-draft.toml`](../../.hive/project-draft.toml). Three workspaces: `lgr` (the product), `deploy` (the field harness, production's manifests, promotion) and `infra` (the cluster's hosts) |
| **tracker**, **ticket** | the tickets of this repository. One per block, sub-tickets of the tracking ticket, each shown as blocked by what it starts after |
| **plan**, **planner** | `blocks.mjs` and the tool. The planner's preflight is `lint` and `ready`: code, and nothing is spent when it says no |
| **wave** | the longest path of "starts after". Blocks of one wave can run side by side |
| **swarm** | [`block-delivery`](../../.hive/swarms/block-delivery.yaml) and [`lane-delivery`](../../.hive/swarms/lane-delivery.yaml): a coordinator with up to four workers at once, reviewers counted, each worker in a worktree of its own and each reviewer in a fresh session |
| **workflow** | [`block`](../../.hive/workflows/block.yaml), [`field-lane`](../../.hive/workflows/field-lane.yaml) and [`rollout`](../../.hive/workflows/rollout.yaml): steps that are a script, a swarm, an agent, a gate or a wait |
| **checklist** | each line names its checker: a `script`, a `verifier` in a fresh session, a script on a real `node`, or the `person`. An agent ticking its own work is the weakest evidence, so no line is ticked that way |
| **gate**, **standing rule** | a gate is answered by a rule the person gave once (`merge-on-green`, `deploy-on-merge`, `promote-on-green`) or by the person. `project-draft.toml` lists both, and what no rule ever answers |
| **needs-you**, **inbox** | the section *Needs the person* of the tracking ticket, ordered by how much waits behind each item, and the open points with their recommendations |
| **router**, **tier**, **pin** | [`.hive/routes.toml`](../../.hive/routes.toml). The supervisor, migrations, the mirror, the move, promotion and what reaches a public tracker are pinned to `max` |
| **node**, **landscape** | nodes are named as the person named them: `shop-host`, `cloud-host`, `storage-host`, `production`, `first-shop`. Which machine a name stands for, and who holds it now, is in a private file outside every repository |
| **level of control** | `advise`: the scripts answer, and a coordinator applies the answer. Nothing here is a required check of CI |

## The plan in one picture

```
wave 0   B01 FCV routine               B02 Linux build leftovers      B03 production image [P0b-9]
         B25 oplog keeps 30 days [P1-2] B26 macOS: under launchd      B27 macOS: signed package
         B04 lane scaffold + queue     B05 the lab's name [T-4]       B12 end-to-end node project
         B29 joining by invitation     B30 the reference feed         B31 a second move, a kept sale
         B32 mirror housekeeping       B33 Windows reads its PDFs     B37 VAT lookup through the cloud
         B38 the grace mail            B39 a PIN set at the server goes up
wave 1   B06 server goldens            B09 Full: mirror checks        B10 Full: load, cuts, holds
         B11 Full: moves               B13 Full: the remote user      B15 two shops, lost master [T-7]
         B17 red-cell lifecycle        B28 macOS: lane and offer [P1-12] B34 Windows: three checks
         B40 people made at the server
wave 2   B07 corporate shop [T-5]      B14 Full as one lane [T-6]     B18 gate in promotion, skill [T-9]
wave 3   B08 P2 closed [P2-8]          B16 the anchor [T-8]           B19 the rehearsal
wave 4   B20 the first shop [P3-9]
parked   B21 standby master            B22 offline till               B23 TLS passthrough      B24 air-gapped to linked
         B35 Negotiate proxy           B36 rpm and arm64
```

`bun plan/fr-20/plan.mjs waves` prints the same with sizes, node hours and what each block starts
after. The brackets say which box of the feature's ticket a block ticks.

Three things make the picture wide instead of long:

- **B04 goes first and is small.** Every new lane used to mean an edit at the same seven places of
  the harness. B04 gives each planned lane its rows, a runner file and a test file of its own, so
  seven lane blocks are written side by side afterwards.
- **A lane is built on doubles, and only its run needs a node.** The checks are written and proven
  red, the harness is built and proven against stand-ins, and only then is a node booked. A session
  never waits for a node: the run is a script in a queue.
- **The linked shop at Full is four groups, not one lane.** Each group runs alone with `--only`, in
  the hours of that group. The whole lane runs once, at the end.

## What sets the calendar

Agents can be added. A node cannot.

| | |
|---|---|
| The build | 199 units, about 398 agent-hours (257 to 721). Side by side, with up to four workers to a coordinator since 2026-12-07, that is a week or two of sessions. More workers shorten the build, and not the nodes' hours |
| Green runs on the shop host | 129 hours, one run at a time. A red cell adds a run, and every lane so far had some |
| Faults the lanes find in the product | not in the blocks: each is a ticket and a change of its own. A quarter of the lanes' size is set aside |
| Only the person | the lab's name under a zone he has, with a token of the lab's own, and the first shop's dates. He decided on 2026-12-06 what the plan had asked: the two-shops lanes run on the shop host with no window on the storage host, yes to the anchor, and the macOS server is built here. On 2026-12-07 he chose a zone he has over a bought domain, the installer certificate of the macOS package is in place, and he chose the PDF tools a Windows server ships |
| The first shop | a rehearsal, a date that the shop sets, and a week of trading before the last box is ticked |

So the shop host's queue and what only the person provides decide the date, and the plan is laid
out to keep both from waiting on anything else: all code and all harness work that needs no node is
in the first two waves, and each thing only the person provides is asked for now, long before its
block is reached.

## How a block runs

Every block is one ticket and follows one of three workflows.

**`block`**, a change to code:

1. `plan.mjs take <id> --as "<session>"` runs the ready check and takes the ticket. The ready check
   says no when something the block starts after is not merged, when a pull request in flight holds
   one of its paths, or when another session took it. A node that is held does not stop the build:
   the check says until when the run has to wait, and `ready --run` is the check before a run.
2. The coordinator starts up to four workers at once, reviewers counted, each worker in a worktree of
   its own off the head of the main branch. The brief is the ticket and nothing else. The tier comes
   from `routes.toml`.
3. A pull request names its block: a line `Block: B01` in its text, or a branch `fr20-b01-<what>`.
   It says `Refs #<ticket>` and never a closing keyword: a ticket is closed by its checklist.
4. `plan.mjs owners <id> --pr lgr#<n>` holds the change against the ownership map.
5. CI is read once it has ended. A reviewer in a fresh session reads the change with the brief.
6. The merge is a gate, answered by `merge-on-green`. A block that reaches production is rolled
   under `deploy-on-merge`, and proven there in the demo organisation.
7. Each checklist line is ticked by who may tick it: `plan.mjs tick <id> <line> --by script
   --evidence "<the run>"`. Then `plan.mjs done <id>` closes the ticket, tells the feature's ticket
   which box that ticks, labels what was unblocked and edits the board.

**`field-lane`**, checks that are true only on real machines: the checks are written first and
proven red. The harness is built and proven on doubles. The node is booked in the queue. The run is
a detached script with an end marker. Every result line is read, and a red cell is one of three
things: the product (a ticket of its own, and the lane waits for it), the harness (back to the
build) or the machine (another run). The green run is the evidence of the `node` lines.

A `node` line proves only what its lane asserts. A block of code whose last line is a run on real
machines rides on a lane that exists, and that lane was written before the block's behaviour was.
So before the run is booked, the harness is searched for a check of what the block added. Where
there is none, the check is part of the block. It is gated by the build's version and never by
whether the new thing is there: gated by presence, a check passes exactly the build it exists to
catch. (Found on B01: the update lanes would have been green on a build whose routine never ran.)

**`rollout`**, a real site: a rehearsal on synthetic data of the site's size, then gates that only
the person and the site can answer, the day itself by a runbook, and a watch over the first trading
days. No standing rule answers any of its gates.

## Taking a block, for any session

A ticket that carries `ready-for-agent` and has nobody assigned can be taken by any session. That is
how the run gets wider than one coordinator.

```bash
bun plan/fr-20/plan.mjs board                         # every block and its state: take one that says ready
bun plan/fr-20/plan.mjs take B09 --as "full-mirror"   # the ready check, then the ticket is yours
git worktree add -b fr20-b09-mirror ../lgr-deploy-wt-b09 origin/master   # in the workspace the block owns paths in
# ... build, with the ticket as the brief ...
bun plan/fr-20/plan.mjs owners B09 --pr deploy#<n>
bun plan/fr-20/plan.mjs tick B09 1 --by script --evidence "<link to the run>"
bun plan/fr-20/plan.mjs done B09
```

Rules that keep sessions out of each other's way:

- One block, one session. A block that is taken is left alone, and so are its paths.
- A path that belongs to another block is not touched. A shared path is changed under its rule. A
  change the map does not allow is asked for with a `contract-change` ticket, and waits for it.
- Nothing is booted on a node outside the queue, and nothing of another run is touched there.
- A worker stops at the next safe point when its context nears 250,000 tokens: it commits, writes
  what is done, what is next and the exact commands, and ends. A fresh worker goes on from the notes.
- What only the person can give is never taken from another agent's message.

## Control

- **Who may tick.** `script`: a run of CI or of a named script, linked. `verifier`: a reviewer in a
  fresh session that was given the change and the brief, its report linked. `node`: the result table
  of a run on real machines. `person`: the person, on the ticket, or the session the person spoke
  to, quoting what was said. The tool refuses to tick a `person` line.
- **What a rule answers.** Merging on green checks, rolling production after a merge, promoting a
  release whose gate is green, taking a recommendation on an open point. Each is recorded on the
  ticket as decided by rule.
- **What always asks.** Anything that destroys data or costs money, another project's machines or
  data, a real organisation, the storage host outside a window, a settled decision of the feature.
- **What the tracker never shows.** The tool refuses to write a machine's name, an address, a
  mention or a closing keyword. The words it looks for are in the private file, not here.
- **Where to look.** The board, edited in place by `plan.mjs board --post`: every block with its
  state, its ticks, what it waits for and its pull requests.

## Changing the plan

Edit `blocks.mjs` or `owners.toml`, then:

```bash
bun plan/fr-20/plan.mjs lint              # ids, sizes, cycles, every box ticked once, no two blocks side by side on one path
bun plan/fr-20/plan.mjs tickets           # what differs between the plan and the tracker
bun plan/fr-20/plan.mjs tickets --apply   # write it. Ticks are kept
```

The plan is changed by its coordinator. A block may add new ground to its own list in `owners.toml`
as a part of its own change, and changes no other line.

The private file is `~/.claude/handoffs/lgr/fr20-hive/landscape.json`, or the path in
`FR20_PRIVATE`: the machines behind the node names, who holds a node until when, and the words the
tracker must not show. Without it `lint` says so, `ready` cannot say whether a node is free, and
nothing is written to the tracker.
