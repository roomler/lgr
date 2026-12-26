---
name: lgr-vmtest
description: Run LGR's field lanes on throwaway machines (the vmtest harness of lgr-deploy) and use what they say - book a run or a release gate, wait for its end, read the results, handle a red cell, write and attach a server release's table. Use to field-test a server or desktop release, run a gate before a promotion, or say why a lane is red.
---

# The field lanes (`vmtest`)

The harness lives in the `lgr-deploy` repository, `vmtest/`, and runs on the build host only. Its page is
`vmtest/README.md` there: this skill says the order and the rails, and the page wins where they differ. Which host is
which, and how each is reached, stands in the operator's private notes. Write none of it here, in a ticket or in a
commit.

## The rails

- **One guest at a time on a host, whoever it belongs to.** Other projects and production share these
  hosts: never reboot one or change its services.
- The host with production storage is used only inside a window the owner announced.
- No real organisation's data on a throwaway machine, and no lane against production.
- A refusal of the harness is an answer. Report it; never work around it.

## Book it, never just start it

1. A clean git checkout of `lgr-deploy`'s `master` on the build host. Each run records its commit, whether the tree was
   clean, and what it was given; a gate's table is refused when a lane ran from anything else, an exported tree too.
2. `vmtest/lib/queue.sh list` first: what runs, what waits, who holds the host.
3. Book with the command on **stdin**, one line of plain words, never as arguments (a gate finds live runs by their
   command lines): `queue.sh book --label <name> <<<'env LGR_VMTEST_LIVE=1 LGR_VMTEST_SERVER_TAG=server-v<N> LGR_VMTEST_SERVER_ARTIFACT=<folder of the release's files> LGR_VMTEST_OUT=<folder> ./vmtest/lgr-vmtest.sh run --lane <lane>'`.
   The files are put in their folder first: the repository is private, and the harness fetches without a token.
   `--gate` puts a release gate first. No secret in it: a booking is a file. A run gets the queue's environment, not
   yours, so no switch of the harness may stand where the queue was started: each run records every one it had, and a
   gate refuses one it does not know.
4. `hold --label <name> --until <time>` keeps later runs from starting, and stops none. `unhold` when done.

## A detached run and its end

- The queue gives each run a session of its own, its output in `logs/<seq>.log`. By hand, detach with **`setsid`**,
  never `nohup`: with HUP ignored one of the harness's self-tests fails.
  `setsid bash -c '<command>; echo "DONE rc=$?"' >run.log 2>&1 </dev/null &`
- It has ended when the log's last line is `QUEUE_RUN_DONE seq=<n> label=<name> rc=<rc> at=<time>` (`rc=died`: killed;
  `rc=cancelled`: never ran). Wait for that line, with a time limit. A quiet log is no end, and a results file is
  there from the first minute.

## Read the results

- `<folder>/results.tsv`, a row a check: `cell lane method type host check status detail`, the status PASS, FAIL or NA.
- Every cell starts as FAIL `no-result`: a check that said nothing is red. NA is "did not run", with its reason, and
  never a pass. `report` says so when more than a quarter did not run.
- `vmtest/expected-failures.txt` names the cells known to fail: a tracked defect, its open ticket last after ` # `, or
  a refusal by design. The words after the cell's id must stand in its detail.
- A detail may quote a path, an address or a message: keep it out of tickets and commits.

## The life of a red cell

1. Read its detail, then the lane's log in the run's folder. Is it the product, the lane or the host?
2. Run it again alone on a fresh guest. The harness does it itself when its lifecycle is switched on
   (`LGR_VMTEST_LIFECYCLE`).
3. Red again: one ticket for the condition, a comment on it when it comes back, closed by the first green run. The
   harness touches only tickets it opened.
4. Shipping with it takes an open ticket and an entry in `expected-failures.txt`, merged **before** the gate's run:
   the entries are read at the commit the run recorded, not in the checkout that writes the table.
5. Never loosen a check, or turn a FAIL into NA, to get a green table.

## A server release's gate

Its commands, what the table must hold and what each refusal means: `docs/PROMOTE-SERVER-RELEASE.md` in
`lgr-deploy`. In short: every lane of `SERVER_GATE_LANES` run on the release's own files into one folder named for
the gate's start in **UTC** (`<YYYYMMDD-HHMMSS>/<lane>`), all from one commit and begun after that time, the two rollback lanes with their version-before and gap switches.
Each lane **whole** (no `--check`, no `--only`) and **once**: never a second time into its folder or that gate. After a
red cell the whole gate runs again in a new folder. Then `--table` where the
key is; `--attach` where the token is; the promotion's dry run; then the promotion. Never read or copy the key.
Nothing skips the gate. The desktop's gate is `.github/workflows/desktop-promote.yml` in this repository.

## Clean up, and never touch

- A run destroys what it booted, a crash or a signal included. After a SIGKILL:
  `LGR_VMTEST_OUT=<that run> ./vmtest/lgr-vmtest.sh destroy --lane <lane>`. Remove your own scratch folder by its full
  path, and your holds and bookings.
- Never touch: a golden image, another session's or project's guest, run, hold or booking, a run's folder that a table
  was written from, production, a ticket the harness did not open. Kill by PID, after reading what it is, and only
  what you started; never by a name.
