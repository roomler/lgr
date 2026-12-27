---
paths:
  - "packages/services/src/biz/replication/**"
  - "packages/db/src/replication/**"
  - "packages/db/src/models/{repl,mirror-state,mirror-blob,mirror-dead-letter,node-instance}.model.ts"
  - "packages/server/src/{replication,pacing,uplink}.rs"
  - "packages/services/src/biz/move/kept-sales.service.ts"
  - "packages/services/src/biz/files/doc-store.service.ts"
  - "packages/tests/src/two-node/**"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: The mirror and its files

Part of [`nodes.md`](../nodes.md), the rule of its area: mirror capture, pages, chain hash, the apply, dead letters, bulk pacing, the mirror's files and blobs, reconciling lgrai.app's copy, kept sales
Every section stands here as it stood there. Why each one exists: [`docs/history/nodes.md`](../../../docs/history/nodes.md).

## The mirror: capture, pages, the apply (2026-10-25, FR-20.61–20.67, plan steps P3-1, P3-2a, P3-2b)

- ⚠ Documents are read and decoded with `promoteValues: false`. A JavaScript round trip turns an
  integral `Double` into an `Int32` and a `Long` into a number: the hash would not match, and the
  mirror would hold other types than the home.

- ⚠ A page is built only once the org's seeding at the current journal epoch has finished
  (`capture.ts#journalWhole`: `seededAt`, and `seededEpoch` the engine's): before it ends, the first
  pages would start a copy that lacks documents.

- ⚠ **What seeds an org is its journal not being whole, never who made its row** (#1681): every tick seeds
  each org written here (or `freezing` for a move back, or `fenced`) that is not, lost history included, and nothing else
  seeds. A step that runs "once, after the row was made" is lost for good by a stop between the two.

- ⚠ **Seqs are drawn only with their rows, in one transaction** (`seedPage`, `journalBatch`, `rejournal`). A
  number drawn for a row that is not written, at the end of the journal, is a head no page ever reaches: the
  copy reads as behind, and a reconcile waits for it. A gap in the middle does no harm.

- ⚠ **Nothing is seeded while the engine has no `resumeToken`** (`captureTick` reads it with the epoch): lost
  history takes the token away, and a write made behind the seeding before the next one is saved would be in
  neither the stream nor the seeding.

- ⚠ **`reconciledEpoch` is set when the org's row is made, never when it is seeded**, and an lgrai.app that says it holds
  no page yet (`none`) reconciles nothing: the move left the org's documents there, and what was deleted here in
  a gap of the first seeding is in no page.

- ⚠ **An org's row is made before the org may be written here** (`arriveOrg`, in the move's `activate`): the tailer
  drops the changes of an org without a row, and a document deleted in between stays on lgrai.app for good.

- ⚠ **That a journal is whole does not say that it is up to date**: the loss of its history may not be found yet, and
  a process that died holds the lease for 15 s. Who needs all of it asks `journalLacks(…, at)`, which also asks how far
  the stream was read (`reachedAt`, a resume token's own time). An empty read of the stream is no proof of that.

- ⚠ **`repl_engine.failing` is read through `failingNow`**: a note not said again for five minutes is from before a stop.
  Read raw, yesterday's failure is an alarm at every start.

- ⚠ An alarm about one org (`NodeAlarm.orgId`) is shown to that org only: both filters go by `orgId`, not by kind.

- ⚠ The master continues only from a page it built itself (`ReplOrg.pages`, the last 32). Global
  may tell it the chain hash it holds, but only to pick among those: a restored, reverted or cloned
  master that adopted global's hash would pass for the one whose history it lost (FR-20.51).

- ⚠ A split document is written with ONE `$replaceWith` pipeline (`mirrorPipeline`): the page's
  home parts plus the mirror's own parts as they are on the server. A `$set` of the home's fields
  would keep a field the home removed (`User.deactivatedAt` after a reactivation), and a
  read-then-write would lose a Stripe webhook's write in between.

- ⚠ A duplicate key ABORTS a MongoDB transaction, so a collision is resolved by trying again with
  the stale same-org document deleted first, and `resend {coll, ids}` asks the master for it again
  (`rejournal`). A key or `_id` another org holds is never written over or deleted: that
  document is SET ASIDE (below).

- **One document never stops the org** (P3-2c, FR-20.65; `replication/dead-letters.ts`,
  `mirror_dead_letters`, node state): a document whose `_id` another org holds (found before the
  first attempt, one `$in` a collection, not one retry each), whose unique key another org holds,
  or that the database refuses (a server code that is the document's: not 11000, not a
  transient/server-state code, no `TransientTransactionError` label) is left out of the next
  attempt and recorded `open`, with a `dead_letter` alarm the first time; the rest of the page
  applies. More than `DEAD_MAX` (100) in one page fail it (`page-error`). An open one rides the
  org's next acknowledgement as `resend` once its `retryAt` comes (5 min, doubling to a day),
  and the page that writes it resolves it, so a conflict someone removes heals by itself. The
  Servers page's "Files on lgrai.app" card lists them (×4), and the move back waits on them
  (`mirror_whole`): a set-aside document would keep its digest from ever matching.
  The isolation refusals (another org's row, a collection that does not replicate, a file outside
  the org) still refuse the whole page: those are not one document's trouble.

- ⚠ A stale SPLIT document is parked (its key set to `~stale~<id>`), never deleted: its global
  and node fields travel in no page, so a resent membership would come back with no person and,
  looking new, without its sanctioned link.

- ⚠ The chain hash proves a page whole, not who sent it: authorship is the node token, the
  registry and the home check. Never trust a page's own `nodeId`.

- ⚠ A refusal is recorded on the org's mirror (its refused count, `lastRefusal`, an alarm) only for a
  sender registered and active for that org; any other sender's is counted on its own registry row
  (`nodes.pagesRefused`, the count and the last one, shown on the Nodes page), and the log line names
  both (#1262). Recorded on the org's mirror, one page from another org's node overwrote the went-back
  reason that the re-seed and the server's own lock read, twenty pushed out every alarm, and an org id
  that does not exist got a row of its own. Such a sender is refused before its page joins the org's
  queue and before the page's hash is computed, and its file chunk before it joins the file's queue,
  or it could make the org's own pages and files wait behind its own; each is checked again in its turn,
  so a node taken off the org or revoked while its page or chunk waits writes nothing. On the mirror a went-back reason stays the last refusal until a page of the org applies, whatever
  refusal of another reason comes after it (a forged page of the org's own node would hide it), and
  `org_missing` makes no row for the org it says is missing (its sender's row counts it).

- ⚠ The supervisor never reads a page, and global takes the node from the token, never the page.

- ⚠ A page is read at the snapshot (majority-committed) point, which can trail a `local` read by
  the batch that just committed: "nothing to send" then is not "caught up". The pump looks again
  after 2 s; a test waits for the journal's head (`replication-pages.flow`'s end-to-end case).

- **Paced on the shop's upstream** (FR-20.52, FR-20.68, P3-2c; `packages/server/src/pacing.rs`). Two
  sockets keep a catch-up from queueing in front of a click inside the supervisor, not on the LINE:
  behind a router with a deep buffer every bulk byte waits in front of the interactive socket's. So:
  while bulk has work the interactive socket pings every 2 s, one at a time, NUMBERED (global echoes
  `n` in its pong; an older global's unnumbered pong times only a ping alone in flight; one
  unanswered for 10 s is a 10 s sample already); its round trip less the least of ten minutes is the
  line's queue. Over 150 ms the bulk rate falls by a fifth (by half past 600 ms), at most once a
  round trip or two; under it, it grows by a quarter only if bulk used two fifths of what the rate
  allowed (an idle line is no evidence); floor 8 KB/s (the mirror never stops). At the floor two
  minutes with the delay unmoved, the queue is a slower route, not ours: the base starts again from
  the last minute. Pages (`maxBytes`) and chunks (`length`) are asked for in a quarter of a second
  of the rate (16 KB to 1 MB; an older API ignores both), spaced by a token bucket in the pump's own
  task (the socket loop never waits on it). `lgr-server status` shows `bulk.pacing`;
  `LGR_BULK_PACING=off` turns it off. ⚠ The real-process proof is `mirror-e2e`'s shared-uplink
  section, the chaos proxy's `uplink(Bps)` (ONE unbounded FIFO for every connection, a bloated
  router): a click through the same 64 KB/s line during a 3,000-document + 2 MB catch-up went from
  p50 4.7 s / p95 over 60 s (timeouts) unpaced to p50 223 ms / p95 559 ms, the catch-up 50 → 59 s.
  A per-connection `throttle` cannot show it: nothing queues behind anything there.

- `mirror_state` (global) and `node_instance` (master) are node state, never in a bundle.

- Tests: `replication-capture.flow`, `replication-pages.flow` (two databases on one replica set: the
  master's and the mirror), `replication-transport.flow` (the control socket, the bulk socket),
  `unit/replication-meta`, `unit/replication-project`, and Rust `replication::tests` + the uplink's bulk
  session test. The whole path with a real supervisor, a cut link and a slow one:
  `bun packages/tests/src/two-node/mirror-e2e.script.ts` (after `cargo build`, `bun run build`,
  `bun run build:server`). ⚠ That script runs T-1's TLS front and chaos proxy IN its own process:
  never `Bun.spawnSync` the CLI there, or the blocked event loop forwards nothing and every supervisor
  call to global times out (it looks like a slow WinHTTP proxy lookup, and is not).

## Reconciling lgrai.app's copy after a master lost the record of its changes (2026-10-27, FR-20.70, plan step P3-7f)

- ⚠ Global answers only the org's home, registered for it at Full, with no clone alarm, and only the
  ids of ITS copy of that org (FR-20.66). The org's own document is never asked.

- ⚠ **No page deletes an issued sale** (FR-20.51; `issued-sales.ts`: an invoice with a number that
  is not a draft, any till transaction): a tombstone for one the copy holds is not applied, the copy
  keeps it, with a `sale_kept` alarm and on the reconcile's `kept` list. Nothing on a home deletes
  one (a draft only), so a home without it lost it, and the copy may be its only record.

- ⚠ **Nor what an issued invoice in the copy names** (B41, `replication/named-by-sales.ts`): a contact,
  an article, a till session and a store stay, each with a `named_kept` alarm, so that the server can
  book the kept sale. The first three are each one lookup served by an index of `invoices`
  (`{orgId, contactId}`, `{orgId, direction, 'lines.productId'}`, the partial
  `{orgId, 'register.sessionId'}`): dropping one makes each such delete scan the org's invoices. No
  index serves a store, so a page reads the named stores ONCE (`storesNamedBySales`), and only when it
  deletes a store; never a lookup per store. A category and what only a till sale names are not kept.

- ⚠ **A move back ends at once on the server's COMPLETE ids only** (B41, `drained`): the action
  `import_kept_sales` and its words only when the report carries `sales.ids`, not `over`, and they
  name a sale only the copy holds. An absent or `over` list keeps the six-hour wait: a part of the
  list would name sales the server holds.

- ⚠ **`/reconcile/kept-sales` answers only through `mayReconcile`, and 409 `reconciling` until the
  copy's reconcile is done** (B41, `move/kept-sales.service.ts`): before that, the copy may still hold
  what the reconcile deletes, and the server would book it.

- **On demand** (B32, #1101): the org's administrator asks on the Servers card (`askReconcile`, 409 with its reason while
  the org moves, a reconcile runs, pages are refused or the server went back); the server finds the ask within a
  minute (`GET /reconcile/asked`), starts it (`/reconcile/start`), journals its own documents again and then the ids
  of the copy it does not hold. The journal epoch stays. An ask no server took in a day lapses (`ASK_LAPSES_MS`).

- Not yet: a reconcile after the journal's tombstones are pruned (nothing prunes them).
  ⚠ A kept sale also holds a move back (the copy then differs from the server, and P3-6c waits on a
  mismatch); with the server's complete ids it ends it at once (above). Bringing it onto the server is
  the server's import of lgrai.app's kept sales (`/reconcile/kept-sales`), not built yet.

## The mirror's files (2026-10-27, FR-20.66, FR-20.69, plan step P3-3)

An org homed on a master sends its files to lgrai.app's mirror behind its documents, on the bulk
socket. Global stores and reads them BY CONTENT, per org: `<UPLOAD_DIR>/<orgId>/blobs/<sha256>`,
recorded in `mirror_blobs` (`MirrorBlob`, node state). ⚠ Never where a mirrored row says: the
row's path is the master's to choose.

- ⚠ Computed per org and from nothing the master lists. A store shared across orgs, or an answer
  from the master's own list, would tell any master whether another org holds some file (AC 52).
  Two orgs with the same bytes hold two rows and two files.

+ at most 1 MB. The magic is not zstd's, so a chunk is never taken for a page.

- The master's API reads them (`blob-source.ts#blobFor`, `POST /replication/blob` on the control
  socket): the org's rows with that hash (current documents, versions, deleted ones, imports,
  archive units), and only if the org is homed here at Full. At offset 0 it hashes the whole file
  first, so bytes that are not what their row says never leave (`hash_mismatch`).

- ⚠ `not_ready`, `not_full` and `not_home` from the API wait 10 s, never the 10 minutes of other
  refusals (`LAGGING`). The API reads the link level and the home through 5-second caches, so right
  after a registration at Full it may still say `not_full`. That stalled a fresh master's first pages
  for ten minutes; the mirror e2e caught it.

- **Global's own copy from before a move** is taken, never asked for. A file at a mirrored row's
  stored path, under the org and outside `blobs/`, that hashes to the row's content is COPIED into
  the store (a reflink where the filesystem has them, never a hard link: the original stays global's
  own). Bounded per ask (200 files / 512 MB). The same happens on read, one file at a time, so such a
  file opens even for an org that mirrors its records only.

- `resolveDownload`: the current file by `currentChecksum`; `?version=` by the version's `File`
  row; an archived document out of its unit's blob, checked against the row's checksum, and NEVER
  written back.

- `getVersions` from the `File` rows, never `readdir`.

- ⚠ The mirror's own writes on a GET (taking a pre-move copy, re-asking for a file the disk lost) are
  global's node state (`mirror_blobs` and `blobs/`), never the org's data.

- ⚠ Global writing its own part of a mirrored org passes `{ timestamps: false }`. Mongoose would
  otherwise set `updatedAt`, which is the home's field, and the mirror would differ from the home
  until the master next sends the org. The e2e's digest caught it.

## The files no row names any more (B32, #1101)

- ⚠ **`mirror-sweep.ts` is the only code that removes a mirrored org's file**, and only from `blobs/`. It reports
  and removes nothing unless `MIRROR_FILES_SWEEP=remove`. What it would remove: the log line `Mirror sweep: report
  only` per org, `mirror_state.filesSweep`, and the Servers card.

- ⚠ **A field that names a file is found from the schemas** (`mirror-file-names.ts`): a content is a string field
  called `sha256` or `…Checksum`, a row is a `ref` to `File`, `DocFile` or `ArchiveUnit`. A new field under another
  name fails `unit/mirror-file-names.test.ts`: rename it, or say there what it holds.

- ⚠ **The removal's transaction writes `mirror_state` first**, the row every page writes: without that write a page
  naming the file again could commit beside the removal. It reads the holds and every name again inside.

- ⚠ **A pass cannot tell that a file was named and unnamed since the one before**, so the page that names it ends its
  way out and records who named it (`apply.ts#filesNamed`). A new way for documents to reach the copy does the same.

- ⚠ `MirrorBlob.namedBy` never loses an id: the row that gives it (an invoice's attachment) may be set aside while a
  pass looks, and once dropped nothing says which file the id means.

- ⚠ **Before `remove` is set, read `unknownIds`** in each org's report: ids a row gives for a file whose own row is
  gone and that no record knows. Such a file may be among those that would go.

- ⚠ A content it cannot read holds the whole org (`held: unreadable`, with the row in `detail`): repair the row on the
  org's server, never the check. A file row without a content holds nothing and is counted (`hashless`): the mirror
  asks for and serves files by content only.
